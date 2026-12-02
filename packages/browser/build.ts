// Builds every artifact of ionblink-js:
//   dist/v1.js            CDN core, IIFE, minified (https://cdn.ionblink.com/sdk/v1.js, the moving "latest 1.x")
//   dist/ionblink.min.js  the same bytes, for the versioned URL https://cdn.ionblink.com/sdk/<version>/ionblink.min.js
//   dist/x-<hash>.js      CDN extras chunk (signals, autocapture, vitals, offline queue), loaded by the core at init
//   dist/r-<hash>.js      CDN replay chunk (rrweb), loaded by the core only when a session is recorded
//   dist/i-<hash>.js      CDN inspector chunk (console and network), loaded by the replay chunk only for a recording the
//                         site turned it on for
//                         (all three with Subresource Integrity: /sdk/* must answer Access-Control-Allow-Origin: *)
//   dist/snippet.min.js   the inline queue snippet, and dist/snippet.html ready to paste
//   dist/integrity.json   SHA-384 of every CDN file (the integrity="" values for pinned script tags)
// CDN files go through esbuild, then terser (about 4% smaller after compression than esbuild alone).
//   dist/esm, dist/cjs    npm builds (dependencies external; the chunks are real dynamic imports in ESM)
//   dist/types            declarations
import { build, type BuildOptions } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { minify } from 'terser'

const root = import.meta.dir
const dist = join(root, 'dist')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string; dependencies?: Record<string, string> }
const version = process.env.IB_VERSION || pkg.version

rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })

const sri = (alg: 'sha256' | 'sha384', b: Uint8Array | string): string => alg + '-' + createHash(alg).update(b).digest('base64')
const sha384 = (b: Uint8Array | string): string => sri('sha384', b)
// the core embeds sha256 for its chunks: as strong for SRI, and 40 incompressible characters shorter per chunk
const sha256 = (b: Uint8Array | string): string => sri('sha256', b)
const define = { __IB_VERSION__: JSON.stringify(version) }
const browser: BuildOptions = { bundle: true, minify: true, target: ['es2019'], legalComments: 'none', platform: 'browser', write: false, define }

/** esbuild's output through terser: names and expressions esbuild leaves long. */
async function squeeze(code: Uint8Array): Promise<Uint8Array> {
  const r = await minify(new TextDecoder().decode(code), { ecma: 2019, compress: { passes: 3, unsafe_arrows: true }, mangle: true, format: { comments: false } })
  if (!r.code) throw new Error('terser returned nothing')
  return new TextEncoder().encode(r.code)
}

// 1. lazy chunks (CDN): a content hash names each file and its SRI is compiled into the chunk that loads it (the core
// for extras and replay, the replay chunk for the inspector)
async function lazy(prefix: string, entry: string, defs: Record<string, string> = {}): Promise<{ name: string; code: Uint8Array }> {
  const r = await build({ ...browser, entryPoints: [join(root, entry)], format: 'iife', define: { ...define, ...defs } })
  const code = await squeeze(r.outputFiles![0]!.contents)
  const name = prefix + '-' + createHash('sha256').update(code).digest('hex').slice(0, 10) + '.js'
  writeFileSync(join(dist, name), code)
  return { name, code }
}
const x = await lazy('x', 'src/x-cdn.ts')
const ip = await lazy('i', 'src/inspect-cdn.ts')
const rp = await lazy('r', 'src/replay-cdn.ts', { __IB_CHUNK_I__: JSON.stringify(ip.name), __IB_CHUNK_I_SRI__: JSON.stringify(sha256(ip.code)) })
// the replay chunk bundles rrweb (MIT): its notice goes beside it, so the chunk's bytes (and integrity) stay as built
writeFileSync(join(dist, rp.name + '.LICENSE.txt'), readFileSync(join(root, 'THIRD-PARTY-NOTICES.txt')))

// 2. CDN core
const core = await build({
  ...browser,
  entryPoints: [join(root, 'src/cdn.ts')],
  format: 'iife',
  define: {
    ...define,
    __IB_CHUNK_X__: JSON.stringify(x.name),
    __IB_CHUNK_X_SRI__: JSON.stringify(sha256(x.code)),
    __IB_CHUNK_R__: JSON.stringify(rp.name),
    __IB_CHUNK_R_SRI__: JSON.stringify(sha256(rp.code)),
  },
})
const coreCode = await squeeze(core.outputFiles![0]!.contents)
writeFileSync(join(dist, 'v1.js'), coreCode)
writeFileSync(join(dist, 'ionblink.min.js'), coreCode)

// 3. snippet
const snip = await build({ ...browser, entryPoints: [join(root, 'src/snippet.js')], format: 'esm', bundle: false })
const snippet = new TextDecoder().decode(snip.outputFiles![0]!.contents).trim()
writeFileSync(join(dist, 'snippet.min.js'), snippet + '\n')
writeFileSync(join(dist, 'snippet.html'), '<script>' + snippet.replace(/;$/, '') + '</script>\n')

writeFileSync(
  join(dist, 'integrity.json'),
  JSON.stringify(
    { version, files: { 'v1.js': sha384(coreCode), 'ionblink.min.js': sha384(coreCode), [x.name]: sha384(x.code), [rp.name]: sha384(rp.code), [ip.name]: sha384(ip.code), 'snippet.min.js': sha384(snippet + '\n') } },
    null,
    2,
  ) + '\n',
)

// 4. npm builds
const external = Object.keys(pkg.dependencies || {})
const npm: BuildOptions = { bundle: true, target: ['es2020'], platform: 'neutral', external, define, legalComments: 'none' }
const entries = ['index', 'proxy', 'protocol'].map((e) => join(root, `src/${e}.ts`))
await build({ ...npm, entryPoints: entries, format: 'esm', splitting: true, outdir: join(dist, 'esm'), chunkNames: 'c-[hash]' })
await build({ ...npm, entryPoints: entries, format: 'cjs', outdir: join(dist, 'cjs'), outExtension: { '.js': '.cjs' } })
writeFileSync(join(dist, 'esm/package.json'), '{ "type": "module" }\n')
writeFileSync(join(dist, 'cjs/package.json'), '{ "type": "commonjs" }\n')

// 5. declarations
const tsc = Bun.spawnSync(['bun', 'x', 'tsc', '-p', join(root, 'tsconfig.build.json')], { cwd: root, stdout: 'inherit', stderr: 'inherit' })
if (tsc.exitCode !== 0) {
  console.error('declarations failed')
  process.exit(1)
}

console.log(`built ionblink-js ${version}: dist/v1.js, dist/${x.name}, dist/${rp.name}, dist/${ip.name}, esm, cjs, types`)
