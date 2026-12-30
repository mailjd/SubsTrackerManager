import { getKVJson, putKVJson } from './kv.js';
import { ensureD1Schema, hasD1Binding } from './d1-schema.js';

const LEGACY_KEY = 'menu_options_v1';
const MAX_OPTION_LENGTH = 120;
const MAX_OPTIONS_PER_GROUP = 500;

export const MENU_DEFAULTS = Object.freeze({
  subscriptionNames: [
    'Tapnow', 'LibTV', '即梦', '豆包', '小云雀', 'SUNO', '剪映', 'AdobeCC',
    'ChatGPT', 'Gemini', 'higgsfield', 'LovArt', 'Askgo', 'Midjourney',
    'TopazLabs', 'ClaudeCode(CC)', '19584618860', '19042608266', '配音', '千问办公'
  ],
  subscriptionTypes: ['开会员', '充积分', '充话费', '服务费用', '配音费用'],
  categories: ['未完成', '钉钉报销中', '已完成', '未还代支付'],
  memberLevels: [
    '高级会员',
    '豪华版VIP会员',
    '专业版会员',
    'Ultimate会员',
    'Ultra会员',
    'Pro会员',
    'Plus会员',
    'Pro5X会员',
    '摄影计划（1 TB）',
    '团队会员',
    'TopazStudio',
    '至尊版VIP会员(升级)',
    '个人标准版',
    'Standard Plan'
  ],
  users: [
    '张重华', '向芸', '邱展金', '李玉蓉', '郑会锦', '李家乐', '王崴', '韦良志', '黄晓', '李钊',
    '杨泽宇', '周鑫', '蔡锦昌', '王子豪', '刘靖磊', '王乙', '林舜才', '王静秋', '谢金金', '陈成颖',
    '吕洁', '刘哲', '袁鑫', '尹嘉慧', '林钦豪', '陈博源', '黄一一', '林佳楠', '雷嘉慧', '刘乾',
    '王子怡', '黄维静', '吴丽君', '郑欣钒', '刘语欣', '林瑾', '盛芳', '王跃', '胡钢', '李叶',
    '曾碧华', '秦琦', '卢洁铭', '许建丁', '蔡慧娴'
  ]
});

const GROUPS = Object.freeze(Object.keys(MENU_DEFAULTS));
const GROUP_SET = new Set(GROUPS);
const LEGACY_CATEGORIES_KEY = 'categories';
// v03.06.09 需求6：KV fallback 的使用人刪除線集合（D1 用 menu_options.strikethrough 欄）
const STRIKETHROUGH_KV_KEY = 'menu_options_strikethrough_users_v1';

async function getKvStrikethroughUsers(env) {
  try {
    const raw = await getKVJson(env, STRIKETHROUGH_KV_KEY);
    return new Set(normalizeList(Array.isArray(raw) ? raw : []));
  } catch { return new Set(); }
}
async function setKvStrikethroughUsers(env, names) {
  await putKVJson(env, STRIKETHROUGH_KV_KEY, normalizeList([...names]));
}

function menuError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * categories 組變更後，把 legacy KV 'categories' 同步為 menu_options 的
 * categories 清單（沿用舊格式：排序後的字串陣列），避免舊來源在
 * 基礎資料庫改名/刪除後復活已移除的值。直接寫 KV，不經 categories.js，
 * 因此不會遞迴；無 KV 綁定時略過，主儲存寫入失敗不被此同步掩蓋。
 * @param {any} env
 * @param {string[]} categories
 */
async function syncLegacyCategories(env, categories) {
  if (!env || !env.SUBSCRIPTIONS_KV) return;
  try {
    await putKVJson(env, LEGACY_CATEGORIES_KEY, [...categories].sort());
  } catch (error) {
    console.error('[menu-options] 同步 legacy categories 失敗:', error);
  }
}

let d1MenusInitPromise = null;

function cleanOption(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_OPTION_LENGTH) : '';
}

function normalizeList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const item = cleanOption(raw);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_OPTIONS_PER_GROUP) break;
  }
  return out;
}

function normalizeStored(raw) {
  const hasStoredObject = raw && typeof raw === 'object' && !Array.isArray(raw);
  const result = {};
  for (const group of GROUPS) {
    const source = hasStoredObject && Object.prototype.hasOwnProperty.call(raw, group)
      ? raw[group]
      : MENU_DEFAULTS[group];
    result[group] = normalizeList(source);
  }
  return result;
}

export function isValidMenuGroup(group) {
  return GROUP_SET.has(group);
}

async function getLegacyMenus(env) {
  try {
    return await getKVJson(env, LEGACY_KEY);
  } catch {
    return null;
  }
}

