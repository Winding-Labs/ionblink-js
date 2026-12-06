// Size budgets in brotli (quality 11, what cdn.ionblink.com serves; KB = 1024 bytes), checked on built files. Fails
// (exit 1) when a budget breaks; gzip is printed alongside. Budgets sit just above today's sizes: growth is a decision.
//   core (CDN v1.js)      ≤ 10.75 KB the script tag's download: identity, consent, pages, context, batching, transport,
//   core (CDN v1.js)      ≤ 10.71 KB the script tag's download: identity, consent, pages, context, batching, transport,
//                                    remote config and the kill switch (what a visitor who leaves in the first second needs);
//                                    10.7 -> 10.75 for the 2026-12-01 security review's consent and scrubbing fixes;
//                                    10.75 -> 10.77 for the two remote config keys that turn console and network capture
//                                    on (0.1.3: +21 bytes; the inspector itself, its name and its integrity live in the
//                                    replay chunk, which loads it);
//                                    10.77 -> 10.67 when the core began to be measured with its chunk hashes zeroed
//                                    (below): they cost ~110 bytes as built, so it's the same limit for our code, with
//                                    ~10 bytes for the minifier's renaming; 10.67 -> 10.69 for a big full snapshot still
//                                    on the wire at pagehide waiting in the offline queue (0.1.9: ~+10 bytes);
//                                    10.69 -> 10.75 on 2026-12-02 for beacons that wait to be confirmed and none while
//                                    offline (Android Chrome takes a beacon and drops it): 10,906 -> 10,993 bytes
//   extras chunk          ≤ 8.65 KB  signals, autocapture, vitals, offline queue, the replay controller; fetched at boot (idle);
//                                    on the wire at pagehide waiting in the offline queue (0.1.9: ~+10 bytes); 10.69 ->
//                                    10.71 for passive events (set(), $error, anything from a hidden page) never keeping
//                                    a session alive, and dropped once it ended rather than reopening it (2026-12-02:
//                                    a background tab's set() every 60 s kept one visit alive 10,504 s): 10,906 -> ~10,947
//   extras chunk          ≤ 8.78 KB  signals, autocapture, vitals, offline queue, the replay controller; fetched at boot (idle);
//                                    8 -> 8.02 for OpenAI, Anthropic and GitHub user keys (`sk-proj-`, `sk-ant-`, `ghu_`) in the
//                                    shared scrubber's KEYS: 8,187 -> 8,207 bytes; 8.02 -> 8.04 for replay starting by
//                                    3 s into a page whose load event is late (0.1.9: ~+10 bytes); 8.04 -> 8.56 for
//                                    `$copy`, `$paste` and `$key` (where, never what), a fresh recording when a page comes
//                                    back from the back/forward cache or the fresh config changes the masking level
//                                    (0.1.11: 8,233 -> ~8,745 bytes; the chunk loads lazily, after the core)
//   replay chunk          ≤ 24.05 KB rrweb's recorder; only when a session is recorded, after the load event (3 s at most), at idle;
//                                    (0.1.11: 8,233 -> ~8,745 bytes; the chunk loads lazily, after the core); 8.56 -> 8.65
//                                    on 2026-12-02 for the offline queue keeping a full snapshot and never-sent batches
//                                    longest, and replay waiting for a tab's first time shown: 8,741 -> 8,834 bytes
//   replay chunk          ≤ 24.25 KB rrweb's recorder; only when a session is recorded, after the load event (3 s at most);
//                                    (0.1.11: 8,233 -> ~8,745 bytes; the chunk loads lazily, after the core); 8.56 -> 8.78
//                                    for scrolls inside elements in `$signals` (`inner_scrolls`) and the tallest scrolled
//                                    container's depth when the page itself never scrolls (2026-12-02 PostHog comparison:
//                                    React Native Web apps scroll a div), counted only within 1 s of input (a chat view
//                                    scrolling itself to the bottom isn't the visitor): 8,741 -> ~8,971 bytes
//   replay chunk          ≤ 24 KB rrweb's recorder; only when a session is recorded, after the load event (3 s at most), at idle;
//                                    23 -> 23.1 for the 2026-12-02 replay audit's three mask.ts fixes (PostHog's markers,
//                                    hashed image names, big data: URIs out of a huge inlined stylesheet): 23,414 ->
//                                    ~23,560 bytes together, 10 past 23 KB; 23.1 -> 23.25 for `replay.publicImages`
//                                    (same-origin path patterns, the image-only and mask-aware gate, the id-segment test):
//                                    23,560 -> 23,795; 23.25 -> 23.6 for the 2026-12-02 PostHog comparison: a <style>'s own
//                                    text when CSSOM wrote a var() shorthand back empty (css.ts), and a chunk within 2 s
//                                    of a click or typing: 23,795 -> 24,086; 23.6 -> 24 for the per-element limit on
//                                    attribute changes (100, then 10 a second: a JS animation used the 20 MB page budget
//                                    in 136 s; held changes never out of order) and SVG <use href="#id"> kept: 24,086 -> ~24,565; 24 -> 24.05
//                                    for the `off` level (input values kept, scrubbed, outside masked elements; a mask
//                                    covers a same-origin frame): 24,562 -> 24,620
//                                    in 136 s; held changes never out of order) and SVG <use href="#id"> kept: 24,086 -> ~24,565;
//                                    24 -> 24.25 for the 2026-12-03 PostHog comparison: `$hidden` / `$visible` markers
//                                    in the stream, and a fresh full snapshot after the first DOM burst and every 5 min
//                                    while visible (a lost chunk blanked a whole page load): 24,562 -> 24,790
//                                    24 -> 24.4 (2026-12-02) for `replay.inlineImages` (an image behind the site's login, on
//                                    a listed same-origin path, recorded as a small data URL once loaded; caps, the mask-
//                                    and block-aware gate, the late src change): 24,562 -> 24,961; 24.4 -> 24.6 (2026-12-03)
//                                    for its review's fixes: one encode per URL, 256 KB of images an event counted in the
//                                    size estimate, the late src after what the limit holds, no frames or crossorigin:
//                                    24,961 -> 25,129
//   inspector chunk       ≤ 4 KB     console and network capture; loaded by the replay chunk only for a recording the site
//                                    turned it on for
//   snippet               ≤ 0.3 KB   inline
//   npm initial           ≤ 11 KB    a consumer bundle (minified by esbuild alone, as an app's bundler would) of `import { ionblink } from 'ionblink-js'; ionblink.init(…)`
//                                    (proves the lazy chunks stay out of the initial graph)
// 0.1.13 (2026-12-03; it was going to be 0.1.12 until masking `off` took that number), on top of 0.1.12: extras
// 9.2 KB and replay 24.9 KB once merged with 0.1.12's masking level `off` (+~40 and +~60 bytes). Four PRs together: core 10.82 KB (beacons kept until confirmed, passive events never reopen an
// ended session, the cached-config replay preload), extras 8.85 KB (inner scrolls counted after real input, the offline
// queue keeping full snapshots longest), replay 24.8 KB (hidden/visible markers, fresh full snapshots, inlineImages),
// npm initial 11.3 KB: the per-PR notes below are each PR's own step; these are the merged sizes plus ~20 bytes for
// the minifier's renaming.
// 2026-12-03, 0.1.13's smaller transport (no owners, heartbeats or database version 2; a beacon confirmed by a 5 s
// check a freeze makes fail, offline batches written at once, a full snapshot evicted last): core 10.97 -> 10.93 KB
// (~11,169 bytes), extras 9.2 -> 8.86 KB (~9,049), npm initial 11.46 -> 11.38 KB (~11,635), each ~20 bytes over.
// 0.1.14 (2026-12-03): replay 24.90 -> 24.95 KB and npm initial 11.38 -> 11.42 KB, the minifier's renaming after the inliner's catch
// clears the image explicitly (ionblink's swallowed-error check).
// 0.1.15 (2026-12-03): core 10.93 -> 11.03 KB and npm initial 11.42 -> 11.52 KB (~+80 bytes): a failed or hung config request is
// asked again twice, a missing recording says the visitor's choice or Global Privacy Control apart from the page's own
// mode, and a big replay chunk on the wire no longer holds its lane (recordings that IonBlink's production data showed lost).
// 0.1.16 (2026-12-04): extras 8.86 -> 8.92 KB (~+70 bytes): a dead-click check pending when the page hides or leaves is
// dropped (Back restored the page and the timer fired on it), and a label's own click on its control is one tap, not two
// clicks toward a rage click.
// 0.1.17 (2026-12-05): extras 8.92 -> 8.96 KB and replay 24.95 -> 24.97 KB (~+40 bytes): a replay at `off` keeps emails
// and phone numbers in page text and typed values (scrubSecrets) and records email and phone fields (SECRET). Then
// extras -> 9.20 KB, replay -> 25.25 KB, npm initial 11.52 -> 11.59 KB (~+300 bytes, reviews of #24; click text skips hidden children): a `tel` field with no
// sign of a phone and an email/phone-named code field stay secret, and card-shaped digit groups stay starred at `off`.
// 0.1.18 (2026-12-05): core 11.03 -> 11.08 KB and npm initial 11.59 -> 11.66 KB (~+45 bytes): a full load's `$page`
// carries the browser's navigation type (`nav_type`), so a Back press or a reload no longer reads as the site redirecting;
// read inside a try (a page's own getEntriesByType that throws mustn't stop the SDK's boot).
// 0.1.19 (2026-12-05): replay 25.20 -> 25.86 KB (~+680 bytes): browser extensions' UI stays out of replays (Readwise's
// highlighter was 66% of stored replay bytes): the hosts IonBlink's replays showed are blocked by name, others lose their
// shadow root by its first sheet (an extension's file, or the `:host > * { all: initial }` reset on a custom element the page
// didn't define), and nothing added later into a blocked shadow root, nor an extension's adopted sheets, is sent.
import { build } from 'esbuild'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

