# IonBlink wire protocol, v1

What the IonBlink SDKs send (`ionblink-js`, `ionblink-react-native`, and the server lane of
[`ionblink-node`](https://github.com/Winding-Labs/ionblink-node)), and what IonBlink's ingest at
`https://api.ionblink.com` accepts. The types in [`packages/shared/src/protocol.ts`](packages/shared/src/protocol.ts)
are the contract; this page explains them. `bun run sync` copies that file into each SDK and CI fails on drift.
IonBlink's API keeps its own copy, and its CI checks it against this one, `PROTOCOL_VERSION` included.

Two kinds of key:

- **Site keys** (`ib_pk_…`) are public and write-only. They belong in pages and apps, and prove nothing secret.
- **Secret keys** (`ib_sk_…`) belong to one site's servers. An admin creates and revokes them in Sites; IonBlink keeps
  only their hash. They must never reach a browser: ingest refuses one sent from a browser, and the SDKs refuse to
  start with one there.

## Routes

| Request | Who | Body |
|---|---|---|
| `POST /v1/batch?k=<key>&lane=events[&z=gzip]` | web | `WebBatch` JSON, gzipped when `z=gzip` |
| `POST /v1/batch?k=<key>&lane=replay[&z=gzip]&s=<session>&w=<window>&q=<seq>&b=<batch>` | web and React Native, replay | `ReplayChunk` JSON, gzipped when `z=gzip` (React Native: never, Hermes has no `CompressionStream`) |
| `POST /v1/batch?k=<key>&lane=basic` | web and mobile in `basic` mode | `BasicBeacon` JSON, never gzipped, no ids |
| `POST /v1/batch` with `X-IonBlink-Key: <key>` | React Native / Expo | `MobileBatch` JSON; `Content-Encoding: gzip` when the runtime has `CompressionStream` |
| `POST /v1/batch` with `Authorization: Bearer <secret key>` | servers (`ionblink-node`) | `ServerBatch` JSON, one person per request; `Content-Encoding: gzip` when the runtime has `CompressionStream` |
| `GET /v1/config/<key>` | web and mobile | answers `RemoteConfig` |
| `GET /sdk/v1.js`, `/sdk/x-<hash>.js`, `/sdk/r-<hash>.js`, `/sdk/i-<hash>.js` | browsers | the CDN build (`packages/browser/dist`) |

Ingest should read the key from `k` or `X-IonBlink-Key`, the encoding from `z=gzip` or `Content-Encoding: gzip`, and
parse `text/plain` and `application/json` bodies the same way.

**Why `text/plain` on the web.** It is a CORS-simple request: no preflight, and it works from `pagehide` with
`fetch(keepalive)` and `sendBeacon`. So ingest must not require `application/json`.

**Why the ids repeat in the replay query.** Ingest can route the replay bytes (to R2, by session) without gunzipping
them. `s`, `w`, `q` and `b` always equal the body's `session`, `window`, `seq` and `batch`.

## Server lane (`ionblink-node`)

`POST /v1/batch` with `Authorization: Bearer ib_sk_…` and `Content-Type: application/json`. No CORS headers are sent
and a request carrying browser-only headers (`Sec-Fetch-*`) is refused with 403, so a secret key can't be used from a
page.

```json
{ "v": 1, "lane": "server", "batch": "0193…", "sent_at": 1764600000000,
  "sdk": { "name": "ionblink-node", "v": "0.1.0" },
  "person": "u_123", "anon": "6f1c…", "session": "0193…",
  "events": [{ "t": 1764599999000, "e": "Order Completed", "p": { "revenue": 49, "currency": "USD" } },
             { "t": 1764599999001, "e": "$set", "p": { "id": "u_123", "plan": "pro" } }] }
```

- One person per request: `person` (your user id, 1-200 characters, never an email), and/or `anon` + `session` from
  the browser's or app's `ids()`. At least one of `person` and `anon`; `session` needs `anon`.
- Events are app events (names that don't start with `$`) or `$set`. Other `$` names are dropped and counted.
- Same answers, limits (200 events, 60 KB as sent), idempotency (`batch`) and retry rules as the other lanes.
- **How events land.** With `anon` + `session`, they join that session while it is open, if `anon` is that session's
  on the key's site (otherwise nothing joins). With only `person`, they join a session the server bound to the person,
  else the one open session whose browser claims them, else none: any page can claim any user id, so with several
  claimants they attach to nobody. Server events never start a session of their own, so they never count as a visit
  or start an AI look. Events with no live session to join are kept in the raw store (7 days) for now.
- **Verified people.** `person` together with `anon` binds that session to the person, and IonBlink shows them as
  *verified*; the server's person replaces whatever the browser claimed (a different one is flagged). An id that only
  the browser or app set (`identify()`, `set()`) is *claimed*. The browser and app send their ids to the site's server
  with `headers()` (`x-ionblink-anon`, `x-ionblink-session`), and ionblink-node reads them with `whoFrom()`.

## Headers ingest and the CDN must send

- `POST /v1/batch` and `GET /v1/config/*`: `Access-Control-Allow-Origin: *` (or the allowed origin), and
  `Access-Control-Expose-Headers: Retry-After` so the browser SDK can read the retry delay.
- Browsers never preflight the web SDK: cross-origin requests are `text/plain` with no custom header (it adds
  `x-ib-origin` only on same-origin proxy requests). Native apps don't do CORS. Only the React Native SDK running on
  the web (Expo web) preflights, for `X-IonBlink-Key`: answer `OPTIONS` with
  `Access-Control-Allow-Headers: content-type, content-encoding, x-ionblink-key, x-ib-origin`.
- `/sdk/*.js`: `Access-Control-Allow-Origin: *`. The core loads its two lazy chunks with Subresource Integrity and
  `crossorigin="anonymous"`; without that header the browser refuses them (replay then reports `load_failed`).
- `/sdk/v1.js` is the moving "latest v1" URL: a short cache (5 minutes). `x-<hash>.js` and `r-<hash>.js` are
  content-addressed: cache them for a year, `immutable`.

## Answers

| Status | SDK does |
|---|---|
| any 2xx (ingest answers 202) | done. The body may be a `BatchAnswer`: `{ flush_s?, replay?: 'off' }` |
| 400 | drops the batch (counted in `perf.dropped`) |
| 401, 403 | stops sending for this page load (bad key, origin not allowed, site off) |
| 413 | splits the batch in half and sends both; a single item it can't split is dropped (counted) |
| 429, 5xx, network error | retries the same batch (same `batch` id) with backoff: 2 s × 2ⁿ, ±50% jitter, at most 5 minutes, honouring `Retry-After` seconds. After 8 tries the batch stays in the offline queue (IndexedDB) for the next page. |

`BatchAnswer.flush_s` (seconds, clamped to 2..60 by the SDK) stretches the events cadence; replay then flushes every
max(10, 2 × `flush_s`) seconds. `replay: 'off'` stops replay for the rest of the session (quota).

## Batching

- Events are always coalesced: one request every 5 s, or as soon as 20 events wait, or when the page is hidden or left.
  The page's first batch (its `$page`) goes at once, so a visit that ends in a second still starts a session. While the
  page stays hidden, what it captures (such as an event from the page's own hide handler, which runs after the SDK's)
  goes at once (a 0 ms timer), by beacon: a phone may never run a background tab's 5 s timer. Replay chunks go every
  10 s. There is never one request per event.
- At most one keepalive request is in flight per lane.
- Every request body is at most **60 KB as sent** (gzipped when `z=gzip`): one Cloudflare Queues operation. A bigger
  batch is split in half before sending. Only a single event bigger than 60 KB (a huge full snapshot) goes alone, by
  plain fetch (keepalive takes 64 KB at most): it waits in the offline queue until it's through, and on the replay
  lane (web, since 0.1.15) doesn't hold the lane, so the chunks behind it go meanwhile and can arrive before it. Order
  replay chunks by their events' timestamps, not by arrival. Events batches keep their order.
  Ingest takes such a replay body up to 2 MB as sent: past 120 KB (more than a queue message holds) it writes the body
  to R2 itself as a one-item raw segment and queues only a pointer. Past 2 MB it answers 413 and the item is dropped.
- At most 200 events per batch.
- When the page is hidden or left (`visibilitychange` to hidden, `pagehide`) the SDK sends what is left with
  `sendBeacon`, events batches before replay chunks. Those bodies are **not** gzipped (no `z`): there is no time to
  compress. Ingest must accept both. Offline (`navigator.onLine === false`) it beacons nothing: the batches wait in
  the offline queue (written as they are queued, since a write at `pagehide` may never land).
- A beacon the browser took is not known to have arrived (Android Chrome takes them offline or about to freeze and
  drops them). The web SDK keeps the batch, in memory and in the offline queue, marked, for 5 s. If the page wasn't
  frozen meanwhile (no `freeze` event, and the check ran on time) the beacon counts as delivered; after a freeze the
  batch goes again by fetch with the same `batch` id. A `freeze` right after a `pagehide` into the back/forward cache
  doesn't count: those beacons go from the browser. The next page load of the site sends what the offline queue
  holds, beaconed batches it never confirmed included, with the same ids.

## Idempotency and ordering

- `batch` is a UUIDv7 and the idempotency key. A retried batch keeps it; a beacon of a batch that a fetch already
  delivered repeats it, and so does a beaconed batch sent again because nothing confirmed it. **Ingest must drop a batch id it has already accepted** (the queue consumer can dedupe per
  `(site, batch)` for a day).
- `seq` counts per (session, window, lane) from 0, +1 per batch. A gap means a batch is in flight or lost. After a
  split the second half gets a new `batch` and the next free `seq`, so `seq` is unique but not always in time order:
  order by event `t`.
- `sent_at` is the client clock at this send attempt; ingest corrects skew with `receive_time - sent_at`. Event `t` is
  client milliseconds since the epoch.

## Envelope (every `WebBatch`, `ReplayChunk` and `MobileBatch`)

| Field | Meaning |
|---|---|
| `v` | 1 |
| `batch` | UUIDv7, the idempotency key |
| `sent_at` | client ms at this attempt |
| `sdk` | `{ name: 'ionblink-web' \| 'ionblink-react-native', v: '0.1.0', dist?: 'cdn' \| 'npm' }` |
| `anon` | UUIDv4 anonymous id in first-party storage; new on `reset()` |
| `person` | the `id` from `identify()`/`set()`, until `reset()` |
| `session` | UUIDv7; new after 30 min without activity, after 24 h, and on `reset()`. Web activity is the visitor's input (pointer, keys, wheel, the page's scroll), page views and `event()` calls, and only while the page is showing: `set()`/`identify()`, `$error`, `$signals`, `$vitals`, `$page_leave`, `$replay` and anything from a hidden page are passive. They go under the current session id and never extend or start one, so a background tab's timer can't keep a visit alive; once the session has ended (30 idle minutes or 24 h, as every tab sees it), they are dropped rather than sent under the ended id |
| `window` | web: UUIDv7 per browser tab (sessionStorage); React Native replay: UUIDv7 per app launch |
| `seq` | see above |
| `mode` | `full` or `replay` |

`WebBatch` adds `context` (on the first batch of each page view and whenever it changes), `events`, `perf` (the
SDK's own cost on the page so far, on batches cut when the page is hidden or left, or on `flush()`), and `hidden`
(see below). `ReplayChunk` adds `replay`: rrweb 2.x events, already masked in the browser or on the phone
([Phone replays](#phone-replays-ionblink-react-native)), with console lines and requests among them as plugin events
when the site turned those on ([Console and network](#console-and-network)). `MobileBatch` adds `context` (first
batch of a session, then on change) and `events`.

**`hidden: true`** (web, since 0.1.4) marks an events batch cut while the page was hidden: the batch the hide itself
sends (`visibilitychange` to hidden, with that page's `$signals` and, once, `$vitals`), and any batch of events captured
while the page stays hidden. A batch cut while the page is visible has no `hidden` field. Mobile Safari and Chrome often
hide a tab, then freeze or kill it, without a `pagehide`, so there is no `$page_leave`; the server can end a session
whose tab has been hidden for a while. Read it per tab (`window`), by `seq`: the tab's latest batch decides, and a later
batch without `hidden` means the visitor is back. Older SDKs never send it. Their hide batch is the one with `perf`, no
`$page_leave` and `$signals` or `$vitals` last; `flush()` also adds `perf`, so it's only a hint. A tab opened in the
background sends `hidden: true` from its first batch: it hasn't been seen, so it hasn't left. Nothing is sent when
nothing is queued at the hide (before the extras chunk loads, or with `$signals` turned off).

**Visibility markers in the replay** (web, Unreleased). The recorder writes rrweb Custom events into the stream when
the tab hides and when it's visible again, as PostHog's recorder writes "window hidden" / "window visible":

```json
{ "type": 5, "timestamp": 1764720000000, "data": { "tag": "$hidden", "payload": {} } }
{ "type": 5, "timestamp": 1764720360000, "data": { "tag": "$visible", "payload": {} } }
```

`$hidden` is the last event of the chunk the hide itself sends (beaconed with the hide's events batch). Replay stops
60 s into a hide and starts a new recording (meta and full snapshot) on return; that recording's first event after its
full snapshot is `$visible`. A recording that starts in a hidden tab (also a restart there: a masking change, another
person signing in) begins with `$hidden`. A player skips from
`$hidden` to the next `$visible` (or the next full snapshot) instead of showing a frozen frame; a `$visible` with no
`$hidden` before it means nothing. Older SDKs write neither.

**More than one full snapshot per recording** (web, Unreleased). Besides the one at the start (and a new recording at
a rotation, a sign-in as another person, a masking change or a return from the back/forward cache), the recorder
takes a fresh meta and full snapshot (rrweb's checkout, in a chunk of its own) once, 1 s after the first mutations
that add more nodes than the first snapshot had (an app shell, then its first render; only in the page load's first
recording, within its first 30 s), and every 5 minutes while the tab is visible and the visitor clicked, typed or
scrolled since the last one, until half the page's replay budget is used (full snapshots counted at their real
length). A player starts from the latest
full snapshot it has, so a lost chunk blanks the replay until the next one, not for the rest of the page.

## Phone replays (`ionblink-react-native`)

The same `ReplayChunk` on the same lane, so the rrweb player plays it unchanged. The frames are screenshots masked on
the phone by the package's native module, one pixel per point, WebP (JPEG on iOS when the app lacks libwebp). At
`off` (0.1.4 and later) only secrets are masked: password, one-time-code and card fields, text that reads as an API key,
token, card number, IBAN or SSN, and views marked `ionblink-no-capture` with everything below them. At `inputs` and
above, also every text input, sensitive field, web view, map, video, GPU-drawn view, PDF, native chart, SwiftUI and
Compose view; text and images at the `controls` and `text` levels, which `ionblink-unmask` can lift for plain text and
images only; any other unknown leaf view at `text`:

1. Meta (`type: 4`) `{ href: <route pattern>, width, height }`, the screen in points.
2. Custom (`type: 5`) `{ tag: 'ib.mobile', payload: { v: 1, platform: 'ios' | 'android', format: 'image/jpeg' |
   'image/webp', mask: 'off' | 'inputs' | 'controls' | 'text' } }` (`MobileReplayMark`; 0.1.2 and 0.1.3, or 0.1.4's JS on
   an older native module, send `off` as `inputs`): the server's sign that the frames
   are pictures, not a page's DOM.
3. Full snapshot (`type: 2`): a document whose body holds one `<img>` (node id 8) the size of the screen, its `src` the
   frame as a `data:` URL. Again at a screen change, a rotation, a return from the background and at least every 60 s.
4. Each later frame: a mutation (`type: 3`, source 0) of that `<img>`'s `src` attribute only.
5. Touches: `MouseInteraction` TouchStart (7) and TouchEnd (9), and `TouchMove` (source 6) positions at most every
   50 ms, in points, `id` 8. Never on views marked `ionblink-no-capture` or on secure fields.
6. Custom `$screen { name }` at each screen change.

The phone sends replay only when `replay.on` isn't false and the session samples in (`replay.sample`, the same
`sampledIn` as the web), and stops at `replay: 'off'` in an answer. How often and how well it looks comes from
`replay.phone` (`PhoneReplayConfig`: `frame_ms`, `idle_ms`, `quality`, `max_width`, `budget_ms`; defaults 1000, 8000,
0.4, 480, 20; clamped by `phoneKnobs` in `consent.ts`), so a server change reaches apps already in the stores. Chunks are plain JSON (`Content-Type: application/json`) on the query form of the route
(`k`, `s`, `w`, `q`, `b`). The `MobileBatch` `context.replay` says `{ on: true }` or `{ on: false, off_reason }`.

**`context.replay.off_reason`** (`ReplayOffReason`, web and phone) is why the page isn't recording: `mode` (the
page's own `mode` is below `replay`; on web SDKs before 0.1.15 also the next two), `consent` (the visitor chose less
than replay), `gpc` (the browser sends Global Privacy Control, which caps capture at `full`), `sampled_out`,
`remote_off` (the site's replay setting is off), `no_config` (the config didn't arrive: replay fails closed; the web
SDK asks again 5 s and 20 s later since 0.1.15, also when the first request hangs past 3 s), `killed`, `crawler`, `blocked_path`, `dom_too_large`, `budget`,
`load_failed`, `unsupported`. A page's first batch says `mode` while the mode is `replay`: the recorder starts after
the load event, so it means "not started yet".

## Events

`{ t, e, p? }`. App events from `event(name, props)` have a name of 1-64 characters that never starts with `$`;
property values are JSON, strings cut to 1,024 characters, at most 50 properties. System events (`SystemEvents` in
`protocol.ts`):

| Event | Payload |
|---|---|
| `$page` | `path`, `from?`, `nav` (`load`, `push`, `replace`, `pop`, `hash`, `bfcache`, `manual`), `nav_type?` (a `load`'s way in, the browser's `PerformanceNavigationTiming.type`: `navigate`, `reload`, `back_forward`, `prerender`; web, since 0.1.18), `title?`, `props?` |
| `$page_leave` | `path`, `ms`, `engaged_ms?`, `scroll_pct?` (the page's deepest scroll; when the page itself never scrolled, that of its tallest scrolled container at least half the viewport tall) |
| `$set` | `id?`, `email?`, `name?`, traits |
| `$consent` | `mode`, `analytics`, `replay`, `source?` |
| `$click` | `x`, `y`, `target?` (`Target`: tag, masked text, label, role, short selector, masked href, rect) |
| `$rage_click` | `n`, `x`, `y`, `target?` (3 or more clicks within 1 s and 30 px) |
| `$dead_click` | `target?` (a link or button click with no DOM change, scroll, selection or navigation for 2.5 s) |
| `$field` | `action` (`focus`, `blur`, `change`: a select, checkbox or radio choice made), `field: { type, label?, name?, sensitive? }`; never a value |
| `$form_start`, `$form_submit` | `form?`, `action?`, `fields`, `types`; never values |
| `$copy` | `target?` (where the copied text was: the element holding the selection, or the field), `chars`, `cut?`; never the text; not from a never-captured field |
| `$paste` | `field: { type, label?, name? }` (a field or a rich editor, `editor`); never what was pasted; not into a never-captured field |
| `$key` | `key` (`enter`, `escape`, or a Cmd/Ctrl shortcut: `meta+k`, `ctrl+shift+p`, `meta+enter`), `field?`; never a character typed without Cmd or Ctrl (AltGr isn't a shortcut), nothing in a never-captured field, never Cmd/Ctrl+C, V or X (their own events); at most 100 of each a page |
| `$error` | `kind` (`js`, `promise`, `csp`: an enforced policy's block, never a report-only one), `type`, `message` (scrubbed), `source?`, `stack?`, `n?` (repeats so far), `fatal?` (mobile) |
| `$vitals` | `lcp?`, `lcp_el?` (the largest paint's element, a short selector), `inp?`, `cls?`, `fcp?`, `ttfb?` |
| `$signals` | `Sig`: per-page agent-signal aggregates (below) |
| `$replay` | `state` (`started`, `stopped`), `reason?` |
| `$sdk_error` | `where`, `type`, `message`, `n`: an SDK-internal error, once per page |
| mobile | `$screen`, `$app_open`, `$app_background`, `$app_install`, `$app_update`, `$tap`, `$rage_tap` |

**`$signals`** is sent on hide, on `pagehide`, at each SPA page change and every 30 s while there is new input. It is
counts, medians and coefficients, never coordinate streams: pointer moves and steps resampled to 10 Hz, flicks,
direction entropy, approach straightness and turning, click offset from the target's centre, press and hover times,
wheel notches of exactly 100 px, page scrolls (`scrolls`), bursts and jumps, scrolls inside elements (`inner_scrolls`,
optional: scroll events that moved an element other than the page vertically, at most one a frame, within 1 s of
pointer, key or wheel input or of that element's last counted scroll (a page scrolling itself isn't counted); absent from older
SDKs; apps that scroll a div, such as React Native Web, have `scrolls` 0 and their scrolling here), key counts and inter-key timing (never keys, and not even
counts inside password, email, card or phone fields), paste and insert counts, the share of trusted events, action
times (`acts`, at most 200), hidden time, and the page's deepest scroll and engaged time so far (`scroll_pct`,
`engaged_ms`, as `$page_leave` has them, for a page hidden for good without a pagehide). `context.automation` adds
page-constant hints: `webdriver`, headless tells, the DevTools-protocol probe (`cdp`), automation globals,
`hidden_at_start`. The client never labels a visitor; the server decides.

## `basic` mode

Before consent in the EEA, UK, Switzerland and Quebec (decided by the remote config, guessed from the time zone until
it arrives), or with `requireConsent: true`, the SDK stores nothing, reads nothing from the device beyond the consent
choice, and sends one `BasicBeacon` per page or screen when it is left or hidden:

```json
{ "v": 1, "lane": "basic", "sdk": { "name": "ionblink-web", "v": "0.1.0", "dist": "cdn" },
  "page": "/pricing", "view": 1, "ref": "https://news.example.com", "utm": { "source": "hn" },
  "names": { "signup_started": 2, "$click": 5 }, "err": 0 }
```

No ids, no timestamps, no context. `view: 0` is a follow-up beacon for the same page (more event names). The server
derives country, device class and bot flags from the request and keeps only aggregate counters.

## Remote config: `GET /v1/config/<key>`

```json
{ "region_requires_consent": true, "replay": { "sample": 0.25, "on": true, "mask": "controls",
  "mask_selectors": [".account"], "block_selectors": ["#map"], "console": true, "network": false },
  "kill": false, "ttl_s": 300, "flush_s": 5, "auto": { "vitals": false } }
```

- `region_requires_consent` comes from the visitor's country (EEA with the EU outermost regions and Åland, UK, CH,
  Quebec, or unknown = `true`). Through a first-party proxy (any `apiHost`) the request's country is the proxy's, so
  the proxy forwards the visitor's (`x-ib-client-country`; none = `true`) and the web and React Native SDKs only let
  the answer raise the timezone guess, never lower it.
- `replay.sample` (0..1) decides by `fnv1a(session id)`; absent means 0: replay fails closed.
- `replay.console` and `replay.network`: only `true` turns either on (the site's setting in IonBlink, off by default),
  and only in a session that is recorded. The page's `replay: { console: false }` or `{ network: false }` init option
  wins.
- `kill`: `true` stops the SDK, or a list of `{ sdk?, versions?, what? }` entries; `versions` are exact (`0.1.0`) or
  prefixes ending in `*` (`0.1.*`); `what` is `replay` (default), `auto` or `all`.
- The SDK parses it with hand-written guards. It can only make the SDK quieter or more private, with two exceptions the
  site's owner sets in IonBlink: `replay.console` and `replay.network` (each change audited) add console lines
  and request timings to sessions that are recorded anyway. They load the SDK's own inspector chunk, from where the
  other chunks load and with integrity, and the page can refuse them. `replay.mask` is the site's masking level: it
  decides when the page sets no `mask` (so `off` records input values), and only raises a level the page set. Remote
  config never changes where data goes, never loads code from anywhere else, never lowers a page's own level, and
  never uncovers the never-captured fields or marked elements.
- Cached for `ttl_s` (default 300 s) in localStorage when the visitor may be stored. A phone asks again when the app
  returns to the foreground with a config older than `ttl_s`, and drops unsent replay when a kill or `replay.on:
  false` stops it.

## Console and network

When the site turned them on (remote config `replay.console`, `replay.network`) and the session is recorded, the
inspector chunk adds rrweb plugin events (type 6) to the replay lane, between the recording's own events. The replay
chunk loads it (`i-<hash>.js` from the same folder on the CDN, with integrity; a dynamic import in the npm build), so a
page whose site leaves both off never downloads it. Nothing new goes on the events lane.

**Console** follows rrweb's console plugin (`rrweb/console@1`):

```json
{ "type": 6, "timestamp": 1796185390894,
  "data": { "plugin": "rrweb/console@1",
            "payload": { "level": "error", "trace": ["at pay (https://shop.example.com/app.js:10:5)"],
                         "payload": ["\"Error: payment widget failed\""] } } }
```

- `level`: `log`, `info`, `warn` or `error`. Uncaught errors and unhandled rejections are `error` lines whose first
  argument is the SDK's own `"Uncaught"` or `"Uncaught (in promise)"`, then the error (`"TypeError: x is undefined"`),
  so the arguments joined by spaces read as a browser's console shows them.
- `payload`: each argument as JSON text. A string argument is a JSON string (`"\"hello\""`). Only plain objects and
  arrays are opened, at most 3 deep and 20 keys or items wide (`"[Object]"`, `"… 30 more keys"`, `"[Circular]"`);
  anything else is its class name (`"[SyntheticEvent]"`, `"[Location]"`), a typed array its length
  (`"Uint8Array(4096)"`), a DOM node its tag (`"<div>"`), a function `"ƒ name"`. All the arguments together are at
  most 2,000 characters; a cut argument ends in `…` and is no longer valid JSON, so a reader shows it as text.
- `trace`: an error's stack frames, at most 10, URLs without query or fragment, scrubbed; `[]` for other lines. Frames
  are code locations, but a page can put any text in one: show them as text.
- Masked before it leaves, each string raw (before it is cut or JSON-escaped): values under keys that name a secret
  (password, token, secret, auth and authorization, bearer, cookie, session id and sid, csrf, signature, card, CVC,
  IBAN, SSN, OTP, email, phone, API key) become `"********"`; a credential after an auth scheme (`Bearer …`,
  `Basic …`) is starred; a URL loses its query and fragment; and the same scrubber as page text runs on every string and
  key (emails, card and phone numbers, IBANs, SSNs, JWTs, API keys, long tokens). At the `text` mask level every
  character of the page's text is starred, as the replay shows it; only the SDK's `"Uncaught"` words stay. The SDK's
  own `[ionblink]` lines are not recorded.
- `timestamp` is when the line was logged.

**Network** is IonBlink's shape, modelled on rrweb's network plugin (`rrweb/network@1`): fetch and XHR only, never a
header or a body.

```json
{ "type": 6, "timestamp": 1796185390946,
  "data": { "plugin": "rrweb/network@1",
            "payload": { "requests": [ { "url": "https://shop.example.com/api/orders/42", "method": "POST",
              "initiatorType": "fetch", "status": 200, "startTime": 1796185390895, "endTime": 1796185391012,
              "transferSize": 311, "encodedBodySize": 11, "timing": { "dns": 3, "connect": 18, "tls": 11,
              "wait": 74, "download": 2 } } ] } } }
```

| Field | Meaning |
|---|---|
| `url` | Origin and path. The query and fragment are dropped (the page's `replay.network.keepParams` stay, values scrubbed); a path segment carrying an email, a long id or a token is `:redacted`; credentials in a URL never appear. A `data:` or `blob:` URL is its scheme alone. |
| `method` | Upper case; absent on a request from before capture started. |
| `initiatorType` | `fetch` or `xmlhttprequest` |
| `status` | HTTP status; `0` when there was no readable response (failed, aborted, timed out, or an opaque `no-cors` answer) |
| `error` | `failed`, `aborted` or `timeout`, when there was no response |
| `startTime`, `endTime` | Epoch ms. The event's `timestamp` is when it was sent, after the request ended; `startTime` places the request. |
| `transferSize`, `encodedBodySize` | Bytes, from the browser's resource timing (0 when cached, or cross-origin without `Timing-Allow-Origin`) |
| `timing` | Ms per phase (`dns`, `connect`, `tls`, `wait` for the first byte, `download`), when the browser exposes them; zero phases are left out |
| `isInitial` | `true` for the page's fetch and XHR from before capture started, read once from the browser's resource timing buffer (at most 50): only on the page the visitor landed on (not after an in-app navigation) and only when the recording didn't wait for the visitor's consent |

The SDK's own requests are never recorded: anything to `api.ionblink.com` or `cdn.ionblink.com`, and its ingest and
config requests through a first-party proxy (`…/v1/batch?k=…&lane=…` whatever the key, `…/v1/config/ib_pk_…`, at any
path or host).

The fetch wrapper hands the page a promise that settles as fetch's did (a failure nobody handles still reaches the
page's `unhandledrejection`); XHR listeners go on once per XHR object, however often the page reuses it. The site's
switch is read again on every line and request: when a later config turns capture off (the next page load, at most
`ttl_s` after the change), recording stops on that page.

**Limits**, per page load: 1,000 console lines (400,000 characters) and 1,000 requests. Each stream takes 20 a second
after a burst of 100; what's skipped or stopped is said in one `warn` line starting with `[ionblink]`, so a gap is
never silent. Anyone with a site's public key can send these events, so the client's masking and limits prove nothing
about what arrives: ingest and the player treat them as untrusted input like the rest of the replay. Check `level`
against the four values (never index an object with it), bound every string and list, render everything as text
(never markup, never a link: a `url` or a frame can be anything, `javascript:` included), and never evaluate a
`payload`. The `[ionblink]` lines are not authenticated either.

## Privacy guarantees ingest can rely on

- Password, card, one-time-code, PIN, secret- or token-named and hidden fields are never captured: no value, no
  length, no key timing, in no lane. Replay shows them as a fixed `********`. A `tel` field with no sign of a phone
  (autocomplete `tel`, phone/mobile/tel in its name or id) counts as a code box, as does a field named for an email or
  phone and a code or PIN (a phone also a verification), or a `tel` field named for a code. Email and phone fields are kept out the same way in autocapture and at every
  masking level but `off`, where a replay records them as typed.
- Text is scrubbed of card numbers (Luhn, and card-shaped digit groups), IBANs, SSNs, JWTs, API keys and long tokens
  before it leaves the browser, at every masking level, and of emails and phone numbers too everywhere but a replay at
  `off` (its page text, text-like attributes and typed values: the page as people see it; link targets and image URLs
  keep the full scrub). Page URLs keep only `utm_*`, ad click ids and site-listed query keys;
  other values become `*`, and path segments carrying an email or a long id become `:redacted`.
- Replay attributes: inline handlers dropped, links masked like page URLs, `src`/`srcset` scrubbed, `data-*` and
  `title`/`alt`/`aria-label`/`placeholder` masked like text (at `off`: only secrets scrubbed, as in page text). `blob:` and `data:` images and file inputs are blocked.
- Masking levels: `off` (only the secrets above and marked elements), `inputs` (also every input value), `controls` (all
  text except control labels), `text` (all text and images). The site's setting (`replay.mask` in /v1/config, `off`
  for a new site) decides when the page sets no `mask`; a page's `mask` is a floor it can only raise. Before the config
  is known the web SDK uses `inputs`, a phone `text`. An SDK that predates `off` ignores it and keeps its own default.

## First-party proxy

Requests through a site's own proxy (`apiHost: '/ib'`, or `<script src="/ib/sdk/v1.js">`) carry the browser's
`Origin` as `x-ib-origin`, the visitor's IP as `x-ib-client-ip`, and their country and region as `x-ib-client-country`
(ISO 3166-1) and `x-ib-client-region` (such as `QC`), all set by `ionblink-js/proxy`. Ingest checks allowed origins
against `x-ib-origin`. It counts the forwarded headers only on a proxied request (no `Origin`, no `Sec-Fetch-Site`,
`x-ib-origin` set) and ignores them on a direct one, so a browser never picks its own rate-limit bucket or country:
rate limits go per visitor IP under a cap per proxy IP, and the consent rule takes the forwarded country only with an
allowed `x-ib-origin`, asking when there is none.
