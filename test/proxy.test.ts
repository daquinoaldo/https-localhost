import assert from "node:assert"
import http from "node:http"
import https from "node:https"
import { afterEach, describe, it } from "node:test"

import type { HttpsLocalhostApp } from "../src/index.ts"
import { closeServer, createServer, getRootCA, HTTPS_PORT, makeRequest } from "./helpers.ts"

void describe("proxy", { timeout: 300000 }, () => {
  let app: HttpsLocalhostApp = createServer()
  let upstream: http.Server | undefined

  afterEach(async () => {
    await closeServer(app.server)
    await closeServer(upstream)
    app = createServer()
    upstream = undefined
  })

  function startUpstream(): Promise<void> {
    return new Promise(resolve => {
      upstream = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain", "x-upstream": "yes" })
        res.end(`UPSTREAM:${req.url ?? "/"}:${req.method ?? "GET"}`)
      })
      upstream.listen(0, () => resolve())
    })
  }

  function upstreamPort(): number {
    const address = upstream?.address()
    assert(address !== null && typeof address === "object")
    return address.port
  }

  async function startProxiedServer(target: string): Promise<void> {
    await app.proxy(target, HTTPS_PORT)
    assert.strictEqual(app.server?.listening, true)
  }

  void it("forwards requests to the target and returns the response", async () => {
    await startUpstream()
    const target = `http://localhost:${upstreamPort()}`

    app = createServer()
    await startProxiedServer(target)

    const res = await makeRequest("/hello?x=1", true, HTTPS_PORT)
    assert.strictEqual(res.statusCode, 200)
    assert.strictEqual(res.data, `UPSTREAM:/hello?x=1:GET`)
    assert.strictEqual(res.headers["x-upstream"], "yes")
  })

  void it("returns 502 when the upstream is unreachable", async () => {
    app = createServer()
    await startProxiedServer("http://localhost:1")

    const res = await makeRequest("/any", true, HTTPS_PORT)
    assert.strictEqual(res.statusCode, 502)
  })

  void it("forwards request bodies with the correct method", async () => {
    await startUpstream()
    const target = `http://localhost:${upstreamPort()}`

    app = createServer()
    await startProxiedServer(target)

    const rootCA = getRootCA()
    assert.ok(rootCA !== undefined)
    const body = await new Promise<string>((resolve, reject) => {
      const req = https.request(
        `https://localhost:${HTTPS_PORT}/submit`,
        {
          method: "POST",
          ca: [rootCA],
          agent: false,
          headers: { "content-type": "text/plain" },
        },
        res => {
          let data = ""
          res.on("data", (chunk: Buffer) => {
            data += String(chunk)
          })
          res.on("end", () => resolve(data))
        },
      )
      req.on("error", reject)
      req.end("hello upstream")
    })

    assert.strictEqual(body, "UPSTREAM:/submit:POST")
  })

  void it("proxies to an IPv6 literal upstream", async t => {
    upstream = http.createServer((_req, res) => {
      res.end("ipv6-ok")
    })
    const listening = await new Promise<boolean>(resolve => {
      upstream?.once("error", () => resolve(false))
      upstream?.listen(0, "::1", () => resolve(true))
    })
    if (!listening) {
      t.skip("IPv6 loopback is not available")
      return
    }

    app = createServer()
    await app.proxy(`http://[::1]:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)
    const res = await makeRequest("/", true, HTTPS_PORT)
    assert.strictEqual(res.statusCode, 200)
    assert.strictEqual(res.data, "ipv6-ok")
  })

  void it("cancels the upstream response when the client disconnects", async () => {
    let resolveClosed: (() => void) | undefined
    const upstreamClosed = new Promise<void>(resolve => {
      resolveClosed = resolve
    })
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" })
      res.write("partial")
      const interval = setInterval(() => res.write("more"), 50)
      res.on("close", () => {
        clearInterval(interval)
        resolveClosed?.()
      })
    })
    await new Promise<void>(resolve => {
      upstream?.listen(0, () => resolve())
    })

    app = createServer()
    await app.proxy(`http://localhost:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)

    const rootCA = getRootCA()
    assert.ok(rootCA !== undefined)
    await new Promise<void>((resolve, reject) => {
      const req = https.request(
        `https://localhost:${HTTPS_PORT}/stream`,
        { agent: false, ca: [rootCA] },
        res => {
          res.once("data", () => {
            req.destroy()
            resolve()
          })
        },
      )
      req.on("error", reject)
      req.end()
    })
    const closed = await Promise.race([
      upstreamClosed.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000)),
    ])
    assert.strictEqual(closed, true, "upstream response must be cancelled on client disconnect")
  })

  void it("throws for unsupported proxy protocols", async () => {
    await assert.rejects(() => app.proxy("ftp://localhost:3000", HTTPS_PORT))
  })

  void it("rejects proxy targets with paths, queries, or credentials", async () => {
    for (const target of [
      "http://localhost:3000/api",
      "http://localhost:3000/?x=1",
      "http://localhost:3000/?",
      "http://localhost:3000/#",
      "http://localhost:3000/a/..",
      "http://user:pass@localhost:3000",
    ]) {
      app = createServer()
      await assert.rejects(
        () => app.proxy(target, HTTPS_PORT),
        /origin without path, query, or credentials/u,
      )
    }
  })

  void it("accepts a proxy origin with a trailing slash", async () => {
    await startUpstream()
    app = createServer()
    await startProxiedServer(`http://localhost:${upstreamPort()}/`)

    const res = await makeRequest("/hello", true, HTTPS_PORT)
    assert.strictEqual(res.statusCode, 200)
    assert.strictEqual(res.data, "UPSTREAM:/hello:GET")
  })

  void it("drops Connection-listed hop-by-hop headers", async () => {
    let seen: Record<string, string | string[] | undefined> = {}
    upstream = http.createServer((req, res) => {
      seen = req.headers
      res.writeHead(200, { "x-resp-listed": "nope" })
      res.end("ok")
    })
    await new Promise<void>(resolve => {
      upstream?.listen(0, () => resolve())
    })

    app = createServer()
    await app.proxy(`http://localhost:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)

    const rootCA = getRootCA()
    assert.ok(rootCA !== undefined)
    const res = await new Promise<{ headers: Record<string, string | string[] | undefined> }>(
      (resolve, reject) => {
        const req = https.request(
          `https://localhost:${HTTPS_PORT}/`,
          {
            agent: false,
            ca: [rootCA],
            headers: { connection: "x-secret, keep-alive", "x-secret": "leak" },
          },
          upstreamRes => {
            const headers = upstreamRes.headers
            upstreamRes.resume()
            upstreamRes.on("end", () => resolve({ headers }))
          },
        )
        req.on("error", reject)
        req.end()
      },
    )

    assert.strictEqual(seen["x-secret"], undefined, "x-secret must not reach the upstream")
    assert.strictEqual(res.headers["x-resp-listed"], "nope")
  })

  function requestUpgradeResponse(): Promise<{
    complete: boolean
    data: string
    error?: string
    statusCode?: number
  }> {
    const rootCA = getRootCA()
    assert.ok(rootCA !== undefined)
    return new Promise(resolve => {
      let settled = false
      const finish = (result: {
        complete: boolean
        data: string
        error?: string
        statusCode?: number
      }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        req.destroy()
        resolve(result)
      }
      const timer = setTimeout(() => {
        finish({ complete: false, data: "", error: "hang" })
      }, 5000)
      const req = https.request(`https://localhost:${HTTPS_PORT}/ws`, {
        agent: false,
        ca: [rootCA],
        headers: { connection: "Upgrade", upgrade: "websocket" },
      })
      req.end()
      req.on("upgrade", () => {
        finish({ complete: false, data: "", error: "upgraded" })
      })
      req.on("response", res => {
        let data = ""
        res.on("data", chunk => {
          data += String(chunk)
        })
        res.on("end", () => {
          finish({ complete: res.complete, data, statusCode: res.statusCode })
        })
        res.on("error", err => {
          finish({
            complete: res.complete,
            data,
            error: (err as NodeJS.ErrnoException).code,
            statusCode: res.statusCode,
          })
        })
      })
      req.on("error", err => {
        finish({ complete: false, data: "", error: (err as NodeJS.ErrnoException).code })
      })
    })
  }

  void it("relays a fixed-length non-101 response to a WebSocket upgrade with its body", async () => {
    upstream = http.createServer((_req, res) => {
      res.writeHead(403, { "content-length": "6" })
      res.end("denied")
    })
    await new Promise<void>(resolve => {
      upstream?.listen(0, () => resolve())
    })

    app = createServer()
    await app.proxy(`http://localhost:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)

    const result = await requestUpgradeResponse()
    assert.deepStrictEqual(result, { complete: true, data: "denied", statusCode: 403 })
  })

  void it("relays a chunked non-101 response to a WebSocket upgrade with its body", async () => {
    upstream = http.createServer((_req, res) => {
      res.writeHead(403)
      res.end("no upgrades here")
    })
    await new Promise<void>(resolve => {
      upstream?.listen(0, () => resolve())
    })

    app = createServer()
    await app.proxy(`http://localhost:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)

    const result = await requestUpgradeResponse()
    assert.deepStrictEqual(result, {
      complete: true,
      data: "no upgrades here",
      statusCode: 403,
    })
  })

  void it("forwards chunked request bodies for methods without default chunking", async () => {
    upstream = http.createServer((req, res) => {
      let received = ""
      req.on("data", (chunk: Buffer) => {
        received += chunk.toString()
      })
      req.on("end", () => {
        res.end(`received:${received}`)
      })
    })
    await new Promise<void>(resolve => {
      upstream?.listen(0, () => resolve())
    })

    app = createServer()
    await app.proxy(`http://localhost:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)

    const rootCA = getRootCA()
    assert.ok(rootCA !== undefined)
    for (const method of ["GET", "DELETE"]) {
      const data = await new Promise<string>((resolve, reject) => {
        const req = https.request(
          `https://localhost:${HTTPS_PORT}/`,
          {
            agent: false,
            ca: [rootCA],
            headers: { "transfer-encoding": "chunked" },
            method,
          },
          res => {
            let body = ""
            res.on("data", chunk => {
              body += String(chunk)
            })
            res.on("end", () => resolve(body))
          },
        )
        req.on("error", reject)
        req.write("hello")
        req.end()
      })
      assert.strictEqual(data, "received:hello", `${method} body must reach the upstream`)
    }
  })

  void it("proxies WebSocket upgrades with the upgrade headers intact", async () => {
    let sawUpgradeHeader = false
    upstream = http.createServer()
    upstream.on("upgrade", (req, socket) => {
      sawUpgradeHeader = req.headers.upgrade === "websocket"
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      )
      socket.on("data", () => socket.end("hello-from-upstream"))
      socket.on("close", () => socket.destroy())
    })
    await new Promise<void>(resolve => {
      upstream?.listen(0, () => resolve())
    })

    app = createServer()
    await app.proxy(`http://localhost:${(upstream.address() as { port: number }).port}`, HTTPS_PORT)

    const rootCA = getRootCA()
    assert.ok(rootCA !== undefined)
    const result = await new Promise<{ data: string; got101: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("upgrade timed out")), 5000)
      const req = https.request(`https://localhost:${HTTPS_PORT}/ws`, {
        agent: false,
        ca: [rootCA],
        headers: { connection: "Upgrade", upgrade: "websocket" },
      })
      req.end()
      req.on("upgrade", (res, socket, head) => {
        let data = head.toString()
        socket.on("data", (chunk: Buffer) => {
          data += chunk.toString()
          socket.destroy()
        })
        socket.on("close", () => {
          clearTimeout(timer)
          resolve({ data, got101: res.statusCode === 101 })
        })
        socket.on("error", err => {
          clearTimeout(timer)
          reject(err)
        })
        // Ask the "server" to send something back: write a frame.
        socket.write("ping")
      })
      req.on("error", err => {
        clearTimeout(timer)
        reject(err)
      })
    })

    assert.ok(result.got101, "expected 101 Switching Protocols")
    assert.ok(sawUpgradeHeader, "upstream must receive the Upgrade header")
    assert.notStrictEqual(result.data, "", "some data must flow after the upgrade")
  })
})
