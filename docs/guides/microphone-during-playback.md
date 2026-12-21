# Microphone during playback

On iOS, audiobook and TTS playback uses an output-only audio session by default. While a book plays, the app cannot start recording, and a recording that is already running stops when the book closes. With `keepMicrophoneAvailable`, playback does not cut off the app's recording while the app is in the foreground:

```dart
await FlutterReadium().setAudioSessionConfig(
  const AudioSessionConfig(keepMicrophoneAvailable: true),
);
```

Call it before enabling playback. A change applies the next time `audioEnable` or `ttsEnable` is called. Pass `const AudioSessionConfig()` to go back to the default.

When switching from default playback, await `closePublication()` first, then await `setAudioSessionConfig` before starting recording. On iOS, the configuration call waits briefly for the previous session to finish closing. The wait is a precaution and cannot guarantee that teardown has finished under every condition.

The plugin does not request microphone permission, record, or restart a recording; the app or its speech plugin does that. Android and web ignore the setting, because playback does not cut off the microphone there.

## What changes on iOS

One `AVAudioSession` serves the whole app, and Readium configures it when playback starts:

| Setting | Default | `keepMicrophoneAvailable` |
|---------|---------|---------------------------|
| Category | `.playback` | `.playAndRecord` |
| Mode | `.spokenAudio` | `.default` |
| Route sharing policy | `.longFormAudio` | `.default` |
| Options | none | `.defaultToSpeaker`<br>`.allowBluetoothA2DP`<br>`.allowAirPlay` |

The session also stays active when a book closes or playback moves to another book.

Only turn it on while the app needs the microphone, for example when the user has enabled a wake word: the default is tuned for narration.

## When recording still stops

When the app is in the background and nothing is playing, Readium deactivates the shared session and iOS stops any running recording. The app may get no notification. Start recording again when the app returns to the foreground.

## Things to know

- **Give every audio plugin the same values.** The session is shared, so whichever component sets it last wins. If a wake-word or speech plugin also configures the session, pass it the values in the right-hand column.
- **Avoid `mixWithOthers` in other plugins.** A mixable session does not become the Now Playing app, so lock-screen and Control Center controls stop working for the book.
- **Readium applies the configuration when playback starts**, and again when playback resumes after a pause in the background.
- **Bluetooth headsets keep full playback quality**, and the phone's own microphone records. The headset's microphone is not used, since that would switch the headset to low-quality call audio.
- **Echo:** with the book playing through the speaker, the microphone hears the narration. Echo handling belongs to the component that owns the microphone.
