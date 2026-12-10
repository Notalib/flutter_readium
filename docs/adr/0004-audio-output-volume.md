# ADR 0004: Audio output volume for app-driven fades

- **Status:** Proposed
- **Date:** 2026-12-04
- **Scope:** audio volume, and pausing across resource changes, on iOS, Android, and web

## Context

Apps want audio to fade out instead of stopping abruptly, for example when a sleep timer ends. The plugin had no cheap way to change volume while playing.

`AudioPreferences.volume` went through Readium's `submitPreferences`, which has side effects on two platforms. On iOS it also writes the playback rate, and the plugin rebuilds the Now Playing controls. On web it restarts position polling, which defaulted to once a second, so a ramp of ten steps a second would freeze position updates. Android ignored the value. Media overlays play through the same audio navigators. TTS engines fix volume per utterance.

Device tests on iOS and Android showed that a Dart timer keeps running in the background while audio plays, so an app can drive a fade itself.

Separately, a pause could be undone by the plugin or the toolkit it wraps:

- **iOS:** the toolkit's end-of-resource handler loads the next resource and then calls `play()`. A pause made while it loads is overridden.
- **Android:** after a stream error, the recovery loop rebuilds the player and calls `play()`, even if the app paused meanwhile.
- **Web:** ts-toolkit's `AudioNavigator` had the same end-of-track sequence as iOS, and also reported the element's own end-of-track pause as a pause.

## Decision

- Volume is a live control, not a preference.
  - `audioSetVolume(double)` is the only way to set it, and `AudioPreferences.volume` is removed.
  - The plugin keeps the value for the process, across publications and navigator rebuilds. It can be set before playback, and new navigators start at it, so the first sound is right.
  - It takes effect at once with no other side effects, and has no effect on TTS.
- Each platform writes the player directly: iOS `AVPlayer.volume`, Android Media3 `Player.volume`, web the toolkit's `WebAudioEngine.setVolume`. On iOS and web every preference conversion also carries the volume, so `submitPreferences` never resets it. If the player can't be reached, the call logs once and only new navigators get the value.
- A pause holds:
  - **iOS:** the plugin advances to the next resource itself and plays only if playback is still intended.
  - **Android:** recovery rebuilds the player but leaves it paused if the app paused.
  - **Web:** fixed in the toolkit ([readium/ts-toolkit#310](https://github.com/readium/ts-toolkit/pull/310), `@readium/navigator` 2.19.0), which the plugin now requires. The plugin has no workaround of its own.
- The plugin has no fade, curve or "pause at position" logic. Apps build fades from `audioSetVolume`, `pause` and `onTimebasedPlayerStateChanged`.

## Consequences

- Breaking for apps that set `AudioPreferences.volume`; they call `audioSetVolume` instead. It is removed without deprecation because the package is 0.x and had a single known user.
- Apps own the fade policy and must restore the volume themselves, including when playback resumes from outside the app, such as the lock screen.
- Stopping at a chapter boundary is only as precise as the position updates. They now default to every 0.2 s on all platforms; before, Android ignored `updateIntervalSecs` and web polled once a second.
- The iOS and web players are reached through private toolkit members, so a toolkit upgrade can break them. Unit tests on both platforms check the shape, and the fallback is a no-op.
- On iOS the plugin, not the toolkit, now advances between resources. A toolkit change to that sequence must be mirrored in `FlutterAudioNavigator`.

## Alternatives

- **Keep `AudioPreferences.volume` and multiply it with `audioSetVolume`:** non-breaking, but one owner controls two values.
- **Treat the preference as a start value that `audioSetVolume` overrides:** needs a rule for preferences sent again later, for example on a speed change, which would otherwise reset the volume mid-fade.
- **`fadeOutAndPause(duration)` in the plugin:** the plugin owns ramp, cancel and result, and apps can't be left playing quietly. It costs about 2.5 times the plugin code, with the same state machine on three platforms, for a single consumer.
- **Ramp through `submitPreferences`:** stays inside public toolkit API, but writes the iOS rate on every step, freezes web position updates, and does nothing on Android.
- **A native `pauseAt(locator)`:** stops exactly at a boundary, but needs native position tracking on three platforms. Position updates were precise enough.
- **A sleep timer inside the plugin:** device tests showed the app's timer is reliable in the background, and its UI and options belong to the app.
- **On iOS, re-pause when playback starts shortly after a pause:** works without taking over the advance, but depends on a time window and could fight a deliberate resume.
