// Size budget (gzip, level 9) of what ionblink-react adds to an app on top of react and ionblink-js: ≤ 1 KB.
import { build } from 'esbuild'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const root = join(import.meta.dir, '..')
const r = await build({
  stdin: { contents: "export { IonBlinkProvider, useIonBlink } from './dist/esm/index.js'", resolveDir: root, loader: 'js' },
  bundle: true,
  minify: true,
  format: 'esm',
  write: false,
  platform: 'browser',
  external: ['react', 'react/jsx-runtime', 'ionblink-js'],
})
const size = gzipSync(r.outputFiles[0]!.contents, { level: 9 }).length
const limit = 1024
console.log(`${size <= limit ? 'ok  ' : 'FAIL'} ionblink-react (provider + hook)  ${(size / 1024).toFixed(2)} KB  (budget 1.00 KB)`)
if (size > limit) process.exit(1)
