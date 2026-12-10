**Android: `minSdkVersion` is now 25 (Android 7.1).**
Android 7.0 offers only the P-256 curve in TLS handshakes, which hosts with hardened TLS settings now refuse, so remote publications fail to stream. Raise `minSdk` in your app's `android/app/build.gradle(.kts)` to 25.
