# Vite + React

`ionblink-react` around a small app: the provider starts the SDK, its `user` prop follows sign-in and sign-out, and a
button sends a custom event with `useIonBlink()`.

```sh
(cd ../.. && bun install && bun run build)   # the example uses the packages built from this repo
bun install
echo 'VITE_IONBLINK_KEY=ib_pk_…' > .env.local  # your site key, from Sites in the IonBlink app
bun run dev
```

Add `localhost:5173` to Allowed origins in Sites. The console shows what the SDK sends (debug is on for localhost).
