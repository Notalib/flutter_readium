import 'package:meta/meta.dart';

/// One utterance an external TTS engine is asked to synthesize.
@immutable
class ReaderTTSRequest {
  const ReaderTTSRequest({required this.text, this.language});

  /// The text to speak.
  final String text;

  /// BCP 47 language of [text], if known.
  final String? language;
}

/// Produces the audio of one TTS utterance for an external TTS engine.
///
/// Returns the path of a local MP3, AAC or WAV file.
typedef ReaderTTSSynthesizer = Future<String> Function(ReaderTTSRequest request);
