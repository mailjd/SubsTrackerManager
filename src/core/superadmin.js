function getRuntimeSuperAdminPassword(env) {
  const value = env && typeof env.SUBSTRACKER_SUPERADMIN_PASSWORD === 'string'
    ? env.SUBSTRACKER_SUPERADMIN_PASSWORD
    : '';
  return value;
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Bytes(value) {
  const data = new TextEncoder().encode(String(value || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export function hasSuperAdminPassword(env) {
  return getRuntimeSuperAdminPassword(env).length > 0;
}

export async function verifySuperAdminPassword(password, env) {
  const expected = getRuntimeSuperAdminPassword(env);
  if (!expected || typeof password !== 'string' || password.length === 0) return false;
  const [actualHash, expectedHash] = await Promise.all([
    sha256Bytes(password),
    sha256Bytes(expected)
  ]);
  return constantTimeEqual(actualHash, expectedHash);
}

/**
 * v03.06.09 需求8：SuperAdmin 解鎖狀態共用判定（帳號庫/訂閱歷史共用，
 * 與 accounts handler 原邏輯一致：superadmin_token cookie + role claim）。
 * @param {Request} request @param {any} config
 */
export async function isSuperAdminUnlocked(request, config) {
  const { getCookieValue } = await import('../api/utils.js');
  const { verifyJWT } = await import('./auth.js');
  const token = getCookieValue(request.headers.get('Cookie'), 'superadmin_token');
  if (!token || !config || !config.JWT_SECRET) return false;
  const payload = await verifyJWT(token, `${config.JWT_SECRET}:superadmin`);
  return !!(payload && payload.role === 'superadmin');
}
