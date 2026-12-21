# FlutterReadium class

`FlutterReadium` is a singleton that provides the full reader API. Obtain the instance with `FlutterReadium()`.

## Publication lifecycle

| Method | Description |
|--------|-------------|
| `loadPublication(url)` | Parse a publication manifest without opening it for reading. Never affects the open publication. |
| `openPublication(url)` | Open a publication for reading; required before showing [ReadiumReaderWidget] or using any navigation API. :warning: Only one publication can be open at a time. Opening the URL that is already open returns that publication without reloading it; call `closePublication()` first to reload. |
| `openPublicationFromBytes(bytes, fileName)` | Open a packaged archive (.webpub, .audiobook, .divina, .cbz) from a byte buffer, e.g. picked with `file_picker`. Web-only; on native, write the bytes to a file and use `openPublication`. The archive is deleted when the publication is closed or another one is opened, so its URL cannot be reopened afterwards. See [installation](../getting-started/installation.md#zipped-publications-optional) for the service-worker setup. |
| `closePublication()` | Close the current publication and release native resources |

```dart
final pub = await FlutterReadium().openPublication(url);
// ...
await FlutterReadium().closePublication();
```

## Navigation

| Method | Description |
|--------|-------------|
| `goForward()` | Next page or section |
| `goBackward()` | Previous page or section |
| `goToLocator(locator)` | Navigate to an exact position; returns `true` on success |
| `goToProgression(value)` | Navigate to a 0.0–1.0 position in the current resource |
| `goByLink(link, pub)` | Navigate to a publication link |
| `toPhysicalPageIndex(index, pub)` | Navigate to a printed page number. TODO: will be deprecated in favor of `goByLink` |
| `skipToNextTOC(publication, currentTocHref)` | Skip to next chapter |
| `skipToPreviousTOC(publication, currentTocHref)` | Skip to previous chapter |

## Preferences

| Method | Description |
|--------|-------------|
| `setDefaultPreferences(prefs)` | Set EPUB defaults applied to all future publications. See [preferences.md](./preferences.md#preferences) |
| `setDefaultPDFPreferences(prefs)` | Set PDF defaults applied to every PDF opened afterwards. `setPDFPreferences` also updates them. See [preferences.md](./preferences.md#pdfpreferences) |
| `setEPUBPreferences(prefs)` | Apply EPUB display preferences to the current publication. See [preferences.md](./preferences.md#preferences) |
| `setPDFPreferences(prefs)` | Apply PDF display preferences to the current publication and update the PDF defaults. See [preferences.md](./preferences.md#pdfpreferences) |
| `setCustomHeaders(headers)` | Set HTTP headers used for all network requests |
| `setLogLevel(level)` | Set the plugin's internal log verbosity |
| `setAudioRecoveryPolicy(policy)` | Configure audio-stream error recovery and resource-loading watchdog reporting/recovery. See [error-codes.md](./error-codes.md#audiorecoverypolicy) |
| `setAudioSessionConfig(config)` | Keep the microphone available during audiobook and TTS playback (`keepMicrophoneAvailable`, iOS only). See [microphone-during-playback.md](../guides/microphone-during-playback.md) |

## Decorations

```dart
// Apply (or replace) a named group
await FlutterReadium().applyDecorations('highlights', decorations);

// Clear a group
await FlutterReadium().applyDecorations('highlights', []);
```

## TTS

| Method | Description |
|--------|-------------|
| `ttsEnable(prefs)` | Enable TTS for the current publication. See [preferences.md](./preferences.md#ttspreferences) |
| `ttsSetPreferences(prefs)` | Update TTS preferences without restarting. See [preferences.md](./preferences.md#ttspreferences) |
| `ttsGetAvailableVoices()` | List all available voices |
| `ttsSetVoice(id, language)` | Set a specific voice; `language` scopes it to a content language |
| `setDecorationStyle(utterance, range)` | Set decoration styles for TTS highlighting |
| `ttsSetExternalEngine(synthesizer)` | Play the audio of each utterance from `synthesizer` instead of the platform engine; `null` restores it. iOS and Android. See [custom-tts-engine.md](../guides/custom-tts-engine.md) |

Available voices include the platform identifier, name, language, network status, gender and quality. When Readium Speech recognizes a voice, it provides a friendly `label`. Platform-reported `male` or `female` gender is preserved; a missing, `null`, or `unspecified` gender uses catalog gender when available, otherwise it remains `unspecified`. Platform-reported quality is preserved; when missing, it falls back to the highest quality listed by Readium Speech, which may describe a different variant. `label` is `null` when no match is found. Readium Speech `veryHigh` maps to `TTSVoiceQuality.highest`.

### TODO: Slightly inconsistent that audioEnable takes a fromLocator and ttsEnable doesn't.

## Audio

| Method | Description |
|--------|-------------|
| `audioEnable(prefs, fromLocator)` | Enable audio playback. See [preferences.md](./preferences.md#audiopreferences) |
| `audioSetPreferences(prefs)` | Update audio preferences. See [preferences.md](./preferences.md#audiopreferences) |
| `audioSeekBy(offset)` | Seek by a Duration offset rounded to whole seconds (positive = forwards, negative = backwards) |
| `audioSetVolume(volume)` | Set the audio and media-overlay volume, 0.0–1.0 (clamped). Not a preference: it applies at once, also before playback starts, and is kept across publications. No effect on TTS. |
| `audioFadeOutAndPause(duration)` | Fade to silence, pause, and set the volume back, for example when a sleep timer ends |
| `audioCancelFadeOut()` | Cancel a running fade and keep playing at the set volume |

`audioFadeOutAndPause` returns `true` once playback is paused, and `false` if the fade was cancelled. The volume is back when it completes, so later playback is never quiet, also from the lock screen. `play`, `resume`, `audioEnable`, `ttsEnable`, `stop` and `closePublication` cancel it, and so does a skip from the lock screen or a headset on Android and iOS (web does not report those); `pause` pauses at once. Seeking and navigation from the app do not cancel it, so call `audioCancelFadeOut` when the user does that. TTS volume cannot change: call `pause` for TTS instead. Design and alternatives: [ADR 0004](../adr/0004-audio-output-volume.md).

```dart
await reader.audioSetVolume(0.3); // the first sound of the next audiobook is already at 0.3

final paused = await reader.audioFadeOutAndPause(const Duration(seconds: 5));
```

## Shared playback controls

Used by both TTS and audio modes:

```dart
await reader.play(locator);   // null = current position
await reader.pause();
await reader.resume();
await reader.stop();
await reader.next();
await reader.previous();
```

## Search

```dart
final results = await FlutterReadium().searchInPublication('query');
```

## Event streams

| Stream | Type | Description |
|--------|------|-------------|
| `onReaderStatusChanged` | `ReadiumReaderStatus` | Loading, ready, closed, error. See [enums.dart](../../flutter_readium_platform_interface/lib/src/enums.dart) |
| `onTextLocatorChanged` | `Locator` | Visual reader position changes. See [locator.md](./locator.md) |
| `onTimebasedPlayerStateChanged` | `ReadiumTimebasedState` | Audio/TTS playback state. See [timebased_state.dart](../../flutter_readium_platform_interface/lib/src/timebased_state.dart) |
| `onExternalPlaybackCommand` | `ReadiumExternalPlaybackCommand` | System media-control commands such as headphones / Control Center play and pause. See [external_playback_command.dart](../../flutter_readium_platform_interface/lib/src/external_playback_command.dart) |
| `onErrorEvent` | `ReadiumError` | Non-fatal errors. See [readium_exceptions.dart](../../flutter_readium_platform_interface/lib/src/exceptions/readium_exceptions.dart) |
