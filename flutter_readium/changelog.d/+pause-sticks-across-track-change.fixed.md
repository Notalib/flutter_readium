**A pause now holds across an audio track change and during stream recovery.**
iOS and web resumed playback when the app paused while the next track was loading. iOS and Android resumed it, or reported the stream as failed, when playback was paused during a retry after a network error. On Android, a play or pause from the lock screen or notification now counts too.
Web also no longer reports a pause at the end of each track before playing the next one, so it reports playing straight through a track change like iOS and Android.
