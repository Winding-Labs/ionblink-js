# ionblink-js

IonBlink for the browser: product analytics built for agents. Page views, autocapture, agent signals, and masked
session replay that loads only when a session is recorded. The core is 10.8 KB brotli, starts when the browser is
idle, sets no cookies and never throws into your page.

> IonBlink serves this package's CDN build at `https://cdn.ionblink.com/sdk/v1.js`, which always loads the current
> release. npm installs update when you bump the package.

## Quickstart

```sh
npm i ionblink-js
```

```ts
import { ionblink } from 'ionblink-js'
ionblink.init('ib_pk_…') // your site key, from Sites in the IonBlink app
```

Importing is safe during server rendering: nothing touches `window` until `init()` runs in a browser. Your bundler
splits out the two lazy chunks (extras, and replay with rrweb). For React and Next.js, use
[`ionblink-react`](../react) on top of this package. For React Native and Expo, use
[`ionblink-react-native`](../react-native).

## Other ways to install

### Script tag (one line, no build step)

```html
<script src="https://cdn.ionblink.com/sdk/v1.js" crossorigin="anonymous" data-key="ib_pk_…" async></script>
```

Attributes: `data-key` (required), `data-api-host` (a first-party proxy), `data-mode` (`basic`, `full`, `replay`),
`data-require-consent` (treat every visitor as opt-in until `consent()`). The global is `window.ionblink`.
`/sdk/v1.js` always serves the current release, so your site gets fixes with no change: cached for 5 minutes, then
revalidated in the background. It has no `integrity` because it moves; the chunks it loads are checked against their
own integrity hashes.
`cdn.ionblink.com` serves static files from Cloudflare's edge, brotli or gzip, and never sets or reads a cookie.

### Pinned version with Subresource Integrity (the strict option)

For a Content-Security-Policy or SRI policy that wants an `integrity` hash on every script, or to hold a version. Each
release has a URL that never changes, cached for a year; it updates only when you change it. The core then loads its
lazy chunks from the same folder, each with its own integrity hash built in:

```html
<script src="https://cdn.ionblink.com/sdk/0.1.16/ionblink.min.js"
        integrity="sha384-…" crossorigin="anonymous" data-key="ib_pk_…" async></script>
```

The `integrity` value for each release is in `dist/integrity.json` of the package (and in the release notes). Every
npm release is also on jsDelivr and unpkg with no extra step, for example
`https://cdn.jsdelivr.net/npm/ionblink-js@0.1.16/dist/v1.js` (same bytes, same integrity). Batches still go to
`https://api.ionblink.com` (or your `data-api-host`).

### Inline snippet (call the API before the SDK loads)

Calls made before the SDK arrives are queued with their timestamps and replayed in order (a queued `consent()` goes
first, so nothing it forbids ever starts). The minified copy is `dist/snippet.html` (0.28 KB brotli):

```html
<script>
(function(i,n,a,s){if(!i.ionblink){var c=[],o=i.ionblink={_q:c,_k:a,_o:s||{}};"init event set identify page reset consent mask flush ready".split(" ").forEach(function(r){o[r]=function(){c.push([r,Array.prototype.slice.call(arguments),Date.now()])}});var e=n.createElement("script"),t=n.currentScript;e.async=!0,e.src=(o._o.apiHost||"https://cdn.ionblink.com")+"/sdk/v1.js",t&&t.nonce&&(e.nonce=t.nonce),(n.head||n.documentElement).appendChild(e)}})(window,document,"ib_pk_…",{});
</script>
```

The last argument takes the `init` options (`{ apiHost: '/ib' }`). A CSP nonce on the snippet's tag is copied to the
SDK's tags.

### Next.js without React helpers

Next.js 15.3+ runs `instrumentation-client.ts` before your app, with no provider needed:

```ts
// instrumentation-client.ts
import { ionblink } from 'ionblink-js'
ionblink.init(process.env.NEXT_PUBLIC_IONBLINK_KEY!, { apiHost: '/ib' })
```

