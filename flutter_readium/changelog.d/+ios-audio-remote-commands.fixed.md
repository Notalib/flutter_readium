**iOS: lock-screen and headset buttons ran several times after `audioSetPreferences`.**
Each call added another set of remote-command handlers, so one press seeked several times or toggled play/pause back. Each press now runs once, and a closed session removes its handlers.
