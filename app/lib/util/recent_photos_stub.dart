import 'recent_photos.dart';

bool get recentPhotosSupported => false;

Future<(RecentPhotosAccess, List<RecentPhoto>)> loadRecentPhotos({int count = 60}) async =>
    (RecentPhotosAccess.unsupported, const <RecentPhoto>[]);

Future<void> openPhotoSettings() async {}