Route changes are page views on their own. Add the `/ib` route with `ionblinkRoute()` from
[`ionblink-react/next`](../react#nextjs-app-router), or drop `apiHost` to send straight to IonBlink.

## API

| Call | What it does |
|---|---|
| `init(key, options?)` | Starts the SDK. Once per page. |
| `event(name, props?)` | An app event: a name of 1-64 characters (not starting with `$`) and JSON props. |
| `set(person)` / `identify(id, traits?)` | Who the person is. Use your user id, never an email, as `id`. |
| `page(path?, props?)` | A page view by hand: only for virtual pages or with `pages: false`. |
| `reset()` | On sign-out: new anonymous id and session, the person forgotten. |
| `consent(choice)` | From your banner: `'off' \| 'basic' \| 'full' \| 'replay'` or `{ analytics, replay }`. |
| `mask(level)` | `'off' \| 'inputs' \| 'controls' \| 'text'`: the page's floor (the site's setting can raise it). |
| `flush()` | Sends what is queued; resolves after one attempt, never rejects. |
| `ready(cb)`, `ids()`, `state()` | Ready callback; ids to join server events (undefined in `basic`); mode, masking and replay state. |
| `headers()` | This browser's ids as `{ 'x-ionblink-anon', 'x-ionblink-session' }` (`{}` without ids) for your own server. See [Verified people](#verified-people). |

Options: `apiHost`, `mode` (the most this site captures, default `replay`), `requireConsent`, `mask`, `storage`
(`local` default, `cookie` with `cookieDomain` for subdomains, `memory`), `pages`, `autocapture` (or per family:
`clicks`, `forms`, `errors`, `vitals`, `signals`), `replay: { sample, maskSelectors, blockSelectors, blockPaths,
publicImages, inlineImages, console, network }`, `keepQuery`, `app: { version, build }`, `debug`, `beforeSend`. See `src/types.ts`.

**Console and network in replays.** When a site's owner turns them on in IonBlink (Settings, Sites), recorded sessions
also carry the page's console lines (`log`, `info`, `warn`, `error`, uncaught errors and unhandled rejections) and its
fetch and XHR requests (method, URL without its query and fragment, status, timings and size; never headers or bodies),
shown beside the replay. Both are off by default and load a small chunk only when on. Console lines are masked like
page text (secret-named keys and `Authorization` values starred, emails, cards and tokens scrubbed, URLs without their
query; all text starred at the `text` mask level), only plain objects and arrays are opened, and a line is cut to 2,000
characters. Your code can refuse either whatever the site says, or keep named query parameters in request URLs:

```js
ionblink.init('ib_pk_…', { replay: { console: false, network: { keepParams: ['page'] } } })
```

