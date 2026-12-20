**iOS: lock-screen and headset buttons could misbehave during TTS.**
Play/pause on paused TTS started over from where the session began, and after several `play()` calls one press ran several times.
It now continues from the paused sentence, and each press runs once.
