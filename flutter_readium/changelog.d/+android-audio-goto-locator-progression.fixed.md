**Android: an audiobook locator could lack progression and `tocHref` after a chapter skip while paused.**
After `goToLocator` (for example `skipToNextTOC`) on a paused audiobook, the timebased state kept the requested locator as given: a ToC-built one has only `t=`, so `progression`, `totalProgression` and `tocHref` were missing until playback resumed.
The requested locator now gets the same enrichment as playback locators, and a missing progression is computed from `t=` and the reading-order durations.
