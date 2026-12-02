# Contributing

Thanks for helping. Bug reports, fixes and docs improvements are all welcome. For a bigger change, open an issue first
so we can agree on the shape before you write it.

## Setup

You need [Bun](https://bun.sh) 1.3 or newer.

```sh
bun install
bun run check     # sync check, typecheck, tests, build, size budgets
```

| Command | What it does |
|---|---|
| `bun run sync` | Copies `packages/shared/src/*` into each SDK (run after editing anything there) |
| `bun run typecheck` | Checks the copies are in sync, then typechecks every package |
| `bun run test` | Unit tests in every package (bun test; happy-dom for the browser and React) |
| `bun run build` | Builds every package (`dist/`) |
| `bun run size` | Fails when a size budget breaks (`packages/browser/scripts/size.ts`: core, extras, replay, inspector, snippet, npm initial; React 1 KB) |
| `bun run --cwd packages/browser demo` | A mock ingest and demo pages on http://localhost:8787 that print every batch |
| `bun run --cwd packages/browser verify` | The demo pages in headless Chrome (needs a local Chrome); not run in CI |

## Pull requests

- Keep each PR to one change, with a test that fails without it.
- Public API changes also update the package README and add a line under "Unreleased" in its `CHANGELOG.md`.
- Edit shared code only in `packages/shared/src`, never the generated copies.
- The SDKs must never throw into the host page or app, never capture input values, and never let remote config weaken
  masking. Reviews check these first.
- CI runs one job per pull request: typecheck, tests, build and size. For first-time contributors it starts after a
  maintainer approves the run.
- By contributing you agree your work is released under the MIT license.

## Releases

Maintainers release each package on its own:

1. Bump `version` in the package's `package.json` (and `VERSION` in `packages/react-native/src/client.ts` for React
   Native), and move its CHANGELOG entries from "Unreleased" to the new version with the date.
2. Merge to `main`, then push a tag named `<package>@<version>`, e.g. `ionblink-js@0.2.0`.
3. `.github/workflows/release.yml` checks the tag matches the version and is on `main`, runs the checks and packs the
   package (job `build`); then job `publish`, the only one with the npm OIDC token, publishes that tarball with
   provenance through npm trusted publishing (no npm token is stored anywhere).

The first version of each package is published by hand by the npm account owner, because npm trusted publishing needs
the package to exist; after that, each package's trusted publisher is this repository, `release.yml`, and the `npm`
environment.