async function ensureD1MenusInitialized(env) {
  if (d1MenusInitPromise) return d1MenusInitPromise;

  d1MenusInitPromise = (async () => {
    await ensureD1Schema(env);
    const db = env.SUBSCRIPTIONS_DB;
    const legacy = await getLegacyMenus(env);
    const now = new Date().toISOString();

    for (const group of GROUPS) {
      const marker = await db.prepare('SELECT group_key FROM menu_option_groups WHERE group_key = ?').bind(group).first();
      if (marker) continue;

      const source = legacy && typeof legacy === 'object' && Object.prototype.hasOwnProperty.call(legacy, group)
        ? legacy[group]
        : MENU_DEFAULTS[group];
      const items = normalizeList(source);
      const statements = [
        db.prepare('INSERT OR IGNORE INTO menu_option_groups (group_key, initialized_at, updated_at) VALUES (?, ?, ?)')
          .bind(group, now, now)
      ];
      items.forEach((value, index) => {
        statements.push(
          db.prepare(`INSERT OR IGNORE INTO menu_options (group_key, value, sort_order, created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?)`)
            .bind(group, value, index, now, now)
        );
      });
      await db.batch(statements);
    }
    return true;
  })().catch((error) => {
    d1MenusInitPromise = null;
    throw error;
  });

  return d1MenusInitPromise;
}

async function getD1Menus(env) {
  await ensureD1MenusInitialized(env);
  const result = {};
  for (const group of GROUPS) result[group] = [];
  const rows = await env.SUBSCRIPTIONS_DB.prepare(`
    SELECT group_key, value
    FROM menu_options
    ORDER BY group_key ASC, sort_order ASC, rowid ASC
  `).all();
  for (const row of rows.results || []) {
    const group = String(row.group_key || '');
    if (!isValidMenuGroup(group)) continue;
    const value = cleanOption(row.value);
    if (value && !result[group].includes(value)) result[group].push(value);
  }
  return result;
}

async function getFallbackMenus(env) {
  const stored = await getLegacyMenus(env);
  const normalized = normalizeStored(stored);
  if (!stored || JSON.stringify(stored) !== JSON.stringify(normalized)) {
    await putKVJson(env, LEGACY_KEY, normalized);
  }
  return normalized;
}

/**
 * 读取可配置菜单。D1 为主存储；仅在 D1 未绑定时回退旧 KV。
 * @param {any} env
 */
export async function getMenuOptions(env) {
  return hasD1Binding(env) ? getD1Menus(env) : getFallbackMenus(env);
}

async function getD1GroupValues(env, group) {
  const rows = await env.SUBSCRIPTIONS_DB.prepare(`
    SELECT value FROM menu_options
    WHERE group_key = ?
    ORDER BY sort_order ASC, rowid ASC
  `).bind(group).all();
  const values = [];
  for (const row of rows.results || []) {
    const value = cleanOption(row.value);
    if (value && !values.includes(value)) values.push(value);
  }
  return values;
}

/**
 * 基礎資料庫列表用：五組攤平的明細，依固定 group 順序與 sort_order 排序。
 * KV fallback 無時間欄位，sortOrder 為陣列 index、updatedAt 為 null。
 * @param {any} env
 * @returns {Promise<Array<{group: string, value: string, sortOrder: number, updatedAt: string|null}>>}
 */
export async function getMenuOptionItems(env) {
  if (!hasD1Binding(env)) {
    const menus = await getFallbackMenus(env);
    const marked = await getKvStrikethroughUsers(env);
    return GROUPS.flatMap((group) => menus[group].map((value, index) => ({
      group, value, sortOrder: index, updatedAt: null,
      strikethrough: group === 'users' && marked.has(value),
      // v03.06.15：原序號 = 原列表（sort 順序）位置，標記不改原順序，
      // 顯示層把已標記移到最後並以（已標記_原序號）標示，取消即插回原位。
      originalSerial: group === 'users' ? index + 1 : null
    })));
  }

  await ensureD1MenusInitialized(env);
  let rows;
  try {
    rows = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT group_key, value, sort_order, updated_at, strikethrough
      FROM menu_options
      ORDER BY sort_order ASC, rowid ASC
    `).all();
  } catch {
    // 舊 DB 未跑 migration 0011：無刪除線欄時退回舊查詢（標記視為無）
    rows = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT group_key, value, sort_order, updated_at
      FROM menu_options
      ORDER BY sort_order ASC, rowid ASC
    `).all();
  }
  const byGroup = new Map(GROUPS.map((group) => [group, []]));
  const seen = new Set();
  for (const row of rows.results || []) {
    const group = String(row.group_key || '');
    if (!isValidMenuGroup(group)) continue;
    const value = cleanOption(row.value);
    const key = `${group}\u0000${value}`;
    if (!value || seen.has(key)) continue;
    seen.add(key);
    const sortOrder = Number(row.sort_order);
    byGroup.get(group).push({
      group,
      value,
      sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
      updatedAt: row.updated_at ? String(row.updated_at) : null,
      strikethrough: group === 'users' && Number(row.strikethrough || 0) === 1,
      originalSerial: null
    });
  }
  // v03.06.15：原序號按 sort_order 原順序排名（標記不改 sort_order，
  // 故原序號持久穩定；舊已標記以當前原位置為原序號，取消標記即插回）。
  byGroup.get('users').forEach((item, index) => { item.originalSerial = index + 1; });
  return GROUPS.flatMap((group) => byGroup.get(group));
}

