import { getConfig } from '../../data/config.js';
import { decryptCredential, encryptCredential } from '../../core/credentials.js';
import { generateJWT, verifyJWT } from '../../core/auth.js';
import { hasSuperAdminPassword, verifySuperAdminPassword } from '../../core/superadmin.js';
import { getCookieValue } from '../utils.js';
import {
  ACCOUNT_IMPORT_TEMPLATE_BASE64,
  ACCOUNT_IMPORT_TEMPLATE_FILENAME,
  ACCOUNT_IMPORT_TEMPLATE_MIME
} from '../../data/account-import-template.js';
import {
  ACCOUNT_CREDENTIAL_TYPES,
  ACCOUNT_FILTER_ERROR_CODE,
  hasAccountsDb,
  listPaged,
  listOptions,
  listAccountTypes,
  listAccountFacets,
  getBySerial,
  getByAccount,
  isDuplicateSerialAllowed,
  upsert,
  updateAndPropagate,
  deleteAccount,
  bulkDeleteAccounts,
  ACCOUNT_OWNERSHIPS,
  ACCOUNT_STATUSES,
  normalizeOwnership,
  normalizeAccountStatus,
  previewNextSerial,
  allocateNextSerial,
  listAllRaw,
  isToolCredentialType,
  toolCredentialType,
  listCredentialCategories,
  createCredentialCategory,
  ensureCredentialCategoryByName,
  renameCredentialCategory,
  deleteCredentialCategory,
  reorderCredentialCategories,
  countCredentialCategoryPasswords
} from '../../data/accounts.repo.js';
import {
  createAccountDatabaseBackup,
  listAccountDatabaseBackups,
  getAccountDatabaseBackup,
  restoreAccountDatabaseBackup
} from '../../data/account-database-backups.repo.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodePathPart(value) {
  try { return decodeURIComponent(value || ''); } catch { return value || ''; }
}

/**
 * 解析 ?filters= JSON 字串（{ 欄位: [值, ...] }）。
 * 缺省/空字串視為無篩選；JSON 解析失敗或非物件回 error（呼叫端回 400）。
 * 欄位/值合法性由 repo 統一驗證（ACCOUNT_FILTER_INVALID → 400）。
 */
function parseFiltersParam(url) {
  const raw = url.searchParams.get('filters');
  if (raw === null || raw === '') return { filters: undefined };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { error: 'filters 不是合法 JSON' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'filters 必須是 JSON 物件，形狀為 { 欄位: [值, ...] }' };
  }
  return { filters: parsed };
}

function isAccountFilterError(error) {
  return error?.code === ACCOUNT_FILTER_ERROR_CODE;
}

const SUPERADMIN_COOKIE = 'superadmin_token';
const SUPERADMIN_TTL_SECONDS = 30 * 60;
const SUPERADMIN_MAX_ATTEMPTS = 5;
const SUPERADMIN_LOCKOUT_SECONDS = 300;

function getClientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
}

async function isSuperAdminUnlocked(request, config) {
  const token = getCookieValue(request.headers.get('Cookie'), SUPERADMIN_COOKIE);
  if (!token) return false;
  const payload = await verifyJWT(token, `${config.JWT_SECRET}:superadmin`);
  return !!(payload && payload.role === 'superadmin');
}

async function getSuperAdminAttempts(env, ip) {
  const raw = await env.SUBSCRIPTIONS_KV.get(`superadmin_attempts:${ip}`);
  return raw ? Number(raw) || 0 : 0;
}

async function recordSuperAdminFailure(env, ip) {
  const key = `superadmin_attempts:${ip}`;
  const attempts = (await getSuperAdminAttempts(env, ip)) + 1;
  await env.SUBSCRIPTIONS_KV.put(key, String(attempts), { expirationTtl: SUPERADMIN_LOCKOUT_SECONDS });
  return attempts;
}

async function clearSuperAdminFailures(env, ip) {
  await env.SUBSCRIPTIONS_KV.delete(`superadmin_attempts:${ip}`);
}

async function encryptPasswordUpdates(passwords, config, env) {
  const encrypted = {};
  if (!passwords || typeof passwords !== 'object') return encrypted;
  for (const type of ACCOUNT_CREDENTIAL_TYPES) {
    if (!Object.prototype.hasOwnProperty.call(passwords, type)) continue;
    const value = typeof passwords[type] === 'string' ? passwords[type] : '';
    encrypted[type] = value.length > 0 ? await encryptCredential(value, config.CREDENTIALS_ENCRYPTION_KEY) : '';
  }
  // v03.06.08 需求1：工具密碼分類欄（tool:<分類id>），分類必須已存在，
  // 避免寫入無註冊表的孤兒密文；未知分類直接報錯不靜默忽略。
  const toolTypes = Object.keys(passwords).filter((type) => isToolCredentialType(type));
  if (toolTypes.length) {
    const categories = env ? await listCredentialCategories(env) : [];
    const known = new Set(categories.map((c) => toolCredentialType(c.id)));
    for (const type of toolTypes) {
      if (!known.has(type)) {
        const error = new Error(`工具密碼分類不存在：${type.slice('tool:'.length)}，請先新增分類`);
        error.code = 'CREDENTIAL_CATEGORY_NOT_FOUND';
        throw error;
      }
      const value = typeof passwords[type] === 'string' ? passwords[type] : '';
      encrypted[type] = value.length > 0 ? await encryptCredential(value, config.CREDENTIALS_ENCRYPTION_KEY) : '';
    }
  }
  return encrypted;
}

