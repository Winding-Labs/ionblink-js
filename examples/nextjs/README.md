# Next.js App Router

`<IonBlinkProvider>` in the root layout, page views from App Router navigations with no code, a custom event from a
client component, and a first-party route at `/ib` so requests stay on your domain.

```sh
(cd ../.. && bun install && bun run build)          # the example uses the packages built from this repo
bun install
echo 'NEXT_PUBLIC_IONBLINK_KEY=ib_pk_…' > .env.local  # your site key, from Sites in the IonBlink app
bun run dev
```

Add `localhost:3000` to Allowed origins in Sites.

On Next.js 15.3+ you can drop the provider and start the SDK in `instrumentation-client.ts` instead:

```ts
import { ionblink } from 'ionblink-js'
ionblink.init(process.env.NEXT_PUBLIC_IONBLINK_KEY!, { apiHost: '/ib' })
```

Server events (an order in a route handler or server action) use
[`ionblink-node`](https://github.com/Winding-Labs/ionblink-node), with `after(() => ib.flush())`.
