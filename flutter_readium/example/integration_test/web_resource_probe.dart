Future<int> loadWebResourceBytes(String url) {
  throw UnsupportedError('Browser resource probing is only available on web: $url');
}

Future<int> webResourceStatus(String url, {String? range}) {
  throw UnsupportedError('Browser resource probing is only available on web: $url');
}