/** v03.06.09 需求6：被標記刪除線的使用人名單。 @param {any} env */
export async function getStrikethroughUsers(env) {
  const items = await getMenuOptionItems(env);
  return items.filter((item) => item.group === 'users' && item.strikethrough).map((item) => item.value);
}

/**
 * v03.06.09 需求6/7：標記/撤銷使用人刪除線。只更新該項（updated_at
 * 只動該項）；不刪除選項、不級聯訂閱。人員不存在 → 404。
 * v03.06.15：標記/取消都不改 sort_order（原順序即原序號的持久記錄）；
 * 顯示層把已標記移到最後、名字加（已標記_原序號）、序號欄留空，
 * 取消標記自動恢復原位置與原序號。
 * @param {any} env @param {string} name @param {boolean} marked
 */
export async function setMenuOptionStrikethrough(env, name, marked) {
  const item = cleanOption(name);
  if (!item) throw menuError('使用人不能为空', 400);
  if (!hasD1Binding(env)) {
    const menus = await getFallbackMenus(env);
    if (!menus.users.includes(item)) throw menuError('使用人不存在', 404);
    const set = await getKvStrikethroughUsers(env);
    if (marked) set.add(item); else set.delete(item);
    await setKvStrikethroughUsers(env, set);
    return [...set];
  }
  await ensureD1MenusInitialized(env);
  const now = new Date().toISOString();
  const result = await env.SUBSCRIPTIONS_DB.prepare(
    'UPDATE menu_options SET strikethrough = ?, updated_at = ? WHERE group_key = ? AND value = ?'
  ).bind(marked ? 1 : 0, now, 'users', item).run();
  const changes = result && result.meta && typeof result.meta.changes === 'number' ? result.meta.changes : null;
  if (changes === 0) throw menuError('使用人不存在', 404);
  if (changes === null) {
    const row = await env.SUBSCRIPTIONS_DB.prepare(
      'SELECT value FROM menu_options WHERE group_key = ? AND value = ? LIMIT 1'
    ).bind('users', item).first();
    if (!row) throw menuError('使用人不存在', 404);
  }
  await env.SUBSCRIPTIONS_DB.prepare(
    'UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?'
  ).bind(now, 'users').run();
  return getStrikethroughUsers(env);
}

