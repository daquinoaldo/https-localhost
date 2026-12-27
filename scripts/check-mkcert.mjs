import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import release from "../src/mkcert-release.ts"

const [directory] = process.argv.slice(2)
const base = `${release.repository}/releases/download/${release.version}/`
for (const { name, sha256 } of Object.values(release.assets)) {
  const bytes =
    directory === undefined
      ? await fetch(new URL(name, base), { signal: AbortSignal.timeout(60_000) }).then(response => {
          if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
          return response.bytes()
        })
      : await readFile(path.join(directory, name))
  const actual = createHash("sha256").update(bytes).digest("hex")
  console.log(`${actual}  ${name}`)
  if (actual !== sha256) {
    console.error(`Checksum differs from the manifest: ${name}`)
    process.exitCode = 1
  }
}
