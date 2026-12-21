**Web: `ttsGetAvailableVoices` marks the voice read-aloud uses when the app has chosen none.**
For each language, the voice the plugin picks by default now has `active: true`, so apps can show it in their voice picker instead of an empty field.
Android keeps `active` for the app's chosen voice, and iOS does not set it. See [ADR 0003](https://github.com/Notalib/flutter_readium/blob/main/docs/adr/0003-tts-default-voice.md).