/** @param {any} env @param {string} group @param {string} value */
export async function addMenuOption(env, group, value, options = {}) {
  if (!isValidMenuGroup(group)) throw new Error('无效的菜单分组');
  const item = cleanOption(value);
  if (!item) throw new Error('菜单项不能为空');

  if (!hasD1Binding(env)) {
    const all = await getFallbackMenus(env);
    if (!all[group].includes(item)) {
      if (all[group].length >= MAX_OPTIONS_PER_GROUP) throw new Error('菜单项数量已达到上限');
      all[group].push(item);
      await putKVJson(env, LEGACY_KEY, all);
      if (group === 'categories') await syncLegacyCategories(env, all.categories);
    }
    return options.returnMenus === false ? null : all;
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;

  const existing = await db.prepare(
    'SELECT 1 AS found FROM menu_options WHERE group_key = ? AND value = ? LIMIT 1'
  ).bind(group, item).first();
  if (existing) return options.returnMenus === false ? null : getD1Menus(env);

  const count = await db.prepare('SELECT COUNT(*) AS count FROM menu_options WHERE group_key = ?').bind(group).first();
  if (Number(count?.count || 0) >= MAX_OPTIONS_PER_GROUP) throw new Error('菜单项数量已达到上限');
  const maxRow = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM menu_options WHERE group_key = ?').bind(group).first();
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO menu_options (group_key, value, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)`)
      .bind(group, item, Number(maxRow?.max_sort ?? -1) + 1, now, now),
    db.prepare('UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?').bind(now, group)
  ]);
  if (group === 'categories') await syncLegacyCategories(env, await getD1GroupValues(env, 'categories'));
  return options.returnMenus === false ? null : getD1Menus(env);
}

/**
 * v03.06.12 需求1：基礎資料庫批量新增（逗號切分後一次提交）。
 * 去空白、去重；已存在跳過；回報 added/skipped 名單供前端提示數量。
 * @param {any} env @param {string} group @param {any[]} values
 * @returns {Promise<{menus: any, added: string[], skipped: string[]}>}
 */
export async function addMenuOptionsBatch(env, group, values) {
  if (!isValidMenuGroup(group)) throw menuError('无效的菜单分组', 400);
  if (!Array.isArray(values)) throw menuError('names 必须为数组', 400);
  if (values.length > MAX_OPTIONS_PER_GROUP) throw menuError('批量新增数量超出上限', 400);
  const names = normalizeList(values);
  if (!names.length) throw menuError('菜单项不能为空', 400);
  const current = (await getMenuOptions(env))[group] || [];
  const existing = new Set(current);
  const added = names.filter((name) => !existing.has(name));
  const skipped = names.filter((name) => existing.has(name));
  if (current.length + added.length > MAX_OPTIONS_PER_GROUP) {
    throw menuError('菜单项数量已达到上限', 400);
  }
  for (const name of added) {
    await addMenuOption(env, group, name, { returnMenus: false });
  }
  return { menus: await getMenuOptions(env), added, skipped };
}

/** @param {any} env @param {string} group @param {string} value */
export async function removeMenuOption(env, group, value) {
  if (!isValidMenuGroup(group)) throw new Error('无效的菜单分组');
  const item = cleanOption(value);
  if (!item) throw new Error('菜单项不能为空');

  if (!hasD1Binding(env)) {
    const all = await getFallbackMenus(env);
    all[group] = all[group].filter((entry) => entry !== item);
    await putKVJson(env, LEGACY_KEY, all);
    if (group === 'users') {
      const set = await getKvStrikethroughUsers(env);
      if (set.delete(item)) await setKvStrikethroughUsers(env, set);
    }
    if (group === 'categories') await syncLegacyCategories(env, all.categories);
    return all;
  }

  await ensureD1MenusInitialized(env);
  const now = new Date().toISOString();
  await env.SUBSCRIPTIONS_DB.batch([
    env.SUBSCRIPTIONS_DB.prepare('DELETE FROM menu_options WHERE group_key = ? AND value = ?').bind(group, item),
    env.SUBSCRIPTIONS_DB.prepare('UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?').bind(now, group)
  ]);
  const menus = await getD1Menus(env);
  if (group === 'categories') await syncLegacyCategories(env, menus.categories);
  return menus;
}

/** @param {any} env @param {string|null} group */
export async function resetMenuOptions(env, group = null) {
  if (group != null && !isValidMenuGroup(group)) throw new Error('无效的菜单分组');
  const targets = group ? [group] : [...GROUPS];

  if (!hasD1Binding(env)) {
    const all = await getFallbackMenus(env);
    for (const key of targets) all[key] = [...MENU_DEFAULTS[key]];
    await putKVJson(env, LEGACY_KEY, all);
    if (targets.includes('users')) await setKvStrikethroughUsers(env, []);
    if (targets.includes('categories')) await syncLegacyCategories(env, all.categories);
    return all;
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;
  const now = new Date().toISOString();
  const statements = [];
  for (const key of targets) {
    statements.push(db.prepare('DELETE FROM menu_options WHERE group_key = ?').bind(key));
    MENU_DEFAULTS[key].forEach((value, index) => {
      statements.push(db.prepare(`INSERT INTO menu_options (group_key, value, sort_order, created_at, updated_at)
                                  VALUES (?, ?, ?, ?, ?)`)
        .bind(key, value, index, now, now));
    });
    statements.push(db.prepare(`INSERT INTO menu_option_groups (group_key, initialized_at, updated_at)
                                VALUES (?, ?, ?)
                                ON CONFLICT(group_key) DO UPDATE SET updated_at = excluded.updated_at`)
      .bind(key, now, now));
  }
  await db.batch(statements);
  const menus = await getD1Menus(env);
  if (targets.includes('categories')) await syncLegacyCategories(env, menus.categories);
  return menus;
}

/**
 * 备份恢复使用：完整覆盖所有菜单组。旧备份缺少的新组自动使用默认值。
 * @param {any} env
 * @param {any} value
 */
export async function setMenuOptions(env, value, options = {}) {
  const normalized = normalizeStored(value || {});
  // v03.06.09 需求6：備份帶 strikethroughUsers 時精確還原（含空陣列）；
  // 舊備份無此欄（undefined）保留現有標記與還原後使用人的交集，不誤清。
  const markedOption = Array.isArray(options.strikethroughUsers)
    ? new Set(normalizeList(options.strikethroughUsers)) : null;
  if (!hasD1Binding(env)) {
    await putKVJson(env, LEGACY_KEY, normalized);
    const marked = markedOption || await getKvStrikethroughUsers(env);
    await setKvStrikethroughUsers(env, normalized.users.filter((name) => marked.has(name)));
    await syncLegacyCategories(env, normalized.categories);
    return normalized;
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;
  const now = new Date().toISOString();
  // v03.06.09 需求7：存活同名項保留原 created/updated 時間，不全組刷時間
  let existingRows;
  try {
    existingRows = await db.prepare(
      'SELECT group_key, value, created_at, updated_at, strikethrough FROM menu_options'
    ).all();
  } catch {
    try {
      existingRows = await db.prepare(
        'SELECT group_key, value, created_at, updated_at FROM menu_options'
      ).all();
    } catch { existingRows = { results: [] }; }
  }
  const existingByKey = new Map((existingRows.results || []).map((row) => [
    `${row.group_key}\u0000${row.value}`, row
  ]));
  const statements = [];
  for (const group of GROUPS) {
    statements.push(db.prepare('DELETE FROM menu_options WHERE group_key = ?').bind(group));
    normalized[group].forEach((item, index) => {
      const prev = existingByKey.get(`${group}\u0000${item}`);
      const marked = group === 'users' && (markedOption
        ? markedOption.has(item)
        : Number(prev && prev.strikethrough || 0) === 1);
      statements.push(db.prepare(`INSERT INTO menu_options (group_key, value, sort_order, created_at, updated_at, strikethrough)
                                  VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(group, item, index, prev ? prev.created_at : now, prev ? prev.updated_at : now, marked ? 1 : 0));
    });
    statements.push(db.prepare(`INSERT INTO menu_option_groups (group_key, initialized_at, updated_at)
                                VALUES (?, ?, ?)
                                ON CONFLICT(group_key) DO UPDATE SET updated_at = excluded.updated_at`)
      .bind(group, now, now));
  }
  await db.batch(statements);
  const menus = await getD1Menus(env);
  await syncLegacyCategories(env, menus.categories);
  return menus;
}

