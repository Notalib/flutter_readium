**iOS: `setIOSAudioSessionConfig` lets apps choose the audio session used for audiobook and TTS playback.**
Playback always set the session to playback only, which cut off the microphone for apps that listen while a book plays, such as wake-word detection.
Pass `IOSAudioSessionCategory.playAndRecord` before opening a publication. See [iOS audio session](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/ios-audio-session.md).
