import 'dart:convert';

import 'package:html/dom.dart' as dom;
import 'package:html/parser.dart' as html;
import 'package:xml/xml_events.dart';

import 'file_kind.dart';
import 'table_preview.dart';

typedef ReaderBlock = ({String text, bool heading});

/// Prepared once per read, not on every theme, layout or source-mode change.
class TextPreview {
  const TextPreview({this.table, this.blocks, this.pretty, this.warning});
  final PreviewTable? table;
  final List<ReaderBlock>? blocks;
  final String? pretty;
  final String? warning;
}

TextPreview prepareTextPreview(
  ({FileKind kind, String text, bool truncated}) input,
) {
  final (:kind, :text, :truncated) = input;
  try {
    if (kind == FileKind.csv || kind == FileKind.tsv) {
      return TextPreview(
        table: parseDelimited(
          text,
          tsv: kind == FileKind.tsv,
          truncated: truncated,
        ),
      );
    }
    if (truncated) return const TextPreview(warning: '內容不完整，先顯示原始碼');
    switch (kind) {
      case FileKind.svg:
        if (canRenderSvg(text)) return const TextPreview();
      case FileKind.html:
        return TextPreview(blocks: htmlReader(text));
      case FileKind.json || FileKind.jsonLines:
        return TextPreview(
          pretty: prettyJson(text, lines: kind == FileKind.jsonLines),
        );
      default:
        return const TextPreview();
    }
  } catch (_) {
    // Keep the original text readable even for malformed or oversized input.
  }
  return const TextPreview(warning: '無法產生預覽，已顯示原始碼');
}

/// Reader mode, not a browser: only return text. In particular, don't turn
/// untrusted HTML into Markdown links, WebViews, or remote image requests.
List<ReaderBlock> htmlReader(String source) {
  if (source.length > 512 * 1024) throw const FormatException();
  final blocks = <ReaderBlock>[];
  final text = StringBuffer();
  final space = RegExp(r'\s+');
  void flush({bool heading = false}) {
    final value = text.toString().trim();
    text.clear();
    if (value.isNotEmpty) blocks.add((text: value, heading: heading));
    if (blocks.length > 3000) throw const FormatException();
  }

  void visit(dom.Node node, int depth) {
    if (depth > 80) throw const FormatException();
    if (node is dom.Text) {
      text.write(node.data.replaceAll(space, ' '));
    } else if (node is dom.Element) {
      final tag = node.localName;
      if (const {
            'script',
            'style',
            'template',
            'iframe',
            'object',
            'svg',
            'noscript',
          }.contains(tag) ||
          node.attributes.containsKey('hidden')) {
        return;
      }
      final heading = const {'h1', 'h2', 'h3', 'h4', 'h5', 'h6'}.contains(tag);
      final block =
          heading ||
          const {
            'p',
            'li',
            'br',
            'div',
            'section',
            'article',
            'tr',
            'pre',
            'hr',
            'blockquote',
          }.contains(tag);
      if (block) flush();
      if (tag == 'li') text.write('• ');
      if (tag == 'img') text.write(node.attributes['alt'] ?? '');
      for (final child in node.nodes) {
        visit(child, depth + 1);
      }
      if (tag == 'td' || tag == 'th') text.write('   ');
      if (block) flush(heading: heading);
    }
  }

  visit(html.parse(source).body!, 0);
  flush();
  if (blocks.isEmpty) throw const FormatException();
  return blocks;
}

/// Do not pass incomplete XML or active/external content to the SVG renderer.
bool canRenderSvg(String source) {
  if (source.length > 1024 * 1024) return false;
  try {
    var root = true;
    var depth = 0;
    var count = 0;
    for (final event in parseEvents(
      source,
      validateNesting: true,
      validateDocument: true,
    )) {
      if (event is XmlDoctypeEvent) return false;
      if (event is XmlStartElementEvent) {
        if (root && event.localName != 'svg') return false;
        root = false;
        if (++count > 20000 || (!event.isSelfClosing && ++depth > 64)) {
          return false;
        }
        if (const {'script', 'foreignObject'}.contains(event.localName)) {
          return false;
        }
        for (final attr in event.attributes) {
          if (attr.localName == 'href' &&
              !attr.value.startsWith('#') &&
              !attr.value.startsWith('data:image/')) {
            return false;
          }
        }
      } else if (event is XmlEndElementEvent) {
        depth--;
      }
    }
    return !root;
  } catch (_) {
    return false;
  }
}

/// Validate JSON, but reflow only whitespace so duplicate keys, escaped
/// strings, and numbers larger than a browser's safe integer survive intact.
String prettyJson(String text, {bool lines = false}) {
  if (text.length > 512 * 1024) throw const FormatException();
  if (text.startsWith('\uFEFF')) text = text.substring(1);
  final output = StringBuffer();
  final inputs = lines ? const LineSplitter().convert(text) : [text];
  for (final input in inputs) {
    if (input.trim().isEmpty) continue;
    jsonDecode(input);
    if (output.isNotEmpty) output.write('\n\n');
    var depth = 0;
    var quoted = false;
    var last = '';
    void newline() => output.write('\n${'  ' * depth}');
    for (var i = 0; i < input.length; i++) {
      if (output.length > 1024 * 1024 || depth > 80) {
        throw const FormatException();
      }
      final c = input[i];
      if (quoted) {
        output.write(c);
        if (c == '\\') {
          output.write(input[++i]);
        } else if (c == '"') {
          quoted = false;
        }
        continue;
      }
      if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
      final opened = last == '[' || last == '{';
      if (c == ']' || c == '}') {
        depth--;
        if (!opened) newline();
      } else if (opened || last == ',') {
        newline();
      }
      if (c == '[' || c == '{') depth++;
      if (c == '"') quoted = true;
      output.write(c == ':' ? ': ' : c);
      last = c;
    }
  }
  if (output.isEmpty) throw const FormatException();
  return output.toString();
}
