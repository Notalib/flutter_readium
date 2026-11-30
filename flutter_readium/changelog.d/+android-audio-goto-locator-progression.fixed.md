**Android: an audiobook locator could lack progression and `tocHref` after a chapter skip while paused.**
After `goToLocator` (for example `skipToNextTOC`) on a paused audiobook, the timebased state kept the requested locator as given: a ToC-built one has only `t=`, so `progression`, `totalProgression` and `tocHref` were missing until playback resumed.
The state now gets the player's locator at the landed position, as on iOS. A seek that does not land no longer replaces the current locator.
