# Changelog: ionblink-js

## 0.1.19 - 2026-12-05

Replays leave out the UI browser extensions put into pages. It is the visitor's tool, not the site, and it was most of
what IonBlink stored: Readwise's highlighter (`<readwise-tooltip-container>`: 8 inline PNGs, fonts and 315 KB of CSS in
its shadow root, recorded again in every full snapshot) was 66.5% of stored replay bytes in a 42-session production
sample, and one session went 12.6 MB -> 0.30 MB without it.

- Blocked by name, before rrweb reads them: Readwise, Grammarly (`grammarly-desktop-integration`), TopCashback
  (`#tcb-extension-us-wrapper`) and Gigabrain (`#gigabrain-shadow-global`), the extensions IonBlink's own replays held.
  Each is an empty box of the same size, as a blocked element is.
- Found by what they load: a shadow host whose root links a file from an extension (`chrome-extension://`,
  `moz-extension://`, `safari-web-extension://`) or whose first sheet's first rule points at one, or whose first rule
  is the reset an extension puts between the page's CSS and its own, `:host > * { all: initial }`, on a custom element
  the page never defined (content scripts can't define custom elements; a site's components are defined, and a site's
  widget on a `<div>` needs more than the reset). Its shadow root is left out; the element and its light DOM stay. A site's own web component can't load an extension's file, so it is
  recorded as before. At most 3 elements and one rule (never an `@media` body) are read per shadow host.
- Nothing added later into a blocked shadow root is sent: rrweb leaves a blocked host's shadow root out of a snapshot
  but recorded nodes added straight into it afterwards (Readwise adds its stylesheet after its host). This holds for a
  site's own `data-ib-block` shadow host too, while it is blocked; an element the site blocks only for a while (a lazy
  image's `data:` placeholder) records as before once it isn't. An extension's adopted (constructable) style sheets,
  sent again with every full snapshot, are dropped too.
- In headless Chrome, a page with four such extensions (8 inline PNGs and 40 KB of rules each) sent 671.5 KB of replay
  with 0.1.18 and sends 2.1 KB, against 1.9 KB for the page without them, at 1440 px and at 390 px.
- Replay chunk +~680 bytes (25.86 KB brotli).

## 0.1.18 - 2026-12-05

- A full page load's `$page` (`nav: 'load'`) carries `nav_type`, the browser's own navigation type
  (`PerformanceNavigationTiming.type`: `navigate`, `reload`, `back_forward`, `prerender`). A Back press or a reload that
  loads a whole page was indistinguishable from the site redirecting: IonBlink's review read two Back presses after a
  lesson as "the app sent them back to Start free". SPA navigations (`push`, `replace`, `pop`, `hash`) and pages from
  the back/forward cache (`bfcache`) already said how they came, and carry no `nav_type`.
- Core +30 bytes (11.06 KB brotli).

## 0.1.17 - 2026-12-05

Replays at masking level `off` (every site's default) show the page as people see it and what they type (owner,
2026-12-05: "make sure no masking is happening"):

- Page text, text-like attributes (`title`, `alt`, `placeholder`, `aria-*`, `data-*`) and typed values keep emails and
  phone numbers. A site's own `hello@…` link text in the footer and its SMS number were starred on every page of every
  site at `off`. Link targets (`mailto:`, `tel:`) and image URLs keep the full scrub.
- Email and phone fields record as typed at `off`, like any other field; they were a fixed `********`. A `tel` field
  with no sign of a phone (autocomplete `tel`, phone/mobile/tel in its name or id) stays a code box at every level:
  sites give CVC, code and PIN boxes `type=tel` for the number pad. So does a field named for an email or phone and a
  code or PIN (a phone also a verification), and a `tel` field named for a code (`email_code`, `phoneVerificationCode`,
  `mobile_code`). A card's digit groups never start with 0, so national phone numbers stay.
