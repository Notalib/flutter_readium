**Web: audiobook locators now carry the chapter `title` and `tocHref`.**
After a jump to a locator, such as a ToC jump or a restored position, the audio locator had no `title`, and `tocHref` was never set. Both now come from the ToC entry playing at the current time, falling back to the track title, like on iOS.
