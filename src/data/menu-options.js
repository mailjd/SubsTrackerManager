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
    return GROUPS.flatMap((group) => menus[group].map((value, index) => ({
      group, value, sortOrder: index, updatedAt: null
    })));
  }

  await ensureD1MenusInitialized(env);
  const rows = await env.SUBSCRIPTIONS_DB.prepare(`
    SELECT group_key, value, sort_order, updated_at
    FROM menu_options
    ORDER BY sort_order ASC, rowid ASC
  `).all();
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
      updatedAt: row.updated_at ? String(row.updated_at) : null
    });
  }
  return GROUPS.flatMap((group) => byGroup.get(group));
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

/** @param {any} env @param {string} group @param {string} value */
export async function removeMenuOption(env, group, value) {
  if (!isValidMenuGroup(group)) throw new Error('无效的菜单分组');
  const item = cleanOption(value);
  if (!item) throw new Error('菜单项不能为空');

  if (!hasD1Binding(env)) {
    const all = await getFallbackMenus(env);
    all[group] = all[group].filter((entry) => entry !== item);
    await putKVJson(env, LEGACY_KEY, all);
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
export async function setMenuOptions(env, value) {
  const normalized = normalizeStored(value || {});
  if (!hasD1Binding(env)) {
    await putKVJson(env, LEGACY_KEY, normalized);
    await syncLegacyCategories(env, normalized.categories);
    return normalized;
  }

  await ensureD1MenusInitialized(env);
  const db = env.SUBSCRIPTIONS_DB;
  const now = new Date().toISOString();
  const statements = [];
  for (const group of GROUPS) {
    statements.push(db.prepare('DELETE FROM menu_options WHERE group_key = ?').bind(group));
    normalized[group].forEach((item, index) => {
      statements.push(db.prepare(`INSERT INTO menu_options (group_key, value, sort_order, created_at, updated_at)
                                  VALUES (?, ?, ?, ?, ?)`)
        .bind(group, item, index, now, now));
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
 * 否則以 400 拒絕且不寫入。批次更新 sort_order 與 updated_at。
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
    'UPDATE menu_options SET sort_order = ?, updated_at = ? WHERE group_key = ? AND value = ?'
  ).bind(index, now, group, value));
  statements.push(db.prepare('UPDATE menu_option_groups SET updated_at = ? WHERE group_key = ?').bind(now, group));
  await db.batch(statements);
  const menus = await getD1Menus(env);
  if (group === 'categories') await syncLegacyCategories(env, menus.categories);
  return menus;
}
