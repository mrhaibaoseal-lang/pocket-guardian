import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

type WidgetReloaderNative = { reloadAll(): void; requestNotificationPermission?(): void };

// Missing on web, Android, Expo Go and IPAs built before this module existed: calls become no-ops.
const native = Platform.OS === 'ios' ? requireOptionalNativeModule<WidgetReloaderNative>('WidgetReloader') : null;

/** Ask iOS to refetch the widgets. Call only after the Worker confirmed the new data is saved. */
export function reloadWidgets(): void {
  try {
    native?.reloadAll();
  } catch {
    // Never let a widget refresh break the ledger flow
  }
}

/**
 * Ask once for notification permission while the app is on screen. The "智慧入帳" shortcut posts its
 * banner from the background, where iOS does not show the permission prompt.
 */
export function requestNotificationPermission(): void {
  try {
    native?.requestNotificationPermission?.();
  } catch {
    // Without permission the shortcut still records; only the banner is missing
  }
}
