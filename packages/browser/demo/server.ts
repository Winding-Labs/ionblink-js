// A mock IonBlink ingest for the demo: serves the built SDK (dist/) at /sdk/*, a remote config at /v1/config/<key>,
// and accepts /v1/batch like the real pipeline would (gunzip, envelope check, 60 KB cap), printing one line per batch.
//
//   bun run demo            (builds, then serves http://localhost:8787)
//   CONSENT=1 bun run demo  (the config says the region requires consent: the page starts in basic mode)
//   FLUSH_S=20 bun run demo (answers 202 with { flush_s: 20 })
//   INSPECT=1 bun run demo  (the site turned console and network capture on; also any key with `_inspect`)
//
// Pages: /            the inline snippet (also /spa/* for SPA routes); ?key=ib_pk_demo_eu acts as an opt-in region
//        /tag.html    the one-line script tag
//        /npm.html    the npm ESM build (dist/esm) with an import map, as a bundler would load it
//        /privacy.html  secrets rrweb's own masking misses (contenteditable, hidden field, meta, shadow DOM, iframe URL)
//        /extension.html  a site's own web component beside browser extensions' UI (?noext=1: without them)
//
// The page is served from http://localhost:<port> and the SDK + ingest from http://127.0.0.1:<port>, so the demo
// runs the real cross-origin path: CORS-simple text/plain POSTs and the lazy chunks loaded with SRI.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

export interface Received {
  at: number
  lane: string
  query: Record<string, string>
  bytes: number
  gzip: boolean
  body: Record<string, unknown>
  headers: Record<string, string>
}

const root = join(import.meta.dir, '..')
const MAX = 60 * 1024

export function start(port = Number(process.env.PORT) || 8787, quiet = false) {
  const received: Received[] = []
  const scripts: string[] = []
  const log = (...a: unknown[]): void => {
    if (!quiet) console.log(...a)
  }
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, x-ib-origin, x-ionblink-key, content-encoding',
    'Access-Control-Expose-Headers': 'Retry-After',
  }
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port,
    hostname: '0.0.0.0',
    async fetch(req): Promise<Response> {
      const url = new URL(req.url)
      const api = `http://127.0.0.1:${(server as { port: number }).port}`
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
      if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 })
      if (url.pathname.startsWith('/api/')) return Response.json({ ok: url.pathname !== '/api/fail' }, { status: url.pathname === '/api/fail' ? 500 : 200, headers: cors })
      if (url.pathname.startsWith('/embed/')) return new Response('<p>embedded</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (url.pathname === '/' || url.pathname.startsWith('/spa/') || url.pathname === '/tag.html' || url.pathname === '/npm.html' || url.pathname === '/privacy.html' || url.pathname === '/extension.html') {
        const file = url.pathname === '/' || url.pathname.startsWith('/spa/') ? 'index.html' : url.pathname.slice(1)
        const key = /^ib_pk_\w{1,40}$/.test(url.searchParams.get('key') || '') ? url.searchParams.get('key')! : 'ib_pk_demo'
        const html = readFileSync(join(root, 'demo', file), 'utf8').replaceAll('{{API}}', api).replaceAll('{{KEY}}', key)
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      if (url.pathname.startsWith('/sdk/') || url.pathname.startsWith('/npm/') || url.pathname === '/deps/rrweb-record.js') {
        const name = url.pathname.slice(url.pathname.indexOf('/', 1) + 1)
        const dir = url.pathname.startsWith('/sdk/') ? 'dist' : url.pathname.startsWith('/npm/') ? 'dist/esm' : 'node_modules/@rrweb/record/dist'
        const file = Bun.file(join(root, dir, name === 'rrweb-record.js' ? 'record.js' : name))
        if (!/^[\w.-]+\.js$/.test(name) || !(await file.exists())) return new Response('not found', { status: 404, headers: cors })
        scripts.push(url.pathname)
        // ACAO * is required: the extras and replay chunks load with integrity + crossorigin=anonymous
        return new Response(file, { headers: { ...cors, 'content-type': 'application/javascript', 'cache-control': 'no-cache' } })
      }
      if (url.pathname.startsWith('/v1/config/')) {
        // keys with `_eu` act as visitors from an opt-in region (EEA, UK, CH, Quebec); keys with `_inspect` (or
        // INSPECT=1) are a site that turned console and network capture on
        const consent = process.env.CONSENT === '1' || url.pathname.includes('_eu')
        const inspect = process.env.INSPECT === '1' || url.pathname.includes('_inspect')
        return Response.json(
          { region_requires_consent: consent, replay: { sample: 1, ...(inspect ? { console: true, network: true } : {}) }, kill: false, ttl_s: 60 },
          { headers: { ...cors, 'cache-control': 'no-store' } },
        )
      }
      if (url.pathname === '/v1/batch' && req.method === 'POST') {
        const q = Object.fromEntries(url.searchParams)
        const raw = new Uint8Array(await req.arrayBuffer())
        if (raw.byteLength > MAX) return new Response('too large', { status: 413, headers: cors })
        const gz = q.z === 'gzip' || req.headers.get('content-encoding') === 'gzip'
        let body: Record<string, unknown>
        try {
          body = JSON.parse(gz ? gunzipSync(raw).toString() : new TextDecoder().decode(raw))
        } catch (e) {
          log('400', String(e))
          return new Response('bad body', { status: 400, headers: cors })
        }
        const key = q.k || req.headers.get('x-ionblink-key') || ''
        if (!/^ib_pk_/.test(key)) return new Response('bad key', { status: 401, headers: cors })
        const lane = String(body.lane || q.lane || 'events')
        const headers = Object.fromEntries(['origin', 'x-ib-origin', 'content-type', 'user-agent'].map((h) => [h, req.headers.get(h) || '']))
        received.push({ at: Date.now(), lane, query: q, bytes: raw.byteLength, gzip: gz, body, headers })
        const kb = (raw.byteLength / 1024).toFixed(1) + ' KB' + (gz ? ' gz' : '')
        if (lane === 'events') {
          const ev = (body.events as { e: string }[]).map((e) => e.e)
          log(`events  seq=${body.seq} ${kb.padEnd(10)} ${ev.join(' ')}`)
        } else if (lane === 'replay') {
          const types = (body.replay as { type: number }[]).map((e) => e.type)
          log(`replay  seq=${body.seq} ${kb.padEnd(10)} ${types.length} rrweb events (types ${[...new Set(types)].join(',')})`)
        } else log(`basic   ${kb.padEnd(10)} page=${body.page} view=${body.view} names=${JSON.stringify(body.names || {})}`)
        const answer = process.env.FLUSH_S ? { flush_s: Number(process.env.FLUSH_S) } : {}
        return Response.json(answer, { status: 202, headers: cors })
      }
      if (url.pathname === '/__batches') return Response.json({ received, scripts }, { headers: cors })
      return new Response('not found', { status: 404 })
    },
  })
  return { server, received, scripts, url: `http://localhost:${server.port}` }
}

if (import.meta.main) {
  const s = start()
  console.log(`IonBlink demo: open ${s.url}  (SDK + mock ingest on http://127.0.0.1:${s.server.port})`)
}
