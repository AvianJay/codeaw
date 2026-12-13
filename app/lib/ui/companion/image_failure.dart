import '../../acp/jsonrpc.dart';
import 'animation_draft.dart';

/// Only translate known codes. Network, decoder or provider messages may
/// contain credentials, signed URLs, prompts or binary data.
String imageFailureMessage(Object error, {required bool animated, required bool received}) {
  if (error is AnimationBaseException) {
    return '已收到新圖，但原圖集無法載入或不完整。請檢查連線，再沿用剛才的圖片重做預覽，不必重新生圖。';
  }
  if (received) {
    if (error is FormatException) {
      switch (error.message) {
        case 'Empty animation frame':
          return '已收到圖片，但 4 × 2 圖片有空白格。請確認 8 格都有圖案。';
        case 'Animated input':
          return '收到的是動圖，需要一張靜態的 4 × 2 分格圖。';
        case 'Invalid image size':
          return '圖片尺寸不適用。請使用 128 × 64 以上、單邊不超過 8192、總像素不超過 2400 萬的分格圖。';
        case 'Unsupported animation track':
          return '這個動作無法單獨替換。';
      }
    }
    return '已收到圖片，但裝置無法解碼或建立預覽。請使用完整的 PNG、JPEG 或 WebP 圖片。';
  }
  if (error is RpcError) {
    if (error.code == RpcError.connectionClosed) return '與 Bridge 的連線中斷。請先確認服務端紀錄，避免重複計費。';
    if (error.code == RpcError.requestCancelled) return '已取消，生圖服務可能已計費。';
    final code = RegExp(r'\[IMAGE_([A-Z0-9_]+)\]').firstMatch(error.detail)?.group(1);
    if (code != null && RegExp(r'^HTTP_[1-5][0-9]{2}$').hasMatch(code)) {
      return '生圖服務回應 HTTP ${code.substring(5)}。請先查看服務端的請求紀錄。';
    }
    switch (code) {
      case 'NETWORK':
        return 'Bridge 連不到生圖服務或圖片傳輸中斷。請先查看服務端的請求紀錄，避免重複計費。';
      case 'TIMEOUT':
        return 'Bridge 等候生圖超過 5 分鐘。服務端可能仍在處理，請先查看紀錄，避免重複計費。';
      case 'PROVIDER':
        return '生圖服務回報失敗或未完成，請查看服務端的請求紀錄。';
      case 'LIMIT':
        return animated ? '生圖回應過大。請將分格圖限制在 16 MiB 以內。' : '生圖回應過大。請將圖片限制在 8 MiB 以內。';
      case 'EMPTY':
        return '生圖服務回傳空白內容，沒有可用的圖片。';
      case 'URL':
        return '生圖服務只回傳了外部網址。為保護隱私，Bridge 不會自動下載；請改為回傳 base64 圖片。';
      case 'BASE64':
        return '生圖服務回傳的 base64 圖片有誤或傳輸不完整。';
      case 'ENVELOPE':
        return '生圖服務已回應，但找不到完整圖片。請檢查 /images/generations 的回傳格式。';
      case 'FORMAT':
        return '生圖服務回傳的內容不是可用的 PNG、JPEG 或 WebP 圖片。';
      case 'DIMENSIONS':
        return animated ? '分格圖過小或過大。需至少 128 × 64，單邊不超過 8192，總像素不超過 2400 萬。' : '圖片過大。單邊不可超過 8192，總像素不可超過 2400 萬。';
    }
    if (error.detail.contains('Image request cancelled')) return '已取消或逾時，生圖服務可能已計費。';
    if (error.detail.contains('already running')) return '還有一張圖正在產生，請等候完成。';
    if (error.detail.contains('already requested')) return '這次生圖已送出，不會重複請求。';
    if (error.detail.contains('Confirm the')) return '已儲存的端點或設定已變更，請重新確認。';
  }
  return '無法取得生圖結果，請先確認 Bridge 及服務端紀錄，避免重複計費。';
}
