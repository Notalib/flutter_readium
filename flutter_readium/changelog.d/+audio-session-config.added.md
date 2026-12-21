**iOS: apps can keep the microphone available while a book plays.**
Playback used an output-only audio session and deactivated it when a book closed, which cut off wake-word detection and voice commands.
Call `setAudioSessionConfig(const AudioSessionConfig(keepMicrophoneAvailable: true))` before enabling playback. See [Microphone during playback](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/microphone-during-playback.md).
