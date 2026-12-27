import assert from "node:assert"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"

import { generate, getCerts } from "../src/certs.ts"
import mkcertRelease from "../src/mkcert-release.ts"
import { TEST_CERT_PATH } from "./helpers.ts"

function runRemove(appDataRoot: string): ReturnType<typeof spawnSync> {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", 'import { remove } from "./src/certs.ts"; remove()'],
    {
      cwd: process.cwd(),
      env: { ...process.env, APPDATA: appDataRoot },
      encoding: "utf8",
    },
  )
}

void describe("certs", { timeout: 300000 }, () => {
  void it("reads supplied certificates from a custom path", async () => {
    const certs = await getCerts({ certPath: TEST_CERT_PATH })
    assert.deepStrictEqual(certs.key, fs.readFileSync(path.join(TEST_CERT_PATH, "localhost.key")))
    assert.deepStrictEqual(certs.cert, fs.readFileSync(path.join(TEST_CERT_PATH, "localhost.crt")))
    assert.deepStrictEqual(fs.readdirSync(TEST_CERT_PATH).sort(), [
      "localhost.crt",
      "localhost.key",
    ])
  })

  void it("rejects missing certificates in a custom path without creating files", async () => {
    const customCertPath = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-certs-"))
    try {
      await assert.rejects(getCerts({ certPath: customCertPath }), /Certificates are missing/u)
      assert.deepStrictEqual(fs.readdirSync(customCertPath), [])
    } finally {
      fs.rmSync(customCertPath, { recursive: true, force: true })
    }
  })

  void it("does not reinstall certificates in a custom path", async () => {
    const customCertPath = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-certs-"))
    try {
      fs.writeFileSync(path.join(customCertPath, "localhost.key"), "KEY")
      fs.writeFileSync(path.join(customCertPath, "localhost.crt"), "CERT")
      await assert.rejects(
        getCerts({ certPath: customCertPath, reinstall: true }),
        /Cannot reinstall/u,
      )
      assert.strictEqual(fs.readFileSync(path.join(customCertPath, "localhost.key"), "utf8"), "KEY")
      assert.strictEqual(
        fs.readFileSync(path.join(customCertPath, "localhost.crt"), "utf8"),
        "CERT",
      )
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

  void it("removes only package-owned files from the managed cache", () => {
    const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-appdata-"))
    const cache = path.join(appDataRoot, "https-localhost")
    try {
      fs.mkdirSync(cache)
      fs.writeFileSync(path.join(cache, "localhost.crt"), "CERT")
      fs.writeFileSync(path.join(cache, "localhost.key"), "KEY")
      fs.writeFileSync(path.join(cache, "mkcert-v1.4.4-darwin-arm64"), "BIN")
      fs.writeFileSync(path.join(cache, "unrelated.txt"), "KEEP")
      fs.writeFileSync(path.join(cache, "unrelated.crt"), "KEEP")
      fs.writeFileSync(path.join(cache, "unrelated.key"), "KEEP")
      fs.writeFileSync(path.join(cache, "mkcert-v1.4.4-not-a-binary"), "KEEP")

      const result = runRemove(appDataRoot)
      assert.strictEqual(result.status, 0, String(result.stderr))
      assert.deepStrictEqual(fs.readdirSync(cache).sort(), [
        "mkcert-v1.4.4-not-a-binary",
        "unrelated.crt",
        "unrelated.key",
        "unrelated.txt",
      ])
    } finally {
      fs.rmSync(appDataRoot, { recursive: true, force: true })
    }
  })

  void it("removes generated files recorded in the ownership manifest", () => {
    const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-appdata-"))
    const cache = path.join(appDataRoot, "https-localhost")
    try {
      fs.mkdirSync(cache)
      fs.writeFileSync(path.join(cache, "custom.local.crt"), "CERT")
      fs.writeFileSync(path.join(cache, "custom.local.key"), "KEY")
      fs.writeFileSync(
        path.join(cache, ".https-localhost-owned"),
        "custom.local.crt\ncustom.local.key\n",
      )

      const result = runRemove(appDataRoot)
      assert.strictEqual(result.status, 0, String(result.stderr))
      assert.strictEqual(fs.existsSync(cache), false)
    } finally {
      fs.rmSync(appDataRoot, { recursive: true, force: true })
    }
  })

  void it("rejects obsolete remove path arguments without touching the cache", () => {
    const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-appdata-"))
    const cache = path.join(appDataRoot, "https-localhost")
    try {
      fs.mkdirSync(cache)
      fs.writeFileSync(path.join(cache, "localhost.crt"), "CERT")
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          'import { remove } from "./src/certs.ts"; remove("/tmp/custom")',
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, APPDATA: appDataRoot },
          encoding: "utf8",
        },
      )
      assert.notStrictEqual(result.status, 0)
      assert.strictEqual(fs.readFileSync(path.join(cache, "localhost.crt"), "utf8"), "CERT")
    } finally {
      fs.rmSync(appDataRoot, { recursive: true, force: true })
    }
  })

  void it("refuses a symlinked generation directory without modifying its target", async () => {
    const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-appdata-"))
    const target = path.join(appDataRoot, "target")
    const cache = path.join(appDataRoot, "https-localhost")
    try {
      fs.mkdirSync(target)
      const arch = process.arch === "x64" ? "amd64" : process.arch
      const platform = process.platform === "win32" ? "windows" : process.platform
      const binaryName = `mkcert-${mkcertRelease.version}-${platform}-${arch}${process.platform === "win32" ? ".exe" : ""}`
      fs.writeFileSync(path.join(target, binaryName), "KEEP")
      fs.symlinkSync(target, cache, "dir")

      await assert.rejects(generate({ appDataPath: cache }), /not a regular directory/u)
      assert.strictEqual(fs.readFileSync(path.join(target, binaryName), "utf8"), "KEEP")
    } finally {
      fs.rmSync(appDataRoot, { recursive: true, force: true })
    }
  })

  void it("refuses to remove a symlinked managed cache", () => {
    const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-appdata-"))
    const target = path.join(appDataRoot, "target")
    const cache = path.join(appDataRoot, "https-localhost")
    try {
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(target, "localhost.crt"), "CERT")
      fs.symlinkSync(target, cache, "dir")

      const result = runRemove(appDataRoot)
      assert.notStrictEqual(result.status, 0)
      assert.strictEqual(fs.readFileSync(path.join(target, "localhost.crt"), "utf8"), "CERT")
    } finally {
      fs.rmSync(appDataRoot, { recursive: true, force: true })
    }
  })

  void it("remove is idempotent", () => {
    const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-appdata-"))
    try {
      const first = runRemove(appDataRoot)
      const second = runRemove(appDataRoot)
      assert.strictEqual(first.status, 0, String(first.stderr))
      assert.strictEqual(second.status, 0, String(second.stderr))
    } finally {
      fs.rmSync(appDataRoot, { recursive: true, force: true })
    }
  })
})
