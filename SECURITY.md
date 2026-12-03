# Security

## Report a vulnerability

Please report it privately, not in a public issue:

- GitHub: the **Security** tab of this repository → **Report a vulnerability** (private vulnerability reporting), or
- email **security@ionblink.com**.

Tell us what you found, how to reproduce it, and what an attacker could do with it. We answer within 3 working days,
keep you posted while we fix it, and credit you in the release notes if you want.

## Disclosure

- We confirm the problem (or explain why it isn't one) within 10 working days of your report.
- We aim to ship a fix within 30 days for a critical or high problem and 90 days for the rest, and tell you the date.
- Please keep it private until the fix is released, or for 90 days from your report, whichever comes first. If we need
  longer, we ask you and explain why.
- When the fix is out we publish a GitHub security advisory (with a CVE when it qualifies) and a line in the CHANGELOG.
- Please test only against your own sites and IonBlink account, don't access other people's data, and don't degrade
  the service for others.

## Supported versions

The latest minor version of each package (`ionblink-js`, `ionblink-react`, `ionblink-react-native`) gets security
fixes. The script tag at `https://cdn.ionblink.com/sdk/v1.js` always serves the latest release. A pinned release lives
at `https://cdn.ionblink.com/sdk/<version>/ionblink.min.js` and never changes.

## In scope

- The SDK sending data anywhere other than the configured host, or capturing what it promises not to: input values,
  never-captured fields (password, email, phone, card, one-time code) or marked elements at any level, input values
  in events, unmasked text or values above the masking level.
- Remote config being able to lower a masking level the page or app set, load code (other than the SDK's own inspector chunk, which only the
  site's `replay.console` / `replay.network` setting turns on), or change where data goes.
- Console or network capture leaking what it promises to drop: request query strings, fragments, headers or bodies,
  secret-named values, or text the scrubber covers.
- Script injection through the SDK, the snippet, the CDN build or `ionblink-js/proxy` (for example a proxy that
  forwards cookies or `Authorization`, or reaches paths other than `/v1/*` and `/sdk/*`).
- Supply chain: the published packages or the CDN build not matching this repository.

IonBlink's hosted service (app.ionblink.com, api.ionblink.com) is covered by the same contact.

## How releases are protected

Packages are published from GitHub Actions with npm trusted publishing (OIDC, no stored token) and npm provenance, so
each version on npm links to the commit and workflow that built it (from ionblink-js 0.1.6, ionblink-react 0.1.1 and
ionblink-react-native 0.1.2; the first versions were published by hand). A release runs only from a
`<package>@<version>` tag on a commit in `main`, on GitHub-hosted runners, without dependency install scripts; the job
that holds the npm token only downloads the packed tarball and publishes it. The CDN build pins its two
lazy chunks with Subresource Integrity, and every release lists SHA-384 hashes in `dist/integrity.json`, also served
at `https://cdn.ionblink.com/sdk/<version>/integrity.json`. Use those hashes only with the pinned URL: `v1.js` moves
to each new release, so an `integrity` attribute on it breaks at the next one.
