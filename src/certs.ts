import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

import { getAppDataPath } from "./app-data-path.ts"

const MKCERT_VERSION = "v1.4.4"
const DEFAULT_CERT_PATH = getAppDataPath("https-localhost")
const DEFAULT_DOMAIN = "localhost"

export type CertificatePair = {
  key: Buffer
  cert: Buffer
}

const MKCERT_BINARIES: Record<string, { name: string; sha256: string }> = {
  "darwin-arm64": {
    name: `mkcert-${MKCERT_VERSION}-darwin-arm64`,
    sha256: "c8af0df44bce04359794dad8ea28d750437411d632748049d08644ffb66a60c6",
  },
  "darwin-x64": {
    name: `mkcert-${MKCERT_VERSION}-darwin-amd64`,
    sha256: "a32dfab51f1845d51e810db8e47dcf0e6b51ae3422426514bf5a2b8302e97d4e",
  },
  "linux-arm": {
    name: `mkcert-${MKCERT_VERSION}-linux-arm`,
    sha256: "2f22ff62dfc13357e147e027117724e7ce1ff810e30d2b061b05b668ecb4f1d7",
  },
  "linux-arm64": {
    name: `mkcert-${MKCERT_VERSION}-linux-arm64`,
    sha256: "b98f2cc69fd9147fe4d405d859c57504571adec0d3611c3eefd04107c7ac00d0",
  },
  "linux-x64": {
    name: `mkcert-${MKCERT_VERSION}-linux-amd64`,
    sha256: "6d31c65b03972c6dc4a14ab429f2928300518b26503f58723e532d1b0a3bbb52",
  },
  "win32-arm64": {
    name: `mkcert-${MKCERT_VERSION}-windows-arm64.exe`,
    sha256: "793747256c562622d40127c8080df26add2fb44c50906ce9db63b42a5280582e",
  },
  "win32-x64": {
    name: `mkcert-${MKCERT_VERSION}-windows-amd64.exe`,
    sha256: "d2660b50a9ed59eada480750561c96abc2ed4c9a38c6a24d93e30e0977631398",
  },
}

function getBinary(): { name: string; sha256: string } {
  const binary = MKCERT_BINARIES[`${process.platform}-${process.arch}`]
  if (binary === undefined) {
    throw new Error(
      "Cannot generate the localhost certificate on your platform " +
        `(${process.platform}-${process.arch}). Please, consider contacting the developer if you can help.`,
    )
  }
  return binary
}

const MAX_REDIRECTS = 5

// mkcert release binaries are a few MB; a truncated or empty cache (e.g. an
// interrupted download or an error page written by older versions) must be
// re-downloaded instead of failing exec with a cryptic error forever.
const MIN_EXECUTABLE_SIZE = 1024 * 1024

