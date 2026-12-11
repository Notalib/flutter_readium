**Web: TTS no longer emits `onTextLocatorChanged`.**
Read-aloud sent a text locator for every spoken paragraph, on top of the visual reader's own, so with synchronization off the text locator moved while the page stayed put. As on iOS and Android, track TTS progress from `onTimebasedPlayerStateChanged`; `onTextLocatorChanged` follows the visual reader only.
