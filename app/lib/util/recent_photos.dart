import 'package:flutter/foundation.dart';

import 'recent_photos_stub.dart'
    if (dart.library.io) 'recent_photos_io.dart'
    as platform;

enum RecentPhotosAccess { granted, limited, denied, unsupported }

/// One photo from the device's gallery.
abstract class RecentPhoto {
  /// Stable id, used to tell which photos are already attached.
  String get id;

  /// A small preview (about 240 px).
  Future<Uint8List?> thumbnail();

  /// The photo for sending: at most 1600 px, JPEG quality 85, like the gallery picker.
  Future<Uint8List?> forSending();
}

/// Whether this device can list its recent photos (Android and iOS).
bool get recentPhotosSupported => platform.recentPhotosSupported;

/// The newest photos, after asking for gallery access when needed.
Future<(RecentPhotosAccess, List<RecentPhoto>)> loadRecentPhotos({int count = 60}) =>
    platform.loadRecentPhotos(count: count);

/// Opens the system settings where the user can widen gallery access.
Future<void> openPhotoSettings() => platform.openPhotoSettings();
