import http from "node:http"
import type { IncomingMessage, Server } from "node:http"
import https from "node:https"
import type { Duplex } from "node:stream"

import { getCerts } from "./certs.ts"
import { createProxyHandler, createProxyUpgradeHandler } from "./proxy.ts"
import { createRouter } from "./router.ts"
import { createStaticHandler } from "./static.ts"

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
}: {
  domain?: string
  certPath?: string
  reinstall?: boolean
} = {}): HttpsLocalhostApp {
  const router = createRouter()
  const upgradedSockets = new Set<Duplex>()
  let listenChain: Promise<unknown> = Promise.resolve()
  let redirectChain: Promise<unknown> = Promise.resolve()

  function enqueue<T>(chain: Promise<unknown>, task: () => Promise<T>): Promise<T> {
    const result = chain.then(task, task)
    return result
  }

  function trackChain<T>(chain: Promise<unknown>, result: Promise<T>): Promise<unknown> {
    return result.then(
      () => undefined,
      () => undefined,
    )
  }

  async function closeServer(server: Server): Promise<void> {
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      for (const socket of upgradedSockets) socket.destroy()
      upgradedSockets.clear()
      server.closeAllConnections()
      server.closeIdleConnections()
    })
  }

  // Listening errors (e.g. EADDRINUSE) must reject the caller's promise:
  // without an error listener Node emits them uncaught and the promise
  // never settles.
  function listenWithEvents(
    server: Server,
    port: number,
    onUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): Promise<Server> {
    server.on("error", error => {
      server.emit("listenError", error)
    })
    if (onUpgrade !== undefined) {
      server.on("upgrade", (req, socket, head) => {
        upgradedSockets.add(socket)
        socket.once("close", () => upgradedSockets.delete(socket))
        onUpgrade(req, socket, head)
      })
    }
    return new Promise<Server>((resolve, reject) => {
      server.once("listenError", reject)
      server.listen(port, () => {
        server.removeListener("listenError", reject)
        resolve(server)
      })
    })
  }

  function serverPort(server: Server | undefined): number | undefined {
    if (server?.listening !== true) return undefined
    const address = server.address()
    return address !== null && typeof address === "object" ? address.port : undefined
  }

  const app: HttpsLocalhostApp = {
    listen(port = 443) {
      const result = enqueue(listenChain, async () => {
        const previous = app.server
        const samePort = port !== 0 && serverPort(previous) === port
        if (previous !== undefined && samePort) await closeServer(previous)
        const certs = await getCerts({ domain, certPath, reinstall })
        const server = https.createServer(certs, router.handleRequest)
        let next: Server
        try {
          next = await listenWithEvents(server, port, router.proxyUpgradeHandler)
        } catch (error) {
          if (samePort) app.server = undefined
          throw error
        }
        if (previous !== undefined && previous !== next && previous.listening) {
          await closeServer(previous)
        }
        app.server = next
        console.info(`Server running on port ${port}.`)
        return next
      })
      listenChain = trackChain(listenChain, result)
      return result
    },
    async proxy(target, port = 443) {
      router.setStaticHandler(undefined)
      router.setProxyHandler(createProxyHandler(target))
      router.setProxyUpgradeHandler(createProxyUpgradeHandler(target))
      console.info(`Proxying to ${target}`)
      await app.listen(port)
      return app
    },
    redirect(httpPort = 80, httpsPort = 443) {
      const result = enqueue(redirectChain, async () => {
        const previous = app.http
        const samePort = httpPort !== 0 && serverPort(previous) === httpPort
        if (previous !== undefined && samePort) await closeServer(previous)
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
        let next: Server
        try {
          next = await listenWithEvents(server, httpPort)
        } catch (error) {
          if (samePort) app.http = undefined
          throw error
        }
        if (previous !== undefined && previous !== next && previous.listening) {
          await closeServer(previous)
        }
        app.http = next
        console.info("http to https redirection active.")
        return app
      })
      redirectChain = trackChain(redirectChain, result)
      return result
    },
    async serve(staticPath = process.cwd(), port = 443) {
      router.setProxyHandler(undefined)
      router.setProxyUpgradeHandler(undefined)
      router.setStaticHandler(createStaticHandler(staticPath))
      console.info(`Serving static path: ${staticPath}`)
      await app.listen(port)
      return app
    },
  }

  return app
}

export { createServer as default }
