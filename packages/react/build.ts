// Builds dist/esm, dist/cjs and dist/types. react and ionblink-js stay external (peers: one SDK instance per page).
// The client entry starts with 'use client', so React Server Components treat the provider as a client component.
//
//   bun run build

import { build, type BuildOptions } from 'esbuild'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const root = import.meta.dir
const dist = join(root, 'dist')
rmSync(dist, { recursive: true, force: true })

const external = ['react', 'react/jsx-runtime', 'ionblink-js', 'ionblink-js/proxy']
const base: BuildOptions = { bundle: true, target: ['es2020'], platform: 'neutral', external, legalComments: 'none' }

for (const [entry, client] of [['index.tsx', true], ['next.ts', false]] as const) {
  const banner = client ? { js: "'use client';" } : undefined
  const entryPoints = [join(root, 'src', entry)]
  await build({ ...base, entryPoints, banner, format: 'esm', outdir: join(dist, 'esm') })
  await build({ ...base, entryPoints, banner, format: 'cjs', outdir: join(dist, 'cjs'), outExtension: { '.js': '.cjs' } })
}
await Bun.write(join(dist, 'esm/package.json'), '{ "type": "module" }\n')
await Bun.write(join(dist, 'cjs/package.json'), '{ "type": "commonjs" }\n')

const tsc = Bun.spawnSync(['bun', 'x', 'tsc', '-p', 'tsconfig.build.json'], { cwd: root, stdout: 'inherit', stderr: 'inherit' })
if (tsc.exitCode !== 0) process.exit(tsc.exitCode || 1)
console.log('built ionblink-react: dist/esm, dist/cjs, dist/types')
