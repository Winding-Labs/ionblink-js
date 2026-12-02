# Third-party notices

The packages in this repository are MIT licensed ([LICENSE](LICENSE)). Only one of them ships someone else's code.

| Package | Third-party code it ships |
|---|---|
| `ionblink-js` | Its CDN replay chunk (`dist/r-<hash>.js`, also served at `cdn.ionblink.com/sdk/r-<hash>.js`) bundles [rrweb](https://github.com/rrweb-io/rrweb) (`@rrweb/record`, `rrweb`, `rrweb-snapshot`, `@rrweb/types`, `@rrweb/utils`) and [base64-arraybuffer](https://github.com/niklasvh/base64-arraybuffer), both MIT. Its npm builds don't bundle them: `@rrweb/record` is a dependency. |
| `ionblink-react` | None. |
| `ionblink-react-native` | None. |

The full licence texts are in [packages/browser/THIRD-PARTY-NOTICES.txt](packages/browser/THIRD-PARTY-NOTICES.txt).
That file ships in the `ionblink-js` npm package, and the build writes it beside the replay chunk as
`dist/r-<hash>.js.LICENSE.txt`, which the CDN serves next to the chunk.