Console capture wraps `console.log`, `info`, `warn` and `error`, so DevTools shows those lines as coming from the SDK's
file; network capture wraps `fetch` (it hands back a promise that settles as fetch's did) and `XMLHttpRequest`. The
format is in [PROTOCOL.md](../../PROTOCOL.md#console-and-network).

**Sent for you:** page views (SPA navigations included), page leave with engaged time and scroll depth, clicks with a
masked target, rage clicks (3 in 1 s within 30 px), dead clicks, field focus and form submits (never values), JS
errors and unhandled rejections, web vitals, and `$signals`: a compact per-page summary of how the page was driven
(pointer, keys, scroll, timing), which IonBlink uses to tell people from agents. No raw coordinate streams leave the
page.

**Every batch carries** the page URL (query values masked), path, referrer, UTM and click ids, screen, viewport,
locale, time zone, the SDK version, and automation hints.

## Consent

| Mode | What happens |
|---|---|
| `off` | Nothing, not even the remote config request. |
| `basic` | No storage, no ids, no device reads. One aggregate beacon per page with event-name counts. |
| `full` | Events, identity, autocapture, agent signals. |
| `replay` | Full plus session replay (sampled by remote config). |

In the EEA, UK, Switzerland and Quebec (the server decides from the request; the time zone guesses until it answers),
visitors start in `basic` until you call `consent()`. Elsewhere they start at your `mode`. `requireConsent: true` makes
every visitor opt-in. Through a first-party proxy the server sees the proxy's address, not the visitor's, so there a
European time zone keeps asking whatever the server says, and `proxy()` forwards the visitor's country from your
platform (Cloudflare, Vercel, Netlify). A proxy that sends no country makes the server ask every visitor. A browser that sends Global Privacy Control starts without
replay (`full` at most) until `consent()` says otherwise.

```ts
banner.onAccept(() => ionblink.consent({ analytics: true, replay: true }))
banner.onReject(() => ionblink.consent({ analytics: false }))
```

Lowering consent purges everything queued, deletes the SDK's storage, and sends one last `$consent` so the server
can carry out the withdrawal. The choice is kept for 6 months.

## Masking

- Password, card, one-time-code, PIN, secret- or token-named and hidden fields are never captured at any level: no
  value, no length, no keystroke timing. Replay shows a fixed `********`. A `tel` field counts as a code box unless
  something says it's a phone (autocomplete `tel`, or phone, mobile or tel in its name or id), and so does a field
  named for an email or phone and a code or PIN, a phone and a verification, or a `tel` field named for a code (`email_code`, `mobile_code`). Email and phone fields are kept out the
  same way at every level but `off`, where they record as typed like any other field.
- What people type in a `contenteditable` editor (or a `designMode` document) is masked like an input: at every level
  but `off`.
- Card numbers (and card-shaped digit groups: a card half typed), IBANs, SSNs, JWTs, API keys and long tokens are
  scrubbed from all text, attributes and URLs before they leave the browser; emails and phone numbers too, except at
  `off` in a replay's page text, text-like attributes (`title`, `alt`, `placeholder`, `aria-*`, `data-*`) and typed
  values: the page as people see it. Link targets (`mailto:`, `tel:`) and image URLs keep the full scrub.
- Levels: `off` (nothing hidden but the secrets, patterns and marked elements above and below), `inputs` (input values
  hidden, page text readable, as PostHog does), `controls` (all text hidden except buttons, links and labels), `text`
  (all text and images hidden). Without a `mask` option the site's masking setting in IonBlink decides (`off` for a new
  site), and `inputs` until it is known; a page's `mask` option is a floor the site's setting can only raise.
- Markup: `data-ib-mask` (or class `ib-mask`) masks an element's text and attributes, its open shadow root
  included; `data-ib-unmask` keeps a control's label at `controls`; `data-ib-block` (or `ib-block`) replaces an
  element with a placeholder in replay and stops autocapture inside it; `data-ib-no-capture` stops autocapture only;
  `data-ib-name="checkout"` names a target. A masked or blocked element's words also stay out of the click text of
  anything around it (a tap on a row holding a hidden reply sends the row's other words).
- PostHog's markers work too, so a page moving from PostHog keeps hiding what it hid: class `ph-no-capture` (and
  `data-testid="ph-no-capture"`, React Native Web's `testID`) blocks like `data-ib-block`; `data-ph-mask`, class
  `ph-mask` and class `ph-sensitive` mask like `data-ib-mask`.
- Attributes in replay: `data-*` values are masked like text (a short lowercase word such as `open` or `dark` stays,
  so styles keep working), `<meta content>` is masked (CSRF tokens, keys) except `viewport`, `theme-color` and
  `color-scheme`, a cross-origin iframe's URL is masked like a link, and inline handlers, `nonce` and `srcdoc` are
  dropped.
- `blob:` and `data:` images and file inputs are always blocked in replay.
- Browser extensions' UI (a highlighter's tooltip, a coupon finder's bar) is blocked in replay: it is the visitor's
  tool, not your page. A shadow host is an extension's when IonBlink knows its name (Readwise, Grammarly, TopCashback,
  Gigabrain: an empty box in the replay), or when its shadow root loads a file from an extension (`chrome-extension://`,
  `moz-extension://`, `safari-web-extension://`) or opens with `:host > * { all: initial }` on a custom element your
  page didn't define (its shadow root is left out). Your own web components are recorded as they are.
- Image URLs: a path segment holding an email, a long token or id, a phone or card number is replaced by `:redacted`
  (a built asset's hashed name stays), so such an image doesn't show in the player. For images anyone may open whose
  names are ids (a map place's photos, a CMS's uploads), list their paths on your origin:
  `replay: { publicImages: ['/media/places/**'] }` (`*` is one segment, `**` any depth). In an `<img>` src or a srcset
  there, segments of letters, digits, `_` and `-` keep their ids; an API key or 9 digits in one is still redacted, any
  other segment is treated as usual, and query values are scrubbed. Not at the `text` level or inside masked regions;
  only your page's code can set it (remote config can't). Don't list private files: an id in the path is how they're
  reached.
- Images behind your login: the player loads images from IonBlink's origin without the visitor's cookies, so an image
  your API serves only to a signed-in visitor (an icon at `/api/icon/…`) is broken in the replay. List such paths on
  your origin and their pixels go into the recording instead: `replay: { inlineImages: ['/api/icon/*'] }` (the same
  patterns as `publicImages`, at most 20; off by default). Once an `<img>` there has loaded, it is drawn at most
  128 px on the long side (and at most twice its size on the page) and sent as a WebP data URL (PNG in Safari) of at
  most 16 KB in place of its URL, its srcset dropped; each URL is encoded once and copies reuse it, at most 256 KB of
  images go in one snapshot or change and 512 KB per page load, after which the URL goes as usual. Images over 2
  megapixels are never drawn. Not at the `text` level, inside masked or blocked regions or typed content, inside a
  `<picture>` or a frame, with a `crossorigin` attribute, or off your origin; a page's own `data:` and `blob:` images (upload previews) stay blocked. Only your page's code can set it.
  The pixels leave the browser, so list icons and logos, not people's photos or uploads.
- Signed image URLs (`?sig=…`, `?token=…`) keep their signature scrubbed, on purpose: a signed URL is a credential to
  the file for as long as it lives, and a replay outlives the visit. Such an image can't load in the player; list its
  path in `inlineImages` if its pixels may be recorded.

## First-party proxy

Serving the SDK and ingest from your own domain keeps requests same-origin (ad blockers, Safari ITP) and passes the
visitor's IP. Point the SDK at the path: `init('ib_pk_…', { apiHost: '/ib' })`, or
`<script src="/ib/sdk/v1.js" data-key="ib_pk_…" async>` (the SDK then sends to `/ib` by itself).

**Cloudflare Worker** on `example.com/ib/*`:

```ts
import { proxy } from 'ionblink-js/proxy'
export default { fetch: (req: Request) => proxy(req, { path: '/ib' }) }
```

**Next.js** route handler, `app/ib/[...path]/route.ts`:

```ts
import { proxy } from 'ionblink-js/proxy'
export const GET = (req: Request) => proxy(req, { path: '/ib' })
export const POST = GET
export const OPTIONS = GET
```

**Not a plain rewrite.** A Vercel or Next.js rewrite to another host forwards every request header, your site's
cookies included: the script load and `sendBeacon` are same-origin, so they carry them. `proxy()` forwards only
`/v1/*` and `/sdk/*` with `GET`, `HEAD`, `POST` and `OPTIONS`, never cookies or `Authorization`, strips `Set-Cookie` from
answers, and refuses bodies over 4 MB. It adds the visitor's IP (`x-ib-client-ip`) and country and region
(`x-ib-client-country`, `x-ib-client-region`, from `request.cf`, `x-vercel-ip-country`, `cf-ipcountry` or `x-nf-geo`),
which IonBlink needs for rate limits and the consent rule.

## Size and performance

| File | brotli | gzip | Loads |
|---|---|---|---|
| `v1.js` (core) | 10.76 KB | 11.82 KB | always, `async` |
| `x-<hash>.js` (signals, autocapture, vitals, offline queue, the replay controller) | 7.91 KB | 8.76 KB | when the core boots (idle) |
| `r-<hash>.js` (rrweb, masking, chunking) | 22.87 KB | 25.67 KB | only when this session is recorded, after the page's `load` event, at idle |
| `i-<hash>.js` (console and network capture) | 3.42 KB | 3.78 KB | loaded by the replay chunk, only when the site turned console or network capture on |
| snippet | 0.28 KB | 0.34 KB | inline |

CI fails when a file outgrows its budget (`scripts/size.ts`). How it stays out of your page's way:

- `init()` only checks the key and returns. Storage, the first page view, listeners and the config request wait for
  `requestIdleCallback` (at most 1 s); calls made meanwhile are queued with their timestamps. Leaving the page first
  still sends them.
- Listeners are passive. Scroll position is read once per frame in `requestAnimationFrame`, never inside an event
  handler, and nothing else reads layout while the page scrolls or the pointer moves.
- The page view goes as soon as the SDK boots; then events go out every 5 s or at 20 events, replay every 10 s, at
  most one request in flight per lane, each request gzipped (`CompressionStream`) when over 1 KB and at most 60 KB.
  Requests use `fetch` with `keepalive`; when the page is hidden or left, what is left goes by `sendBeacon`, and so
  does anything captured while it stays hidden, without waiting for the 5 s cadence. No synchronous XHR, ever.
- Failed requests back off exponentially (2 s to 5 min, with jitter, honouring `Retry-After`). Offline, nothing is
  tried (or beaconed) until the browser is back online; batches wait in IndexedDB for the next page if they must. A
  beaconed batch waits there too for 5 s; if the page was frozen meanwhile (Android drops such beacons) it is sent
  again (the server keeps one copy per batch id).
- Every SDK task is timed and reported in `perf` (total main-thread ms, longest task, tasks over 4 and 50 ms), so the
  SDK's own cost is visible per page. Failures are reported once per page as `$sdk_error` and never reach your code.

## What it stores

No cookies by default, and never a third-party cookie. Everything is first-party, on your origin, and keyed by a
short hash of your site key (`<h>` below). `basic` and `off` store nothing at all.

| Where | Key | What | Size |
|---|---|---|---|
| localStorage | `ib_<h>` | anonymous id, session id, session start and last activity, person id after `identify()` | ~150 B |
| localStorage | `ib_consent_<h>` | the consent choice and when it was made (kept 6 months) | ~40 B |
| localStorage | `ib_cfg_<h>` | the site's remote config (replay sampling, masking), so the next page needn't wait | ~200 B |
| sessionStorage | `ib_w_<h>` | this tab's window id and batch counters | ~90 B |
| IndexedDB | `ib-<h>` | batches that could not be sent yet (offline), dropped after 24 h | usually empty |
| cookie (only `storage: 'cookie'`) | `ib_<h>` | anonymous id, session id and last activity, so subdomains share a visitor; never the person | ~80 B |

`storage: 'cookie'` (with `cookieDomain: '.example.com'`) is the one way to get a cookie: first-party, `SameSite=Lax`,
`Secure` on https, a year. `storage: 'memory'` stores nothing and keeps ids for one page load. Lowering consent deletes
all of it.

## Debugging

`debug: true` (on by default on localhost, and with `?ib_debug=1` in the URL) logs what the SDK does. These say what to
fix even without it:

| Console says | Fix |
|---|---|
| `That does not look like a site key` | Copy the `ib_pk_…` key from Sites in the IonBlink app. |
| `That is a secret key: never put one in a page` | You pasted a server key (`ib_sk_…`). The SDK refuses to start. Revoke it in Sites and use the site key. |
| `Your Content-Security-Policy blocked https://api.ionblink.com` | Add it to `connect-src`, and `https://cdn.ionblink.com` to `script-src`, or use a first-party proxy. |
| `IonBlink refused events (403)` | Add your origin to Allowed origins in Sites (staging and preview hosts too), or turn capture on. |
| `IonBlink refused events (401)` | The key is unknown: check for a typo or a deleted site. |

`ionblink.state()` shows the mode, masking level and replay state; `ionblink.ids()` shows the ids (undefined until
consent allows storage).

## Verified people

Any page can call `identify()` with any id, so IonBlink shows an id the browser set as *claimed*. It turns *verified*
when your server binds the session after sign-in, with [ionblink-node](https://github.com/Winding-Labs/ionblink-node)
and a secret key:

```ts
// in the page: send the session's ids with the sign-in request
await fetch('/api/login', { method: 'POST', headers: { ...ionblink.headers(), 'content-type': 'application/json' }, body })

// on your server, once sign-in succeeded (userId from your own session, never from the request body)
ib.identify({ userId: user.id, ...whoFrom(req.headers) })
```

If your API is on another origin, allow `x-ionblink-anon, x-ionblink-session` in its CORS allowed headers.

## Development

```sh
bun run check     # typecheck, tests, build, size budgets
bun run demo      # mock ingest + demo pages on http://localhost:8787, batches printed as they arrive
bun run verify    # the same pages in headless Chrome (system install): every install path, no secret in any lane
```

The wire format is in [`PROTOCOL.md`](../../PROTOCOL.md). `src/protocol.ts`, `scrub.ts`, `props.ts` and `rage.ts` are
generated from `packages/shared`: edit them there and run `bun run sync` from the repository root.
