// Builds dist/esm, dist/cjs and dist/types. React Native apps (Metro) read src/ directly through the `react-native`
// export condition; dist/ serves other bundlers and the types. react, react-native and expo-router stay external.
//
//   bun run build

import { build, type BuildOptions, type Plugin } from 'esbuild'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const root = import.meta.dir
const dist = join(root, 'dist')
rmSync(dist, { recursive: true, force: true })

const entries = ['index.ts', 'expo-router.ts', 'protocol.ts'].map((f) => join(root, 'src', f))
const external = ['react', 'react/jsx-runtime', 'react-native', 'expo-router']

/** expo-router.ts imports the package's own entry, not a second copy: one client per app. */
const selfIndex = (ext: string): Plugin => ({
  name: 'self-index',
  setup(b) {
    b.onResolve({ filter: /^\.\/index$/ }, (a) => (a.importer.endsWith('expo-router.ts') ? { path: './index' + ext, external: true } : undefined))
  },
})

const base: BuildOptions = { entryPoints: entries, bundle: true, target: ['es2020'], platform: 'neutral', external, jsx: 'automatic', legalComments: 'none' }
await build({ ...base, format: 'esm', outdir: join(dist, 'esm'), plugins: [selfIndex('.js')] })
await build({ ...base, format: 'cjs', outdir: join(dist, 'cjs'), outExtension: { '.js': '.cjs' }, plugins: [selfIndex('.cjs')] })
await Bun.write(join(dist, 'esm/package.json'), '{ "type": "module" }\n')
await Bun.write(join(dist, 'cjs/package.json'), '{ "type": "commonjs" }\n')

const tsc = Bun.spawnSync(['bun', 'x', 'tsc', '-p', 'tsconfig.build.json'], { cwd: root, stdout: 'inherit', stderr: 'inherit' })
if (tsc.exitCode !== 0) process.exit(tsc.exitCode || 1)
console.log('built ionblink-react-native: dist/esm, dist/cjs, dist/types')
