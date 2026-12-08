# AGENTS.md

Instructions for coding agents. Part 1 installs IonBlink into someone's project. Part 2 is for working on this
repository.

## Part 1: install IonBlink in a project

IonBlink is product analytics built for agents. Work on a branch and open one pull request; never merge it yourself.

**If the person gave you an IonBlink setup code (`IBS-XXXX-XXXX`), stop here and follow
https://app.ionblink.com/setup.md instead.** It also connects IonBlink's MCP server and reports each step to their
setup screen. Otherwise:

1. **Get the site key.** Ask the person for their site key (`ib_pk_` and 24 letters or digits, from Sites in the
   IonBlink app). It is public: it belongs in client code. Never accept a secret key (`ib_sk_…`) for client code.
2. **Pick the package from the project:**

   | The project has | Install | Start it |
   |---|---|---|
   | `next` | `ionblink-js ionblink-react` | `instrumentation-client.ts` (Next.js 15.3+) or `<IonBlinkProvider>` in `app/layout.tsx`; add `app/ib/[...path]/route.ts` with `ionblinkRoute()` and `apiHost: '/ib'` |
   | `react` (Vite, React Router, Remix) | `ionblink-js ionblink-react` | `<IonBlinkProvider siteKey=…>` around the app |
   | `expo` or `react-native` | `npx expo install ionblink-react-native @react-native-async-storage/async-storage expo-crypto expo-application expo-device expo-localization` | `<IonBlinkProvider siteKey=… options={{ storage: AsyncStorage }}>` in the root layout; `useIonBlinkRouter()` from `ionblink-react-native/expo-router` inside it |
   | any other web stack, or no bundler | nothing | `<script src="https://cdn.ionblink.com/sdk/v1.js" crossorigin="anonymous" data-key="ib_pk_…" async></script>` before `</head>` |
   | Vue, Svelte, Angular, Astro, plain TS | `ionblink-js` | `ionblink.init('ib_pk_…')` once in browser-only code |

   Use the project's package manager (look for `bun.lock`, `pnpm-lock.yaml`, `yarn.lock` or `package-lock.json`).
   If `npm view ionblink-js version` prints nothing, the packages aren't published yet: use the script tag for web
   projects, and tell the person that React Native has to wait.
3. **Put the key in config, not code**, where the framework expects public values: `NEXT_PUBLIC_IONBLINK_KEY`,
   `VITE_IONBLINK_KEY`, `EXPO_PUBLIC_IONBLINK_KEY`. Add it to `.env.example` too.
4. **Identify people at sign-in** with your own user id, never an email, as `id`: pass `user={user && { id: user.id,
   email: user.email, name: user.name }}` to the provider, or call `ionblink.set({ id, email, name })` where sign-in
   succeeds and `ionblink.reset()` on sign-out.
5. **Consent.** If the site already has a consent banner, call `ionblink.consent({ analytics, replay })` from its
   callbacks. Otherwise leave it: IonBlink starts in a cookieless, id-free mode in regions that need consent.
6. **Content-Security-Policy.** If the site sends one, add `https://api.ionblink.com` to `connect-src` (and
   `script-src` for the script tag), or use the first-party route (Next.js step above, or `proxy()` from
   `ionblink-js/proxy` in any fetch handler).
7. **Server events** (orders, webhooks): use `ionblink-node` on the server with a secret key in a server-only env var
   (`IONBLINK_SECRET_KEY`, never `NEXT_PUBLIC_…`). See https://github.com/Winding-Labs/ionblink-node/blob/main/AGENTS.md.
8. **Check it.** Run the app, open a page, and look at the console: with `debug` on (default on localhost) the SDK
   logs what it sends, and any problem (a wrong key, a CSP block, an origin IonBlink doesn't know) says what to fix.
   In the Network tab, `POST …/v1/batch` should answer 202.
9. **Never** send passwords, tokens, or what people type as event properties. Password, card and code fields are never
   recorded; at the site's default masking level (`off`) replays show everything else as people see it, what they type
   included. Mark anything else private with `data-ib-mask` (or `data-ib-block`) on the web, `<IonBlinkMask>` in React
   Native. Name custom events as "Object Action" (`Report Exported`) with a few useful props.

## Part 2: work on this repository

```sh
bun install
bun run check          # sync check, typecheck, tests, build, size budgets: run before every commit
bun run sync           # after editing packages/shared
bun run --cwd packages/browser demo   # mock ingest + demo pages on http://localhost:8787
```

- `packages/shared/src` is the only place to edit `protocol.ts`, `scrub.ts`, `props.ts` and `rage.ts`. The copies in
  each SDK's `src/` start with a GENERATED line; CI fails if they drift.
- `packages/browser`: `core.ts` is the core (must stay within the size budget: `bun run size`; only what a visitor
  who leaves in the first second needs belongs there), `x.ts` the extras chunk with `replayctl.ts` (the replay gate
  and recorder lifecycle), `replay.ts` the replay chunk, `inspect.ts` the inspector chunk (console and network, started
  by the replay chunk), `cdn.ts` the script-tag build, `snippet.js` the inline snippet.
- `packages/react-native/src/client.ts` holds all of the RN logic with the platform injected, so tests run in bun.
  Bump `VERSION` there with `package.json`.
- Public API changes need: types and JSDoc, a test, the package README, and a line in its `CHANGELOG.md`.
- The SDK must never throw into the host app: wrap new public methods with `guard()` (browser) like the others.
- Privacy rules are tests, not suggestions: never capture sensitive fields (mask.ts SENSITIVE) or marked elements at
  any level, never send an input value in an event, never let remote config lower a level the page or app set itself
  (it decides only when they set none: consent.ts `levelOf`), never add a field to the wire format without updating
  `PROTOCOL.md` and the protocol types.
- CI runs only typecheck, unit tests, build and size. Don't add jobs, browsers or e2e suites to CI.
- Don't add runtime dependencies without a strong reason: the browser SDK has one (`@rrweb/record`, loaded lazily).
- Console and network capture stay off unless the site's remote config says `true`, never record the SDK's own
  requests, headers, bodies, query strings or fragments, and never record a console line unmasked: tests in
  `packages/browser/test/inspect.test.ts`.
