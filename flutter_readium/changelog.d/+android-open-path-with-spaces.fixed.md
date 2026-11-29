**Android: opening a publication from a file path containing spaces no longer fails with `notFound`.**
Plain file paths were turned into `file://` URLs without percent-encoding. They are now encoded.
