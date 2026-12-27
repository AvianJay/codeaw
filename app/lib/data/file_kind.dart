/// The bridge's `binary` flag only checks for a NUL in the first 8 KiB.
/// SVGs are usually text, and even PDFs can come back as text. Older bridges
/// may omit MIME types, so use the same extension fallback for cards and files.
enum FileKind {
  text,
  markdown,
  svg,
  csv,
  tsv,
  json,
  jsonLines,
  html,
  image,
  pdf,
  audio,
  video,
  zip,
  docx,
  pptx,
  xlsx,
  binary;

  bool get isMedia => this == audio || this == video;
  bool get useDownload => switch (this) {
    pdf || audio || video || zip || docx || pptx || xlsx => true,
    _ => false,
  };
  bool get hasSource => !useDownload && this != image && this != binary;

  static FileKind of(String path, {String? mimeType, bool binary = false}) {
    final mime = mimeType?.split(';').first.trim().toLowerCase();
    final name = path.split(RegExp(r'[/\\]')).last.toLowerCase();
    final ext = name.contains('.') ? name.split('.').last : '';
    if (mime == 'image/svg+xml' || ext == 'svg') {
      return binary ? FileKind.binary : svg;
    }
    if (mime?.startsWith('image/') == true) return image;
    if (mime == 'application/pdf') return pdf;
    final kind = switch (ext) {
      'png' ||
      'apng' ||
      'jpg' ||
      'jpeg' ||
      'jfif' ||
      'gif' ||
      'webp' ||
      'bmp' ||
      'ico' => image,
      'pdf' => pdf,
      'wav' || 'mp3' || 'm4a' || 'aac' || 'flac' || 'ogg' || 'opus' => audio,
      'mp4' || 'm4v' || 'mov' || 'webm' || 'mkv' || 'ogv' => video,
      'docx' => docx,
      'pptx' => pptx,
      'xlsx' => xlsx,
      'zip' || 'jar' || 'apk' || 'ipa' || 'epub' => zip,
      _ => switch (mime) {
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document' =>
          docx,
        'application/vnd.openxmlformats-officedocument.presentationml.presentation' =>
          pptx,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' =>
          xlsx,
        'application/zip' || 'application/x-zip-compressed' => zip,
        'audio/wav' ||
        'audio/mpeg' ||
        'audio/mp4' ||
        'audio/flac' ||
        'audio/ogg' => audio,
        'video/mp4' || 'video/quicktime' || 'video/webm' => video,
        _ => null,
      },
    };
    if (kind != null) return kind;
    if (binary) return FileKind.binary;
    return switch (ext) {
      'md' || 'markdown' || 'mdown' || 'mkd' => markdown,
      'csv' => csv,
      'tsv' => tsv,
      'json' || 'geojson' || 'ipynb' => json,
      'jsonl' || 'ndjson' => jsonLines,
      'html' || 'htm' => html,
      _ => switch (mime) {
        'text/markdown' => markdown,
        'text/csv' => csv,
        'text/tab-separated-values' => tsv,
        'application/json' => json,
        'text/html' => html,
        _ => text,
      },
    };
  }
}
