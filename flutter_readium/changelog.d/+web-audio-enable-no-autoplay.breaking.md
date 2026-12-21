**Web: `audioEnable()` no longer starts playback.**
On web it always started playing, so an app that opened a book paused (after a page reload, say) still played sound. It now only prepares audio at the start locator, as on iOS and Android. If your web app relied on `audioEnable()` to start playback, call `play()` after it.
