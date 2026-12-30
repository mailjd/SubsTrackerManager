// Build identity shared by the API and save acknowledgements.
export const VERSION = '3.6.12';
export const TABLE_EDIT_PROTOCOL = 2;

/** 顯示版本 v00.00.00 格式（3.6.12 → v03.06.12）。 */
export function formatDisplayVersion(version = VERSION) {
  const parts = String(version || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return `v${version}`;
  return 'v' + parts.map((p) => p.padStart(2, '0')).join('.');
}

export const DISPLAY_VERSION = formatDisplayVersion(VERSION);
