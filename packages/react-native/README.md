# ionblink-react-native

IonBlink for React Native and Expo: product analytics built for agents. Events, screens, sessions, app lifecycle,
JS errors, taps, cheap robot hints, and session replay (masked screenshots). Events are pure JS, so they run in Expo Go,
development builds and store builds alike, and over-the-air updates ship them. Replay needs the package's small native
module, which Expo autolinking adds to any development or store build (not Expo Go).

> It speaks the same wire protocol as [`ionblink-js`](../browser) ([`PROTOCOL.md`](../../PROTOCOL.md)).

## Quickstart

```sh
npx expo install ionblink-react-native @react-native-async-storage/async-storage expo-crypto expo-application expo-device expo-localization
```

```tsx
import AsyncStorage from '@react-native-async-storage/async-storage'
import { IonBlinkProvider } from 'ionblink-react-native'

<IonBlinkProvider siteKey="ib_pk_…" options={{ storage: AsyncStorage }}><App /></IonBlinkProvider>
```

## Install

The quickstart line installs every optional piece. Only `ionblink-react-native` is required (`npx expo install
ionblink-react-native`, or your package manager outside Expo). The others are optional:

| Package | Adds |
|---|---|
| `@react-native-async-storage/async-storage` (or any `getItem`/`setItem`/`removeItem` store) | ids, the consent choice and the offline queue survive restarts. Without it they last one app run. |
| `expo-crypto` | secure random ids when the runtime has no `crypto.getRandomValues`; without either, `headers()` and `ids()` stay empty ([Secure ids](#secure-ids)) |
| `expo-application` | app id, name, version and build; `$app_install` and `$app_update` |
| `expo-device` | device model, maker and kind; the emulator hint |
| `expo-localization` | locale and time zone (otherwise from `Intl`) |
| `expo-router` | `useIonBlinkRouter()` screen names |

The SDK reads the Expo modules through `globalThis.expo.modules`, so it never imports a package you didn't install.

## Set up

```tsx
// app/_layout.tsx
import AsyncStorage from '@react-native-async-storage/async-storage'
import { Stack } from 'expo-router'
import { IonBlinkProvider } from 'ionblink-react-native'
import { useIonBlinkRouter } from 'ionblink-react-native/expo-router'

function Screens() {
  useIonBlinkRouter() // screen = the route pattern ('/person/[id]'), never the concrete path
  return <Stack />
}

export default function RootLayout() {
  const user = useAuth() // your auth hook: undefined while loading, null when signed out
  return (
    <IonBlinkProvider siteKey="ib_pk_…" options={{ storage: AsyncStorage }} user={user && { id: user.id }}>
      <Screens />
    </IonBlinkProvider>
  )
}
```

The provider starts the SDK and watches touches at the root view for `$tap`, `$rage_tap` and tap-shape hints. It
never joins the responder system, so it can't steal a gesture. Its `user` prop keeps identity in step with your auth
state: a person calls `set()` (again only when their traits change), `null` after a person calls `reset()`, and
`undefined` (auth still loading) does nothing.

Anywhere else:

```ts
import { ionblink, useIonBlink } from 'ionblink-react-native'

ionblink.identify('u_123', { plan: 'pro' })      // after sign-in: your user id, never an email
ionblink.event('report_exported', { format: 'pdf', rows: 120 })
ionblink.screen('/person/[id]')                  // without expo-router: a route pattern, never a path with ids
ionblink.reset()                                 // on sign-out
ionblink.consent({ analytics: true })            // from your consent screen
await ionblink.flush()

const ib = useIonBlink()                         // the same client, from React
```

Name screens by route pattern (`/person/[id]`), the way expo-router's segments do (`useIonBlinkRouter()` builds the
name from them), not by the path a person visits. Whatever you pass, the SDK drops the query and fragment, and in a
path (a name starting with `/`) turns a segment with 3 or more digits in a row, an `@`, whitespace or more than 32
characters into `:id` before the name is used anywhere: `$screen`, `$tap`'s screen and the replay's page address
(`/product/12345` → `/product/:id`). A bare route name (React Navigation's `Edit Profile`) is your own label and is
kept as it is.

Plain functions are exported too: `init`, `event`, `set`, `identify`, `screen`, `reset`, `consent`, `flush`.
Without the provider, call `ionblink.init('ib_pk_…', { storage: AsyncStorage })` once at startup.

**Verified people.** Anyone holding the site key can call `identify()` with any id, so IonBlink shows an id the app set
as *claimed*. It turns *verified* when your API binds the session after sign-in, with
[ionblink-node](https://github.com/Winding-Labs/ionblink-node): send `ionblink.headers()` (`x-ionblink-anon`,
`x-ionblink-session`, or `{}` without ids) with the sign-in request, and on the server call
`ib.identify({ userId: user.id, ...whoFrom(req.headers) })` with the user id from your own session. This needs ids
from a secure random source ([Secure ids](#secure-ids)).

**Options:** `apiHost` (a first-party proxy; https only, plain http only for `localhost` and the Android emulator's
`10.0.2.2`), `mode` (`off`, `basic`, `full`: the most the app captures), `requireConsent`, `storage`, `autocapture`
(`false`, or `{ lifecycle, taps, errors }`), `debug`, `beforeSend`.

**Keys:** pass the site key (`ib_pk_…`). Anything in an app bundle is public, so `init` refuses a secret key
(`ib_sk_…`) or anything else, logs why, and sends nothing. If a secret key was ever in an app build, revoke it in the
IonBlink app (Settings → Sites → Server keys). Secret keys are for `ionblink-node` on your server.

## Secure ids

The anonymous and session ids come from the runtime's `crypto.getRandomValues` when it has one (for example from
`react-native-get-random-values`, if your app installed it), and otherwise from `expo-crypto`, an optional peer read
through `globalThis.expo.modules` like the other Expo modules. Expo Go has `expo-crypto` built in; development and
store builds need it installed.

If neither is there, the SDK still makes ids with `Math.random`, so events, screens and sessions keep working, but it
treats them as unsafe for binding: `ids()` returns `undefined`, `headers()` returns `{}`, and a `console.warn` names the
fix. Your server then has nothing to bind with, and the person stays *claimed*. To fix it, run
`npx expo install expo-crypto` and rebuild the app. Ids made before the fix stay held back until `reset()` (sign-out)
replaces them.

## What is sent

| Event | When |
|---|---|
| `$app_install`, `$app_update` | first launch, or a new version or build (needs storage and `expo-application`) |
| `$app_open` | cold start, and each return to the foreground |
| `$app_background` | going to the background, with time in the foreground; the queue is flushed and saved |
| `$screen` | each screen change, with the screen it came from. A query string and fragment are dropped, a segment with 3+ digits in a row, an `@`, whitespace or over 32 characters becomes `:id` (`/order/12345` → `/order/:id`), and one that otherwise looks like a token or `key=value` becomes `:redacted` |
| `$tap`, `$rage_tap` | each tap (position and screen); 3 taps within 1 s and 30 pt. Never a tap on an `<IonBlinkMask>` |
| `$error` | uncaught JS errors (message and stack scrubbed of PII), then your existing handler runs |
| `$set`, `$consent` | `set`/`identify` (flushed at once), `consent` |

**Context**, on a session's first batch and when it changes: app id, name, version and build; OS and version (and
Android API level); device model, maker, kind, screen size and scale, dark mode, font scale; locale and time zone;
mode and consent. **Agent hints** (`context.automation`): `emulator` (expo-device or Android build strings),
`testing` (a test runner), and tap shapes since the last batch: zero-hold taps (`adb shell input tap`), 100 ms holds
(UiAutomator), taps on one spot, and the regularity of the gaps. Booleans and counts only; the server decides.

Never read: location, carrier, contacts, installed apps, or any assistive-technology state except font scale.

## Sessions and delivery

- A new session after 30 minutes without activity (a return from the background counts), after 24 hours, and on
  `reset()`. The anonymous id is a random UUID in app storage; `reset()` replaces it. Ids come from a secure random
  source ([Secure ids](#secure-ids)).
- Events go out every 5 s or at 20 events, one request at a time, each at most 60 KB (bigger batches are split),
  gzipped when the runtime has `CompressionStream`. The server can stretch the cadence (`flush_s`).
- `POST https://api.ionblink.com/v1/batch` with `X-IonBlink-Key` and `Content-Type: application/json`.
- 5xx, 429 and network errors retry with backoff (1 s to 5 minutes, ±25%, honouring `Retry-After`); offline batches
  are kept in storage (up to 50 batches, 7 days) and sent on the next launch. 413 splits, 400 drops, 401/403 stop.
- What the SDK stores (keys `ib_id_…`, `ib_q_…`, `ib_c_…`): the anonymous and session ids, your user id, the app
  version, the unsent batches (their events and `set()` traits, as sent) and the consent choice. AsyncStorage is
  plain text in the app's sandbox, and device backups may include it: pass an encrypted store as `storage` if your
  traits are sensitive, or send fewer of them.

## Consent

Until the remote config answers (at most 3 s) nothing is stored or sent; events wait in memory. Then:

- `basic` in the EEA, UK, Switzerland and Quebec (from the server; the time zone guesses if it doesn't answer), or
  with `requireConsent: true`: no storage, no ids, nothing read from the device. One id-free beacon per screen with
  event-name counts. Through your own proxy (`apiHost`) the server sees the proxy's country, so its answer can only
  add a consent ask to the time zone's guess, never remove one.
- `full` elsewhere, or after `consent({ analytics: true })`. Events held in memory during `basic` (up to 100, from the
  last 10 minutes) go out then.
- `consent({ analytics: false })` purges the queue, deletes the SDK's storage and sends one last `$consent`. The choice
  is kept for 6 months and survives `reset()`.

## Session replay

Masked screenshots of the app, about one a second while the screen changes (fewer when it doesn't: after three
unchanged looks the gap doubles up to 8 s), with touches, drags and screen names. IonBlink plays them in the same
player as web replays (they are rrweb events: one `<img>` per frame, PROTOCOL.md).

- **Off until the site turns it on** in IonBlink (remote config `replay.on` and `replay.sample`). No config, no replay.
- **Needs a development or store build** (`npx expo run:ios`, EAS): the native module (`ios/`, `android/`) comes in by
  autolinking. In Expo Go, on the web and in apps without `expo-modules-core`, `state().replay` says `unsupported` and
  events go on as before. Adding it changes the app's native fingerprint once.
- **Masked on the phone, at the site's masking level in IonBlink** unless the app sets its own floor. Without an app
  level the site's masking level decides; an app level is a floor the site's can only raise.
  - `off` (a site's default) shows the screen as people see it, what they type included. Hidden: password fields
    (secure text entry, and a field that was one before a "show password" toggle), one-time-code and card fields (iOS
    `textContentType`, Android input types and autofill hints, which React Native's `secureTextEntry`,
    `textContentType` and `autoComplete` set), a text input whose `testID` or placeholder names a secret (`password`,
    `cvc`, `otp`, `pin`…, as the web SDK reads an input's name), Stripe's card fields, a web view while a password or
    code field in it has the keyboard, text that reads as an API key, a token, a card number, an IBAN or a US SSN (the
    web SDK's rules), `<IonBlinkMask>` and marked views, and screens under `pauseReplay()`. Plain text inputs,
    text, images, web views, maps, video and other native views show as drawn (a GPU-drawn view such as Skia may come
    out black: the screenshot can't read it). The keyboard is never in a frame.
  - `inputs` also masks every text input (email, phone, name and address fields among them), web views, maps, video,
    GPU-drawn views (Skia), PDFs, native charts and SwiftUI or Jetpack Compose views; `controls` and `text` (the
    default when the site sends no level, as strict as PostHog's defaults) mask those too.
  - `text` also masks all text and images and any native view the SDK doesn't know (a leaf view other than a plain
    `View`: a library's custom drawing, a gradient, a native control), since it can't tell what that view draws;
    `controls` is `text` with the text inside buttons and links left readable.

  Touches on password, code and card fields are never recorded, at any level.

  ```tsx
  import { IonBlinkMask, IonBlinkUnmask } from 'ionblink-react-native'

  <IonBlinkMask><AccountNumber /></IonBlinkMask>   // hidden at every level, taps never sent (testID ionblink-no-capture)
  <IonBlinkUnmask><Catalogue /></IonBlinkUnmask>   // plain text and images shown; inputs, web views, maps stay masked
  ```

  A touch that starts on an `<IonBlinkMask>` never leaves the phone: no `$tap`, no `$rage_tap`, no touch in the
  replay, in any of its phases. Your own `onTouch*` handlers on it still run.

  `<IonBlinkMask>` covers everything inside it, children that overflow it or are absolutely positioned included, at
  every level, `off` too. `<IonBlinkUnmask>` shows only plain text and images: text inputs, sensitive fields, web
  views, maps, video and GPU-drawn views inside it stay masked (at `off` there is nothing more to show).

  `options.replay: { mask: 'controls' }` shows text inside buttons and links; `'inputs'` shows text and images and
  masks fields and the views above. `options.replay: false` or `mode: 'full'` turns replay off in this app. PostHog's
  `ph-no-capture` and `ph-no-mask` marks are honoured too. A mark is a whole word of the `testID` (`testID="card
  ph-no-capture"` works, `testID="my-ph-no-capture-view"` doesn't); `ionblink-no-capture` and `ph-no-capture` also
  count in an `accessibilityLabel`, as PostHog reads them, but an unmask is read from the `testID` only.
- **Hide a screen:** `ionblink.pauseReplay()` stops replay from looking at the screen until
  `ionblink.resumeReplay()`, for a screen it must never show (a document, an ID scan, a payment step). Nothing is
  captured in between, no touches are kept, and a look already under way is dropped; events go on. The pause holds
  across screens, sessions and trips to the background until you resume. With expo-router:

  ```tsx
  import { useCallback } from 'react'
  import { useFocusEffect } from 'expo-router'

  useFocusEffect(useCallback(() => {
    ionblink.pauseReplay()
    return () => ionblink.resumeReplay()
  }, []))
  ```
- **No frame it can't vouch for:** none while masked content moves (a transition, a scroll), none right after a
  masked view goes away (the screen may still show it for a moment), and none as the first look after a launch or a
  return from the background. The next look comes 250 or 600 ms later.
- **Consent:** `consent({ analytics: true, replay: false })` stops it at once and drops unsent frames.
- **Stopped from IonBlink:** the site's kill switch, or turning replay off, reaches apps already running: back in the
  foreground, once the config is older than its `ttl_s` (5 minutes by default), the app asks for it again and applies
  it. Replay stopped that way (or by the server's `replay: 'off'`) drops its unsent frames instead of sending them.
- **Cost:** at most 20 ms of main-thread time a second on average (a time bank), encoding off the main thread, nothing
  in the background. `ionblink.state().replay.stats` shows frames, bytes and main-thread milliseconds.
- **Tuned from the server:** frame rate, picture quality and size, and the main-thread budget come from the site's
  remote config (`replay.phone`), so they change without an app release. Frames are WebP (iOS uses the `libwebp` pod,
  already present with expo-image; without it, JPEG).

## Not in v1

- Network timings and console lines in replays (the web SDK has them).
- Native crash capture, cold start before JS, `$net_fail`, `$outline`, tap targets and dead taps need the native
  module; React Navigation helper; unhandled promise rejections.

## Development

```sh
bun test          # client logic with a fake phone: batching, backoff, sessions, consent, basic mode, taps
bun run typecheck
bun run build     # dist/esm, dist/cjs, dist/types (Metro reads src/ through the react-native export condition)
```

`src/protocol.ts`, `scrub.ts`, `props.ts` and `rage.ts` are generated from `packages/shared`: edit them there and run
`bun run sync` from the repository root (CI fails on drift). `VERSION` in `src/client.ts` must match `package.json`
(a test checks it).

## License

MIT, © 2026 Winding Labs.
