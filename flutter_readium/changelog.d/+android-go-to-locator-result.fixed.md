**Android: `goToLocator` returns `false` when synchronized narration has no audio for the target.**
It previously always returned `true`, even when the target text anchor had no narration audio
and playback stayed where it was. It also returns `false` when no publication is open. Other
failed jumps can still return `true` (#370).
