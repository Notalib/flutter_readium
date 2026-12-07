# iOS audio session

On iOS, one `AVAudioSession` serves the whole app. When audiobook or TTS playback starts, Readium sets that session's category, mode, route sharing policy and options. By default it uses Readium's own values, which allow output only:

| Setting | Default |
|---------|---------|
| Category | `.playback` |
| Mode | `.spokenAudio` |
| Route sharing policy | `.longFormAudio` |
| Options | none |

Android and web have no shared session like this, so `setIOSAudioSessionConfig` does nothing there.

## When to change it

Change it if the app captures the microphone while a book plays, for example for wake-word detection or voice commands. With `.playback`, iOS gives the app no microphone input. A detector that is already listening stops receiving audio when playback starts, and it reports no error.

```dart
await FlutterReadium().setIOSAudioSessionConfig(
  const IOSAudioSessionConfig(
    category: IOSAudioSessionCategory.playAndRecord,
    mode: IOSAudioSessionMode.defaultMode,
    routeSharingPolicy: IOSAudioRouteSharingPolicy.defaultPolicy,
    options: {
      IOSAudioSessionOption.defaultToSpeaker,
      IOSAudioSessionOption.allowBluetoothA2DP,
    },
  ),
);
```

Call it before opening a publication. Navigators keep the configuration they were created with, so a change applies from the next opened publication.

## Things to know

- **Give every audio plugin the same values.** The session is shared, so whichever component sets it last wins. If a wake-word or speech plugin also configures the session, pass it the same category, mode and options.
- **Readium applies the configuration when playback starts**, and again when playback resumes after a pause in the background. It deactivates the session when the publication closes or when playback is paused in the background.
- **`.longFormAudio` only works with `.playback`.** Use `defaultPolicy` with `playAndRecord`. iOS rejects an invalid combination, and Readium only logs the error (`Failed to start the audio session`), so the previous session settings stay in place.
- **`playAndRecord` plays through the earpiece** unless `defaultToSpeaker` is set.
- **Bluetooth:** `allowBluetoothA2DP` keeps headphone playback at full quality while the phone's microphone records. `allowBluetoothHFP` lets the headset's microphone be used, but switches the headset to low-quality call audio.
- **`mixWithOthers` turns off the lock-screen controls.** A mixable session does not become the Now Playing app, so lock-screen and Control Center controls stop working for the book.
- **Echo:** with the book playing through the speaker, the microphone hears the narration. `voiceChat` and `videoChat` modes enable iOS echo cancellation when the microphone is captured with voice processing, but they also process and can quieten playback. Echo handling belongs to the component that owns the microphone.
