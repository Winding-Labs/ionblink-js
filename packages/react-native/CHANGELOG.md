# Changelog: ionblink-react-native

## 0.1.4 - 2026-12-08

**Changes the native module** (`ios/`, `android/`): an app that updates to 0.1.4 changes its native fingerprint and
needs a new store build. Under an older build's native code (an over-the-air update of the JS alone) `off` stays
`inputs`, as in 0.1.3.

- At masking level `off` (a site's default), phone replays hide only secrets, as the web SDK does since ionblink-js
  0.1.17. Frames show the screen as people see it: what they type into plain text inputs (a chat box, a to-do, a
  search), text, images, web views, maps, video and other native views. Hidden at `off`:
  - password fields: iOS secure text entry, Android password input types (`textPassword`, `numberPassword`,
    `textVisiblePassword`, `textWebPassword`), and a field that was one before a "show password" toggle made it plain;
  - one-time-code and card fields: iOS `textContentType` password, new password, one-time code and every credit card
    type; Android autofill hints for passwords, one-time codes, card numbers, security codes, expiry dates and gift
    cards (React Native's `secureTextEntry`, `textContentType` and `autoComplete` set these);
  - a text input named for a secret, as the web SDK reads an input's name and id: its `testID` holds `pass`, `pwd`,
    `card`, `cvc`, `cvv`, `otp`, `iban`, `ssn`, `secret`, `token` (or is `pin`), or its placeholder says password,
    passcode, PIN, CVC, security code, card number, MM/YY, one-time or verification code;
  - Stripe's card fields, which may carry no content type: on iOS every text field inside a Stripe view (`STP…`,
    `Stripe…`: the card field, the payment sheet), on Android Stripe's `com.stripe.…` fields (its payment sheet is an
    activity of its own, which replay never captures);
  - a web view (or, on Android, a Jetpack Compose view) while a field in it has the keyboard: on iOS only a password,
    one-time-code or card field, as WebKit reports it; on Android any field, since a web view doesn't say which;
  - text that reads as an API key, a JWT, a long token, a card number, an IBAN or a US SSN, in a label, React Native
    text or a text input (the web SDK's `scrubSecrets` rules; emails and phone numbers show, as on the web);
  - `<IonBlinkMask>` and views marked `ionblink-no-capture` or `ph-no-capture`, as before, and `pauseReplay()`.

  Touches on password, code and card fields are still dropped. GPU-drawn views (Skia, video surfaces) may come out
  black where the screenshot can't read them. The "no frame from stale pixels" rule (`settling`) holds at `off` too.
  The levels `inputs`, `controls` and `text` mask exactly as in 0.1.3, and an app's own `replay.mask` is still a floor
  the site's level can only raise. `state().replay.mask` and the replay's `ib.mobile` mark now say `off` (they said
  `inputs`).
- The native modules' `info()` reports `v: 2` (they know `off`); the JS sends `off` only to those.
- Wire protocol: `ReplayOffReason` gains `consent` and `gpc` (sent by ionblink-js 0.1.15). The phone SDK doesn't send
  them yet.

## 0.1.3 - 2026-12-02

- Masking level `off` from the site's setting. Without `replay.mask` the site's masking setting in IonBlink now decides
  the level (it was always `text` unless the app asked for less); `off`, the default for a site, masks a phone's
  frames at `inputs` (text inputs, sensitive fields, web views, maps, video and views marked no-capture), since the
  native side can't tell what's typed into a text input. With no level from the site, still `text`. An app's own
  `replay.mask` is still a floor the site's setting can only raise. 0.1.2 ignores `off` and keeps `text`.

## 0.1.2 - 2026-12-02

**Adds a native module** for session replay (`expo-module.config.json`, an iOS pod that depends on libwebp, an Android
module), linked by Expo modules autolinking (an Expo SDK app, or a bare app with expo-modules-core). An app that
installs or updates to 0.1.2 changes its native fingerprint, so it needs a new store build (development builds:
`expo prebuild` or a new EAS build); it can't arrive over the air. In Expo Go, on the web and in other bare apps
replay reports `unsupported` and events carry on. Replay stays off until the site's remote config turns it on
(`replay.on`, `sample` from /v1/config), and `consent({ replay: false })` stops it. The first version published by CI
(npm trusted publishing), with npm provenance.

- Session replay on iOS and Android: masked screenshots from a small Expo module in this package (autolinked into
  development and store builds; Expo Go reports `unsupported`), sent on the replay lane as rrweb events that IonBlink's
  player plays as they are. Off until the site's remote config turns replay on and samples the session in; masked on
  the phone (all text, inputs and images by default; sensitive fields, web views, maps and video always);
  `<IonBlinkMask>` and `<IonBlinkUnmask>`; touches and drags; `state().replay` reports why it's off, or its stats.
- Frame rate, quality, size and the main-thread budget come from the remote config's `replay.phone`. Consent, the
  remote config's guards, sampling and the kill switch are now the web SDK's own code (`packages/shared` `consent.ts`).
- Taps on an `<IonBlinkMask>` never leave the phone: it flags each touch event that starts on it, and the provider's
  root view drops the event and every later phase of that touch (no `$tap`, `$rage_tap` or replay touch). On Android,
  the rects where the replay drops touches are now in React Native's coordinates (relative to the content view, not
  the window), so they line up with the touches below the status bar.
- Replay marks fail closed. `ionblink-unmask` (and `ph-no-mask`) unmasks only plain text and images: text inputs and
  every always-masked view (web views, maps, video, GPU-drawn views) stay masked under it. `ionblink-no-capture` (and
  `ph-no-capture`) masks the view and each of its descendants' own rects, so children that overflow a zero-size
  wrapper or are absolutely positioned are covered, and drops touches on all of them. Marks are whole words of the
  testID (no-capture also of the accessibility label or content description); an unmask never comes from a label.
