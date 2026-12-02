# Expo Router

`ionblink-react-native` in an Expo Router app: the provider in the root layout, screens from `useIonBlinkRouter()`,
taps and app lifecycle for free, and a custom event, identify and reset from buttons. Pure JS, so it runs in Expo Go.

```sh
(cd ../.. && bun install && bun run build)            # the example uses the packages built from this repo
bun install && npx expo install --fix                 # align the Expo modules with your Expo SDK
echo 'EXPO_PUBLIC_IONBLINK_KEY=ib_pk_…' > .env.local   # your site key, from Sites in the IonBlink app
bun run start
```

Apps send no `Origin`, so there is nothing to allow in Sites. `debug: true` in `options` logs what the SDK sends.