- A click's text and a field's label leave out the words of any masked or blocked element inside the clicked one
  (`data-ib-mask`, `data-ib-block`, PostHog's markers), at every level: a tap on an inbox row whose reply is blocked
  sent the reply's first words in `$click`. With page-wide masks gone, a single marked element is how a site hides one
  thing, so it has to hold in click text too.
- Still kept out at every level: password, card, one-time-code, PIN, secret- or token-named and hidden fields, and
  card numbers (and, at `off`, card-shaped digit groups: a card half typed), IBANs, SSNs, JWTs, API keys and long
  tokens in any text. A number written with a leading `+` is a phone, never a card. Other levels (`inputs`, `controls`, `text`),
  autocapture, console/network capture and event props are unchanged.
- Extras chunk 8.91 -> 9.19 KB brotli (budget 9.20 KB), replay chunk 24.95 -> 25.20 KB (budget 25.25 KB), npm initial 11.58 KB (budget 11.59 KB).

## 0.1.16 - 2026-12-04

From IonBlink's own production sessions marked stuck (2026-12-03):

- A dead-click check still pending when the page hides or leaves is dropped. A link that opened the next page left its
  2.5 s timer behind; Back restored the page from the back/forward cache and the timer fired on it, so a click that
  worked read as "nothing happened".
- A tap on a label (a label-wrapped radio or checkbox, a chip) is one click. The browser then clicks the label's control
  at the same spot, which counted as a second click: two taps on a chip made a rage click. That second click is no
  longer sent as a `$click` or counted toward a rage click.
- Extras chunk 8.84 -> 8.91 KB brotli (budget 8.92 KB).

## 0.1.15 - 2026-12-03

From IonBlink's own production sessions without a recording (2026-12-03, one day: 385 recorded, 64 not):

- A big replay chunk on the wire (a full snapshot over the 60 KB keepalive cap, sent by plain fetch and kept in the
  offline queue until it's through) no longer holds the replay lane. On a slow phone its upload took the page's whole
  visit, and the chunks behind it, the next page's own snapshot included, waited until the page was gone: a Highlights
  visit on Android kept three pages of changes and none of their snapshots. The player orders chunks by time, not by
  arrival. A big events batch still holds its lane, so events keep their order.
- A config request that fails or hangs past 3 s (offline, blocked, an error answer) is asked again 5 s and then 20 s
  later, never after the visitor chose off. Replay fails closed without the config, so one failed request cost the
  whole page its recording (10 sessions a day).
- Replay that is off because the capture mode is below `replay` says why: `consent` (the visitor chose less) or `gpc`
  (the browser sends Global Privacy Control), apart from `mode` (the page's own `mode` option). All three were `mode`,
  so a session without a recording blamed the page. Wire format: `context.replay.off_reason` in PROTOCOL.md.
- Core 10.93 -> 11.00 KB brotli (budget 11.03 KB), npm initial 11.42 -> 11.50 KB (budget 11.52 KB).

## 0.1.14 - 2026-12-03

- Inlined images: the catch for a tainted or missing canvas clears the image explicitly, so it no longer reads as an empty catch to
  the ionblink repo's swallowed-error check. No behaviour change.

## 0.1.13 - 2026-12-03

From comparing IonBlink's replays with PostHog's on Winding's own sites (2026-12-03):

- Replay marks hidden time: a Custom event `$hidden` when the tab hides (in the chunk the hide sends, by beacon) and
  `$visible` when it's back, also at the start of the recording that follows a hide long enough to pause replay
  (60 s). The player showed one frozen frame for the rest of a Dozer visit of 89 minutes with ~33 s visible. Wire
  format in PROTOCOL.md.
- Replay takes a fresh full snapshot once, 1 s after the first burst of mutations that outgrows the first snapshot
  (in the page load's first recording, within its first 30 s), and every 5 minutes while the tab is visible and the
  visitor clicked, typed or scrolled since the last one (a ticking clock or a carousel alone doesn't count), until half
  the page budget is used, counting each full snapshot at its real length. IonRift's first snapshot was its 32-node HTML
  shell; the chunk with React's first render never arrived, and 165 s played blank.
- A recording restarted in a hidden tab (a masking change, another person signing in) starts with `$hidden` too.
- Replay that stopped for good on a page (the recorder threw, declined as a crawler or for a DOM too large, its chunk
  didn't load, or the page budget) is no longer tried again at each tab switch or back/forward-cache return.
- Replay starts sooner: the replay chunk loads right after the page's load event (or 3 s into the page), no longer
  also waiting for an idle moment (up to 3 s more on a busy page), and a fresh cached config that records everyone,
  on a page that sets no replay options, loads it alongside the extras chunk instead of after it. A local throttled
  run (Slow 4G, 4x CPU, the SDK added after the load event as ePlan does) sent the first replay chunk ~0.3 s sooner on
  a first visit and ~0.4 s sooner for a returning visitor whose chunks aren't cached (a new release).
- Core 10,906 -> 10,940 bytes brotli (budget unchanged), extras chunk 8,741 -> 8,659, replay chunk 24,562 -> 24,790
  (budget 24.25 KB), npm initial 11,386 -> 11,428 (budget 11.17 KB).
From replays that lost batches in production (2026-12-02):

- A beacon the browser took no longer counts as delivered. Android Chrome takes `sendBeacon` calls while offline or
  about to freeze and then drops them: one IonCipher session lost 16 events batches (15 clicks among them) and 6
  replay chunks, one holding the full snapshot that 38,617 later changes needed. A beaconed batch now stays queued, in
  memory and in its offline-queue record (marked with its time), for 5 s: if the page wasn't frozen meanwhile (no
  `freeze`, the check on time) it counts as delivered; after a freeze it goes again by fetch with the same batch id
  (ingest keeps one copy per batch id) and its record is no longer marked. The `freeze` Chrome fires right after a
  pagehide into the back/forward cache doesn't count. The next page load sends what the offline queue holds, as
  before, beacons never confirmed included. The queue's database, restore and tabs are unchanged from 0.1.12.
- Nothing is beaconed while `navigator.onLine` is false, and a batch queued while offline goes into the offline queue
  at once: a write at pagehide may never land (Chromium, same-tab navigation). It goes once online.
- The offline queue (50 records) makes room by dropping the oldest, a replay chunk with a full snapshot last. It used
  to drop the oldest first, which is the full snapshot of a recording sent while the network fails. A transaction that
  aborts no longer leaves its caller waiting.
- Replay waits for a tab's first time shown: a page prerendered or opened in the background and hidden since load
  recorded the app's empty shell and nothing after it (IonRift). It starts on the first `visibilitychange` to visible
  or `prerenderingchange`. Events are captured as before.
- Core ~11,169 bytes brotli (budget 10.93 KB), extras chunk ~9,049 (budget 8.86 KB), npm initial ~11,635 (budget
  11.38 KB), measured on the merged 0.1.13.
- `replay.inlineImages` (off by default): same-origin path patterns, like `publicImages`, of images only the visitor's
  login can load. The player loads images without the visitor's cookies, so an icon behind the site's API auth was
  broken in every replay (Burst's `/api/icon/*`: 21–41 of 27–43 images a frame; IonCipher's repo icons). Once such an
  `<img>` has loaded, its pixels go in place of its URL as a WebP data URL (PNG in Safari), at most 128 px on the long
  side and twice its rendered size, at most 16 KB an image, 256 KB of images an event (counted in the replay's size
  estimate) and 512 KB a page load. Each URL is encoded once a page load and copies reuse it; an image over 2
  megapixels is never drawn. An image still loading goes as its own src change when it has. Never at the `text` level,
  inside masked or blocked regions or typed content, inside a `<picture>` or a frame, with a `crossorigin` attribute,
  or off the page's origin; a page's own `data:` and `blob:` images stay blocked as upload previews. Only
  the page's code can set it, never remote config. Signed URLs keep their signature scrubbed (a credential); a site
  lists their path here instead if their pixels may be recorded.
- Replay chunk 24,562 -> ~25,129 bytes brotli (budget 24 -> 24.6 KB).
From comparing IonBlink's data with PostHog's on our own sites (2026-12-02):

- `$signals` counts scrolling inside elements as `inner_scrolls` (optional on the wire): scroll events that moved an
  element other than the page vertically, at most one a frame, within 1 s of pointer, key or wheel input (or of that
  element's last counted scroll, for touch drags and momentum): a chat view scrolling itself to the bottom or a ticker
  isn't the visitor. React Native Web and app shells scroll a div, so
  `scrolls` said 0 (a ClassMetric visit: 78 scrolls in the replay, `scrolls: 0` in every `$signals`; another: 239
  wheel events, 0 scrolls). They also count toward engaged time. `scroll_pct` (in `$signals` and `$page_leave`) is
  still the page's depth, but when the page itself never scrolled it is the deepest of its tallest scrolled container
  (at least half the viewport tall), not a fixed 100.
- `set()`/`identify()` and `$error` are passive, as `$signals` and `$page_leave` are, and nothing from a hidden page
  counts as activity: they never extend or start a session. An app calling `set()` every 60 s from a background tab
  kept one visit alive for 10,504 s, hidden after 85 s. Once the session has ended (30 idle minutes or 24 h, as
  every tab sees it), passive events are dropped: sent under the ended id, each would reopen it on the server.
- Core 10,906 -> ~10,947 bytes brotli (budget 10.69 -> 10.71 KB); extras chunk 8,741 -> ~8,971 bytes (budget 8.56 ->
  8.78 KB; it loads lazily); npm initial 11,386 -> ~11,441 (budget 11.14 -> 11.19 KB).

## 0.1.12 - 2026-12-02

- Masking level `off`: nothing in a replay is masked but password, email, phone, card, one-time-code and hidden fields
  (never captured at any level), the PII the scrubber removes from all text, and elements the page marks
  (`data-ib-mask`, `data-ib-block`, PostHog's marks). Input values and typed editor text are recorded, scrubbed like
  page text. Autocapture still never sends an input value.
- Without a `mask` option the site's masking setting in IonBlink now decides the level, `off` included (`off` is the
  default for a site). Until the site's setting is known the level is `inputs`, and the recording starts again when it
  arrives at a different level. A page's own `mask` is still a floor the site's setting can only raise.
- A password field that a "show password" toggle turned into text (rrweb's `data-rr-is-password`) counts as a password
  field at every level, and a mask around a same-origin `<iframe>` covers the frame's document.
- 0.1.11 and older ignore a level they don't know and keep `inputs`.
## 0.1.11 - 2026-12-03

From watching IonBlink's replays of every Winding site next to PostHog's (2026-12-02/03):

- Autocapture names three more things a visitor does, never what they typed, copied or pasted: `$copy` (the element
  copied from, as its tag and selector only, and how many characters; `cut` when cut), `$paste` (the field pasted into) and `$key` (Enter or Escape,
  and Cmd/Ctrl shortcuts other than copy, cut and paste: `meta+k`, `ctrl+enter`; the field when in one). Password and
  card fields and anything marked no-capture send none of them. See PROTOCOL.md.
- Replay: an element a JS animation rewrites every frame keeps 100 attribute changes, then 10 a second; what's held
  back goes out merged within a second (or at once, before a change that isn't thinned or at a flush), and an
  element with something held holds its later changes too, so they never go out of order and the replay ends on its
  last state. React Native Web apps change a
  style on every frame (115 a second an element): IonMaker spent the 20 MB page budget in 136 s and recorded nothing
  after it. Adds, removes and text changes are never thinned. PostHog's recorder limits the same way.
- Replay starts a fresh recording when a page comes back from the back/forward cache. The player kept showing the page
  visited in between (6 of ~50 recordings).
- Replay starts again when the fresh remote config changes the masking level a cached one started it at, so a site
  that changes masking sees it on the visitor's current page, not their next one.
- Replay keeps a fragment-only link (`<use href="#icon">`, an in-page anchor) as it is, when the scrubber leaves it
  alone: SVG icons drawn from a sprite were blank.
- Extras chunk 8,233 -> ~8,745 bytes brotli (budget 8.56 KB), replay chunk 24,086 -> ~24,565 (budget 24 KB).

## 0.1.10 - 2026-12-02

- Replay: an inline `<style>` whose rules Chrome and Safari can't write back is recorded from its own text. When a
  shorthand holding `var()` is followed by one of its longhands (`font: 800 1em var(--display); font-stretch: 112%`),
  CSSOM's `cssText`, which rrweb records, gives every longhand empty and drops the shorthand, so the replay drew
  headings in the default font. PostHog's recorder reads the element's text and showed them right (2026-12-02
  comparison: ClassMetric's, Zest's, ePlan's and Serpie's inline styles, 42 to 572 lost declarations per page; 0 after).
  The text is used only when it holds the same rules as the sheet at every depth, so rules a script inserted still
  come from CSSOM. Linked stylesheets are unchanged (PostHog's lose the same declarations).
- Replay: a chunk holding a click, tap or typing goes within 2 s, as PostHog's recorder sends every 2 s, instead of
  at the lane's 10 s. A tab that ends without a hide or pagehide (a killed app, a scripted or crashed browser) kept
  the page but lost its last click (7 of 148 replays with clicks on 2026-12-02). Replay chunk 23,795 -> 24,086 bytes
  brotli (budget 23.25 -> 23.6 KB). It yields to ingest's `flush_s`: when ingest asks for fewer sends, a click waits
  for the raised interval too.

## 0.1.9 - 2026-12-02

- Replay starts at the page's load event or 3 s into the page, whichever comes first. A page whose load event came late
  (a hero video, a slow image, a request that hangs) recorded nobody who left before it.
- A request over 60 KB (a heavy page's full snapshot) goes as a plain fetch, which dies with the page. It now also waits
  in the offline queue until it is through, so a visitor who leaves right after the recording starts still has it: the
  site's next page load sends it again (ingest keeps one copy per batch id).

## 0.1.8 - 2026-12-02

- Masking stays at `inputs` after `identify()` or `set()`: input values are hidden and page text stays readable, signed
  in or out, as PostHog does by default. Before, signing in raised it to `controls`, starring every word except
  buttons, links and labels. `controls` and `text` now apply only when the page passes `mask` or the site's masking
  setting (remote config) asks for them. Sign-ins no longer restart the recorder for the level change.
- The same level decides autocapture's text, so after sign-in the text and labels of clicked elements that aren't
  buttons, links or labels (`$click`, `$rage_click`, `$dead_click`, `$field` labels) are sent readable, scrubbed of
  emails, numbers and tokens as before, instead of being dropped. Pages that show other people's data there can mark
  it `data-ib-mask` or pass `mask: 'controls'`.

## 0.1.7 - 2026-12-02

- A sign-in as another person mid-page (`identify()` or `set()` with a different id) starts a new session, and now
  starts the recorder again so that session opens with its own full snapshot, as `reset()` and an idle rotation
  already did. Before, rrweb's snapshot stayed with the ended session and the new one held changes only, so none of it
  could play (seen in production on IonCipher, 2026-12-02: 2,215 changes with no page to apply them to). Found by the
  2026-12-02 comparison of IonBlink's replays with PostHog's.
- `replay.publicImages`: path patterns (`'/media/places/**'`, the page's own origin) of public images whose names are
  ids. A long id or token in an image path was always `:redacted`, so Highlights' place photos
  (`/media/places/places/<place id>/photos/<photo ref>`) were empty cards in every replay while PostHog showed them
  (2026-12-02 comparison: 59 of 321 image URLs across 23 recordings). In an `<img>` src or a srcset there, a segment of
  letters, digits, `_` and `-` keeps its id unless it holds an API key or 9 digits; any other segment, query values,
  the `text` level and masked regions are as before. Page code only. Replay chunk 23,560 -> 23,795 bytes brotli
  (budget 23.1 -> 23.25 KB).
- The scrubber stars OpenAI (`sk-proj-`), Anthropic (`sk-ant-`) and GitHub user (`ghu_`) keys too, in every event and
  replay. Extras chunk 8,187 -> 8,207 bytes brotli (budget 8 -> 8.02 KB).

## 0.1.6 - 2026-12-02

The first version published by CI (npm trusted publishing), with npm provenance; npm and the CDN serve the same bytes
again. No change to what the SDK sends.

- Consent, sampling and the remote config's guards come from `packages/shared` (`consent.ts`), shared with
  ionblink-react-native. The core's code is the same, in a different order (same size), so it needs its own version.

## 0.1.5 - 2026-12-02

Capture gaps from the 2026-12-02 capture audit (what PostHog records that IonBlink didn't), all in the extras chunk
(8,129 -> 8,187 bytes brotli, +58, inside its 8 KB budget with 5 to spare; the core changes only by the chunk's new
name and integrity, 11,026 -> 11,022). On the CDN only (cdn.ionblink.com/sdk/0.1.5): npm goes from 0.1.2 to 0.1.6.

- A choice made in a form sends `$field` with `action: "change"`: a select, checkbox or radio, from the `input` event
  the core already forwards. It says which control (type, label, name), never what was chosen. PostHog's autocapture
  records these; IonBlink saw only focus and blur.
- `$vitals` carries `lcp_el`, the largest paint's element as a short selector (the same one as a click's `sel`), so a
  slow-page fix can name what was slow. It was a number only.
- `$signals` carries the page's `scroll_pct` and `engaged_ms`, as `$page_leave` has them. A page hidden for good
  without a pagehide (Facebook's and Instagram's in-app browsers, a tab the phone kills) sends no `$page_leave`, so its
  depth and engaged time were lost: on one site, 81 leaves for 140 pages.

## 0.1.4 - 2026-12-02

Fixes from the 2026-12-02 audit of IonBlink against PostHog and the live page. On the CDN only
(cdn.ionblink.com/sdk/0.1.4): npm goes from 0.1.2 to 0.1.6.

- Batches cut while the page is hidden carry `hidden: true` (PROTOCOL.md): mobile Safari and Chrome often hide a tab
  and then freeze or kill it without a `pagehide`, so the server can end that session minutes later instead of after
  30 idle minutes. What the page captures while hidden (such as an event from its own hide handler, which runs after
  the SDK's) goes at once by beacon instead of waiting for a 5 s timer a phone may never run: one site's engagement
  event was lost in 6 of 51 sessions that way.
- A report-only Content-Security-Policy violation is no longer recorded as an error or warned about as a block (only
  an enforced policy blocks anything).

- PostHog's markers hide in IonBlink too: class `ph-no-capture` and `data-testid="ph-no-capture"` block an element in
  replay (and `ph-no-capture` stops autocapture inside it); `data-ph-mask`, class `ph-mask` and class `ph-sensitive`
  mask its text and attributes. A site with both tools used to show IonBlink controls' labels and images inside regions
  it had hidden from PostHog only.
- Images whose file name carries a build's content hash load in the player again: `wave.a9a981030fa052f3d366b65f41052068.webp`
  (Expo web) and `christmas-in-london-614a30287eb2.webp` kept their path, where the scrubber took the hash for a token
  (or `Q12345678-7daf…` for a phone number) and redacted the segment. Tokens, UUIDs and emails in image paths are
  still redacted.
- A full snapshot stays under ingest's 2 MB cap when a browser extension injects megabytes of inlined fonts and images:
  in an inlined stylesheet over 1 MB, each base64 `data:` URI over 32 KB becomes `data:,`. The Readwise highlighter's
  shadow root (3 MB of CSS) made every snapshot about 2.05 MB gzipped, on any site its user visited; one went past the
  cap, was refused (413) and its page couldn't play. Now about 220 KB. Smaller stylesheets keep every data URI.

## 0.1.3 - 2026-12-02

Console and network in replays, off by default. On the CDN only (cdn.ionblink.com/sdk/0.1.3): npm goes from 0.1.2 to
0.1.6.

- When a site's owner turns them on in IonBlink (remote config `replay.console`, `replay.network`), recorded sessions
  also carry the page's console lines (`log`, `info`, `warn`, `error`, uncaught errors, unhandled rejections) as
  `rrweb/console@1` plugin events, and its fetch and XHR requests (method, URL without its query and fragment, status,
  start, duration, transfer size, initiator type, phases from resource timing; never headers or bodies) as
  `rrweb/network@1` plugin events, on the replay lane (PROTOCOL.md, "Console and network").
- Console lines are masked like page text (values under secret-named keys starred; emails, card and phone numbers,
  IBANs, SSNs, JWTs, API keys and long tokens scrubbed), cut to 2,000 characters, and limited to 1,000 lines a page at
  20 a second after a burst of 100; requests to 1,000 a page. The SDK's own requests and lines are never recorded.
- `replay: { console: false }` and `replay: { network: false }` refuse either whatever the site says;
  `replay: { network: { keepParams: ['page'] } }` keeps named query parameters (values scrubbed).
- The capture code is its own lazy chunk (`i-<hash>.js` on the CDN, 3.42 KB brotli; a dynamic import in the npm build),
  loaded by the replay chunk only for a recording the site turned it on for; its name and integrity live in the replay
  chunk. The core grows 21 bytes brotli (the two config keys; budget 10.75 -> 10.77 KB).
- From the 2026-12-01 security review of the capture: `Authorization`, `sid`, CSRF and signature keys are starred, and a
  credential after `Bearer`/`Basic` in a string; every string is masked raw, before it is cut or JSON-escaped; URLs in
  a line lose their query and fragment; only plain objects and arrays are opened (a React event, Location or a store is
  its class name, a typed array its length); the `text` mask level stars console text; a reused XHR gets its listeners
  once; the buffer of earlier requests is read only on the landing page and only when the recording didn't wait for
  consent; the SDK's own batches are recognised whatever the key looks like; an unhandled fetch failure still reaches
  the page's `unhandledrejection`; a later config that turns capture off stops it on the page.

## 0.1.2 - 2026-12-02

Visitors who leave in the first seconds are no longer lost. Served from `cdn.ionblink.com/sdk/0.1.2` (2026-12-02); the
first version on npm (2026-12-02). No change to the wire format or the events sent.

- The page's first batch (its `$page`) goes as soon as the SDK boots instead of after the 5 s cadence, so a visit that
  ends in a second still starts a session. A first visit's batch still waits for the config answer (the region may ask
  for consent). Later events coalesce as before; the automation hints, read at idle, ride the next batch's context.
- When the page is hidden, what is queued goes by `sendBeacon` at once, as on `pagehide`, instead of being compressed
  and fetched: a phone may close a hidden tab without a `pagehide`, and a compressed request may never leave. What the
  browser refuses goes to the offline queue, as before.
- A beacon round sends the events batches before the replay chunks, so a replay chunk can't use up the browser's 64 KB
  keepalive quota first.

## 0.1.1 - CDN only

Served from `cdn.ionblink.com` only; npm starts at 0.1.2. 0.1.0 (2026-12-01) was CDN-only too and lacks `headers()`
and `proxy()`'s country forwarding; its URL keeps working.

First public release.

- `init`, `event`, `set` / `identify`, `page`, `reset`, `consent`, `mask`, `flush`, `ready`, `ids`, `state`.
- `headers()`: the browser's ids as `x-ionblink-anon` / `x-ionblink-session` request headers, so the site's server can
  bind the session to the person it signed in (ionblink-node `identify({ userId, ...whoFrom(req.headers) })`), which
  IonBlink shows as verified.
- Automatic page views (SPA navigations included), page leave with engaged time and scroll depth, clicks, rage and dead
  clicks, field focus and form submits (never values), JS errors and unhandled rejections, web vitals, agent signals.
- Session replay with rrweb, loaded only for recorded sessions; masking levels `inputs`, `controls` and `text`;
  never-captured fields; PII scrubbing of text, attributes and URLs.
- Replay masks what rrweb's own masking misses: typing in `contenteditable` editors, hidden fields' values, `<meta
  content>`, `data-*` values, text inside a masked shadow host, and cross-origin iframe URLs (security review).
- Consent modes `off`, `basic` (cookieless, id-free counts), `full` and `replay`; opt-in regions start in `basic`.
- Batching, gzip, backoff with `Retry-After`, 413 splitting, `sendBeacon` on page hide, an offline queue in IndexedDB.
- Script tag and inline snippet (`https://cdn.ionblink.com/sdk/v1.js`), npm ESM and CJS builds, a pinned CDN build
  with Subresource Integrity (`dist/integrity.json`), and `ionblink-js/proxy` for a first-party route.
- `ionblink-js/proxy` forwards only `GET`, `HEAD`, `POST` and `OPTIONS` and refuses bodies over 4 MB; the README no
  longer suggests a plain rewrite, which forwards the site's cookies (security review).
- `proxy()` forwards the visitor's country and region (`x-ib-client-country`, `x-ib-client-region`) from Cloudflare,
  Vercel or Netlify, so IonBlink's consent rule sees the visitor's location rather than the proxy's. `clientGeo()` is
  exported beside `clientIp()`.
- Stays out of the page's way: `init()` defers its work to an idle moment, replay starts only after the `load` event,
  scroll position is read in `requestAnimationFrame`, sends pause while offline. Budgets in CI: core 10.7 KB brotli (10.6 KB today); the replay controller ships in the extras chunk.
- No cookies by default; `storage: 'cookie'` writes one first-party cookie of about 80 bytes (never the person).
- Scrubbing (security review): every pattern runs in linear time (a crafted 80 KB string took 6.7 s), `ib_sk_` keys
  are scrubbed, a `key=value` path segment (an OAuth token in a hash route) is redacted, a padded or upper-case secret
  key is refused too, and a `__proto__` prop key is dropped. Core budget 10.7 -> 10.75 KB.
- `https://cdn.ionblink.com/sdk/<version>/ionblink.min.js`, a pinned, immutable URL beside the moving `/sdk/v1.js`.
- Third-party notices: `THIRD-PARTY-NOTICES.txt` (rrweb and base64-arraybuffer, MIT, bundled in the CDN replay
  chunk) ships in the package and beside the chunk as `dist/r-<hash>.js.LICENSE.txt`.
- Clear console errors for a malformed key, a secret key in a page (the SDK refuses to start), a Content-Security-Policy
  block, and refused events (401, 403).
- Consent (security review): through a first-party proxy the timezone guess stays a floor (the server sees the
  proxy's IP, not the visitor's); Global Privacy Control turns replay off unless `consent()` grants it; `off` sends
  nothing, not even the config request.
