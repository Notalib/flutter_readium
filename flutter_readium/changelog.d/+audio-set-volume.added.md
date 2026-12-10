**`audioSetVolume` sets the audiobook and media-overlay volume (0.0–1.0) at once, with no other side effects.**
It works before playback starts and is kept across publications, so apps can build fades on it. Android now applies the volume too; it ignored `AudioPreferences.volume`.
