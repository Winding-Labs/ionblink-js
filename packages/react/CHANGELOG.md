# Changelog: ionblink-react

## 0.1.1 - Unreleased

No code change. The first version published by CI (npm trusted publishing), with npm provenance.

## 0.1.0 - 2026-12-02

First public release.

- `<IonBlinkProvider siteKey options user client>`: starts `ionblink-js` once, and keeps identity in step with the
  `user` prop (`set()` on a new person or new traits, `reset()` on sign-out). Ships with `'use client'`.
- `useIonBlink()`: the client from the nearest provider, or the shared one.
- `ionblink-react/next`: `ionblinkRoute()` for an App Router first-party route. No rewrite helper: a rewrite forwards
  the site's cookies to IonBlink (security review).
