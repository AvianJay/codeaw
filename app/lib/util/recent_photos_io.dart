import 'package:flutter/foundation.dart';
import 'package:photo_manager/photo_manager.dart';

import 'recent_photos.dart';

bool get recentPhotosSupported =>
    defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS;

class _Photo implements RecentPhoto {
  _Photo(this.asset);
  final AssetEntity asset;

  @override
  String get id => asset.id;

  @override
  Future<Uint8List?> thumbnail() => asset.thumbnailDataWithSize(const ThumbnailSize.square(240), quality: 80);

  @override
  Future<Uint8List?> forSending() {
    // Keep the aspect ratio inside a 1600 px box.
    final w = asset.width, h = asset.height;
    final scale = w <= 0 || h <= 0 ? 1.0 : (1600 / (w > h ? w : h)).clamp(0.0, 1.0);
    final size = w <= 0 || h <= 0 ? const ThumbnailSize(1600, 1600) : ThumbnailSize((w * scale).round(), (h * scale).round());
    return asset.thumbnailDataWithSize(size, quality: 85, format: ThumbnailFormat.jpeg);
  }
}

Future<(RecentPhotosAccess, List<RecentPhoto>)> loadRecentPhotos({int count = 60}) async {
  if (!recentPhotosSupported) return (RecentPhotosAccess.unsupported, const <RecentPhoto>[]);
  final permission = await PhotoManager.requestPermissionExtend(
    requestOption: const PermissionRequestOption(
      androidPermission: AndroidPermission(type: RequestType.image, mediaLocation: false),
    ),
  );
  if (!permission.hasAccess) return (RecentPhotosAccess.denied, const <RecentPhoto>[]);
  final albums = await PhotoManager.getAssetPathList(
    type: RequestType.image,
    onlyAll: true,
    filterOption: FilterOptionGroup(orders: [const OrderOption(type: OrderOptionType.createDate, asc: false)]),
  );
  final photos = albums.isEmpty ? const <AssetEntity>[] : await albums.first.getAssetListPaged(page: 0, size: count);
  return (
    permission.isAuth ? RecentPhotosAccess.granted : RecentPhotosAccess.limited,
    photos.map<RecentPhoto>(_Photo.new).toList(),
  );
}

Future<void> openPhotoSettings() => PhotoManager.openSetting();