function sha256File(filePath: string): string | null {
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    if (!fs.fstatSync(fd).isFile()) return null
    return createHash("sha256").update(fs.readFileSync(fd)).digest("hex")
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function isValidCachedExecutable(exePath: string, expectedSha256: string): boolean {
  try {
    const stat = fs.lstatSync(exePath)
    if (
      !stat.isFile() ||
      stat.size < MIN_EXECUTABLE_SIZE ||
      (stat.mode & 0o022) !== 0 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    ) {
      return false
    }
    fs.accessSync(exePath, fs.constants.X_OK)
    return sha256File(exePath) === expectedSha256
  } catch {
    return false
  }
}

const DOWNLOAD_TIMEOUT_MS = 60_000
const pendingDownloads = new Map<string, Promise<void>>()
const pendingGenerations = new Map<string, Promise<void>>()

async function downloadToFile(
  url: string,
  destination: string,
  expectedSha256: string,
): Promise<void> {
  console.log("Downloading the mkcert executable...")
  // Download to a temporary file and rename it into place: spawning a
  // binary whose file descriptor is still open anywhere fails with ETXTBSY
  // on Linux, and a rename gives the executable a fresh inode no writer
  // holds. The temp file lives in the same directory so the rename is
  // atomic.
  const tempDestination = `${destination}.download-${process.pid}-${randomUUID()}`
  try {
    let currentUrl = new URL(url)
    let response: Response
    for (let redirects = 0; ; redirects += 1) {
      if (currentUrl.protocol !== "https:") {
        throw new Error(`Refusing to download the mkcert executable over ${currentUrl.protocol}`)
      }
      response = await fetch(currentUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
      const location = response.headers.get("location")
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel()
        if (redirects >= MAX_REDIRECTS) {
          throw new Error(`Too many redirects while downloading ${url}`)
        }
        currentUrl = new URL(location, currentUrl)
        continue
      }
      break
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error(`Failed to download ${currentUrl} (HTTP ${response.status})`)
    }
    if (response.body === null) throw new Error(`Empty response while downloading ${currentUrl}`)
    await pipeline(
      Readable.fromWeb(response.body),
      fs.createWriteStream(tempDestination, { flags: "wx", mode: 0o700 }),
    )
    const stat = await fs.promises.stat(tempDestination)
    if (stat.size < MIN_EXECUTABLE_SIZE) {
      throw new Error(`Downloaded mkcert executable is too small (${stat.size} bytes)`)
    }
    if (sha256File(tempDestination) !== expectedSha256) {
      throw new Error("Downloaded mkcert executable failed integrity verification")
    }
    await fs.promises.rename(tempDestination, destination)
  } catch (error) {
    await fs.promises.rm(tempDestination, { force: true })
    throw error
  }
}

function download(url: string, destination: string, expectedSha256: string): Promise<void> {
  const existing = pendingDownloads.get(destination)
  if (existing !== undefined) return existing
  const promise = downloadToFile(url, destination, expectedSha256).finally(() => {
    pendingDownloads.delete(destination)
  })
  pendingDownloads.set(destination, promise)
  return promise
}

async function runMkcert({
  appDataPath,
  exe,
  domain,
}: {
  appDataPath: string
  exe: string
  domain: string
}): Promise<void> {
  const exePath = path.join(appDataPath, exe)
  const crtPath = path.join(appDataPath, `${domain}.crt`)
  const keyPath = path.join(appDataPath, `${domain}.key`)
  const args = ["-install", "-cert-file", crtPath, "-key-file", keyPath, domain]

  if (process.platform === "win32") await new Promise(resolve => setTimeout(resolve, 3000))

  return new Promise((resolve, reject) => {
    console.log("Running mkcert to generate certificates...")
    // On Linux the freshly written executable may still be held by the
    // downloader's fd for a moment (ETXTBSY); retry a few times before
    // giving up. The error can surface either synchronously from execFile
    // or through the callback.
    const retry = (retriesLeft: number): void => {
      setTimeout(() => attempt(retriesLeft), 250)
    }
    const attempt = (retriesLeft: number): void => {
      let child: ReturnType<typeof execFile>
      try {
        child = execFile(exePath, args, (error, stdout, stderr) => {
          if (stdout.length > 0) console.log(stdout)
          if (stderr.length > 0) console.error(stderr)
          if (error !== null) {
            if ((error as NodeJS.ErrnoException).code === "ETXTBSY" && retriesLeft > 0) {
              retry(retriesLeft - 1)
              return
            }
            console.error(error)
            reject(new Error(`mkcert failed: ${error.message}`))
            return
          }
          resolve()
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ETXTBSY" && retriesLeft > 0) {
          retry(retriesLeft - 1)
          return
        }
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      child.on("error", () => {})
    }
    attempt(5)
  })
}

async function generateOnce({
  appDataPath,
  domain,
}: {
  appDataPath: string
  domain: string
}): Promise<void> {
  const directory = path.resolve(appDataPath)
  console.info("Generating certificates...")
  console.log(`Certificates path: ${directory}. Never modify nor share this files.`)
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true })
  const url = `https://github.com/FiloSottile/mkcert/releases/download/${MKCERT_VERSION}/`
  const binary = getBinary()
  const exePath = path.join(directory, binary.name)
  const cached = isValidCachedExecutable(exePath, binary.sha256)
  if (!cached) {
    if (fs.existsSync(exePath)) fs.rmSync(exePath, { force: true })
    await download(url + binary.name, exePath, binary.sha256)
    await fs.promises.chmod(exePath, 0o700)
  }
  await runMkcert({ appDataPath: directory, exe: binary.name, domain })
  console.log("Certificates generated, installed and trusted. Ready to go!")
}

export function generate({
  appDataPath = DEFAULT_CERT_PATH,
  domain = DEFAULT_DOMAIN,
}: {
  appDataPath?: string
  domain?: string
} = {}): Promise<void> {
  const key = `${path.resolve(appDataPath)}\0${domain}`
  const existing = pendingGenerations.get(key)
  if (existing !== undefined) return existing
  const promise = generateOnce({ appDataPath, domain }).finally(() => {
    pendingGenerations.delete(key)
  })
  pendingGenerations.set(key, promise)
  return promise
}

function readCertificatePair(certPath: string, domain: string): CertificatePair {
  return {
    key: fs.readFileSync(path.join(certPath, `${domain}.key`)),
    cert: fs.readFileSync(path.join(certPath, `${domain}.crt`)),
  }
}

export async function getCerts({
  domain = DEFAULT_DOMAIN,
  certPath = DEFAULT_CERT_PATH,
  reinstall = false,
}: {
  domain?: string
  certPath?: string
  reinstall?: boolean
} = {}): Promise<CertificatePair> {
  if (reinstall) {
    await generate({ appDataPath: certPath, domain })
    return readCertificatePair(certPath, domain)
  }
  try {
    return readCertificatePair(certPath, domain)
  } catch {
    let executableExists = false
    try {
      executableExists = fs.existsSync(path.join(certPath, getBinary().name))
    } catch {
      executableExists = false
    }
    if (certPath !== DEFAULT_CERT_PATH && executableExists) {
      console.error(
        `Cannot find localhost.key and localhost.crt in the specified path: ${certPath}`,
      )
      throw new Error(`Certificates are missing from the specified path: ${certPath}`)
    }
    await generate({ appDataPath: certPath, domain })
    return readCertificatePair(certPath, domain)
  }
}

export function remove(appDataPath: string = DEFAULT_CERT_PATH): void {
  if (fs.existsSync(appDataPath)) {
    fs.readdirSync(appDataPath).forEach(file => fs.unlinkSync(path.join(appDataPath, file)))
    fs.rmdirSync(appDataPath)
  }
}
