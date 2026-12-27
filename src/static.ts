import fs from "node:fs"
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http"
import path from "node:path"

import { lookup } from "mrmime"

const DEFAULT_INDEX = "index.html"
const DEFAULT_404 = "404.html"

function mime(filePath: string): string {
  const type = lookup(filePath)
  return type !== undefined
    ? type + (type.startsWith("text/") || type === "image/svg+xml" ? "; charset=utf-8" : "")
    : "application/octet-stream"
}

function sanitize(staticPath: string, urlPath: string): string | null {
  const base = path.resolve(staticPath)
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0]?.split("#")[0] ?? "/")
  } catch {
    return null
  }
  const resolved = path.resolve(base, `.${path.posix.normalize(`/${decoded}`)}`)
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) return null
  return resolved
}

function parseRange(header: string, size: number): { start: number; end: number } | null {
  const trimmed = header.trim()
  // Multi-range requests are answered with the full representation (RFC 9110
  // §14.2 allows a server to ignore Range).
  if (trimmed.includes(",")) return null
  const match = /^bytes=(\d*)-(\d*)$/u.exec(trimmed)
  if (match === null || (match[1] === "" && match[2] === "")) return null
  if (match[1] === "") {
    const n = Number(match[2])
    if (n === 0) return null
    return { start: Math.max(0, size - n), end: size - 1 }
  }
  const start = Number(match[1])
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1)
  if (start > end || start >= size) return null
  return { start, end }
}

function serve404(staticPath: string, req: IncomingMessage, res: ServerResponse): void {
  try {
    const fallback = confine(staticPath, path.join(staticPath, DEFAULT_404))
    if (fallback === null) throw new Error("404 page is outside the static root")
    const content = fs.readFileSync(fallback)
    res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" })
    if (req.method === "HEAD") {
      res.end()
      return
    }
    res.end(content)
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
    res.end("Not found.")
  }
}

// The lexical sanitize() check does not catch symlinks pointing outside the
// static root. After resolving the real path, verify it still lives beneath
// the (real) root; otherwise attackers able to plant a symlink in the served
// tree can read arbitrary readable files (e.g. via an uploaded site folder).
function confine(root: string, target: string): string | null {
  try {
    const realRoot = fs.realpathSync(root)
    const realTarget = fs.realpathSync(target)
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return null
    return realTarget
  } catch {
    return null
  }
}

function serveFile(
  target: string,
  req: IncomingMessage,
  res: ServerResponse,
  range: { start: number; end: number } | null,
): void {
  // Open first, then fstat the descriptor: stat and read refer to the same
  // open file, so the metadata cannot drift from the content between the
  // check and the read (TOCTOU).
  const fd = fs.openSync(target, "r")
  try {
    const stat = fs.fstatSync(fd)
    const etag = `"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`
    res.setHeader("ETag", etag)
    res.setHeader("Last-Modified", stat.mtime.toUTCString())
    res.setHeader("Accept-Ranges", "bytes")

    const ifNoneMatch = req.headers["if-none-match"]
    if (
      ifNoneMatch?.split(",").some(tag => tag.trim() === etag || tag.trim() === `W/${etag}`) ===
      true
    ) {
      res.writeHead(304)
      res.end()
      return
    }
    const ifModifiedSince = req.headers["if-modified-since"]
    if (ifModifiedSince !== undefined && !Number.isNaN(new Date(ifModifiedSince).getTime())) {
      if (stat.mtime <= new Date(ifModifiedSince)) {
        res.writeHead(304)
        res.end()
        return
      }
    }

    const { size } = stat
    const content = fs.readFileSync(fd)
    const body = range === null ? content : content.subarray(range.start, range.end + 1)
    res.writeHead(
      range === null ? 200 : 206,
      Object.assign(
        {
          "Content-Type": mime(target),
          "Content-Length": range === null ? size : range.end - range.start + 1,
        },
        range === null ? {} : { "Content-Range": `bytes ${range.start}-${range.end}/${size}` },
      ),
    )
    if (req.method === "HEAD") {
      res.end()
      return
    }
    res.end(body)
  } finally {
    fs.closeSync(fd)
  }
}

export function createStaticHandler(staticPath: string): RequestListener {
  return function handleStatic(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        Allow: "GET, HEAD, OPTIONS",
        "Content-Type": "text/plain; charset=utf-8",
      })
      res.end("Method not allowed.")
      return
    }
    const url = req.url ?? "/"
    if (!url.startsWith("/") || url.startsWith("//")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Bad request.")
      return
    }
    const queryIndex = url.indexOf("?")
    const urlPath = queryIndex === -1 ? url : url.slice(0, queryIndex)
    const query = queryIndex === -1 ? "" : url.slice(queryIndex + 1)
    const filePath = sanitize(staticPath, urlPath)
    if (filePath === null) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Forbidden.")
      return
    }
    let target = filePath
    try {
      const stat = fs.statSync(target)
      if (stat.isDirectory()) {
        if (!urlPath.endsWith("/")) {
          const location = `${urlPath}/${query === "" ? "" : `?${query}`}`
          if (!/^\/(?!\/)[\x20-\x7e]*$/u.test(location)) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
            res.end("Bad request.")
            return
          }
          res.writeHead(301, { Location: location })
          res.end()
          return
        }
        target = path.join(target, DEFAULT_INDEX)
      }
    } catch {
      serve404(staticPath, req, res)
      return
    }
    if (!fs.existsSync(target)) {
      serve404(staticPath, req, res)
      return
    }
    const confined = confine(staticPath, target)
    if (confined === null) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Forbidden.")
      return
    }
    target = confined
    try {
      fs.statSync(target)
    } catch {
      serve404(staticPath, req, res)
      return
    }
    let range: { start: number; end: number } | null = null
    const rangeHeader = req.headers.range
    if (rangeHeader !== undefined) {
      // null means ignore the header (serve 200), not an error: malformed or
      // unsupported (e.g. multi-range) requests get the full representation.
      const parsed = parseRange(rangeHeader, fs.statSync(target).size)
      if (
        parsed === null &&
        rangeHeader.trim().startsWith("bytes=") &&
        !rangeHeader.includes(",")
      ) {
        res.writeHead(416, {
          "Content-Range": `bytes */${fs.statSync(target).size}`,
          "Content-Type": "text/plain; charset=utf-8",
        })
        res.end("Range not satisfiable.")
        return
      }
      range = parsed
    }
    serveFile(target, req, res, range)
  }
}
