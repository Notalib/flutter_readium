// ignore_for_file: avoid_print

import 'dart:io';
import 'dart:isolate';

void main(List<String> args) {
  if (args.isEmpty) {
    print(
      'Usage: dart run flutter_readium:copy_js_file <destination_directory> [dev|prod]',
    );
    return;
  }

  final destinationDir = args[0];
  copyTo(destinationDir, 'readiumReader.js');
  // The zip-serving service worker must sit next to the bundle: a worker can
  // only intercept fetches of pages it controls, so its scope must cover the
  // app's own page, not just the virtual publication URLs.
  copyTo(destinationDir, 'readiumZipServiceWorker.js');
}

void copyTo(String destinationDir, String fileName) {
  final packageUri = Uri.parse('package:flutter_readium/helpers/$fileName');
  try {
    final resolvedUri = Isolate.resolvePackageUriSync(packageUri);
    if (resolvedUri == null) {
      print('Error: Could not resolve package URI for $fileName');
      return;
    }
    final sourceFile = File(resolvedUri.toFilePath());
    if (!sourceFile.existsSync()) {
      print('Error: Source file not found: ${sourceFile.path}');
      return;
    }

    // Ensure the destination directory exists
    Directory(destinationDir).createSync(recursive: true);

    // Copy the file
    final destinationPath = '$destinationDir/$fileName';
    sourceFile.copySync(destinationPath);
    print('File copied to $destinationPath');
  } on Exception catch (e) {
    print('Error copying file: $e');
  }
}
