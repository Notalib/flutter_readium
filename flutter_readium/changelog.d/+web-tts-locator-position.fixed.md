**Web: TTS player states now carry the reading position.**
During read-aloud, `onTimebasedPlayerStateChanged` locators had no `position`, `progression`, `totalProgression` or `title`, and paused, ended and failure states also lacked `tocHref`, so an app could not show the chapter or progress, or skip chapters.
They now carry all of these, as on iOS and Android. `progression` is the spoken element's index over the resource's element count, as on Android.
