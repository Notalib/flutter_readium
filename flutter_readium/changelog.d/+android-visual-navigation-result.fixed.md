**Android now reports rejected EPUB, PDF and comic navigation requests.**
`goToLocator` could return `true` even when the visual navigator rejected a jump.
It now returns `false` in that case.
