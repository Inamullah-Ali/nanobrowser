// The permissions for Jarvis's passive browser controller and the autorun test panel.
//
// Four permissions are optional in the product: each adds an install warning the old Nanobrowser did not have, and
// Chrome turns an extension off after an update that adds a warning until the user accepts it. Each feature that uses
// one works with less until the user allows it with a click. The autorun build keeps the four required, so the checks
// that save files or group tabs run without a click.

/** Tab group titles and colours, notifications, saving files, and Open on a saved file. */
export const OPTIONAL_PERMISSIONS = [
  'tabGroups',
  'notifications',
  'downloads',
  'downloads.open',
] as const satisfies readonly chrome.runtime.ManifestOptionalPermission[];

export type OptionalPermission = (typeof OPTIONAL_PERMISSIONS)[number];

/** The browser-control layer and Native Messaging bridge. */
export const REQUIRED_PERMISSIONS = [
  'debugger',
  'tabs',
  'storage',
  'webNavigation',
  'alarms',
  'offscreen',
  'scripting',
  'nativeMessaging',
] as const satisfies readonly chrome.runtime.ManifestPermission[];

/** Only the autorun test panel and selection checks need these extension-owned permissions. */
const AUTORUN_ONLY_PERMISSIONS = ['sidePanel', 'contextMenus', 'unlimitedStorage'] as const;

export interface PermissionLists {
  permissions: chrome.runtime.ManifestPermission[];
  optional_permissions: chrome.runtime.ManifestOptionalPermission[];
}

/** The manifest's two lists: the product asks for the four when the user allows them, the autorun build at install. */
export function permissionLists(build: 'product' | 'autorun'): PermissionLists {
  const permissions: chrome.runtime.ManifestPermission[] = [...REQUIRED_PERMISSIONS];
  if (build === 'autorun') permissions.push(...AUTORUN_ONLY_PERMISSIONS);
  return build === 'product'
    ? { permissions, optional_permissions: [...OPTIONAL_PERMISSIONS] }
    : { permissions: [...permissions, ...OPTIONAL_PERMISSIONS], optional_permissions: [] };
}