/**
 * 基礎資料庫改名：保留原 sort_order / created_at，只更新 value 與 updated_at。
 * 不連動既有訂閱記錄（訂閱上的舊值保持不變）。
 * @param {any} env @param {string} group @param {string} oldName @param {string} newName
 */
export async function renameMenuOption(env, group, oldName, newName) {
  if (!isValidMenuGroup(group)) throw menuError('无效的菜单分组', 400);
  const oldValue = cleanOption(oldName);
  const newValue = cleanOption(newName);
  if (!oldValue) throw menuError('原菜单项不能为空', 400);
  if (!newValue) throw menuError('菜单项不能为空', 400);

  if (!hasD1Binding(env)) {
    const all = await getFallbackMenus(env);
    const index = all[group].indexOf(oldValue);
    if (index === -1) throw menuError('菜单项不存在', 404);
    if (newValue !== oldValue && all[group].includes(newValue)) {
      throw menuError('菜单项已存在', 409);
    }
    if (newValue !== oldValue) {
      all[group][index] = newValue;
      await putKVJson(env, LEGACY_KEY, all);
      if (group === 'users') {
        const set = await getKvStrikethroughUsers(env);
        if (set.delete(oldValue)) { set.add(newValue); await setKvStrikethroughUsers(env, set); }
      }
    }
    if (group === 'categories') await syncLegacyCategories(env, all.categories);
    return all;
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;
  const existing = await db.prepare(
    'SELECT value, sort_order, created_at, updated_at FROM menu_options WHERE group_key = ? AND value = ? LIMIT 1'
  ).bind(group, oldValue).first();
  if (!existing) throw menuError('菜单项不存在', 404);
  if (newValue !== oldValue) {
    const conflict = await db.prepare(
      'SELECT 1 AS found FROM menu_options WHERE group_key = ? AND value = ? LIMIT 1'
    ).bind(group, newValue).first();
    if (conflict) throw menuError('菜单项已存在', 409);
    const now = new Date().toISOString();
    await db.batch([
      db.prepare('UPDATE menu_options SET value = ?, updated_at = ? WHERE group_key = ? AND value = ?')
        .bind(newValue, now, group, oldValue),
      db.prepare('UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?').bind(now, group)
    ]);
  }
  const menus = await getD1Menus(env);
  if (group === 'categories') await syncLegacyCategories(env, menus.categories);
  return menus;
}

/**
 * 基礎資料庫排序：values 必須恰為該組現有值的排列（不多不少、不重複），
 * 否則以 400 拒絕且不寫入。只更新 sort_order——v03.06.09 需求7：
 * 排序不刷新每項最後修改時間（舊版全組刷時間）。
 * @param {any} env @param {string} group @param {string[]} values
 */
export async function reorderMenuOptions(env, group, values) {
  if (!isValidMenuGroup(group)) throw menuError('无效的菜单分组', 400);
  if (!Array.isArray(values)) throw menuError('values 必须为数组', 400);
  const next = values.map((value) => cleanOption(value));

  const validatePermutation = (current) => {
    const currentSet = new Set(current);
    if (next.length !== current.length
      || new Set(next).size !== next.length
      || next.some((value) => !value || !currentSet.has(value))) {
      throw menuError('排序列表必须恰为该分组现有菜单项的排列', 400);
    }
  };

  if (!hasD1Binding(env)) {
    const all = await getFallbackMenus(env);
    validatePermutation(all[group]);
    all[group] = next;
    await putKVJson(env, LEGACY_KEY, all);
    if (group === 'categories') await syncLegacyCategories(env, all.categories);
    return all;
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;
  validatePermutation(await getD1GroupValues(env, group));
  const now = new Date().toISOString();
  const statements = next.map((value, index) => db.prepare(
    'UPDATE menu_options SET sort_order = ? WHERE group_key = ? AND value = ?'
  ).bind(index, group, value));
  statements.push(db.prepare('UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?').bind(now, group));
  await db.batch(statements);
  const menus = await getD1Menus(env);
  if (group === 'categories') await syncLegacyCategories(env, menus.categories);
  return menus;
}

/**
 * v03.06.07 需求5：基礎資料庫批量編輯（單格雙擊編輯亦走此路徑，changes 長度 1）。
 * changes: [{ oldName, newName }]，newName 空字串 = 刪除該選項。
 * - 改名保留原 sort_order，不級聯既有訂閱記錄；categories 同步 legacy KV。
 * - 冪等：oldName 已不存在但 newName 已存在（或刪除目標已不存在）視為已套用，
 *   重送同一批 changes 不會報錯或重複改動。
 * - 逐項回報：applied / failures（含原因）；失敗項不寫入，其餘照常套用。
 * - 交換名稱（A→B、B→A）支援：D1 先改暫存值再改最終值，同一 batch。
 * @param {any} env @param {string} group
 * @param {Array<{oldName?: any, newName?: any}>} changes
 * @returns {Promise<{menus: any, applied: Array<any>, failures: Array<any>}>}
 */
export async function batchEditMenuOptions(env, group, changes) {
  if (!isValidMenuGroup(group)) throw menuError('无效的菜单分组', 400);
  if (!Array.isArray(changes)) throw menuError('changes 必须为数组', 400);
  if (changes.length > MAX_OPTIONS_PER_GROUP) throw menuError('批量编辑数量超出上限', 400);

  const useD1 = hasD1Binding(env);
  if (useD1) await ensureD1MenusInitialized(env);
  const current = useD1 ? await getD1GroupValues(env, group) : (await getFallbackMenus(env))[group];
  const currentSet = new Set(current);

  const applied = [];
  const failures = [];
  const pending = []; // { oldName, newName } 待寫入（newName '' = 刪除）
  const seenOld = new Set();
  for (const raw of changes) {
    const oldName = cleanOption(raw && raw.oldName);
    const newName = cleanOption(raw && raw.newName);
    if (!oldName) { failures.push({ oldName: String((raw && raw.oldName) || ''), newName, reason: '原菜单项不能为空' }); continue; }
    if (seenOld.has(oldName)) { failures.push({ oldName, newName, reason: '同一菜单项重复提交' }); continue; }
    seenOld.add(oldName);
    if (newName === oldName) { applied.push({ oldName, newName, action: 'noop' }); continue; }
    if (!currentSet.has(oldName)) {
      // 冪等：已改名（新名存在）或已刪除（目標不存在）視為已套用
      if (!newName || currentSet.has(newName)) { applied.push({ oldName, newName, action: 'already-applied' }); continue; }
      failures.push({ oldName, newName, reason: '菜单项不存在' });
      continue;
    }
    pending.push({ oldName, newName });
  }

  // 檢查最終清單重複：與未改動項或另一改名目標撞名者逐項失敗並剔除後重算
  let active = pending;
  for (let round = 0; round <= pending.length; round++) {
    const changeByOld = new Map(active.map((c) => [c.oldName, c.newName]));
    const finalList = [];
    for (const value of current) {
      if (changeByOld.has(value)) {
        const next = changeByOld.get(value);
        if (next) finalList.push(next);
      } else finalList.push(value);
    }
    const counts = new Map();
    finalList.forEach((v) => counts.set(v, (counts.get(v) || 0) + 1));
    const dupes = new Set([...counts.entries()].filter(([, n]) => n > 1).map(([v]) => v));
    if (!dupes.size) break;
    const kept = [];
    for (const c of active) {
      if (c.newName && dupes.has(c.newName)) failures.push({ ...c, reason: '菜单项已存在' });
      else kept.push(c);
    }
    if (kept.length === active.length) break;
    active = kept;
  }

  if (active.length) {
    const changeByOld = new Map(active.map((c) => [c.oldName, c.newName]));
    const finalList = [];
    for (const value of current) {
      if (changeByOld.has(value)) {
        const next = changeByOld.get(value);
        if (next) finalList.push(next);
      } else finalList.push(value);
    }
    if (!useD1) {
      const all = await getFallbackMenus(env);
      all[group] = finalList;
      await putKVJson(env, LEGACY_KEY, all);
      if (group === 'users') {
        const set = await getKvStrikethroughUsers(env);
        let dirty = false;
        for (const c of active) {
          if (set.delete(c.oldName)) { dirty = true; if (c.newName) set.add(c.newName); }
        }
        if (dirty) await setKvStrikethroughUsers(env, set);
      }
      if (group === 'categories') await syncLegacyCategories(env, all.categories);
      active.forEach((c) => applied.push({ ...c, action: c.newName ? 'rename' : 'delete' }));
      return { menus: all, applied, failures };
    }
    const db = env.SUBSCRIPTIONS_DB;
    const now = new Date().toISOString();
    const stamp = Date.now().toString(36);
    const statements = [];
    active.filter((c) => !c.newName).forEach((c) => {
      statements.push(db.prepare('DELETE FROM menu_options WHERE group_key = ? AND value = ?').bind(group, c.oldName));
    });
    const renames = active.filter((c) => c.newName);
    renames.forEach((c, i) => {
      statements.push(db.prepare('UPDATE menu_options SET value = ?, updated_at = ? WHERE group_key = ? AND value = ?')
        .bind(`\u0000batch-${stamp}-${i}`, now, group, c.oldName));
    });
    renames.forEach((c, i) => {
      statements.push(db.prepare('UPDATE menu_options SET value = ?, updated_at = ? WHERE group_key = ? AND value = ?')
        .bind(c.newName, now, group, `\u0000batch-${stamp}-${i}`));
    });
    statements.push(db.prepare('UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?').bind(now, group));
    await db.batch(statements);
    active.forEach((c) => applied.push({ ...c, action: c.newName ? 'rename' : 'delete' }));
  }

  const menus = useD1 ? await getD1Menus(env) : await getFallbackMenus(env);
  if (useD1 && group === 'categories' && active.length) await syncLegacyCategories(env, menus.categories);
  return { menus, applied, failures };
}

/**
 * Batch J 需求 5：基礎資料庫導入/導出。
 * 顯示順序與基礎資料庫五欄一致：使用人|訂閱名稱|會員級別|訂閱類型|分類標籤。
 */
export const MENU_GROUP_DISPLAY_ORDER = Object.freeze([
  'users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories'
]);
export const MENU_GROUP_LABELS = Object.freeze({
  users: '使用人',
  subscriptionNames: '訂閱名稱',
  memberLevels: '會員級別',
  subscriptionTypes: '訂閱類型',
  categories: '分類標籤'
});

/**
 * 正規化導入內容：只接受已知組別；presentGroups 為導入檔實際包含的組別
 * （覆蓋語意只作用於這些組，導入檔沒有的組別絕不動）。
 * @param {any} input { group: [value, ...] }
 */
export function normalizeMenuImport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw menuError('导入内容必须是 { 组别: [选项, ...] } 对象', 400);
  }
  const menus = {};
  const presentGroups = [];
  let duplicateInFile = 0;
  for (const group of MENU_GROUP_DISPLAY_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(input, group)) continue;
    if (!Array.isArray(input[group])) throw menuError(`「${MENU_GROUP_LABELS[group]}」必须是数组`, 400);
    presentGroups.push(group);
    const rawCount = input[group].map((value) => cleanOption(value)).filter(Boolean).length;
    menus[group] = normalizeList(input[group]);
    duplicateInFile += rawCount - menus[group].length;
  }
  if (!presentGroups.length) throw menuError('导入内容没有可识别的组别（使用人/訂閱名稱/會員級別/訂閱類型/分類標籤）', 400);
  return { menus, presentGroups, duplicateInFile };
}

