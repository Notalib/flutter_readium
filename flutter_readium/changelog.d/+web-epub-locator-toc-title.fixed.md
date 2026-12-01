**Web: EPUB text locators now carry the chapter title.**
`onTextLocatorChanged` locators had no `title`, because the positions list they come from has none. They now take it from the table of contents entry, as on iOS and Android, and TTS player states do the same.
