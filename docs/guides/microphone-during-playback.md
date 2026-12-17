# Microphone during playback

On iOS, audiobook and TTS playback turns off microphone input for the whole app. A wake-word or speech detector that is already listening stops receiving audio when playback starts, and it reports no error. To keep the microphone available:

```dart
await FlutterReadium().setAudioSessionConfig(
  const AudioSessionConfig(keepMicrophoneAvailable: true),
);
```

Call it before opening a publication. Navigators keep the configuration they were created with, so a change applies from the next opened publication. Pass `const AudioSessionConfig()` to go back to the default.

This does not request microphone permission or start recording; the app or its speech plugin does that. Android and web ignore the setting, because playback does not cut off the microphone there.

## What changes on iOS

One `AVAudioSession` serves the whole app, and Readium configures it when playback starts:

| Setting | Default | `keepMicrophoneAvailable` |
|---------|---------|---------------------------|
| Category | `.playback` | `.playAndRecord` |
| Mode | `.spokenAudio` | `.default` |
| Route sharing policy | `.longFormAudio` | `.default` |
| Options | none | `.defaultToSpeaker`<br>`.allowBluetoothA2DP`<br>`.allowAirPlay` |

Only turn it on if the app needs the microphone during playback: the default is tuned for narration.

## Things to know

- **Give every audio plugin the same values.** The session is shared, so whichever component sets it last wins. If a wake-word or speech plugin also configures the session, pass it the values in the right-hand column.
- **Avoid `mixWithOthers` in other plugins.** A mixable session does not become the Now Playing app, so lock-screen and Control Center controls stop working for the book.
- **Readium applies the configuration when playback starts**, and again when playback resumes after a pause in the background. It deactivates the session when the publication closes or when playback is paused in the background.
- **Bluetooth headsets keep full playback quality**, and the phone's own microphone records. The headset's microphone is not used, since that would switch the headset to low-quality call audio.
- **Echo:** with the book playing through the speaker, the microphone hears the narration. Echo handling belongs to the component that owns the microphone.