/**
 * 對比導入與現有：不存在→新增、完全相同→跳過；
 * overwrite 時，導入組別內既有但導入檔未包含者→刪除（整組取代語意）。
 * @param {Record<string,string[]>} current
 * @param {{menus: Record<string,string[]>, presentGroups: string[], duplicateInFile: number}} incoming
 * @param {boolean} overwrite
 */
export function diffMenuImport(current, incoming, overwrite = false) {
  const groups = {};
  const totals = { add: 0, skip: 0, remove: 0, duplicateInFile: incoming.duplicateInFile || 0 };
  for (const group of incoming.presentGroups) {
    const existing = Array.isArray(current[group]) ? current[group] : [];
    const existingSet = new Set(existing);
    const incomingSet = new Set(incoming.menus[group]);
    const add = incoming.menus[group].filter((value) => !existingSet.has(value));
    const skip = incoming.menus[group].filter((value) => existingSet.has(value));
    const remove = overwrite ? existing.filter((value) => !incomingSet.has(value)) : [];
    const resultCount = overwrite ? incoming.menus[group].length : existing.length + add.length;
    if (resultCount > MAX_OPTIONS_PER_GROUP) {
      throw menuError(`「${MENU_GROUP_LABELS[group]}」导入后将超过上限 ${MAX_OPTIONS_PER_GROUP} 项，已取消`, 400);
    }
    groups[group] = { label: MENU_GROUP_LABELS[group], add, skip, remove, existingCount: existing.length, incomingCount: incoming.menus[group].length };
    totals.add += add.length;
    totals.skip += skip.length;
    totals.remove += remove.length;
  }
  return { overwrite: !!overwrite, groups, totals };
}

