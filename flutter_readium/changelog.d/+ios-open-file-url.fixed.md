**iOS: opening a publication from a `file://` URL string no longer fails.**
Only `http` strings were treated as URLs, so a `file://` URL was taken for a plain path and mangled. Any string with a URL scheme is now used as a URL, as on Android.