const dist = join(import.meta.dir, '..', 'dist')
const gz = (b: Uint8Array | string): number => gzipSync(b, { level: 9 }).length
const br = (b: Uint8Array | string): number => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length
const kb = (n: number): string => (n / 1024).toFixed(2) + ' KB'

const files = readdirSync(dist)
const xf = files.find((f) => /^x-[0-9a-f]+\.js$/.test(f))
const rf = files.find((f) => /^r-[0-9a-f]+\.js$/.test(f))
const inf = files.find((f) => /^i-[0-9a-f]+\.js$/.test(f))
if (!xf || !rf || !inf) throw new Error('run `bun run build` first')

const fixture = await build({
  stdin: { contents: "import { ionblink } from './dist/esm/index.js'; ionblink.init('ib_pk_x')", resolveDir: join(import.meta.dir, '..'), loader: 'js' },
  bundle: true,
  minify: true,
  format: 'esm',
  splitting: true,
  outdir: '/tmp/ib-size-fixture',
  write: false,
  metafile: true,
  platform: 'browser',
})
// the initial graph: the entry plus every chunk it imports statically (shared chunks included); the rest is lazy
const outs = fixture.metafile.outputs
const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const byName = new Map(fixture.outputFiles.map((f) => [base(f.path), f]))
const entryKey = Object.keys(outs).find((k) => outs[k]!.entryPoint)!
const initial = new Set<string>()
const walk = (k: string): void => {
  if (initial.has(k)) return
  initial.add(k)
  for (const i of outs[k]!.imports) if (i.kind === 'import-statement' && outs[i.path]) walk(i.path)
}
walk(entryKey)
const sizeOf = (keys: string[], f = br): number => keys.reduce((n, k) => n + f(byName.get(base(k))!.contents), 0)
const jsKeys = Object.keys(outs).filter((k) => k.endsWith('.js'))
const npmInitial = sizeOf(jsKeys.filter((k) => initial.has(k)))
const npmInitialGz = sizeOf(jsKeys.filter((k) => initial.has(k)), gz)
const lazy = sizeOf(jsKeys.filter((k) => !initial.has(k)))

