# ADR 0004: Audio output volume and fade-out

- **Status:** Proposed
- **Date:** 2026-12-04
- **Scope:** audio volume, and pausing across resource changes, on iOS, Android, and web

## Context

Apps want audio to fade out instead of stopping abruptly, for example when a sleep timer ends. The plugin had no cheap way to change volume while playing.

`AudioPreferences.volume` went through Readium's `submitPreferences`, which has side effects on two platforms. On iOS it also writes the playback rate, and the plugin rebuilds the Now Playing controls. On web it restarts position polling, which defaulted to once a second, so a ramp of ten steps a second would freeze position updates. Android ignored the value. Media overlays play through the same audio navigators. TTS engines fix volume per utterance.

Device tests on iOS and Android showed that a Dart timer keeps running in the background while audio plays, so Dart code can drive a fade.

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
  - **iOS, track change:** the plugin advances to the next resource itself and plays only if playback is still intended.
  - **iOS and Android:** stream recovery rebuilds the player but leaves it paused if the app paused. A pause while it checks the rebuilt player ends the recovery instead of failing it.
  - **Web:** fixed in the toolkit ([readium/ts-toolkit#310](https://github.com/readium/ts-toolkit/pull/310), `@readium/navigator` 2.19.0), which the plugin now requires. The plugin has no workaround of its own.
- The plugin owns the fade. `audioFadeOutAndPause(duration)` fades to silence, pauses, and sets the volume back. It is written once, in shared Dart (`AudioFader`), on top of `audioSetVolume` and `pause`, and has no native code.
  - The player gets the app's volume times a fade gain. The gain is below 1 only while a fade runs, so a fade never overwrites the app's volume.
  - The fade always sets the gain back before it completes, also when it is cancelled or fails. It does so once the player reports that it stopped, so the end of the audio is not heard at full volume. If no stop is reported within 2 seconds, it sets the volume back anyway: hearing audio is better than playing on silently.
  - Calls that start playback (`play`, `resume`, `audioEnable`, `ttsEnable`) cancel the fade and set the volume back first. `pause` pauses at once.
  - Seeking and navigation from the app do not cancel the fade, because apps also navigate by themselves, for example to keep text and audio in step. Cancelling then would keep a sleeping user's book playing. Apps call `audioCancelFadeOut` when the user acts.
  - On Android and iOS, a skip from the lock screen or a headset cancels the fade, because only a user can send it. Web does not: the toolkit handles the browser's media keys itself and does not report them.
- The plugin has no "pause at position" logic and no sleep timer. Apps decide when to fade and for how long.

## Consequences

- Breaking for apps that set `AudioPreferences.volume`; they call `audioSetVolume` instead. It is removed without deprecation because the package is 0.x and had a single known user.
- Playback that starts after a fade, from the app or the lock screen, is at the app's volume without the app doing anything.
- Every play through the plugin writes the volume again, even if it looks unchanged. The native side keeps its volume when only the Dart side restarts, for example when Android recreates the engine in the same process, so it can still hold the volume of an interrupted fade.
- If setting the volume back fails, the next playback call through the plugin retries it. Playback started from the lock screen before that stays quiet.
- A new plugin call that starts playback must go through `AudioFader.playWith`, or it can start in the middle of a fade.
- Stopping at a chapter boundary is only as precise as the position updates. They now default to every 0.2 s on all platforms; before, Android ignored `updateIntervalSecs` and web polled once a second.
- The iOS and web players are reached through private toolkit members, so a toolkit upgrade can break them. Unit tests on both platforms check the shape, and the fallback is a no-op.
- On iOS the plugin, not the toolkit, now advances between resources. A toolkit change to that sequence must be mirrored in `FlutterAudioNavigator`.

## Alternatives

- **Keep `AudioPreferences.volume` and multiply it with `audioSetVolume`:** non-breaking, but one owner controls two values.
- **Treat the preference as a start value that `audioSetVolume` overrides:** needs a rule for preferences sent again later, for example on a speed change, which would otherwise reset the volume mid-fade.
- **Leave the fade to apps, built on `audioSetVolume`:** the first version of this decision. Every app would need the same state handling, and one missed way to start playback leaves the book playing silently.
- **A native fade on each platform:** does not depend on Dart timers, but needs the same state machine three times.
- **Ramp through `submitPreferences`:** stays inside public toolkit API, but writes the iOS rate on every step, freezes web position updates, and does nothing on Android.
- **A native `pauseAt(locator)`:** stops exactly at a boundary, but needs native position tracking on three platforms. Position updates were precise enough.
- **A sleep timer inside the plugin:** device tests showed the app's timer is reliable in the background, and its UI and options belong to the app.
- **On iOS, re-pause when playback starts shortly after a pause:** works without taking over the advance, but depends on a time window and could fight a deliberate resume.
