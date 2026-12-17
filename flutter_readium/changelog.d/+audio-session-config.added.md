**iOS: apps can keep the microphone available while a book plays.**
Audiobook and TTS playback cut off microphone input, so wake-word detection and voice commands stopped hearing anything.
Call `setAudioSessionConfig(const AudioSessionConfig(keepMicrophoneAvailable: true))` before opening a publication. See [Microphone during playback](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/microphone-during-playback.md).
