import assert from "node:assert"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"
import tls from "node:tls"

import { generate, getCerts, remove } from "../src/certs.ts"
import { getEnv } from "../src/env.ts"

void describe("certs", { timeout: 300000 }, () => {
  afterEach(() => {
    remove("test/custom-folder")
    remove("test/custom folder")
    delete process.env["CERT_PATH"]
    delete process.env["HOST"]
  })

  void it("can be uninstalled", () => {
    remove()
  })

  void it("uninstall is idempotent (doesn't fail if called twice)", () => {
    remove()
  })

  void it("can be installed", async () => {
    await generate()
  })

  void it("handles concurrent generation for the same destination", async () => {
    const customCertPath = "test/custom-folder"
    await Promise.all([
      generate({ appDataPath: customCertPath }),
      generate({ appDataPath: customCertPath }),
    ])
    remove(customCertPath)
  })

  void it("provides the certificate", async () => {
    const env = getEnv()
    const appCerts = await getCerts({
      domain: env.HOST,
      certPath: env.CERT_PATH,
      reinstall: env.REINSTALL,
    })
    const realCerts = await getCerts({
      domain: env.HOST,
      certPath: env.CERT_PATH,
      reinstall: env.REINSTALL,
    })
    assert.deepStrictEqual(appCerts, realCerts)
  })

  void it("works with environment domain", async () => {
    const appCerts = await getCerts({ domain: "192.168.0.1" })
    const secureContext = tls.createSecureContext({
      cert: appCerts.cert,
    })
    const secureSocket = new tls.TLSSocket(new net.Socket(), {
      secureContext,
    })
    const cert = secureSocket.getCertificate()
    assert(cert !== null && "subjectaltname" in cert)
    const certDomain = cert.subjectaltname?.split(":")[1]

    assert.strictEqual(certDomain, "192.168.0.1")
  })

  void it("uses supplied certificates without installing mkcert", async () => {
    const customCertPath = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-certs-"))
    try {
      fs.writeFileSync(path.join(customCertPath, "localhost.key"), "KEY")
      fs.writeFileSync(path.join(customCertPath, "localhost.crt"), "CERT")
      const certs = await getCerts({ certPath: customCertPath })
      assert.strictEqual(certs.key.toString(), "KEY")
      assert.strictEqual(certs.cert.toString(), "CERT")
      assert.deepStrictEqual(fs.readdirSync(customCertPath).sort(), [
        "localhost.crt",
        "localhost.key",
      ])
    } finally {
      fs.rmSync(customCertPath, { recursive: true, force: true })
    }
  })

  void it("rejects a download that does not match the pinned checksum", async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-mkcert-"))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      return new Response(new Uint8Array(1024 * 1024))
    })

    await assert.rejects(generate({ appDataPath: directory }), /failed integrity verification/u)
    assert.strictEqual(fetch.mock.callCount(), 1)
    assert.deepStrictEqual(fs.readdirSync(directory), [])
  })

  void it("crashes if certs do not exist in custom folder", async () => {
    const customCertPath = "test/custom-folder"
    await generate({ appDataPath: customCertPath })
    fs.unlinkSync("test/custom-folder/localhost.crt")
    fs.unlinkSync("test/custom-folder/localhost.key")

    await assert.rejects(getCerts({ certPath: customCertPath }), /Certificates are missing/u)
    remove(customCertPath)
  })
})