const file = (f: string): Uint8Array => readFileSync(join(dist, f))
// The core carries the lazy chunks' names and integrity (x-<hash>.js, r-<hash>.js, two sha256-…): hashes of their
// bytes, changed by any edit to a chunk, and incompressible. With the core's code unchanged they moved its size by up
// to 80 bytes (11,013 to 11,095 over 200 random stand-ins; 11,022 to 11,031 across one change's builds), so the core is
// measured with each zeroed, same length: 11,022 -> 10,913 bytes for 0.1.5. What's left is esbuild choosing minified
// names by the file's character frequencies, which the hashes shift (the same code measures 10,913 to 10,919).
const core = (): string =>
  readFileSync(join(dist, 'v1.js'), 'utf8')
    .replace(/\b[xri]-[0-9a-f]+\.js/g, (m) => m.slice(0, 2) + '0'.repeat(m.length - 5) + '.js')
    .replace(/(sha\d+-)([A-Za-z0-9+/]+=*)/g, (_, a: string, h: string) => a + 'A'.repeat(h.length))
const rows: [string, number, number, number][] = [
  ['core (dist/v1.js, hashes zeroed)', br(core()), gz(core()), 11.08 * 1024],
  [`extras chunk (dist/${xf})`, br(file(xf)), gz(file(xf)), 9.20 * 1024],
  [`replay chunk (dist/${rf})`, br(file(rf)), gz(file(rf)), 25.88 * 1024],
  [`inspector chunk (dist/${inf})`, br(file(inf)), gz(file(inf)), 4 * 1024],
  ['snippet (dist/snippet.min.js)', br(file('snippet.min.js')), gz(file('snippet.min.js')), 0.3 * 1024],
  ['npm initial (consumer bundle)', npmInitial, npmInitialGz, Math.round(11.66 * 1024)], // 11.66 (2026-12-05, 0.1.18): a full load's $page says its navigation type, read inside a try; 11.59 (2026-12-05, 0.1.17): code boxes typed `tel` and card-shaped digit groups stay secret at masking off; // 11.00 -> 11.10 for headers() (verified identities, 2026-12-01); 11.12: 0.1.9 offline queue for big chunks; 11.14: the two-digit patch version (0.1.10); 11.17 (2026-12-03): a fresh cached config that records everyone loads the replay chunk alongside the extras chunk (11,386 -> 11,428; the CDN core takes the same +34 within its budget); 11.23: beacons wait to be confirmed (2026-12-02); 11.19: passive events dropped once the session ended (2026-12-02, 11,386 -> ~11,441)
]
let ok = true
for (const [name, size, gzSize, limit] of rows) {
  const pass = size <= limit
  ok &&= pass
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name.padEnd(36)} ${kb(size).padStart(10)} br  ${kb(gzSize).padStart(10)} gz  (budget ${kb(limit)} br)`)
}
console.log(`     core as served (with its hashes)    ${kb(br(file('v1.js'))).padStart(10)} br`)
console.log(`     npm lazy chunks (extras, replay, inspector) ${kb(lazy).padStart(10)} br`)
if (!ok) process.exit(1)
