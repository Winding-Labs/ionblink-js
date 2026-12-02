// `ionblink-js/proxy`: a first-party route for any fetch-style handler (Cloudflare Workers, Next.js route
// handlers, Hono, Remix, Astro, SvelteKit, Bun, Deno). Same-origin requests dodge ad blockers and keep the visitor's
// IP and the Web Bot Auth headers. Cookies and Authorization never leave the site.
//
//   // app/ib/[...path]/route.ts (Next.js)
//   import { proxy } from 'ionblink-js/proxy'
//   export const GET = (req: Request) => proxy(req, { path: '/ib' })
//   export const POST = GET
//
//   // Cloudflare Worker on example.com/ib/*
//   export default { fetch: (req: Request) => proxy(req, { path: '/ib' }) }
//
// Then: init('ib_pk_…', { apiHost: '/ib' }), or <script src="/ib/sdk/v1.js" data-key="ib_pk_…" async>.
//
// Use this, not a plain rewrite: a Next.js or Vercel rewrite to another host forwards every request header, the
// site's cookies included (the script load and sendBeacon carry them on a same-origin path).

export interface ProxyOptions {
  /** The route prefix on your site, e.g. '/ib'. */
  path: string
  /** One host for both paths (a self-hosted mirror). Default: https://cdn.ionblink.com for /sdk/*, and
   *  https://api.ionblink.com for /v1/*. */
  target?: string
}

const KEEP = [
  'user-agent', 'accept', 'accept-language', 'content-type', 'content-encoding', 'x-ionblink-key',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'signature', 'signature-input', 'signature-agent',
  'if-none-match',
]

/** Ingest's largest body (a replay chunk spilled to R2 is at most 2 MB as sent), with room to spare. Anything bigger
 *  is refused here rather than buffered in the site's server. */
export const MAX_BODY = 4 * 1024 * 1024

/** The visitor's IP from the platform's header (Cloudflare, Vercel, Netlify, then x-forwarded-for). */
export function clientIp(h: Headers): string {
  return (
    h.get('cf-connecting-ip') ||
    h.get('x-real-ip') ||
    h.get('x-nf-client-connection-ip') ||
    (h.get('x-forwarded-for') || '').split(',')[0]!.trim()
  )
}

/** The visitor's country (ISO 3166-1, upper case) and region (such as `QC`) from the runtime or platform: Cloudflare
 *  Workers' `request.cf`, Vercel's `x-vercel-ip-country(-region)`, Cloudflare's `cf-ipcountry` / `cf-region-code`, or
 *  Netlify's `x-nf-geo`. Empty strings when there is none. Behind this proxy IonBlink sees the proxy's location, so its
 *  consent rule (EEA, UK, Switzerland, Quebec) needs the visitor's from here; without one, IonBlink asks everyone. */
export function clientGeo(req: Request): { country: string; region: string } {
  const h = req.headers
  const cf = (req as { cf?: { country?: unknown; regionCode?: unknown } }).cf || {}
  let country = String(cf.country || h.get('x-vercel-ip-country') || h.get('cf-ipcountry') || '')
  let region = String(cf.regionCode || h.get('x-vercel-ip-country-region') || h.get('cf-region-code') || '')
  const nf = h.get('x-nf-geo')
  if (!country && nf) {
    try {
      const g = JSON.parse(atob(nf)) as { country?: { code?: string }; subdivision?: { code?: string } }
      country = String((g.country && g.country.code) || '')
      region = region || String((g.subdivision && g.subdivision.code) || '')
    } catch (e) {
      country = '' // not base64 JSON: no country, and IonBlink asks
    }
  }
  return /^[A-Za-z]{2}$/.test(country) ? { country: country.toUpperCase(), region: region.slice(0, 60) } : { country: '', region: '' }
}

export async function proxy(req: Request, o: ProxyOptions): Promise<Response> {
  const url = new URL(req.url)
  const prefix = o.path.replace(/\/+$/, '')
  const rest = url.pathname.indexOf(prefix + '/') === 0 ? url.pathname.slice(prefix.length) : ''
  if (!/^\/(v1|sdk)\//.test(rest)) return new Response('not found', { status: 404 })
  // the SDK only reads (config, scripts) and posts batches
  if (!/^(GET|HEAD|POST|OPTIONS)$/.test(req.method)) return new Response('method not allowed', { status: 405 })
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return new Response('too large', { status: 413 })
  const h = new Headers()
  for (const k of KEEP) {
    const v = req.headers.get(k)
    if (v) h.set(k, v)
  }
  // ingest checks the site's allowed origins against this
  let origin = req.headers.get('origin') || ''
  if (!origin) {
    try {
      origin = new URL(req.headers.get('referer') || url.origin).origin
    } catch (e) {
      origin = url.origin // a malformed Referer: the route's own origin is the page's origin
    }
  }
  h.set('x-ib-origin', origin)
  const ip = clientIp(req.headers)
  if (ip) h.set('x-ib-client-ip', ip)
  // the consent rule needs the visitor's country: IonBlink sees this server's, and counts these only from a request
  // with the site's x-ib-origin and no browser headers (a visitor forging them on a platform that doesn't set them
  // only drops the server's own "ask"; the SDK's time zone floor still holds)
  const geo = clientGeo(req)
  if (geo.country) h.set('x-ib-client-country', geo.country)
  if (geo.region) h.set('x-ib-client-region', geo.region)
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()
  if (body && body.byteLength > MAX_BODY) return new Response('too large', { status: 413 })
  const up = o.target || (rest.indexOf('/sdk/') === 0 ? 'https://cdn.ionblink.com' : 'https://api.ionblink.com')
  const res = await fetch(up.replace(/\/+$/, '') + rest + url.search, {
    method: req.method,
    headers: h,
    body,
    redirect: 'manual',
  })
  const out = new Headers(res.headers)
  for (const k of ['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding']) out.delete(k)
  return new Response(res.body, { status: res.status, headers: out })
}
