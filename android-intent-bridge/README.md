# Hariom Driver — Android intent bridge

A deliberately tiny Android app whose only job is to make **Driver** appear in
Android's **Open with** chooser (and share sheet) when a location/link is tapped
in WhatsApp, then hand the URL to the installed Driver PWA.

No WebView, no push, no permissions — Chrome owns the web session.

## How it works

```
WhatsApp location tap
  └─ geo:<lat>,<lng>?q=…               (VIEW intent)
      └─ MainActivity  →  https://hariom-delivery-v2.onrender.com/driver_interface.html?shared=<encoded>
          └─ Chrome routes in-scope URL to the installed Driver PWA (or a tab)
              └─ driver_interface opens the "Attach location to DO" sheet
```

- `geo:` filter must **not** declare `android:host` (even `"*"` blocks the chooser).
- `https://maps.google.com/...`, `maps.app.goo.gl`, `goo.gl/maps` links and
  `text/plain` shares are handled by the other filters.
- No arguments → the app just opens `driver_interface.html` normally.

## Build

Requires JDK 17 and the Android SDK (put `ANDROID_HOME` in the environment).
Android Studio can also open this folder directly and use **Build → Generate
Signed Bundle / APK**.

```bash
cd android-intent-bridge

# One-time: point Gradle at the SDK if you don't use ANDROID_HOME
echo "sdk.dir=C:\\Users\\<you>\\AppData\\Local\\Android\\Sdk" > local.properties

gradle assembleDebug          # debug APK (installable as-is)
# or, for a release build signed with your own keystore:
gradle assembleRelease
```

APK paths:

- `app/build/outputs/apk/debug/app-debug.apk`
- `app/build/outputs/apk/release/app-release-unsigned.apk` (sign before installing)

If `gradle` is not on PATH, use Android Studio's bundled Gradle or install the
Gradle wrapper from a new project (`gradle wrapper`).

## Install (per driver phone)

A debug APK built on 2026-07-01 with API 35 is at
`android-intent-bridge/app/build/outputs/apk/debug/app-debug.apk`
(copy also written to the repo root as `HariomDriver-debug.apk`).

- USB: `adb install -r android-intent-bridge/app/build/outputs/apk/debug/app-debug.apk`
- Or copy the APK to the phone (WhatsApp to yourself, USB, or Drive).

1. Copy the APK to the phone (WhatsApp to yourself, USB, or Drive).
2. Open it → allow **Install unknown apps** for the file manager/browser used.
3. Install. The app has no launcher icon requirement, but it will appear in
   Settings → Apps as **Hariom Driver**.
4. Tap a location in WhatsApp → the chooser should now list
   **Maps / Porter / Hariom Driver**. First time, choose Hariom Driver and
   optionally tap **Always**.

## Updating

Keep one signing key and bump `versionCode` in `app/build.gradle.kts`; the new
APK then installs over the previous one. Uninstall first if the signature
changes.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Driver missing from the chooser | Driver PWA installed? APK installed? Or `android:host` was added to the `geo` filter. |
| Opens Chrome but not the PWA | PWA not installed, or its `scope` changed — re-add to home screen. |
| "No coordinates found" in the app | Link was a place name or `maps.app.goo.gl` short link that could not be resolved; paste the full link instead. |
| App not in the share sheet | WhatsApp doesn't share location bubbles directly on some versions — use WhatsApp → Maps → Share, or copy the link and use the 📍 button in the app. |
