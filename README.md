# IonBlink JavaScript SDKs

[IonBlink](https://ionblink.com) is product analytics built for agents. It watches every visitor to your site or app,
people and AI agents alike, and tells you who will buy, who is stuck and where agents fail. These are the SDKs that
run in your pages and apps. They are MIT licensed, so you can read every line you ship.

| Package | For | Size (brotli) |
|---|---|---|
| [`ionblink-js`](packages/browser) | Any website: npm, one script tag, or the CDN with Subresource Integrity | 10.8 KB core, started at idle; replay loads only when a session is recorded |
| [`ionblink-react`](packages/react) | React and Next.js: a provider that follows your auth state, a hook, App Router helpers | 0.3 KB on top of `ionblink-js` |
| [`ionblink-react-native`](packages/react-native) | React Native and Expo, expo-router screens; events run in Expo Go (pure JS) | events pure JS; session replay adds a small Expo module (development and store builds, from 0.1.2) |

Server events (orders, webhooks, sign-ups that happen on your server) use [`ionblink-node`](https://github.com/Winding-Labs/ionblink-node).

> On npm as `ionblink-js`, `ionblink-react` and `ionblink-react-native`, released from this repository's GitHub
> Actions with npm trusted publishing and provenance. The script tag at `https://cdn.ionblink.com/sdk/v1.js` is built
> from this repository too, and always serves the current release; `/sdk/<version>/ionblink.min.js` with `integrity`
> pins one. No cookies by default; what the SDK stores is
> listed in [`packages/browser`](packages/browser#what-it-stores).

## Quickstart

```sh
npm i ionblink-js
```

```ts
import { ionblink } from 'ionblink-js'
ionblink.init('ib_pk_…') // your site key, from Sites in the IonBlink app
```

That's the first event: page views, clicks, form starts, errors, web vitals and agent signals are captured from here,
masked as the site's setting says. Or, with no build step:

```html
<script src="https://cdn.ionblink.com/sdk/v1.js" crossorigin="anonymous" data-key="ib_pk_…" async></script>
```

React, Next.js, Expo, consent, masking and the first-party proxy are in each package's README.

## Let your coding agent install it

Paste this into Claude Code, Cursor, Codex or any coding agent:

```text
Add IonBlink to this project: read https://github.com/Winding-Labs/ionblink-js/blob/main/AGENTS.md and follow it.
```

If you started from the IonBlink app, use the prompt it gives you instead: it carries a one-time setup code, connects
IonBlink's MCP server to your agent, and ticks off each step on your setup screen as the agent works.

## What the SDKs promise

- **Private where it matters.** Password, email, phone, card and one-time-code fields are never captured at any
  masking level, not even their length, and neither is anything you mark `data-ib-mask` or `data-ib-block`. Emails,
  card numbers, phone numbers, tokens and keys are scrubbed from all text and URLs. How much more replay hides (typed
  values, page text, images) is the site's masking setting in IonBlink, or your own `mask` option, which the site's
  setting can only raise.
- **Consent built in.** In the EEA, UK, Switzerland and Quebec visitors start in a cookieless, id-free `basic` mode
  until your banner calls `consent()`.
- **Small, lazy, out of the way.** The core is 10.8 KB brotli from Cloudflare's edge (`cdn.ionblink.com`, no
  cookies) and does its work when the browser is idle. Session replay (rrweb) loads only for sessions that are
  recorded, after the page's `load` event. Events are batched (at most one request in flight), gzipped, retried with
  backoff, and kept offline. CI fails the build when a file outgrows its size budget.
- **No cookies.** By default the SDK stores a few small localStorage keys and nothing else; the exact list is in
  [`packages/browser`](packages/browser#what-it-stores). A first-party cookie of about 80 bytes is opt-in, for
  subdomains.
- **Never breaks your page.** Every public call is guarded: the SDK never throws into your code. Its own errors are
  reported once per page and never reach yours.
- **Clear errors in development.** A key that looks wrong, a secret key in a page, a Content-Security-Policy that
  blocks IonBlink, or an origin IonBlink doesn't know: each says in the console exactly what to change.

## This repository

```
packages/browser        ionblink-js: the browser SDK, its CDN build (v1.js + two lazy chunks) and the snippet
packages/react          ionblink-react: provider, hook, Next.js helpers
packages/react-native   ionblink-react-native: React Native and Expo
packages/shared         the wire protocol and pure helpers every SDK shares (copied in by `bun run sync`)
examples/               plain HTML, Vite + React, Next.js App Router, Expo Router
PROTOCOL.md             what the SDKs send and what IonBlink's ingest accepts
```

```sh
bun install
bun run check     # sync check, typecheck, tests, build, size budgets
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to work on the SDKs, [AGENTS.md](AGENTS.md) if you are a coding agent,
[SECURITY.md](SECURITY.md) to report a vulnerability, and each package's `CHANGELOG.md` for releases. Versions follow
semver; until 1.0, a minor version may change the API and says so in its changelog.

## License

MIT, © 2026 Winding Labs.
