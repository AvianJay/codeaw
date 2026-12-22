import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';
import 'tls_io.dart';

WebSocketChannel connectBridgeSocket(String url, String token, {String? pin}) => IOWebSocketChannel.connect(
  Uri.parse(url).replace(queryParameters: {...Uri.parse(url).queryParameters, 'codeawCompression': 'gzip'}),
  headers: {'Authorization': 'Bearer $token'},
  pingInterval: const Duration(seconds: 15),
  connectTimeout: const Duration(seconds: 8),
  customClient: pin == null ? null : deviceClient(pin),
);

WebSocketChannel desktopSocket(Uri url, String? pin) => IOWebSocketChannel.connect(
  url, customClient: pin == null ? null : deviceClient(pin),
);
