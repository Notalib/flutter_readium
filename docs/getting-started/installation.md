# Installation

## Requirements

| Requirement | Version |
|-------------|---------|
| Flutter SDK | ≥ 3.44.8 |
| Dart SDK | ≥ 3.8.0 |
| Android minSdk | 25 |
| Android compileSdk | ≥ 37 |
| Android Gradle Plugin (AGP) | ≥ 9.1.1 |
| Gradle | ≥ 9.3.1 (for AGP 9.1.x) |
| Kotlin Gradle Plugin | ≥ 2.3 |
| iOS | 15.0+ |

## 1. Add the dependency

```bash
flutter pub add flutter_readium
```

## 2. Android setup

### Minimum SDK

In `android/app/build.gradle.kts`:

```kotlin
android {
  defaultConfig {
    minSdk = 25
  }
}
```

### Compile SDK and Kotlin version

kotlin-toolkit 3.4.0 needs `compileSdk` 37 or later and Kotlin Gradle Plugin 2.3 or newer. In `android/app/build.gradle.kts`:

```kotlin
android {
  compileSdk = maxOf(flutter.compileSdkVersion, 37)
}
```

API 37 requires Android Gradle Plugin (AGP) 9.1.1 or newer according to [Android's API-level compatibility table](https://developer.android.com/build/releases/about-agp#api-level-support). AGP 8 is no longer supported starting with flutter_readium 0.7.0. Set the AGP and Kotlin Gradle Plugin versions in `android/settings.gradle.kts`:

```kotlin
plugins {
  id("com.android.application") version "9.1.1" apply false
  id("org.jetbrains.kotlin.android") version "2.3.21" apply false
}
```

AGP 9.1.x requires Gradle 9.3.1 or newer. Set the wrapper version in `android/gradle/wrapper/gradle-wrapper.properties`:

```properties
distributionUrl=https\://services.gradle.org/distributions/gradle-9.3.1-all.zip
```

Newer AGP versions can require newer Gradle versions; use [Android's AGP/Gradle compatibility table](https://developer.android.com/build/releases/about-agp#updating-gradle). When upgrading from AGP 8, follow [Flutter's Kotlin migration guide](https://docs.flutter.dev/release/breaking-changes/migrate-to-built-in-kotlin) for the Kotlin and Gradle DSL changes.

Without the right `compileSdk` the build fails at `:app:checkDebugAarMetadata`. An older Kotlin Gradle Plugin fails to read the toolkit's Kotlin metadata, because the toolkit is built with Kotlin language version 2.4 and a compiler reads metadata only one minor version ahead of itself.

### Core library desugaring

The readium-kotlin-toolkit artifacts require it. In `android/app/build.gradle.kts`:

```kotlin
android {
  compileOptions {
    isCoreLibraryDesugaringEnabled = true
  }
}

dependencies {
  coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
}
```

Without this the build fails at `:app:checkDebugAarMetadata` with one error per readium artifact:

```
Dependency 'org.readium.kotlin-toolkit:readium-shared:3.4.0' requires core library desugaring
to be enabled for :app.
```

### Fragment activity

The plugin uses platform views that require Fragment support. Change your `MainActivity` to extend `FlutterFragmentActivity`:

```kotlin
import io.flutter.embedding.android.FlutterFragmentActivity

class MainActivity : FlutterFragmentActivity()
```

Without this the app still builds and launches — it only fails when a publication is opened, and
the reader view stays on its loading state:

```
java.lang.IllegalStateException: ::activity. No FragmentActivity available
  — is the plugin attached to a FragmentActivity host?
  at dk.nota.flutterreadium.ReadiumReaderWidget.getActivity(ReadiumReaderWidget.kt:73)
```

### Optional permissions

For TTS and audiobook background playback, add to `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.WAKE_LOCK" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
```

## 3. iOS setup

### Swift Package Manager (recommended)

Swift Package Manager is Flutter's default since 3.44. No setup is needed: Flutter resolves the
Readium packages through the plugin's `Package.swift` when you build the app.

If you turned it off earlier, turn it back on with `flutter config --enable-swift-package-manager`.

### CocoaPods

Use this only if your app still builds with CocoaPods. The CocoaPods trunk becomes read-only in
December 2026, so plan to move to Swift Package Manager.

Add the Readium pods to your `ios/Podfile`. The sources go near the top of the file and the pods go
inside the `target 'Runner'` block. Keep the versions aligned with the plugin pin in
`flutter_readium/ios/flutter_readium.podspec` when upgrading:

```ruby
source 'https://github.com/readium/podspecs'
source 'https://cdn.cocoapods.org/'

target 'Runner' do
  use_frameworks!
  use_modular_headers!

  pod 'ReadiumShared', '~> 3.11.1'
  pod 'ReadiumInternal', '~> 3.11.1'
  pod 'ReadiumStreamer', '~> 3.11.1'
  pod 'ReadiumNavigator', '~> 3.11.1'
  pod 'ReadiumOPDS', '~> 3.11.1'
end
```

Then run `pod install` (or `pod install --repo-update` on the first run).

### App Transport Security

Current swift-toolkit-based readers use a custom URL-scheme handler (no localhost web server), so `NSAppTransportSecurity` exceptions are not required for the plugin itself.

### Background audio (optional)

Add to `Info.plist` to keep audio playing when the app is backgrounded:

```xml
<key>UIBackgroundModes</key>
<array>
  <string>audio</string>
</array>
```

## 4. macOS

**Native macOS desktop is not supported.** The plugin does not register for the macOS target, so a host app that also targets macOS still builds, but reader calls throw `MissingPluginException` there. The upstream swift-toolkit is iOS-only and upstream has marked native macOS [`not_planned`](https://github.com/readium/swift-toolkit/issues/783). No setup is required or useful for the desktop target.

**To reach Mac users, ship the iOS build via "Designed for iPad."** Apple Silicon Macs (M1 and later) execute iOS .ipa binaries natively, and swift-toolkit is maintained with that mode in mind. Upload your iOS app to App Store Connect and keep the **Mac App Store → "Make this app available on Mac"** option enabled — Mac users can then install and run your reader app from the Mac App Store with no additional work.

This path supports Apple Silicon only (Intel Macs are excluded by Apple, not by this plugin).

## 5. Web setup

### Copy the JS bundle

Run once from your app root after installing the package:

```bash
dart run flutter_readium:copy_js_file <dest_dir>
```

This copies `readiumReader.js` — and `readiumZipServiceWorker.js`, needed to open zipped publications (see below) — into your chosen `dest_dir`. We recommend using the `web/` directory.

### Add script tags to index.html

```html
<head>
  <!-- Flutter init -->
  <script src="flutter.js" defer></script>
  <!-- Readium reader -->
  <script src="readiumReader.js" defer></script>
</head>
```

### Zipped publications (optional)

To open `.webpub`/`.audiobook`/`.divina`/`.cbz` archives picked as local files (`openPublicationFromBytes`), the plugin registers `readiumZipServiceWorker.js` as a service worker that unpacks the archive and serves its contents over HTTP. It must be served from the app's base directory (where `index.html` lives) on a secure origin (HTTPS or localhost) — a service worker cannot control pages above its own directory, so if you copied the bundles to a custom directory, this file must also be reachable from the base. Apps that never open picked archives can ignore all of this.

**Flutter's bootstrap.** By default `flutter build web` makes Flutter's loader register its own, deprecated `flutter_service_worker.js` whenever any service worker is already registered. That removes the plugin's worker on the next page load and reloads the page. Apps that use this feature must load Flutter without its service worker: `_flutter.loader.load()` must not be given `serviceWorkerSettings`. If the app has no `web/flutter_bootstrap.js` yet, this is the minimal one:

```js
{{flutter_js}}
{{flutter_build_config}}
_flutter.loader.load();
```

An app that ships a service worker of its own gets an `unavailable` error instead of having it replaced — such apps must either serve the plugin's handler from their own worker or skip this feature.

**Lifetime.** The archive is unpacked into Cache Storage and deleted when the publication is closed or another one is opened; its virtual URL cannot be reopened after that, so call `openPublicationFromBytes` again. If the tab is closed while a book is open, the copy is removed the next time a zipped publication is opened, once it is 7 days old. That clean-up goes by age alone, so a book left open in one tab for longer than 7 days stops loading when another tab opens a zipped publication.

**Size.** The whole archive is held in memory while it is unpacked, so archives of several hundred MB can fail on memory-constrained devices. Serve those from a URL instead.

Archive content is served on your origin, so HTML or SVG entries in an opened archive can run scripts there like any served web publication — only open archives from sources the user trusts.

## Verification

```dart
import 'package:flutter_readium/flutter_readium.dart';

try {
  final pub = await FlutterReadium().openPublication('https://example.org/book.webpub');
  print('Opened: ${pub.metadata.title}');
} on ReadiumException catch (e) {
  print('Failed to open: $e');
}
```
