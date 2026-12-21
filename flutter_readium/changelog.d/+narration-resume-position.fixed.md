**Android, iOS: fix restoring and seeking in narrated books.**
Books with multiple audio tracks for the same text resource could play the wrong
track after restoring a position or seeking to a text anchor. Unambiguous anchors
now identify the track, preserving any saved audio time.
