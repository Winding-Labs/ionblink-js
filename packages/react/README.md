# ionblink-react

IonBlink for React and Next.js: a provider that starts the SDK once and keeps identity in step with your auth state, a
hook for the client, and Next.js App Router helpers for a first-party route. It adds about 0.3 KB gzipped on top of
[`ionblink-js`](../browser), which does the work (page views, autocapture, masked replay, consent).

## Quickstart

```sh
npm i ionblink-js ionblink-react
```

```tsx
import { IonBlinkProvider } from 'ionblink-react'

<IonBlinkProvider siteKey="ib_pk_…" user={user && { id: user.id, plan: user.plan }}>
  <App />
</IonBlinkProvider>
```

Page views follow the History API, so React Router, TanStack Router and Next.js navigations count without any code.

## The provider

| Prop | What it does |
|---|---|
| `siteKey` | Your site key (`ib_pk_…`). Leave it out if you call `ionblink.init()` yourself (Next.js `instrumentation-client.ts`). |
| `options` | `init()` options (`apiHost`, `mode`, `requireConsent`, `mask`, `replay`, …), read once. See [ionblink-js](../browser#api). |
| `user` | The signed-in person. A person calls `set()` (again only when their traits change); `null` after a person calls `reset()` (sign-out); `undefined` means "auth is still loading" and does nothing. Use your user id as `id`, never an email. |
| `client` | Another client instance (tests). Default: the shared `ionblink` from `ionblink-js`. |

The provider renders nothing of its own and runs only in effects, so server rendering is safe. The built file starts
with `'use client'`, so you can render it straight from a Server Component layout.

## The hook

```tsx
import { useIonBlink } from 'ionblink-react'

function ExportButton() {
  const ib = useIonBlink()
  return <button onClick={() => ib.event('report_exported', { format: 'pdf' })}>Export</button>
}
```

`useIonBlink()` returns the client from the nearest provider, or the shared one without a provider. It never returns
null. The client's methods (`event`, `set`, `identify`, `reset`, `consent`, `mask`, `flush`, `ids`, `state`) are
described in [ionblink-js](../browser#api).

Masking works in JSX with attributes: `<div data-ib-mask>` hides an element's text, `<div data-ib-block>` replaces it
with a placeholder in replay, `<button data-ib-name="checkout">` names a click target.

## Next.js (App Router)

**1. Start the SDK.** Either the provider in `app/layout.tsx`:

```tsx
// app/layout.tsx (a Server Component)
import { IonBlinkProvider } from 'ionblink-react'

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <IonBlinkProvider siteKey={process.env.NEXT_PUBLIC_IONBLINK_KEY} options={{ apiHost: '/ib' }}>
          {children}
        </IonBlinkProvider>
      </body>
    </html>
  )
}
```

or, on Next.js 15.3+, `instrumentation-client.ts` with no provider at all:

```ts
import { ionblink } from 'ionblink-js'
ionblink.init(process.env.NEXT_PUBLIC_IONBLINK_KEY!, { apiHost: '/ib' })
```

**2. Add a first-party route** (recommended). It keeps requests on your domain, so ad blockers leave them alone, and
passes the visitor's IP so IonBlink sees their country:

```ts
// app/ib/[...path]/route.ts
import { ionblinkRoute } from 'ionblink-react/next'
export const { GET, POST, OPTIONS } = ionblinkRoute()
```

Don't use a `next.config` rewrite instead: a rewrite to another host forwards every request header, so your site's
cookies would reach IonBlink. The route forwards only what ingest needs.

**3. Server events** (an order, a webhook) use [`ionblink-node`](https://github.com/Winding-Labs/ionblink-node) in route
handlers and server actions, joined to the visitor's session with the ids from `ionblink.ids()`.

`ionblink-react/next` has no `'use client'`: import it only from server files (`route.ts`, `next.config.ts`).

## Errors

`ionblink-js` captures uncaught errors and unhandled promise rejections. On React 19, errors no boundary catches reach
the window and are captured too. Errors your own error boundaries catch stay yours.

## Development

```sh
bun test           # provider, user prop, SSR, Next.js helpers (happy-dom + react-dom)
bun run typecheck  # against ionblink-js's source, no build needed
bun run build && bun run size
```

## License

MIT, © 2026 Winding Labs.
