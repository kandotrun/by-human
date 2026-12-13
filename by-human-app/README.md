# By Human mobile prototype

This directory holds the earlier Expo experiment. The Rust server and its web client run independently. To work on the live web client, follow the [repository guide](../README.md).

## Prerequisites

The prototype now uses Expo SDK 58, React Native 0.88 and React 19.3. The upgrade from SDK 52 raises the development and device minimums for this directory only.

- Use Node.js 22.13 or later in the 22.x line, 24.3 or later in the 24.x line, or 26 or newer. Use the npm version included with Node.
- For iOS, use iOS 16.4 or newer. Local native builds require macOS with Xcode 26.4 or newer.
- For Android, use Android 7 or newer. Install Android SDK Platform 37 for local native builds.

See the [Expo SDK compatibility table](https://docs.expo.dev/versions/latest/) for the platform requirements.

## Run locally

From this directory, install the locked packages and start the browser preview.

```sh
npm ci
npm run web
```

Open **Explore**, expand a section, then return to **Home**. For a device or simulator, use `npm start` and a client compatible with SDK 58. The routes are under `app/`.

## Verify the prototype

```sh
npx expo install --check
npx tsc --noEmit
npx jest --runInBand
npx expo export --platform all
```

Exporting creates local JavaScript bundles for Android, iOS and the web. Native installation and distribution are separate steps.
