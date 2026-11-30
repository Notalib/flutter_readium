**Web: audiobook locators after a jump now carry `title`, `tocHref`, `progression` and a `t=` time, like on iOS and Android.**
After a jump to a locator, such as a ToC jump, a chapter skip or a restored position, the audio locator kept the caller's fields, so it could lack a title, progression and time, and `tocHref` was never set. Apps that validate bookmarks dropped them.
The title and `tocHref` now come from the ToC entry playing at the current time (falling back to the track title), and missing time fields are filled from playback.
