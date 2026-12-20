**iOS: every `ttsEnable` left the previous TTS session in memory.**
The speech synthesizer and the lock-screen controls kept it alive. Sessions are now freed when they end.