/** 導入用：raw.toolPasswords = { 分類名: 明文 }，缺失分類自動新增（SuperAdmin 路徑）。 */
async function encryptToolPasswordsByName(toolPasswords, config, env) {
  const encrypted = {};
  if (!toolPasswords || typeof toolPasswords !== 'object' || Array.isArray(toolPasswords)) return encrypted;
  for (const [name, rawValue] of Object.entries(toolPasswords)) {
    const value = typeof rawValue === 'string' ? rawValue : '';
    if (!value.length) continue;
    const ensured = await ensureCredentialCategoryByName(env, name);
    if (!ensured.success) {
      const error = new Error(ensured.message || `工具密碼分類「${name}」無法建立`);
      error.code = 'CREDENTIAL_CATEGORY_INVALID';
      throw error;
    }
    encrypted[toolCredentialType(ensured.category.id)] =
      await encryptCredential(value, config.CREDENTIALS_ENCRYPTION_KEY);
  }
  return encrypted;
}

async function decryptPasswords(row, config) {
  const passwords = {};
  const failed = {};
  for (const type of ACCOUNT_CREDENTIAL_TYPES) {
    const encrypted = row?.credentialsEncrypted?.[type] || '';
    if (!encrypted) { passwords[type] = ''; failed[type] = false; continue; }
    try {
      passwords[type] = await decryptCredential(encrypted, config.CREDENTIALS_ENCRYPTION_KEY);
      failed[type] = false;
    } catch (error) {
      console.error(`[accounts] 解密 ${type} 密码失败:`, error);
      passwords[type] = '';
      failed[type] = true;
    }
  }
  // v03.06.08：工具密碼分類欄與固定欄同路徑解密（SuperAdmin 明文查看/導出）。
  for (const type of Object.keys(row?.credentialsEncrypted || {})) {
    if (!isToolCredentialType(type)) continue;
    const encrypted = row.credentialsEncrypted[type] || '';
    if (!encrypted) { passwords[type] = ''; failed[type] = false; continue; }
    try {
      passwords[type] = await decryptCredential(encrypted, config.CREDENTIALS_ENCRYPTION_KEY);
      failed[type] = false;
    } catch (error) {
      console.error(`[accounts] 解密 ${type} 密码失败:`, error);
      passwords[type] = '';
      failed[type] = true;
    }
  }
  let legacyPassword = '';
  let legacyFailed = false;
  const legacyEncrypted = row?.credentialsEncrypted?.legacy || row?.legacyPasswordEncrypted || '';
  if (legacyEncrypted) {
    try { legacyPassword = await decryptCredential(legacyEncrypted, config.CREDENTIALS_ENCRYPTION_KEY); }
    catch (error) { console.error('[accounts] 解密旧版密码失败:', error); legacyFailed = true; }
  }
  return { passwords, failed, legacyPassword, legacyFailed };
}

