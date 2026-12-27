import assert from "node:assert"
import { afterEach, describe, it } from "node:test"

import { envSchema, getEnv } from "../src/env.ts"
import { currentEnv } from "./helpers.ts"

void describe("env", () => {
  const originalEnv = currentEnv()

  afterEach(() => {
    process.env = structuredClone(originalEnv)
  })

  void it("applies defaults when environment is empty", () => {
    delete process.env["PORT"]
    delete process.env["HOST"]
    delete process.env["CERT_PATH"]
    delete process.env["REINSTALL"]

    const env = getEnv()
    assert.strictEqual(env.PORT, 443)
    assert.strictEqual(env.HOST, "localhost")
    assert.strictEqual(env.BIND, "localhost")
    assert.strictEqual(env.CORS, false)
    assert.strictEqual(env.CERT_PATH, undefined)
    assert.strictEqual(env.REINSTALL, false)
  })

  void it("reads values from process.env", () => {
    process.env["PORT"] = "8443"
    process.env["HOST"] = "test.local"
    process.env["BIND"] = "0.0.0.0"
    process.env["CORS"] = "true"
    process.env["CERT_PATH"] = "/custom/path"
    process.env["REINSTALL"] = "true"

    const env = getEnv()
    assert.strictEqual(env.PORT, 8443)
    assert.strictEqual(env.HOST, "test.local")
    assert.strictEqual(env.BIND, "0.0.0.0")
    assert.strictEqual(env.CORS, true)
    assert.strictEqual(env.CERT_PATH, "/custom/path")
    assert.strictEqual(env.REINSTALL, true)
  })

  void it("allows explicit overrides to take precedence", () => {
    process.env["PORT"] = "8443"
    const env = getEnv({ PORT: 9443 })
    assert.strictEqual(env.PORT, 9443)
  })

  void it("rejects invalid ports", () => {
    assert.throws(() => envSchema.parse({ PORT: "invalid" }))
    assert.throws(() => envSchema.parse({ PORT: 0 }))
    assert.throws(() => envSchema.parse({ PORT: 70000 }))
    assert.throws(() => envSchema.parse({ PORT: 443.5 }))
  })

  void it("rejects invalid proxy targets", () => {
    assert.throws(() => envSchema.parse({ PROXY_TARGET: "not-a-url" }))
    assert.throws(() => envSchema.parse({ PROXY_TARGET: "ftp://localhost:3000" }))
    assert.throws(() => envSchema.parse({ PROXY_TARGET: "http://localhost:3000/?" }))
    assert.throws(() => envSchema.parse({ PROXY_TARGET: "http://localhost:3000/#" }))
    assert.throws(() => envSchema.parse({ PROXY_TARGET: "http://localhost:3000/a/.." }))
  })

  void it("accepts http and https proxy targets", () => {
    assert.strictEqual(
      envSchema.parse({ PROXY_TARGET: "http://localhost:3000" }).PROXY_TARGET,
      "http://localhost:3000",
    )
    assert.strictEqual(
      envSchema.parse({ PROXY_TARGET: "https://example.com" }).PROXY_TARGET,
      "https://example.com",
    )
    assert.strictEqual(
      envSchema.parse({ PROXY_TARGET: "HTTP://localhost:3000" }).PROXY_TARGET,
      "HTTP://localhost:3000",
    )
  })
})
