import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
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

function getExe(): string {
  switch (process.platform) {
    case "darwin":
      if (process.arch === "arm64") return `mkcert-${MKCERT_VERSION}-darwin-arm64`
      return `mkcert-${MKCERT_VERSION}-darwin-amd64`
    case "linux":
      if (process.arch === "arm64") return `mkcert-${MKCERT_VERSION}-linux-arm64`
      if (process.arch === "arm") return `mkcert-${MKCERT_VERSION}-linux-arm`
      return `mkcert-${MKCERT_VERSION}-linux-amd64`
    case "win32":
      return `mkcert-${MKCERT_VERSION}-windows-amd64.exe`
    default:
      throw new Error(
        "Cannot generate the localhost certificate on your platform " +
          `(${process.platform}-${process.arch}). Please, consider contacting the developer if you can help.`,
      )
  }
}

const MAX_REDIRECTS = 5

// mkcert release binaries are a few MB; a truncated or empty cache (e.g. an
// interrupted download or an error page written by older versions) must be
// re-downloaded instead of failing exec with a cryptic error forever.
const MIN_EXECUTABLE_SIZE = 1024 * 1024

function isValidCachedExecutable(exePath: string): boolean {
  try {
    const stat = fs.statSync(exePath)
    return (
      stat.isFile() &&
      stat.size >= MIN_EXECUTABLE_SIZE &&
      fs.accessSync(exePath, fs.constants.X_OK) === undefined
    )
  } catch {
    return false
  }
}

const DOWNLOAD_TIMEOUT_MS = 60_000
const pendingDownloads = new Map<string, Promise<void>>()
const pendingGenerations = new Map<string, Promise<void>>()

async function downloadToFile(url: string, destination: string): Promise<void> {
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
    await fs.promises.rename(tempDestination, destination)
  } catch (error) {
    await fs.promises.rm(tempDestination, { force: true })
    throw error
  }
}

function download(url: string, destination: string): Promise<void> {
  const existing = pendingDownloads.get(destination)
  if (existing !== undefined) return existing
  const promise = downloadToFile(url, destination).finally(() => {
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
  console.info("Generating certificates...")
  console.log(`Certificates path: ${appDataPath}. Never modify nor share this files.`)
  if (!fs.existsSync(appDataPath)) fs.mkdirSync(appDataPath, { recursive: true })
  const url = `https://github.com/FiloSottile/mkcert/releases/download/${MKCERT_VERSION}/`
  const exe = getExe()
  const exePath = path.join(appDataPath, exe)
  const cached = isValidCachedExecutable(exePath)
  if (!cached) {
    if (fs.existsSync(exePath)) fs.rmSync(exePath, { force: true })
    await download(url + exe, exePath)
    await fs.promises.chmod(exePath, 0o755)
  }
  await runMkcert({ appDataPath, exe, domain })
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

export async function getCerts({
  domain = DEFAULT_DOMAIN,
  certPath = DEFAULT_CERT_PATH,
  reinstall = false,
}: {
  domain?: string
  certPath?: string
  reinstall?: boolean
} = {}): Promise<CertificatePair> {
  if (reinstall || !fs.existsSync(path.join(certPath, getExe())))
    await generate({ appDataPath: certPath, domain })
  try {
    return {
      key: fs.readFileSync(path.join(certPath, `${domain}.key`)),
      cert: fs.readFileSync(path.join(certPath, `${domain}.crt`)),
    }
  } catch {
    if (certPath !== DEFAULT_CERT_PATH) {
      console.error(
        `Cannot find localhost.key and localhost.crt in the specified path: ${certPath}`,
      )
      throw new Error(`Certificates are missing from the specified path: ${certPath}`)
    }
    await generate({ appDataPath: DEFAULT_CERT_PATH, domain })
    return {
      key: fs.readFileSync(path.join(DEFAULT_CERT_PATH, `${domain}.key`)),
      cert: fs.readFileSync(path.join(DEFAULT_CERT_PATH, `${domain}.crt`)),
    }
  }
}

export function remove(appDataPath: string = DEFAULT_CERT_PATH): void {
  if (fs.existsSync(appDataPath)) {
    fs.readdirSync(appDataPath).forEach(file => fs.unlinkSync(path.join(appDataPath, file)))
    fs.rmdirSync(appDataPath)
  }
}
