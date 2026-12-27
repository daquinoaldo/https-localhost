import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"

import type { HttpsLocalhostApp } from "../src/index.ts"
import { closeServer, createServer, HTTP_PORT, HTTPS_PORT, makeRequest } from "./helpers.ts"

let app: HttpsLocalhostApp = createServer()

void describe("index (createServer)", { timeout: 300000 }, () => {
  afterEach(async () => {
    await closeServer(app.server)
    await closeServer(app.http)
    app.http = undefined
    delete process.env["CERT_PATH"]
    delete process.env["HOST"]
    delete process.env["PORT"]
  })

  void it("rejects missing certificates in a custom folder without creating them", async () => {
    const customCertPath = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-missing-"))
    try {
      app = createServer({ certPath: customCertPath })
      await assert.rejects(app.listen(HTTPS_PORT), /Certificates are missing/u)
      assert.deepStrictEqual(fs.readdirSync(customCertPath), [])
    } finally {
      fs.rmSync(customCertPath, { recursive: true, force: true })
    }
  })

  void it("supports certPath with spaces", async () => {
    const customCertPath = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost cert-"))
    try {
      fs.copyFileSync(
        path.join("test/fixtures/certs", "localhost.crt"),
        path.join(customCertPath, "localhost.crt"),
      )
      fs.copyFileSync(
        path.join("test/fixtures/certs", "localhost.key"),
        path.join(customCertPath, "localhost.key"),
      )
      app = createServer({ certPath: customCertPath })
      await app.serve("test/fixtures", HTTPS_PORT)

      const res = await makeRequest("/static.html", true, HTTPS_PORT)
      assert.strictEqual(res.statusCode, 200)
    } finally {
      fs.rmSync(customCertPath, { recursive: true, force: true })
    }
  })

  void it("serves static files from custom path", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/static.html")
    assert.strictEqual(res.data.toString(), fs.readFileSync("test/fixtures/static.html", "utf8"))
    assert.match(String(res.headers["content-type"]), /^text\/html/u)
  })

  void it("disables caching with no-store", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/static.html")
    assert.strictEqual(res.statusCode, 200)
    assert.strictEqual(res.headers["cache-control"], "no-store")
    assert.strictEqual(res.headers["etag"], undefined)
    assert.strictEqual(res.headers["last-modified"], undefined)

    const revalidated = await makeRequest("/static.html", true, HTTPS_PORT, {
      "if-none-match": '"stale"',
    })
    assert.strictEqual(revalidated.statusCode, 200)
  })

  void it("supports range requests", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const content = fs.readFileSync("test/fixtures/static.html")
    const res = await makeRequest("/static.html", true, HTTPS_PORT, { range: "bytes=0-3" })
    assert.strictEqual(res.statusCode, 206)
    assert.strictEqual(res.data.toString(), content.subarray(0, 4).toString())
    assert.match(String(res.headers["content-range"]), /^bytes 0-3\//u)

    const suffix = await makeRequest("/static.html", true, HTTPS_PORT, { range: "bytes=-4" })
    assert.strictEqual(suffix.statusCode, 206)
    assert.strictEqual(suffix.data.toString(), content.subarray(-4).toString())

    const invalid = await makeRequest("/static.html", true, HTTPS_PORT, {
      range: "bytes=999999-",
    })
    assert.strictEqual(invalid.statusCode, 416)

    const head = await makeRequest("/static.html", true, HTTPS_PORT, { range: "bytes=0-3" }, "HEAD")
    assert.strictEqual(head.statusCode, 200)
    assert.strictEqual(Number(head.headers["content-length"]), content.length)

    const ifRange = await makeRequest("/static.html", true, HTTPS_PORT, {
      "if-range": '"stale"',
      range: "bytes=0-3",
    })
    assert.strictEqual(ifRange.statusCode, 200)
    assert.strictEqual(ifRange.data, content.toString())
  })

  void it("redirects directory requests to a trailing slash and serves its index", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/sub")
    assert.strictEqual(res.statusCode, 301)
    assert.strictEqual(res.headers["location"], "/sub/")
    assert.strictEqual(res.headers["cache-control"], "no-store")

    const emptyQuery = await makeRequest("/sub?")
    assert.strictEqual(emptyQuery.statusCode, 301)
    assert.strictEqual(emptyQuery.headers["location"], "/sub/?")

    const index = await makeRequest("/sub/")
    assert.strictEqual(index.statusCode, 200)
    assert.strictEqual(
      index.data.toString(),
      fs.readFileSync("test/fixtures/sub/index.html", "utf8"),
    )
  })

  void it("keeps the query string when redirecting to a trailing slash", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/sub?a=1")
    assert.strictEqual(res.statusCode, 301)
    assert.strictEqual(res.headers["location"], "/sub/?a=1")
  })

  void it("redirects nested directories to a resolvable location", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/sub/deep")
    assert.strictEqual(res.statusCode, 301)
    assert.strictEqual(res.headers["location"], "/sub/deep/")

    const index = await makeRequest(res.headers["location"] ?? "/")
    assert.strictEqual(index.statusCode, 200)
  })

  void it("rejects symlinked paths escaping the served root", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    // A random directory outside the served root; not a predictable file in
    // the shared temp dir.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-outside-"))
    const outsideFile = path.join(outsideDir, "secret.txt")
    fs.writeFileSync(outsideFile, "TOPSECRET")
    fs.symlinkSync(outsideFile, "test/fixtures/symlink-secret.txt")
    try {
      const res = await makeRequest("/symlink-secret.txt")
      assert.strictEqual(res.statusCode, 403)
    } finally {
      fs.rmSync("test/fixtures/symlink-secret.txt")
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  void it("rejects protocol-relative and absolute request targets", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    for (const target of ["//evil.com/", "//evil.com", "http://evil.com/", "https://evil.com"]) {
      const res = await makeRequest(target)
      assert.strictEqual(res.statusCode, 400, `expected 400 for ${target}`)
    }
  })

  void it("does not enable CORS headers by default", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/static.html")
    assert.strictEqual(res.headers["access-control-allow-origin"], undefined)
  })

  void it("enables CORS headers when opted in", async () => {
    app = createServer({ cors: true })
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/static.html")
    assert.strictEqual(res.headers["access-control-allow-origin"], "*")
  })

  void it("binds to loopback by default", async () => {
    app = createServer()
    const server = await app.listen(0)
    const address = server.address()
    assert(address !== null && typeof address === "object")
    assert.ok(
      address.address === "127.0.0.1" || address.address === "::1",
      `expected loopback bind, got ${address.address}`,
    )
  })

  void it("doesn't crash on 404", async () => {
    app = createServer()
    await app.serve(undefined, HTTPS_PORT)

    const res = await makeRequest("/do-not-exist")
    assert.strictEqual(res.statusCode, 404)
  })

  void it("looks for a 404.html file", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    const res = await makeRequest("/do-not-exist.html")
    assert.strictEqual(res.statusCode, 404)
    assert.strictEqual(res.data.toString(), fs.readFileSync("test/fixtures/404.html", "utf8"))
  })

  void it("doesn't crash if the static path doesn't exist", async () => {
    app = createServer()
    await app.serve("does-not-exist", HTTPS_PORT)

    const res = await makeRequest("/")
    assert.strictEqual(res.statusCode, 404)
  })

  void it("redirects http to https with default host", async () => {
    app = createServer()
    await app.redirect(HTTP_PORT)

    const res = await makeRequest("/", false, HTTP_PORT)
    assert.strictEqual(res.statusCode, 301)
    assert.strictEqual(res.headers["location"], "https://localhost/")
  })

  void it("redirects http to https with custom ports", async () => {
    app = createServer()
    await app.redirect(HTTP_PORT, HTTPS_PORT)

    const res = await makeRequest("/", false, HTTP_PORT)
    assert.strictEqual(res.statusCode, 301)
    assert.strictEqual(res.headers["location"], `https://localhost:${HTTPS_PORT}/`)
  })

  void it("redirects http to https for an IPv6 host", async () => {
    app = createServer()
    await app.redirect(HTTP_PORT, HTTPS_PORT)

    const res = await makeRequest("/", false, HTTP_PORT, { host: "[::1]:8080" })
    assert.strictEqual(res.statusCode, 301)
    assert.strictEqual(res.headers["location"], `https://[::1]:${HTTPS_PORT}/`)
  })

  void it("preserves encoded directory paths and query strings on redirect", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-static-"))
    try {
      fs.mkdirSync(path.join(root, "two words"))
      fs.writeFileSync(path.join(root, "two words", "index.html"), "spaced")
      app = createServer()
      await app.serve(root, HTTPS_PORT)

      const res = await makeRequest("/two%20words?next=a%2Fb?tail=true")
      assert.strictEqual(res.statusCode, 301)
      assert.strictEqual(res.headers["location"], "/two%20words/?next=a%2Fb?tail=true")

      const followed = await makeRequest(res.headers["location"] ?? "/")
      assert.strictEqual(followed.statusCode, 200)
      assert.strictEqual(followed.data, "spaced")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  void it("does not serve a 404.html symlink outside the static root", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-outside-"))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-static-"))
    try {
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOPSECRET")
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(root, "404.html"))
      app = createServer()
      await app.serve(root, HTTPS_PORT)

      const res = await makeRequest("/missing")
      assert.strictEqual(res.statusCode, 404)
      assert.strictEqual(res.data, "Not found.")
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  void it("does not serve dotfiles below the static root", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-static-"))
    try {
      fs.writeFileSync(path.join(root, ".env"), "SECRET")
      fs.writeFileSync(path.join(root, "index.html"), "home")
      app = createServer()
      await app.serve(root, HTTPS_PORT)

      const hidden = await makeRequest("/.env")
      assert.strictEqual(hidden.statusCode, 404)
      assert.notStrictEqual(hidden.data, "SECRET")

      const index = await makeRequest("/")
      assert.strictEqual(index.statusCode, 200)
      assert.strictEqual(index.data, "home")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  void it("returns 404 for a directory named index.html", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-static-"))
    try {
      fs.mkdirSync(path.join(root, "sub", "index.html"), { recursive: true })
      app = createServer()
      await app.serve(root, HTTPS_PORT)

      const res = await makeRequest("/sub/")
      assert.strictEqual(res.statusCode, 404)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  void it("returns 416 for a range request on an empty file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-static-"))
    try {
      fs.writeFileSync(path.join(root, "empty.txt"), "")
      app = createServer()
      await app.serve(root, HTTPS_PORT)

      const res = await makeRequest("/empty.txt", true, HTTPS_PORT, { range: "bytes=-4" })
      assert.strictEqual(res.statusCode, 416)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  void it("rejects a second start while listening", async () => {
    app = createServer()
    await app.serve("test/fixtures", HTTPS_PORT)

    await assert.rejects(
      app.proxy("http://localhost:3000", HTTPS_PORT),
      /already starting or listening/u,
    )
  })

  void it("rejects concurrent starts", async () => {
    app = createServer()
    const first = app.serve("test/fixtures", HTTPS_PORT)
    const second = app.serve("test/fixtures", HTTPS_PORT)
    await assert.rejects(second, /already starting or listening/u)
    await first
  })

  void it("rejects a second redirect start", async () => {
    app = createServer()
    await app.redirect(HTTP_PORT, HTTPS_PORT)

    await assert.rejects(app.redirect(HTTP_PORT, HTTPS_PORT), /already starting or listening/u)
  })

  void it("doesn't install an uncaughtException handler when imported", async () => {
    const listenersBefore = process.listenerCount("uncaughtException")
    await import(`../src/index.ts?t=${Date.now()}`)
    assert.strictEqual(process.listenerCount("uncaughtException"), listenersBefore)
  })
})
