@TestOn('browser')
library;

import 'dart:js_interop';
import 'dart:typed_data';

import 'package:codeaw/data/file_download_web.dart';
import 'package:codeaw/ui/files/media_view.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_web_plugins/flutter_web_plugins.dart';
import 'package:video_player_web/video_player_web.dart';
import 'package:web/web.dart' as web;

// One second of unsigned, mono 8-bit PCM silence.
Uint8List _silence() {
  final bytes = Uint8List(8044)..fillRange(44, 8044, 128);
  final data = ByteData.sublistView(bytes);
  bytes.setAll(0, 'RIFF'.codeUnits);
  data.setUint32(4, bytes.length - 8, Endian.little);
  bytes.setAll(8, 'WAVEfmt '.codeUnits);
  data.setUint32(16, 16, Endian.little);
  data.setUint16(20, 1, Endian.little);
  data.setUint16(22, 1, Endian.little);
  data.setUint32(24, 8000, Endian.little);
  data.setUint32(28, 8000, Endian.little);
  data.setUint16(32, 1, Endian.little);
  data.setUint16(34, 8, Endian.little);
  bytes.setAll(36, 'data'.codeUnits);
  data.setUint32(40, 8000, Endian.little);
  return bytes;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  // flutter test does not run the app's generated web plugin registrant.
  VideoPlayerPlugin.registerWith(webPluginRegistrar);
  test(
    'preview uses only local Blob bytes and releases the download',
    () async {
      final bytes = _silence();
      final source = web.URL.createObjectURL(
        web.Blob([bytes.toJS].toJS, web.BlobPropertyBag(type: 'audio/wav')),
      );
      addTearDown(() => web.URL.revokeObjectURL(source));
      final file = await fetchDownload(Uri.parse(source), {}, name: '音訊.wav');
      addTearDown(file.dispose);
      expect(file.path, startsWith('blob:'));
      expect(await readDownloadBytes(file), bytes);
      final player = localPlayer(file);
      expect(player.dataSource, file.path);
      await player.initialize().timeout(const Duration(seconds: 10));
      addTearDown(player.dispose);
      expect(player.value.duration.inMilliseconds, 1000);
      expect(player.value.isPlaying, isFalse);
      await player.seekTo(const Duration(milliseconds: 500));
      expect(player.value.position.inMilliseconds, 500);
      await player.setVolume(0);
      await player.play();
      expect(player.value.isPlaying, isTrue);
      await player.pause();
      expect(player.value.isPlaying, isFalse);
    },
  );
}
