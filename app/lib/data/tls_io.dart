import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:http/io_client.dart';

/// A dedicated empty trust store: even a publicly trusted certificate must
/// match the device-authenticated DER fingerprint on the TLS side channel.
HttpClient deviceClient(String? pin) {
  if (pin == null) return HttpClient();
  return HttpClient(context: SecurityContext(withTrustedRoots: false))
    ..findProxy = ((_) => 'DIRECT')
    ..badCertificateCallback = (certificate, host, port) =>
        sha256.convert(certificate.der).toString() == pin;
}

IOClient pinnedClient(String pin) => IOClient(deviceClient(pin));
