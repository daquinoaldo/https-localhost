import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

import { getAppDataPath } from "./app-data-path.ts"
import mkcertRelease from "./mkcert-release.ts"

const DEFAULT_CERT_PATH = getAppDataPath("https-localhost")
const DEFAULT_DOMAIN = "localhost"
const OWNED_FILES_MANIFEST = ".https-localhost-owned"

export type CertificatePair = {
  key: Buffer
  cert: Buffer
}

function getBinary(): { name: string; sha256: string } {
  const assets: Readonly<Record<string, { name: string; sha256: string }>> = mkcertRelease.assets
  const binary = assets[`${process.platform}-${process.arch}`]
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
      (typeof process.getuid === "function" &&
        ((stat.mode & 0o022) !== 0 || stat.uid !== process.getuid()))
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
  let directoryStat: fs.Stats | undefined
  try {
    directoryStat = fs.lstatSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (directoryStat === undefined) {
    fs.mkdirSync(directory, { recursive: true })
  } else if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error(`Refusing to generate certificates in ${directory}: not a regular directory.`)
  }
  const binary = getBinary()
  const exePath = path.join(directory, binary.name)
  const cached = isValidCachedExecutable(exePath, binary.sha256)
  if (!cached) {
    if (fs.existsSync(exePath)) fs.rmSync(exePath, { force: true })
    const { repository, version } = mkcertRelease
    await download(
      `${repository}/releases/download/${version}/${binary.name}`,
      exePath,
      binary.sha256,
    )
  }
  recordOwnedFiles(directory, [binary.name])
  await runMkcert({ appDataPath: directory, exe: binary.name, domain })
  recordOwnedFiles(directory, [`${domain}.crt`, `${domain}.key`])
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

function isManagedCertPath(certPath: string): boolean {
  return path.resolve(certPath) === path.resolve(DEFAULT_CERT_PATH)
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
  const managed = isManagedCertPath(certPath)
  if (reinstall && !managed) {
    throw new Error(`Cannot reinstall certificates in a custom certificate path: ${certPath}`)
  }
  if (reinstall) {
    await generate({ appDataPath: DEFAULT_CERT_PATH, domain })
    return readCertificatePair(DEFAULT_CERT_PATH, domain)
  }
  try {
    return readCertificatePair(certPath, domain)
  } catch (error) {
    if (!managed) {
      const missing = error instanceof Error ? error.message : String(error)
      throw new Error(`Certificates are missing from the specified path: ${certPath} (${missing})`)
    }
    await generate({ appDataPath: DEFAULT_CERT_PATH, domain })
    return readCertificatePair(DEFAULT_CERT_PATH, domain)
  }
}

const MANAGED_BINARY_NAMES = new Set(Object.values(mkcertRelease.assets).map(asset => asset.name))

function readOwnedFiles(directory: string): Set<string> | null {
  try {
    const content = fs.readFileSync(path.join(directory, OWNED_FILES_MANIFEST), "utf8")
    return new Set(content.split("\n").filter(file => file !== "" && path.basename(file) === file))
  } catch {
    return null
  }
}

function recordOwnedFiles(directory: string, files: string[]): void {
  fs.appendFileSync(path.join(directory, OWNED_FILES_MANIFEST), `${files.join("\n")}\n`, {
    mode: 0o600,
  })
}

function isPackageOwnedFile(file: string, ownedFiles: Set<string> | null): boolean {
  return (
    file === OWNED_FILES_MANIFEST ||
    ownedFiles?.has(file) === true ||
    MANAGED_BINARY_NAMES.has(file) ||
    file === `${DEFAULT_DOMAIN}.crt` ||
    file === `${DEFAULT_DOMAIN}.key`
  )
}

export function remove(...unexpected: never[]): void {
  if (unexpected.length > 0) {
    throw new Error(
      "remove() no longer accepts a path; it only cleans the managed certificate cache.",
    )
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(DEFAULT_CERT_PATH)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `Refusing to remove certificates from ${DEFAULT_CERT_PATH}: not a regular directory.`,
    )
  }
  const ownedFiles = readOwnedFiles(DEFAULT_CERT_PATH)
  for (const file of fs.readdirSync(DEFAULT_CERT_PATH)) {
    if (!isPackageOwnedFile(file, ownedFiles)) continue
    const filePath = path.join(DEFAULT_CERT_PATH, file)
    if (fs.lstatSync(filePath).isFile()) fs.unlinkSync(filePath)
  }
  try {
    fs.rmdirSync(DEFAULT_CERT_PATH)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw error
  }
}
