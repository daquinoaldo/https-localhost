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

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  )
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
  if (!isWithin(base, resolved)) return null
  return resolved
}

function hasHiddenSegment(staticPath: string, target: string): boolean {
  const relative = path.relative(path.resolve(staticPath), target)
  return (
    relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    relative.split(path.sep).some(segment => segment.startsWith("."))
  )
}

function parseRange(header: string, size: number): { start: number; end: number } | null {
  if (size === 0) return null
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

// The lexical sanitize() check does not catch symlinks pointing outside the
// static root. After resolving the real path, verify it still lives beneath
// the (real) root; otherwise attackers able to plant a symlink in the served
// tree can read arbitrary readable files (e.g. via an uploaded site folder).
function confine(root: string, target: string): string | null {
  try {
    const realRoot = fs.realpathSync(root)
    const realTarget = fs.realpathSync(target)
    if (!isWithin(realRoot, realTarget)) return null
    return realTarget
  } catch {
    return null
  }
}

function serve404(staticPath: string, req: IncomingMessage, res: ServerResponse): void {
  let fd: number | undefined
  try {
    const fallback = confine(staticPath, path.join(staticPath, DEFAULT_404))
    if (fallback === null) throw new Error("404 page is outside the static root")
    if (!fs.statSync(fallback).isFile()) throw new Error("404 page is not a file")
    fd = fs.openSync(fallback, "r")
    if (!fs.fstatSync(fd).isFile()) throw new Error("404 page is not a file")
    const content = req.method === "HEAD" ? undefined : fs.readFileSync(fd)
    res.writeHead(404, {
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
    })
    if (req.method === "HEAD") {
      res.end()
      return
    }
    res.end(content)
  } catch {
    res.writeHead(404, {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
    })
    res.end("Not found.")
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function serveFile(
  target: string,
  req: IncomingMessage,
  res: ServerResponse,
  rangeHeader: string | undefined,
): boolean {
  let fd: number
  try {
    fd = fs.openSync(target, "r")
  } catch {
    return false
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return false
    const { size } = stat
    let range: { start: number; end: number } | null = null
    if (rangeHeader !== undefined) {
      const parsed = parseRange(rangeHeader, size)
      if (
        parsed === null &&
        rangeHeader.trim().startsWith("bytes=") &&
        !rangeHeader.includes(",")
      ) {
        res.writeHead(416, {
          "Cache-Control": "no-store",
          "Content-Range": `bytes */${size}`,
          "Content-Type": "text/plain; charset=utf-8",
        })
        res.end("Range not satisfiable.")
        return true
      }
      range = parsed
    }
    const length = range === null ? size : range.end - range.start + 1
    let body: Buffer | undefined
    if (req.method !== "HEAD") {
      try {
        body = Buffer.alloc(length)
        let offset = 0
        while (offset < length) {
          const position = (range === null ? 0 : range.start) + offset
          const read = fs.readSync(fd, body, offset, length - offset, position)
          if (read === 0) break
          offset += read
        }
        if (offset !== length) return false
        body = body.subarray(0, offset)
      } catch {
        return false
      }
    }
    const headers: Record<string, string | number> = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Content-Length": length,
      "Content-Type": mime(target),
    }
    if (range !== null) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`
    res.writeHead(range === null ? 200 : 206, headers)
    if (req.method === "HEAD") {
      res.end()
      return true
    }
    res.end(body)
    return true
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
    const querySuffix = queryIndex === -1 ? "" : url.slice(queryIndex)
    const filePath = sanitize(staticPath, urlPath)
    if (filePath === null) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Forbidden.")
      return
    }
    if (hasHiddenSegment(staticPath, filePath)) {
      serve404(staticPath, req, res)
      return
    }
    let target = filePath
    let stat: fs.Stats
    try {
      stat = fs.statSync(target)
    } catch {
      serve404(staticPath, req, res)
      return
    }
    if (stat.isDirectory()) {
      if (!urlPath.endsWith("/")) {
        const location = `${urlPath}/${querySuffix}`
        if (!/^\/(?!\/)[\x20-\x7e]*$/u.test(location)) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
          res.end("Bad request.")
          return
        }
        res.writeHead(301, { "Cache-Control": "no-store", Location: location })
        res.end()
        return
      }
      target = path.join(target, DEFAULT_INDEX)
      try {
        stat = fs.statSync(target)
      } catch {
        serve404(staticPath, req, res)
        return
      }
    }
    if (!stat.isFile()) {
      serve404(staticPath, req, res)
      return
    }
    const confined = confine(staticPath, target)
    if (confined === null) {
      if (!fs.existsSync(target)) {
        serve404(staticPath, req, res)
        return
      }
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Forbidden.")
      return
    }
    try {
      if (!fs.statSync(confined).isFile()) {
        serve404(staticPath, req, res)
        return
      }
    } catch {
      serve404(staticPath, req, res)
      return
    }
    const rangeHeader =
      req.method === "GET" && req.headers["if-range"] === undefined ? req.headers.range : undefined
    if (!serveFile(confined, req, res, rangeHeader)) {
      if (!res.headersSent) serve404(staticPath, req, res)
    }
  }
}
