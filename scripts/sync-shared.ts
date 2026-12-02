// Copies the code every SDK shares from packages/shared/src into each SDK's src/: the wire protocol and the pure
// helpers (PII scrubbing, prop validation, rage detection, consent and remote config, phone replay's rrweb shapes). Each copy starts with a "generated" line, so an edit to a
// copy is caught here and in CI. Copies, not imports, because React Native's Metro reads src/ directly and each
// package's type declarations must stand alone on npm.
//
//   bun run sync           write the copies
//   bun run sync --check   fail when a copy differs from packages/shared (CI runs this)

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SHARED = ['protocol.ts', 'scrub.ts', 'props.ts', 'rage.ts', 'consent.ts', 'phone-replay.ts']
export const TARGETS = ['packages/browser/src', 'packages/react-native/src']

const root = join(import.meta.dir, '..')
export const header = (f: string): string =>
  `// GENERATED from packages/shared/src/${f} by \`bun run sync\`. Edit that file, not this copy.\n`

export function expected(f: string): string {
  return header(f) + readFileSync(join(root, 'packages/shared/src', f), 'utf8')
}

if (import.meta.main) {
  const check = process.argv.includes('--check')
  const stale: string[] = []
  for (const dir of TARGETS) {
    for (const f of SHARED) {
      const path = join(root, dir, f)
      const want = expected(f)
      let have = ''
      try {
        have = readFileSync(path, 'utf8')
      } catch {
        have = ''
      }
      if (have === want) continue
      if (check) stale.push(join(dir, f))
      else writeFileSync(path, want)
    }
  }
  if (stale.length) {
    console.error(`These copies differ from packages/shared/src (edit packages/shared, then run \`bun run sync\`):\n  ${stale.join('\n  ')}`)
    process.exit(1)
  }
  console.log(check ? 'shared copies are in sync' : `synced ${SHARED.join(', ')} into ${TARGETS.join(', ')}`)
}