- Unknown views are masked. At every level: remote (out-of-process) views, PDFs and native charts on iOS
  (`_UIRemoteView`, `PDFView`, DGCharts' `ChartViewBase`), every layer that draws inside a SwiftUI (or UIKit) hosting
  view (the whole view when one of them animates), and Jetpack Compose, PDFs and MPAndroidChart on Android. At the
  default `text` level, also any leaf view whose class isn't a plain view (`UIView`, `RCTViewComponentView`,
  `RCTView`; `android.view.View`, `ReactViewGroup`; React Native's development overlay), isn't text, an image or an
  input, and draws something (a leaf with only a background colour is left alone). iOS 26's floating bar container,
  a hosting view that fills the window, is masked only where it draws.
- No frame from stale pixels: both native modules keep the previous walk's mask rects (from every look), and when a
  rect from it is missing (a masked view just went away and the screen may still show it unmasked), or there is no
  previous walk (the first look after start or resume, which JS marks `fresh`), they answer `dropped: 'settling'`
  without capturing. The recorder looks again 600 ms later at full rate, and now looks 600 ms (was 300) after a
  screen change.
- Consent behind a proxy: with an `apiHost` other than IonBlink's, the server's `region_requires_consent` can only
  raise the time zone guess, never lower it (the web SDK's `regionAsks`), so a proxy in the US can't switch consent
  off for a phone in Europe.
- The kill switch reaches running apps: back in the foreground, once the remote config is older than its `ttl_s`
  (default 300 s), the app fetches it again and applies it (kill entries, replay on or off); a failed fetch keeps the
  config it has. Replay stopped by a kill or `replay: 'off'` drops its unsent chunks instead of sending them.
- Screen names: before a name is used (`$screen`, `$tap`'s screen, the replay's page address), a path segment with 3
  or more digits in a row, an `@`, whitespace or more than 32 characters becomes `:id`; the token and `key=value`
  rules (`:redacted`) still apply after it. A bare route name (React Navigation's `Home Screen`) is the app's own label
  and keeps its words; pass route patterns, as expo-router's segments are.
- `pauseReplay()` and `resumeReplay()`: an app can hide a sensitive screen from replay. While paused there are no
  looks and no replay touches, a look already under way when the pause begins is dropped, and the pause holds across
  screens, sessions and the background until `resumeReplay()`.
- `mode` defaults to `replay`, as on the web; `consent({ analytics: true })` alone is `full`, `replay: true` adds
  replay. Kill entries with `what: 'replay'` stop replay only.
- Cost: at most 20 ms of main thread a second (`replay.phone.budget_ms`), about 3 KB a frame, 25-70 KB a minute,
  tunable from /v1/config without an app release.
- Protocol copy: `RemoteConfig.replay.console` and `replay.network`, and the console and network plugin event types.
  They are web-only (ionblink-js 0.1.3); this SDK ignores them.
- Protocol copy: the web SDK's newer fields (a batch's `hidden`, `$signals`' `scroll_pct` and `engaged_ms`, `$field`'s
  `change`, `$vitals`' `lcp_el`; ionblink-js 0.1.4 and 0.1.5). Types only.

## 0.1.1 - 2026-12-02

First npm release (0.1.0 was never published).

First public release.

- Pure JS: runs in Expo Go, development builds and store builds, and ships over the air.
- `init`, `event`, `set` / `identify`, `screen`, `reset`, `consent`, `flush`, and `<IonBlinkProvider>` with a `user`
  prop that keeps identity in step with your auth state; `useIonBlink()`.
- `headers()`: the app's ids as `x-ionblink-anon` / `x-ionblink-session` request headers, so your API can bind the
  session to the person it signed in (ionblink-node `identify({ userId, ...whoFrom(req.headers) })`), which IonBlink
  shows as verified.
- Secure ids: the anonymous and session ids come from the runtime's `crypto.getRandomValues`, or else `expo-crypto`
  (a new optional peer, read through `globalThis.expo.modules`, never imported). With neither, ids fall back to
  `Math.random` but are held back (`ids()` is `undefined`, `headers()` is `{}`) so no server binds a session by them,
  and a `console.warn` names the fix: `npx expo install expo-crypto`.
- `useIonBlinkRouter()` from `ionblink-react-native/expo-router`: screens named by route pattern.
- App lifecycle (`$app_install`, `$app_update`, `$app_open`, `$app_background`), taps and rage taps, uncaught JS errors,
  device and app context, robot hints (emulator, test runner, tap shapes).
- Consent modes `off`, `basic` and `full`; batching, gzip, backoff, an offline queue in your storage.
- Safe by default: `init` takes only a site key (`ib_pk_`) and refuses a secret key, which would be public in an app
  bundle; `apiHost` must be https (http only for localhost and `10.0.2.2`); screen names lose their query string,
  fragment and id-, email- or token-like segments before they are sent.
- Delivery survives being killed in the background: a batch delivered after the app went to the background is
  dropped from the stored queue at once (Android pauses JS timers there, so the debounced write never ran and the next
  launch sent the batch again), and `seq` is stored with each batch, so a launch after a kill or crash never repeats
  one within a session. Found on the iOS Simulator and an Android emulator against production.
- Builds in apps whose lockfile holds `@babel/parser` 7.29.13: Metro compiles `src/` with the app's Babel, and that
  release can't parse a typed arrow function as a branch of `? :` (`rn.ts` had one), so the app's bundle failed with
  "Did not expect a type annotation here". Found wiring the SDK into an app.
