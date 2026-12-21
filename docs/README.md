# flutter_readium Documentation

A Flutter plugin for reading EPUB, audiobook, and WebPub publications, wrapping the [Readium](https://readium.org) toolkits.

## Contents

### Getting Started
- [Installation](getting-started/installation.md) — add the package and configure each platform
- [Quick Start](getting-started/quick-start.md) — open a book and display its contents
- [Core Concepts](getting-started/concepts.md) — Publication, Locator, Link, and the event model

### Guides
- [EPUB Reading](guides/epub-reading.md) — navigation, preferences, position tracking, external links
- [Audiobook Playback](guides/audiobook-playback.md) — enable audio, playback controls, lock screen
- [Text-to-Speech](guides/text-to-speech.md) — TTS voices, preferences, decorations
- [Custom TTS Engine](guides/custom-tts-engine.md) — supply TTS audio from your own voice engine
- [Preferences](guides/preferences.md) — EPUB display, audio, and TTS preferences, plus plugin-specific options
- [Highlights & Annotations](guides/highlights-annotations.md) — apply and persist decorations
- [Search](guides/search.md) — full-text search in an open publication
- [Custom HTTP Headers](guides/http-headers.md) — authenticate publication & resource fetches
- [Error Handling](guides/error-handling.md) — exception hierarchy, error stream, logging
- [Audio Network Recovery](guides/audio-network-recovery.md) — streaming failures, automatic retry, `AudioRecoveryPolicy`
- [Microphone During Playback](guides/microphone-during-playback.md) — wake words and voice commands while a book plays, `AudioSessionConfig`
- [Saving Progress](guides/saving-progress.md) — persist and restore reading positions

### API Reference
- [FlutterReadium class](api-reference/flutter-readium.md)
- [ReadiumReaderWidget](api-reference/reader-widget.md)
- [Publication](api-reference/publication.md)
- [Locator](api-reference/locator.md)
- [Preferences](api-reference/preferences.md)
- [Decorations](api-reference/decorations.md)
- [Streams & Events](api-reference/streams-events.md)

### Architecture
- [Overview](architecture.md)
- [ADR 0001: Sync Narration ToC ownership and navigation](adr/0001-media-overlay-toc-ownership.md) — section ownership and seek rules on native and web
- [ADR 0002: Loading and re-opening the open publication](adr/0002-open-publication-reuse.md) — `loadPublication` never touches the open publication; re-open reuses it
- [ADR 0003: Reporting the default TTS voice](adr/0003-tts-default-voice.md) — web marks the voice it reads with as `active`; what `active` means per platform
- [ADR 0004: Audio output volume and fade-out](adr/0004-audio-output-volume.md) — `audioSetVolume` replaces `AudioPreferences.volume`; the plugin owns the fade-out; a pause holds across track changes

### Nota Comics
- [XHTML Structure](nota-comics/xhtml-structure.md) — page and panel structure for Nota digital comics in Nordic EPUB

### Troubleshooting
- [Troubleshooting](troubleshooting.md)
