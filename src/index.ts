import http from "node:http"
import type { IncomingMessage, RequestListener, Server } from "node:http"
import https from "node:https"
import type { Duplex } from "node:stream"

import { getCerts } from "./certs.ts"
import { applyCors } from "./cors.ts"
import { createProxyHandler, createProxyUpgradeHandler, parseProxyTarget } from "./proxy.ts"
import { createStaticHandler } from "./static.ts"

type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void

function listenServer(
  server: Server,
  port: number,
  bindAddress: string,
  onUpgrade?: UpgradeHandler,
): Promise<Server> {
  if (onUpgrade !== undefined) server.on("upgrade", onUpgrade)
  return new Promise<Server>((resolve, reject) => {
    let settled = false
    server.on("error", error => {
      if (!settled) {
        settled = true
        reject(error)
      }
    })
    server.once("listening", () => {
      settled = true
      resolve(server)
    })
    server.listen(port, bindAddress)
  })
}

export type HttpsLocalhostApp = {
  server?: Server
  http?: Server
  listen: (port?: number) => Promise<Server>
  proxy: (target: string, port?: number) => Promise<HttpsLocalhostApp>
  redirect: (httpPort?: number, httpsPort?: number) => Promise<HttpsLocalhostApp>
  serve: (staticPath?: string, port?: number) => Promise<HttpsLocalhostApp>
}

export function createServer({
  domain = "localhost",
  certPath,
  reinstall,
  bind = "localhost",
  cors = false,
}: {
  domain?: string
  certPath?: string
  reinstall?: boolean
  bind?: string
  cors?: boolean
} = {}): HttpsLocalhostApp {
  let httpsStarting = false
  let httpStarting = false

  function withCors(handler: RequestListener): RequestListener {
    return (req, res) => {
      if (applyCors(req, res, cors)) return
      handler(req, res)
    }
  }

  const notFound: RequestListener = (_req, res) => {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
    res.end("Not found.")
  }

  const app: HttpsLocalhostApp = {
    async listen(port = 443) {
      return startHttps(notFound, undefined, port)
    },
    async proxy(target, port = 443) {
      const targetOrigin = parseProxyTarget(target).origin
      const handler = createProxyHandler(target)
      const upgradeHandler = createProxyUpgradeHandler(target)
      console.info(`Proxying to ${targetOrigin}`)
      await startHttps(handler, upgradeHandler, port)
      return app
    },
    async redirect(httpPort = 80, httpsPort = 443) {
      if (httpStarting || app.http?.listening === true) {
        throw new Error("Redirect server is already starting or listening.")
      }
      httpStarting = true
      try {
        const server = http.createServer((req, res) => {
          const reqHost = req.headers.host ?? domain
          // Strip the http port from the Host without touching an unrelated
          // occurrence (e.g. inside an IPv6 literal) and handle hosts without
          // a port.
          const colonIndex = reqHost.lastIndexOf(":")
          const hasPort = colonIndex > reqHost.lastIndexOf("]")
          const bareHost = hasPort ? reqHost.slice(0, colonIndex) : reqHost
          res.writeHead(301, {
            Location: `https://${bareHost}${httpsPort !== 443 ? `:${httpsPort}` : ""}${req.url ?? ""}`,
          })
          res.end()
        })
        app.http = await listenServer(server, httpPort, bind)
        console.info("http to https redirection active.")
        return app
      } finally {
        httpStarting = false
      }
    },
    async serve(staticPath = process.cwd(), port = 443) {
      const handler = createStaticHandler(staticPath)
      console.info(`Serving static path: ${staticPath}`)
      await startHttps(handler, undefined, port)
      return app
    },
  }

  async function startHttps(
    handler: RequestListener,
    onUpgrade: UpgradeHandler | undefined,
    port: number,
  ): Promise<Server> {
    if (httpsStarting || app.server?.listening === true) {
      throw new Error("HTTPS server is already starting or listening.")
    }
    httpsStarting = true
    try {
      const certs = await getCerts({ domain, certPath, reinstall })
      const server = https.createServer(certs, withCors(handler))
      app.server = await listenServer(server, port, bind, onUpgrade)
      console.info(`Server running on port ${port}.`)
      return app.server
    } finally {
      httpsStarting = false
    }
  }

  return app
}

export { createServer as default }
