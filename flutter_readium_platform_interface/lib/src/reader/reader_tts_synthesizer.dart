/// Produces the audio of one TTS utterance for an external TTS engine.
///
/// Gets the utterance [text] and its BCP 47 [language], if known, and returns the path of a local MP3, AAC or WAV file.
typedef ReaderTTSSynthesizer = Future<String> Function(String text, String? language);
