// `ionblink-react/next`: Next.js App Router helpers that run on the server (no 'use client').
//
// A first-party route keeps the SDK and its requests on your own domain: ad blockers leave it alone, Safari keeps
// its storage, and IonBlink still sees the visitor's IP and country.
//
//   // app/ib/[...path]/route.ts
//   import { ionblinkRoute } from 'ionblink-react/next'
//   export const { GET, POST, OPTIONS } = ionblinkRoute()
//
//   // instrumentation-client.ts (Next.js 15.3+), or <IonBlinkProvider options={{ apiHost: '/ib' }}>
//   import { ionblink } from 'ionblink-js'
//   ionblink.init(process.env.NEXT_PUBLIC_IONBLINK_KEY!, { apiHost: '/ib' })
//
// There is deliberately no rewrite helper: a Next.js (or Vercel) rewrite to another host forwards every request
// header, so the site's cookies would reach IonBlink on the script load and on sendBeacon. The route forwards only
// what ingest needs.

import { proxy } from 'ionblink-js/proxy'

export interface RouteOptions {
  /** The route's path prefix on your site. Default '/ib' (the folder `app/ib/[...path]`). */
  path?: string
  /** One host for both paths (a self-hosted mirror). Default: https://cdn.ionblink.com for /sdk/*, and
   *  https://api.ionblink.com for /v1/*. */
  target?: string
}

type Handler = (req: Request) => Promise<Response>

/** GET, POST and OPTIONS handlers for `app/<path>/[...path]/route.ts`. They forward only `/v1/*` and `/sdk/*`, never
 *  cookies or Authorization, and strip Set-Cookie from answers. */
export function ionblinkRoute(o: RouteOptions = {}): { GET: Handler; POST: Handler; OPTIONS: Handler } {
  const h: Handler = (req) => proxy(req, { path: o.path || '/ib', target: o.target })
  return { GET: h, POST: h, OPTIONS: h }
}
