import 'package:gpt_markdown/gpt_markdown.dart';

import 'markdown_details.dart';
import 'markdown_visualization.dart';

typedef MarkdownSection = ({int line, String? text, MdCustomBlock? node});

/// Split standalone interactive blocks while leaving code examples literal.
/// Original line keys keep their state stable as streamed tokens append.
List<MarkdownSection> splitMarkdownBlocks(
  String source, {
  bool streaming = false,
  Set<String> fileIds = const {},
}) {
  final lines = source.split('\n');
  final sections = <MarkdownSection>[];
  var textStart = 0;
  String? fence;
  final fences = RegExp(r'^\s{0,3}(`{3,}|~{3,})');
  for (var i = 0; i < lines.length; i++) {
    final fenceMatch = fences.firstMatch(lines[i]);
    if (fence != null) {
      if (fenceMatch != null &&
          fenceMatch[1]!.startsWith(fence[0]) &&
          fenceMatch[1]!.length >= fence.length &&
          lines[i].substring(fenceMatch.end).trim().isEmpty) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch != null) {
      fence = fenceMatch[1];
      continue;
    }
    if (lines[i].startsWith('    ') || lines[i].startsWith('\t')) continue;
    final match =
        (fileIds.isEmpty ? null : _fileMarker(lines[i], i, fileIds)) ??
        const DetailsSyntax().parse(lines, i) ??
        const VisualizationSyntax().parse(lines, i, streaming: streaming);
    if (match == null) continue;
    final text = lines.sublist(textStart, i).join('\n');
    if (text.trim().isNotEmpty) {
      sections.add((line: textStart, text: text, node: null));
    }
    sections.add((line: i, text: null, node: match.node));
    i = match.endLine - 1;
    textStart = match.endLine;
  }
  final text = lines.sublist(textStart).join('\n');
  if (text.trim().isNotEmpty) {
    sections.add((line: textStart, text: text, node: null));
  }
  return sections;
}

// Only a standalone marker for an actual card may become an attachment. Never
// resolve a path, and keep examples in fenced/indented code or details literal.
final _marker = RegExp(r'''^ {0,3}<codeaw-files[ \t]+id=(?:"(k_[a-zA-Z0-9_-]+)"|'(k_[a-zA-Z0-9_-]+)'|(k_[a-zA-Z0-9_-]+))[ \t]*/?>[ \t\r]*$''');

MarkdownBlockMatch? _fileMarker(String line, int index, Set<String> ids) {
  final m = _marker.firstMatch(line);
  if (m == null) return null;
  final id = (m[1] ?? m[2] ?? m[3])!;
  return ids.contains(id) ? MarkdownBlockMatch(node: MdCustomBlock(type: 'codeaw-files', body: id, closed: true), endLine: index + 1) : null;
}
