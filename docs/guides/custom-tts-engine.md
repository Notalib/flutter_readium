# Custom TTS Engine

By default, TTS speaks with the platform engine: AVSpeechSynthesizer on iOS, the Android TTS engine on Android. `ttsSetExternalEngine` lets the app supply the audio of each utterance instead. Use it for an on-device neural voice, a cloud TTS API, or pre-recorded audio.

Readium keeps everything else: it splits the publication into utterances, highlights the current one, turns pages, and handles play, pause, next and previous. The synthesizer only turns one utterance into one audio file.

iOS and Android only. On web, `ttsSetExternalEngine` throws `UnimplementedError`.

## Setting an external engine

```dart
await reader.ttsSetExternalEngine((request) async {
  final file = await myVoice.synthesizeToFile(request.text, language: request.language);
  return file.path;
});

await reader.ttsEnable(TTSPreferences(speed: 1.0));
await reader.play(null);
```

The synthesizer receives a `ReaderTTSRequest` with the utterance `text` and its BCP 47 `language` (for example `fr-FR`), or `null` when unknown. It returns the absolute path of a local audio file in a format the platform player decodes: MP3, AAC (M4A) or WAV.

The engine is picked when TTS starts. Call `ttsSetExternalEngine` before `ttsEnable`; switching between the external and the platform engine takes effect at the next `ttsEnable`. Passing another synthesizer during a session applies from the next utterance.

To go back to the platform engine:

```dart
await reader.ttsSetExternalEngine(null);
await reader.ttsEnable(TTSPreferences(speed: 1.0));
```

A running session keeps calling the previous synthesizer until the next `ttsEnable`, so release its resources (a loaded model, for example) only after that call.

## How an utterance is played

```mermaid
sequenceDiagram
    participant R as Readium
    participant N as External engine (Swift / Kotlin)
    participant D as Dart synthesizer
    R->>N: speak(utterance)
    N->>D: synthesize(request)
    D-->>N: audio file path
    N->>N: play the file
    N-->>R: utterance done
    R->>R: highlight and speak the next utterance
```

The native side asks for an utterance only when Readium is about to speak it, so the time the synthesizer takes is heard as a pause between utterances. Keep it short, for example by caching the audio of utterances already synthesized.

When the user pauses, skips or stops, the native side stops the current file. A synthesizer call that is still running completes, but its result is discarded.

## Preferences and voices

| `TTSPreferences` field | With an external engine |
|------------------------|-------------------------|
| `speed` | Applied by the native player (0.5× to 2× on iOS), without changing the pitch |
| `pitch` | Ignored; the synthesizer owns the voice |
| `voiceIdentifier`, `voices`, `ttsSetVoice` | Not supported; choose the voice in the synthesizer |
| `languageOverride` | Not supported; leave it unset and choose the language in the synthesizer |

`ttsGetAvailableVoices` returns an empty list while an external engine is active. To offer platform voices in the same picker, fetch them before starting the external session.

## Errors

If the synthesizer throws, or returns a file the player cannot decode, the utterance fails and the error is reported the same way as a failure of the platform engine (see [Error Handling](error-handling.md)).

## Limitations

- Highlighting is per utterance. Word-level ranges are not reported, so the range decoration of `setDecorationStyle` is not drawn.
- On iOS, if the user leaves the app or locks the screen before the first utterance has started playing, iOS may suspend the app until it is opened again. Later pauses of a few seconds between utterances are fine, as long as the app has the `audio` background mode. Longer ones are untested.
- Delete the audio files the synthesizer returns once they have been played; the plugin does not.