/** 對比預覽（不寫入）。 @param {any} env @param {any} input @param {boolean} overwrite */
export async function previewMenuImport(env, input, overwrite = false, strikethroughUsers) {
  const incoming = normalizeMenuImport(input);
  const current = await getMenuOptions(env);
  const diff = diffMenuImport(current, incoming, overwrite);
  if (Array.isArray(strikethroughUsers)) {
    diff.strikethroughUsers = normalizeList(strikethroughUsers);
  }
  return diff;
}

/**
 * 套用導入：重新對比現有數據後才寫入（防預覽後被篡改/數據已變）。
 * 不覆蓋＝只新增不存在、相同跳過、絕不刪除；新項按導入順序追加在該組末尾。
 * 覆蓋＝導入檔包含的組別整組取代為導入內容與順序（同名更新排序，
 * 導入檔未包含的既有選項會被刪除）；導入檔沒有的組別不受影響。
 * @param {any} env @param {any} input @param {{overwrite?: boolean, strikethroughUsers?: string[]}} options
 */
export async function importMenuOptions(env, input, options = {}) {
  const overwrite = options.overwrite === true;
  const markedOption = Array.isArray(options.strikethroughUsers)
    ? new Set(normalizeList(options.strikethroughUsers)) : null;
  const incoming = normalizeMenuImport(input);
  const current = await getMenuOptions(env);
  const diff = diffMenuImport(current, incoming, overwrite);

  const next = {};
  for (const group of GROUPS) next[group] = [...(current[group] || [])];
  for (const group of incoming.presentGroups) {
    next[group] = overwrite
      ? [...incoming.menus[group]]
      : [...current[group], ...diff.groups[group].add];
  }

  if (!hasD1Binding(env)) {
    await putKVJson(env, LEGACY_KEY, next);
    if (markedOption) {
      const currentMarked = await getKvStrikethroughUsers(env);
      // 覆蓋導入：標記以導入檔為準；不覆蓋：與現有標記取聯集
      const merged = overwrite ? markedOption : new Set([...currentMarked, ...markedOption]);
      await setKvStrikethroughUsers(env, next.users.filter((name) => merged.has(name)));
    }
    if (incoming.presentGroups.includes('categories')) await syncLegacyCategories(env, next.categories);
    return { diff, menus: next };
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;
  const now = new Date().toISOString();
  const statements = [];
  let existingRows;
  try {
    existingRows = await db.prepare(
      'SELECT group_key, value, created_at, updated_at, strikethrough FROM menu_options'
    ).all();
  } catch {
    try {
      existingRows = await db.prepare(
        'SELECT group_key, value, created_at, updated_at FROM menu_options'
      ).all();
    } catch { existingRows = { results: [] }; }
  }
  const existingByKey = new Map((existingRows.results || []).map((row) => [
    `${row.group_key}\u0000${row.value}`, row
  ]));
  for (const group of incoming.presentGroups) {
    if (overwrite) {
      statements.push(db.prepare('DELETE FROM menu_options WHERE group_key = ?').bind(group));
      next[group].forEach((value, index) => {
        // v03.06.09 需求7：存活同名項保留原時間；刪除線以導入檔為準（有帶時）
        const prev = existingByKey.get(`${group}\u0000${value}`);
        const marked = group === 'users' && (markedOption
          ? markedOption.has(value)
          : Number(prev && prev.strikethrough || 0) === 1);
        statements.push(db.prepare(`INSERT INTO menu_options (group_key, value, sort_order, created_at, updated_at, strikethrough)
                                    VALUES (?, ?, ?, ?, ?, ?)`)
          .bind(group, value, index, prev ? prev.created_at : now, prev ? prev.updated_at : now, marked ? 1 : 0));
      });
    } else {
      const maxRow = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM menu_options WHERE group_key = ?').bind(group).first();
      const base = Number(maxRow?.max_sort ?? -1) + 1;
      diff.groups[group].add.forEach((value, index) => {
        statements.push(db.prepare(`INSERT OR IGNORE INTO menu_options (group_key, value, sort_order, created_at, updated_at)
                                    VALUES (?, ?, ?, ?, ?)`)
          .bind(group, value, base + index, now, now));
      });
    }
    statements.push(db.prepare(`INSERT INTO menu_option_groups (group_key, initialized_at, updated_at)
                                VALUES (?, ?, ?)
                                ON CONFLICT(group_key) DO UPDATE SET updated_at = excluded.updated_at`)
      .bind(group, now, now));
  }
  if (statements.length) await db.batch(statements);
  if (markedOption && !overwrite) {
    // 不覆蓋導入帶刪除線名單：與現有標記取聯集（只標存在的用用者）
    const names = [...markedOption];
    if (names.length) {
      await db.batch(names.map((name) => db.prepare(
        'UPDATE menu_options SET strikethrough = 1 WHERE group_key = ? AND value = ?'
      ).bind('users', name)));
    }
  }
  const menus = await getD1Menus(env);
  if (incoming.presentGroups.includes('categories')) await syncLegacyCategories(env, menus.categories);
  return { diff, menus };
}
