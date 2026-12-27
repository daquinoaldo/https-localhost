import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "https-localhost-pack-"))
try {
  execFileSync("pnpm", ["pack", "--pack-destination", temp], { stdio: "pipe" })
  const tarball = fs.readdirSync(temp).find(file => file.endsWith(".tgz"))
  assert.ok(tarball !== undefined, "pnpm pack did not produce a tarball")
  execFileSync("tar", ["-xzf", path.join(temp, tarball), "-C", temp])
  const root = path.join(temp, "package")
  fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(root, "node_modules"), "dir")

  const esm = await import(pathToFileURL(path.join(root, "dist/esm/index.js")).href)
  const esmCerts = await import(pathToFileURL(path.join(root, "dist/esm/certs.js")).href)
  assert.equal(typeof esm.createServer, "function")
  assert.equal(typeof esmCerts.getCerts, "function")

  const require = createRequire(import.meta.url)
  const cjs = require(path.join(root, "dist/cjs/index.js"))
  const cjsCerts = require(path.join(root, "dist/cjs/certs.js"))
  assert.equal(typeof cjs.createServer, "function")
  assert.equal(typeof cjsCerts.getCerts, "function")

  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  assert.equal(pkg.pkg, undefined)
  assert.ok(fs.existsSync(path.join(root, "dist/esm/package.json")))
  assert.ok(fs.existsSync(path.join(root, "dist/cjs/package.json")))
  console.log("Pack smoke test passed")
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
