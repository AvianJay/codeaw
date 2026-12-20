import 'dart:convert';
import 'dart:io';

/// Windows already consumed the private pipe in wWinMain. On Unix, never
/// interpret ordinary command-line arguments (including deep links) as codes.
Future<List<String>> desktopLaunchArgs(List<String> args) async {
  if (Platform.isWindows) return args;
  if (!(Platform.isLinux || Platform.isMacOS) ||
      Platform.environment['CODEAW_DESKTOP_STDIN'] != '1' ||
      stdioType(stdin) != StdioType.pipe) {
    return const [];
  }
  try {
    final bytes = <int>[];
    await for (final chunk in stdin.timeout(const Duration(seconds: 2))) {
      if (bytes.length + chunk.length > 4096) return const [];
      bytes.addAll(chunk);
    }
    return [utf8.decode(bytes)];
  } catch (_) {
    // A broken pipe must not prevent opening the saved computer library.
    return const [];
  }
}
