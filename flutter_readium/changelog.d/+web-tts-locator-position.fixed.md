**Web: TTS player states now carry the reading position.**
During read-aloud, `onTimebasedPlayerStateChanged` locators had no `position` or `totalProgression`, and paused, ended and failure states also lacked `tocHref`, so an app could not track the position or skip chapters from them.
They now carry all three, as on iOS and Android. `position` is the first position of the spoken resource, and `progression` within the resource stays unset.
