# Coffee Companion (Android)

Log each bag of beans, get a GaggiMate profile built and loaded for it, review shots,
and let taste ratings tune the recipe. The app talks to the GaggiMate directly over
home Wi-Fi; nothing else needs to run.

## Install
Every push to `main` builds a signed APK and publishes it under **Releases**.
On the phone: open the latest release → tap `CoffeeCompanion-N.apk` → allow your
browser to install unknown apps when asked → Install. New builds update in place.

## Layout
- `app/src/main/assets/index.html`: the screens
- `app/src/main/assets/core.js`: families, tuning rules, shot-file parsers, storage
- `app/src/main/java/.../MainActivity.java`: WebView, native bridge (WebSocket/HTTP/storage), camera
- `app/src/main/java/.../WsClient.java`: minimal WebSocket client for the machine