/** /api/accounts* */
export async function handleAccounts(request, env, path) {
  if (!path.startsWith('/accounts')) return null;
  if (!hasAccountsDb(env)) return json({ success: false, message: 'D1 数据库未绑定，请先运行 npm run setup' }, 503);

  const method = request.method;
  const url = new URL(request.url);

  if (path === '/accounts/superadmin/status' && method === 'GET') {
    const config = await getConfig(env);
    return json({ success: true, configured: hasSuperAdminPassword(env), unlocked: await isSuperAdminUnlocked(request, config), expiresInSeconds: SUPERADMIN_TTL_SECONDS });
  }

  if (path === '/accounts/superadmin/unlock' && method === 'POST') {
    const ip = getClientIp(request);
    const attempts = await getSuperAdminAttempts(env, ip);
    if (attempts >= SUPERADMIN_MAX_ATTEMPTS) return json({ success: false, message: 'SuperAdmin 二级密码尝试过多，请 5 分钟后再试' }, 429);
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const config = await getConfig(env);
    if (!hasSuperAdminPassword(env)) return json({ success: false, message: '尚未配置 SuperAdmin 二级密码，请在 Cloudflare Worker 的 Variables and Secrets 中设置 SUBSTRACKER_SUPERADMIN_PASSWORD' }, 503);
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password || !(await verifySuperAdminPassword(password, env))) {
      const failedAttempts = await recordSuperAdminFailure(env, ip);
      const remaining = Math.max(0, SUPERADMIN_MAX_ATTEMPTS - failedAttempts);
      return json({ success: false, message: remaining > 0 ? `二级密码错误（还可尝试 ${remaining} 次）` : '尝试过多，请 5 分钟后再试' }, remaining > 0 ? 403 : 429);
    }
    await clearSuperAdminFailures(env, ip);
    const token = await generateJWT(config.ADMIN_USERNAME || 'admin', `${config.JWT_SECRET}:superadmin`, { ttlSeconds: SUPERADMIN_TTL_SECONDS, extra: { role: 'superadmin' } });
    return new Response(JSON.stringify({ success: true, unlocked: true, expiresInSeconds: SUPERADMIN_TTL_SECONDS }), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Set-Cookie': `${SUPERADMIN_COOKIE}=${token}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=${SUPERADMIN_TTL_SECONDS}`
      }
    });
  }

  if (path === '/accounts/superadmin/lock' && method === 'POST') {
    return new Response(JSON.stringify({ success: true, unlocked: false }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': `${SUPERADMIN_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=0` }
    });
  }

  // Batch I 需求 9：帳號庫只允許 SuperAdmin 編輯修改，Admin 只讀。
  // 除解鎖/鎖定外所有非 GET 帳號 API（新增/更新/刪除/導入/批量刪除/快照恢復）一律 403。
  // 基礎資料庫走 menu-options handler，不受此限；訂閱表單勾選新增帳號走訂閱 handler，是唯一例外。
  if (method !== 'GET') {
    const config = await getConfig(env);
    if (!(await isSuperAdminUnlocked(request, config))) {
      return json({ success: false, message: '账号库只允许 SuperAdmin 编辑修改，Admin 为只读模式，请先进入 SuperAdmin mode' }, 403);
    }
  }

  if (path === '/accounts/import-template' && method === 'GET') {
    const bytes = base64ToBytes(ACCOUNT_IMPORT_TEMPLATE_BASE64);
    const encodedFilename = encodeURIComponent(ACCOUNT_IMPORT_TEMPLATE_FILENAME);
    return new Response(bytes, {
      headers: {
        'Content-Type': ACCOUNT_IMPORT_TEMPLATE_MIME,
        'Content-Disposition': `attachment; filename="SubsTracker_Accounts_Import_Template.xlsx"; filename*=UTF-8''${encodedFilename}`,
        'Cache-Control': 'no-store'
      }
    });
  }

  if (path === '/accounts/backups' && method === 'GET') {
    return json({ success: true, items: await listAccountDatabaseBackups(env), keep: 2 });
  }

  if (path.startsWith('/accounts/backups/') && path.endsWith('/restore') && method === 'POST') {
    const config = await getConfig(env);
    if (!(await isSuperAdminUnlocked(request, config))) {
      return json({ success: false, message: '恢复 Database 备份需要先进入 SuperAdmin mode' }, 403);
    }
    const backupId = Number(path.split('/')[3] || 0);
    if (!backupId) return json({ success: false, message: '无效的备份版本' }, 400);
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    if (body?.confirm !== 'RESTORE') return json({ success: false, message: '恢复备份需要再次确认' }, 400);

    // 先读取目标备份，再创建恢复前快照；否则新增快照清理旧版本时可能淘汰正在恢复的最旧备份。
    const targetBackup = await getAccountDatabaseBackup(env, backupId);
    if (!targetBackup) return json({ success: false, message: '备份不存在或已损坏' }, 404);
    const safetyBackup = await createAccountDatabaseBackup(env, {
      reason: 'before_backup_restore',
      sourceFilename: `restore-backup-${backupId}`
    });
    const result = await restoreAccountDatabaseBackup(env, backupId, targetBackup);
    if (!result.success) {
      return json({ ...result, safetyBackup }, 500);
    }
    return json({ success: true, restored: result.restored, restoredFromBackupId: backupId, safetyBackup });
  }

  if (path === '/accounts/import' && method === 'POST') {
    let payload;
    try { payload = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const rows = Array.isArray(payload) ? payload : payload && Array.isArray(payload.rows) ? payload.rows : null;
    const mode = !Array.isArray(payload) && payload?.mode === 'replace' ? 'replace' : 'merge';
    const sourceFilename = !Array.isArray(payload) ? String(payload?.sourceFilename || '') : '';
    if (!rows || rows.length === 0) return json({ success: false, message: '没有可导入的账号数据' }, 400);
    const maxRows = mode === 'replace' ? 1000 : 200;
    if (rows.length > maxRows) return json({ success: false, message: `${mode === 'replace' ? '全覆盖' : '单次'}最多导入 ${maxRows} 条账号` }, 400);

    const config = await getConfig(env);

    if (mode === 'replace') {
      if (!(await isSuperAdminUnlocked(request, config))) {
        return json({ success: false, message: '全覆盖导入属于高风险操作，需要先进入 SuperAdmin mode' }, 403);
      }
      if (payload?.confirmReplace !== true) {
        return json({ success: false, message: '全覆盖导入需要再次确认' }, 400);
      }

      // 全覆盖必须整批一次验证通过，任何一行错误都不会删除原数据。
      const prepared = [];
      const errors = [];
      const serials = new Map();
      const accounts = new Map();
      for (let index = 0; index < rows.length; index++) {
        const raw = rows[index];
        const sourceRow = raw && Number(raw.__sourceRow) > 0 ? Number(raw.__sourceRow) : index + 2;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          errors.push({ row: sourceRow, success: false, message: '该行数据格式无效' });
          continue;
        }
        const accountSerial = String(raw.accountSerial || '').trim();
        const account = String(raw.account || '').trim();
        const realName = String(raw.realName || '').trim();
        const accountType = String(raw.accountType || '').trim();
        const ownership = normalizeOwnership(raw.ownership, accountSerial);
        const accountStatus = normalizeAccountStatus(raw.status);
        if (!accountSerial || !account) {
          errors.push({ row: sourceRow, success: false, accountSerial, account, message: '账号序号和账号不能为空' });
          continue;
        }
        if (!isDuplicateSerialAllowed(accountSerial) && serials.has(accountSerial)) {
          errors.push({ row: sourceRow, success: false, accountSerial, account, message: `账号序号 ${accountSerial} 在导入表中重复（首次出现在第 ${serials.get(accountSerial)} 行）` });
          continue;
        }
        if (accounts.has(account)) {
          errors.push({ row: sourceRow, success: false, accountSerial, account, message: `账号 ${account} 在导入表中重复（首次出现在第 ${accounts.get(account)} 行）` });
          continue;
        }
        if (!isDuplicateSerialAllowed(accountSerial)) serials.set(accountSerial, sourceRow);
        accounts.set(account, sourceRow);

        const plainPasswords = {
          tapnow: typeof raw.tapnowPassword === 'string' ? raw.tapnowPassword : '',
          jimeng: typeof raw.jimengPassword === 'string' ? raw.jimengPassword : '',
          wechat: typeof raw.wechatPassword === 'string' ? raw.wechatPassword : '',
          qq: typeof raw.qqPassword === 'string' ? raw.qqPassword : ''
        };
        const passwordUpdates = {};
        for (const type of ACCOUNT_CREDENTIAL_TYPES) {
          if (plainPasswords[type].length > 0) passwordUpdates[type] = plainPasswords[type];
        }
        const credentialsEncrypted = {
          ...(await encryptPasswordUpdates(passwordUpdates, config, env)),
          ...(await encryptToolPasswordsByName(raw.toolPasswords, config, env))
        };
        const legacyPlainPassword = typeof raw.legacyPassword === 'string' ? raw.legacyPassword : '';
        const legacyPasswordEncrypted = legacyPlainPassword.length > 0
          ? await encryptCredential(legacyPlainPassword, config.CREDENTIALS_ENCRYPTION_KEY)
          : undefined;
        prepared.push({ sourceRow, accountSerial, account, realName, accountType, ownership, status: accountStatus, credentialsEncrypted, legacyPasswordEncrypted });
      }

      if (errors.length) {
        return json({ success: false, validationFailed: true, failed: errors.length, total: rows.length, results: errors, message: '全覆盖导入已取消：请先修正所有错误行，原 Database 未发生任何变化' }, 400);
      }

      const backup = await createAccountDatabaseBackup(env, {
        reason: 'full_overwrite_import',
        sourceFilename
      });

      try {
        await env.SUBSCRIPTIONS_DB.batch([
          env.SUBSCRIPTIONS_DB.prepare('DELETE FROM account_credentials'),
          env.SUBSCRIPTIONS_DB.prepare('DELETE FROM accounts')
        ]);

        const results = [];
        for (const item of prepared) {
          const result = await upsert(env, {
            accountSerial: item.accountSerial,
            account: item.account,
            realName: item.realName,
            accountType: item.accountType,
            ownership: item.ownership,
            status: item.status,
            credentialsEncrypted: item.credentialsEncrypted,
            ...(item.legacyPasswordEncrypted !== undefined ? { legacyPasswordEncrypted: item.legacyPasswordEncrypted } : {})
          }, { action: 'full_overwrite_import', metadata: { source: 'excel_file', sourceRow: item.sourceRow, sourceFilename } });
          if (!result.success) throw new Error(`第 ${item.sourceRow} 行：${result.message || '导入失败'}`);
          results.push({ row: item.sourceRow, success: true, status: 'created', accountSerial: item.accountSerial, account: item.account });
        }

        return json({
          success: true,
          mode: 'replace',
          created: prepared.length,
          updated: 0,
          unchanged: 0,
          failed: 0,
          total: prepared.length,
          results,
          backup,
          backupsKept: 2
        });
      } catch (error) {
        console.error('[accounts] 全覆盖导入失败，正在自动恢复:', error);
        const rollback = backup.backupId ? await restoreAccountDatabaseBackup(env, backup.backupId) : { success: false, message: '没有可用备份' };
        return json({
          success: false,
          message: `全覆盖导入失败：${error?.message || String(error)}`,
          backup,
          rollback
        }, 500);
      }
    }

    // 合并导入：保留原有逐行容错行为。
    const results = [];
    let created = 0; let updated = 0; let unchanged = 0; let failed = 0;

    for (let index = 0; index < rows.length; index++) {
      const raw = rows[index];
      const sourceRow = raw && Number(raw.__sourceRow) > 0 ? Number(raw.__sourceRow) : index + 2;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        failed += 1; results.push({ row: sourceRow, success: false, message: '该行数据格式无效' }); continue;
      }
      const accountSerial = String(raw.accountSerial || '').trim();
      const account = String(raw.account || '').trim();
      const realName = String(raw.realName || '').trim();
      const accountType = String(raw.accountType || '').trim();
      const ownership = normalizeOwnership(raw.ownership, accountSerial);
      // 狀態僅在導入列明確給合法值時才更新，避免空白列把停用帳號洗回生效。
      const rawStatus = String(raw.status || '').trim();
      const accountStatus = ACCOUNT_STATUSES.includes(rawStatus) ? rawStatus : '';
      if (!accountSerial || !account) {
        failed += 1; results.push({ row: sourceRow, success: false, accountSerial, account, message: '账号序号和账号不能为空' }); continue;
      }

      try {
        const serialRow = isDuplicateSerialAllowed(accountSerial) ? null : await getBySerial(env, accountSerial);
        const accountRow = await getByAccount(env, account);
        if (serialRow && serialRow.account !== account) {
          failed += 1; results.push({ row: sourceRow, success: false, accountSerial, account, message: `账号序号 ${accountSerial} 已绑定账号 ${serialRow.account}` }); continue;
        }
        if (accountRow && accountRow.accountSerial !== accountSerial) {
          failed += 1; results.push({ row: sourceRow, success: false, accountSerial, account, message: `账号 ${account} 已绑定账号序号 ${accountRow.accountSerial}` }); continue;
        }

        const existing = serialRow || accountRow;
        const plainPasswords = {
          tapnow: typeof raw.tapnowPassword === 'string' ? raw.tapnowPassword : '',
          jimeng: typeof raw.jimengPassword === 'string' ? raw.jimengPassword : '',
          wechat: typeof raw.wechatPassword === 'string' ? raw.wechatPassword : '',
          qq: typeof raw.qqPassword === 'string' ? raw.qqPassword : ''
        };
        const legacyPlainPassword = typeof raw.legacyPassword === 'string' ? raw.legacyPassword : '';
        const passwordUpdates = {};
        for (const type of ACCOUNT_CREDENTIAL_TYPES) {
          if (plainPasswords[type].length > 0) passwordUpdates[type] = plainPasswords[type];
        }
        const credentialsEncrypted = {
          ...(await encryptPasswordUpdates(passwordUpdates, config, env)),
          ...(await encryptToolPasswordsByName(raw.toolPasswords, config, env))
        };
        const metadataChanged = !existing || (realName && realName !== existing.realName) || (accountType && accountType !== existing.accountType) || (ownership && ownership !== existing.ownership) || (accountStatus && accountStatus !== existing.status);
        const legacyPasswordEncrypted = legacyPlainPassword.length > 0
          ? await encryptCredential(legacyPlainPassword, config.CREDENTIALS_ENCRYPTION_KEY)
          : undefined;
        const credentialsChanged = Object.keys(credentialsEncrypted).length > 0 || legacyPasswordEncrypted !== undefined;
        if (existing && !metadataChanged && !credentialsChanged) {
          unchanged += 1; results.push({ row: sourceRow, success: true, status: 'unchanged', accountSerial, account }); continue;
        }

        const result = await upsert(env, {
          accountSerial,
          account,
          ...(existing ? (realName ? { realName } : {}) : { realName }),
          ...(existing ? (accountType ? { accountType } : {}) : { accountType }),
          ...(existing ? (ownership ? { ownership } : {}) : { ownership }),
          ...(accountStatus ? { status: accountStatus } : {}),
          credentialsEncrypted,
          ...(legacyPasswordEncrypted !== undefined ? { legacyPasswordEncrypted } : {})
        }, { action: existing ? 'bulk_import_update' : 'bulk_import_create', metadata: { source: 'excel_import', sourceRow, sourceFilename } });
        if (!result.success) {
          failed += 1; results.push({ row: sourceRow, success: false, accountSerial, account, message: result.message || '导入失败' }); continue;
        }
        if (existing) updated += 1; else created += 1;
        results.push({ row: sourceRow, success: true, status: existing ? 'updated' : 'created', accountSerial, account });
      } catch (error) {
        failed += 1; results.push({ row: sourceRow, success: false, accountSerial, account, message: error?.message || String(error) });
      }
    }

    const processed = created + updated + unchanged;
    return json({ success: failed === 0, partial: processed > 0 && failed > 0, mode: 'merge', created, updated, unchanged, failed, total: rows.length, results }, processed > 0 ? 200 : 400);
  }

  // Batch J 需求 6：SuperAdmin 導出全部帳號數據（含明文密碼，Mile 確認）。
  // Admin 不可導出（403）；明文只在此路徑回應，不寫入 log。
  if (path === '/accounts/export' && method === 'GET') {
    const config = await getConfig(env);
    if (!(await isSuperAdminUnlocked(request, config))) {
      return json({ success: false, message: '导出全部账号数据（含明文密码）需要先进入 SuperAdmin mode，Admin 不可导出' }, 403);
    }
    const rows = await listAllRaw(env);
    const passwordCategories = await listCredentialCategories(env);
    const categoryNameByType = new Map(passwordCategories.map((c) => [toolCredentialType(c.id), c.name]));
    const items = [];
    for (const row of rows) {
      const sensitive = await decryptPasswords(row, config);
      const decryptFailed = ACCOUNT_CREDENTIAL_TYPES.filter((type) => sensitive.failed[type]);
      if (sensitive.legacyFailed) decryptFailed.push('legacy');
      // v03.06.08：工具密碼以分類名導出，導入時依名對應/自動建分類。
      const toolPasswords = {};
      for (const [type, value] of Object.entries(sensitive.passwords)) {
        if (!isToolCredentialType(type)) continue;
        if (sensitive.failed[type]) decryptFailed.push(type);
        if (value) toolPasswords[categoryNameByType.get(type) || type] = value;
      }
      items.push({
        accountSerial: row.accountSerial,
        account: row.account,
        realName: row.realName || '',
        accountType: row.accountType || '',
        tapnowPassword: sensitive.passwords.tapnow || '',
        jimengPassword: sensitive.passwords.jimeng || '',
        wechatPassword: sensitive.passwords.wechat || '',
        qqPassword: sensitive.passwords.qq || '',
        legacyPassword: sensitive.legacyPassword || '',
        toolPasswords,
        ownership: row.ownership || '',
        status: row.status || '生效',
        createdAt: row.createdAt || '',
        updatedAt: row.updatedAt || '',
        ...(decryptFailed.length ? { passwordDecryptFailed: decryptFailed } : {})
      });
    }
    return json({ success: true, total: items.length, passwordCategories, items });
  }

  // v03.06.08 需求1：工具密碼分類管理。讀取 Admin 可（渲染欄位），
  // 新增/改名/刪除/排序為非 GET，已由上方 SuperAdmin 門禁把關。
  if (path === '/accounts/password-categories' && method === 'GET') {
    const categories = await listCredentialCategories(env);
    const items = [];
    for (const category of categories) {
      items.push({ ...category, passwordCount: await countCredentialCategoryPasswords(env, category.id) });
    }
    return json({ success: true, items });
  }
  if (path === '/accounts/password-categories' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const result = await createCredentialCategory(env, body?.name);
    return json(result, result.success ? 201 : 400);
  }
  if (path === '/accounts/password-categories/reorder' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const result = await reorderCredentialCategories(env, body?.ids);
    return json(result, result.success ? 200 : 400);
  }
  if (path === '/accounts/password-categories/item') {
    const categoryId = String(url.searchParams.get('id') || '').trim();
    if (!categoryId) return json({ success: false, message: '缺少分類 id 參數' }, 400);
    if (method === 'PUT') {
      let body;
      try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
      const result = await renameCredentialCategory(env, categoryId, body?.name);
      return json(result, result.success ? 200 : 400);
    }
    if (method === 'DELETE') {
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const force = body?.force === true || url.searchParams.get('force') === '1';
      const result = await deleteCredentialCategory(env, categoryId, { force });
      return json(result, result.success ? 200 : (result.code === 'CATEGORY_IN_USE' ? 409 : 400));
    }
    return json({ success: false, message: '不支持的请求方法' }, 405);
  }

  if (path === '/accounts/options' && method === 'GET') return json({ success: true, items: await listOptions(env) });

  // 下一個自動序號預覽（不保留）；須在下方 /accounts/:serial 兜底之前
  if (path === '/accounts/next-serial' && method === 'GET') {
    const ownership = String(url.searchParams.get('ownership') || '').trim();
    if (!ACCOUNT_OWNERSHIPS.includes(ownership)) {
      return json({ success: false, message: '公/私只能是「公司」或「个人」' }, 400);
    }
    const result = await previewNextSerial(env, ownership);
    return json(result, result.success ? 200 : 400);
  }

  // 帳號類型 distinct 選項；須在下方 /accounts/:serial 兜底之前，權限與列表一致（Admin 可讀）
  if (path === '/accounts/types' && method === 'GET') return json({ success: true, accountTypes: await listAccountTypes(env) });

  // 表頭 facet distinct 值 + 計數；須在下方 /accounts/:serial 兜底之前，權限與列表一致（Admin 可讀）。
  // 支援 ?field=xxx&q=...&filters={...}，filters 中自身欄位會被排除（反映其他欄位的篩選上下文）。
  if (path === '/accounts/facets' && method === 'GET') {
    const field = String(url.searchParams.get('field') || '').trim();
    if (!field) return json({ success: false, message: '缺少 field 參數' }, 400);
    const { filters, error } = parseFiltersParam(url);
    if (error) return json({ success: false, message: error }, 400);
    try {
      const result = await listAccountFacets(env, field, { q: url.searchParams.get('q') || '', filters });
      return json({ success: true, ...result });
    } catch (facetError) {
      if (isAccountFilterError(facetError)) return json({ success: false, message: facetError.message }, 400);
      throw facetError;
    }
  }

  if (path === '/accounts/bulk-delete' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const accounts = Array.isArray(body?.accounts) ? body.accounts : [];
    if (!accounts.length) return json({ success: false, message: '请选择需要删除的账号' }, 400);
    const result = await bulkDeleteAccounts(env, accounts);
    // 部分失败属于业务结果，仍返回 200，让前端可以完整展示每一条结果。
    return json(result, 200);
  }

  if (path === '/accounts' && method === 'GET') {
    const page = Number(url.searchParams.get('page')) || 1;
    const pageSize = Number(url.searchParams.get('pageSize')) || 20;
    const q = url.searchParams.get('q') || '';
    // v03.06.08 需求3：預設帳號序號自然升序。
    const sortKey = url.searchParams.get('sortKey') || 'accountSerial';
    const sortDir = url.searchParams.get('sortDir') || (sortKey === 'accountSerial' ? 'asc' : 'desc');
    const { filters, error } = parseFiltersParam(url);
    if (error) return json({ success: false, message: error }, 400);
    try {
      return json({ success: true, ...(await listPaged(env, { page, pageSize, q, sortKey, sortDir, filters })) });
    } catch (listError) {
      if (isAccountFilterError(listError)) return json({ success: false, message: listError.message }, 400);
      throw listError;
    }
  }

  if (path === '/accounts' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    let accountSerial = String(body?.accountSerial || '').trim();
    const account = String(body?.account || '').trim();
    const ownership = normalizeOwnership(body?.ownership, accountSerial);
    const autoSerial = body?.autoSerial === true;
    if (!account) return json({ success: false, message: '账号不能为空' }, 400);
    if (!accountSerial && !ACCOUNT_OWNERSHIPS.includes(ownership)) {
      return json({ success: false, message: '账号序号和账号不能为空' }, 400);
    }
    const existingAccount = await getByAccount(env, account);
    if (existingAccount) {
      return json({ success: false, message: `账号记录已存在：${existingAccount.accountSerial} / ${existingAccount.account}` }, 409);
    }
    // 未提供序號 → 後端權威分配；序號為前端預覽值（autoSerial）但已被占用 → 自動取下一號重試。
    // 手改的非預覽序號衝突仍回 409，尊重使用者輸入。
    if (!accountSerial || (autoSerial && !isDuplicateSerialAllowed(accountSerial) && await getBySerial(env, accountSerial))) {
      const allocated = await allocateNextSerial(env, ownership);
      if (!allocated.success) return json(allocated, 400);
      accountSerial = allocated.accountSerial;
    } else if (!isDuplicateSerialAllowed(accountSerial)) {
      const existingSerial = await getBySerial(env, accountSerial);
      if (existingSerial) {
        return json({ success: false, message: `账号记录已存在：${existingSerial.accountSerial} / ${existingSerial.account}` }, 409);
      }
    }
    const config = await getConfig(env);
    const credentialsEncrypted = await encryptPasswordUpdates(body?.passwords, config, env).catch((e) => ({ __error: e }));
    if (credentialsEncrypted.__error) return json({ success: false, message: credentialsEncrypted.__error.message }, 400);
    const result = await upsert(env, {
      accountSerial,
      account,
      realName: String(body?.realName || '').trim(),
      accountType: String(body?.accountType || '').trim(),
      ownership,
      status: normalizeAccountStatus(body?.status),
      credentialsEncrypted
    }, { action: 'manual_create' });
    return json(result, result.success ? 201 : 400);
  }

  if (path === '/accounts/item') {
    const accountKey = String(url.searchParams.get('account') || '').trim();
    if (!accountKey) return json({ success: false, message: '缺少账号参数' }, 400);

    if (method === 'GET') {
      const row = await getByAccount(env, accountKey);
      if (!row) return json({ success: false, message: '账号记录不存在' }, 404);
      const config = await getConfig(env);
      const superAdminUnlocked = await isSuperAdminUnlocked(request, config);
      let sensitive = null;
      if (superAdminUnlocked) sensitive = await decryptPasswords(row, config);
      return json({
        success: true,
        superAdminUnlocked,
        account: {
          accountSerial: row.accountSerial,
          account: row.account,
          realName: row.realName,
          accountType: row.accountType,
          ownership: row.ownership || '',
          status: row.status || '生效',
          credentialStatus: row.credentialStatus,
          hasPassword: row.hasPassword,
          hasLegacyPassword: row.hasLegacyPassword,
          ...(superAdminUnlocked ? {
            passwords: sensitive.passwords,
            passwordDecryptFailed: sensitive.failed,
            legacyPassword: sensitive.legacyPassword,
            legacyPasswordDecryptFailed: sensitive.legacyFailed
          } : {}),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        }
      });
    }

    if (method === 'PUT') {
      let body;
      try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
      const current = await getByAccount(env, accountKey);
      if (!current) return json({ success: false, message: '账号记录不存在' }, 404);
      const config = await getConfig(env);
      const credentialsEncrypted = await encryptPasswordUpdates(body?.passwords, config, env).catch((e) => ({ __error: e }));
    if (credentialsEncrypted.__error) return json({ success: false, message: credentialsEncrypted.__error.message }, 400);
      const result = await updateAndPropagate(env, accountKey, {
        accountSerial: String(body?.accountSerial || current.accountSerial).trim(),
        account: String(body?.account || current.account).trim(),
        realName: String(body?.realName ?? current.realName ?? '').trim(),
        accountType: String(body?.accountType ?? current.accountType ?? '').trim(),
        ...(body?.ownership !== undefined ? { ownership: normalizeOwnership(body.ownership, String(body?.accountSerial || current.accountSerial)) } : {}),
        ...(body?.status !== undefined ? { status: normalizeAccountStatus(body.status, current.status || '生效') } : {}),
        credentialsEncrypted,
        ...(body?.clearLegacyPassword ? { legacyPasswordEncrypted: '' } : {})
      });
      return json(result, result.success ? 200 : 400);
    }

    if (method === 'DELETE') {
      const result = await deleteAccount(env, accountKey);
      return json(result, result.success ? 200 : 400);
    }

    return json({ success: false, message: '不支持的请求方法' }, 405);
  }

  const parts = path.split('/');
  const serial = decodePathPart(parts[2]);
  if (!serial) return null;
  if (isDuplicateSerialAllowed(serial)) {
    return json({ success: false, message: '账号序号“配音供应商”可对应多个账号，请使用账号作为唯一标识操作记录' }, 409);
  }

  if (method === 'GET') {
    const row = await getBySerial(env, serial);
    if (!row) return json({ success: false, message: '账号记录不存在' }, 404);
    const config = await getConfig(env);
    const superAdminUnlocked = await isSuperAdminUnlocked(request, config);
    let sensitive = null;
    if (superAdminUnlocked) sensitive = await decryptPasswords(row, config);
    return json({
      success: true,
      superAdminUnlocked,
      account: {
        accountSerial: row.accountSerial,
        account: row.account,
        realName: row.realName,
        accountType: row.accountType,
        ownership: row.ownership || '',
        status: row.status || '生效',
        credentialStatus: row.credentialStatus,
        hasPassword: row.hasPassword,
        hasLegacyPassword: row.hasLegacyPassword,
        ...(superAdminUnlocked ? {
          passwords: sensitive.passwords,
          passwordDecryptFailed: sensitive.failed,
          legacyPassword: sensitive.legacyPassword,
          legacyPasswordDecryptFailed: sensitive.legacyFailed
        } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      }
    });
  }

  if (method === 'PUT') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const current = await getBySerial(env, serial);
    if (!current) return json({ success: false, message: '账号记录不存在' }, 404);
    const config = await getConfig(env);
    const credentialsEncrypted = await encryptPasswordUpdates(body?.passwords, config, env).catch((e) => ({ __error: e }));
    if (credentialsEncrypted.__error) return json({ success: false, message: credentialsEncrypted.__error.message }, 400);
    const result = await updateAndPropagate(env, serial, {
      accountSerial: String(body?.accountSerial || serial).trim(),
      account: String(body?.account || '').trim(),
      realName: String(body?.realName ?? current.realName ?? '').trim(),
      accountType: String(body?.accountType ?? current.accountType ?? '').trim(),
      ...(body?.ownership !== undefined ? { ownership: normalizeOwnership(body.ownership, String(body?.accountSerial || serial)) } : {}),
      ...(body?.status !== undefined ? { status: normalizeAccountStatus(body.status, current.status || '生效') } : {}),
      credentialsEncrypted,
      ...(body?.clearLegacyPassword ? { legacyPasswordEncrypted: '' } : {})
    });
    return json(result, result.success ? 200 : 400);
  }

  if (method === 'DELETE') {
    const result = await deleteAccount(env, serial);
    return json(result, result.success ? 200 : 400);
  }

  return json({ success: false, message: '不支持的请求方法' }, 405);
}
