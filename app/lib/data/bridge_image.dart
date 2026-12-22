import 'dart:ui' as ui;
import 'package:flutter/foundation.dart';
import 'package:flutter/painting.dart';
import 'package:http/http.dart' as http;

import 'tls_web.dart' if (dart.library.io) 'tls_io.dart' as tls;

/// Flutter's shared NetworkImage client cannot install a per-host trust
/// store. Keep pinned connections out of that pool and the global TLS config.
ImageProvider bridgeImage(Uri uri, Map<String, String> headers) {
  final pin = headers['X-Codeaw-Local-Pin'];
  if (pin == null) return NetworkImage(uri.toString(), headers: headers);
  return PinnedImage(uri, pin, headers['Authorization']!);
}

class PinnedImage extends ImageProvider<PinnedImage> {
  const PinnedImage(this.uri, this.pin, this._auth);
  final Uri uri;
  final String pin, _auth;

  @override
  Future<PinnedImage> obtainKey(ImageConfiguration configuration) =>
      SynchronousFuture(this);

  @override
  ImageStreamCompleter loadImage(
    PinnedImage key,
    ImageDecoderCallback decode,
  ) => MultiFrameImageStreamCompleter(codec: _load(decode), scale: 1);

  Future<ui.Codec> _load(ImageDecoderCallback decode) async {
    if (uri.scheme != 'https') throw StateError('TLS required');
    final client = tls.pinnedClient(pin);
    try {
      final request = http.Request('GET', uri)
        ..followRedirects = false
        ..headers['Authorization'] = _auth;
      final response = await client.send(request);
      if (response.statusCode != 200) throw StateError('Image unavailable');
      return decode(
        await ui.ImmutableBuffer.fromUint8List(await response.stream.toBytes()),
      );
    } finally {
      client.close();
    }
  }

  @override
  bool operator ==(Object other) =>
      other is PinnedImage &&
      uri == other.uri &&
      pin == other.pin &&
      _auth == other._auth;
  @override
  int get hashCode => Object.hash(uri, pin, _auth);
}
