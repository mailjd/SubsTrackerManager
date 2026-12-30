// @ts-check
/**
 * 提醒规则 / 通知日志 / 调度日志 路由
 *
 * 接口表（路径前缀 /api）：
 *   GET    /subscriptions/:id/reminders           列出某订阅的提醒规则
 *   POST   /subscriptions/:id/reminders           新增一条规则
 *   PUT    /subscriptions/:id/reminders/:ruleId   更新一条规则
 *   DELETE /subscriptions/:id/reminders/:ruleId   删除一条规则
 *
 *   GET    /notification-logs?subId=&channel=&status=&since=&limit=
 *                                                 查询通知日志
 *   GET    /scheduler-logs?limit=N                查询调度执行日志
 *
 * 鉴权：与既有客户端约定一致——需要登录（cookie token），由 router.js 在 routes 之前
 * 统一校验。本文件被 router.js 调用，不再单独校验。
 *
 */

import * as remindersRepo from '../../data/reminders.repo.js';
import * as notifyLogsRepo from '../../data/notification-logs.repo.js';
import * as schedLogsRepo from '../../data/scheduler-logs.repo.js';
import * as subscriptionsRepo from '../../data/subscriptions.repo.js';
import { getCategories, addCategory } from '../../data/categories.js';
import { getMenuOptions, getMenuOptionItems, addMenuOption, addMenuOptionsBatch, removeMenuOption, renameMenuOption, reorderMenuOptions, resetMenuOptions, isValidMenuGroup, previewMenuImport, importMenuOptions, batchEditMenuOptions, setMenuOptionStrikethrough, getStrikethroughUsers } from '../../data/menu-options.js';
import { getConfig } from '../../data/config.js';
import { getNextFireTime } from '../../services/notify/reminder-engine.js';

import { VERSION, TABLE_EDIT_PROTOCOL } from '../../version.js';
export { VERSION };



const TABLE_TEMPLATE_KEYS = {
  subscription: 'ui:subscription_table_templates:v1',
  database: 'ui:database_table_templates:v1'
};

function normalizeTableTemplates(input) {
  if (!Array.isArray(input)) return [];
  const seenNames = new Set();
  const out = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim();
    if (!name) continue;
    const nameKey = name.toLowerCase();
    if (seenNames.has(nameKey)) continue;
    seenNames.add(nameKey);
    out.push({
      id: String(raw.id || ('tpl_' + Date.now().toString(36) + '_' + out.length)),
      name,
      layout: raw.layout && typeof raw.layout === 'object' ? raw.layout : {},
      updatedAt: raw.updatedAt ? String(raw.updatedAt) : new Date().toISOString()
    });
    if (out.length >= 5) break;
  }
  return out;
}

async function readTableTemplates(env, scope) {
  const key = TABLE_TEMPLATE_KEYS[scope];
  if (!key || !env?.SUBSCRIPTIONS_KV) return [];
  try {
    const raw = await env.SUBSCRIPTIONS_KV.get(key);
    return raw ? normalizeTableTemplates(JSON.parse(raw)) : [];
  } catch (error) {
    console.error('[ui-preferences] 读取显示模板失败:', scope, error);
    return [];
  }
}

async function writeTableTemplates(env, scope, templates) {
  const key = TABLE_TEMPLATE_KEYS[scope];
  if (!key || !env?.SUBSCRIPTIONS_KV) throw new Error('模板存储不可用');
  const normalized = normalizeTableTemplates(templates);
  await env.SUBSCRIPTIONS_KV.put(key, JSON.stringify(normalized));
  return normalized;
}

/** 标准 JSON 响应 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

/**
 * 规则变更后同步订阅上的 legacy 提醒字段，保证列表展示一致。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {import('../../data/reminders.repo.js').ReminderRule[]} [rules]
 */
async function syncLegacyAfterRulesChange(env, subId, rules) {
  try {
    const { syncLegacyReminderFields } = await import('../../data/subscriptions.js');
    const list = rules || (await remindersRepo.listForSubscription(env, subId));
    await syncLegacyReminderFields(env, subId, list);
  } catch (err) {
    console.error('[reminders] 同步 legacy 字段失败:', err);
  }
}

/**
 * 处理提醒规则 / 通知日志 / 调度日志相关的 新 API。
 * 返回 null 表示路径不匹配，由调用方继续转给下一组路由。
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} path 已剥离 /api 前缀的路径
 */
export async function handleExtraRoutes(request, env, path) {
  const method = request.method;



  // /ui-preferences/table-templates/:scope
  // 显示模板持久化到绑定的 KV，而不是只放在浏览器 localStorage。
  // 这样正常发布/升级工具后，只要仍使用同一个 KV namespace，模板不会丢失。
  const templateMatch = path.match(/^\/ui-preferences\/table-templates\/(subscription|database)\/?$/);
  if (templateMatch) {
    const scope = templateMatch[1];
    if (method === 'GET') {
      const templates = await readTableTemplates(env, scope);
      return new Response(JSON.stringify({ success: true, scope, templates }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }
    if (method === 'PUT') {
      let body;
      try { body = await request.json(); }
      catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
      if (!body || !Array.isArray(body.templates)) return json({ success: false, message: 'templates 必须为数组' }, 400);
      try {
        const templates = await writeTableTemplates(env, scope, body.templates);
        return new Response(JSON.stringify({ success: true, scope, templates }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
        });
      } catch (error) {
        return json({ success: false, message: error && error.message ? error.message : '显示模板保存失败' }, 500);
      }
    }
    return json({ success: false, message: '不支持的请求方法' }, 405);
  }

  // /subscriptions/:id/reminders[/:ruleId]
  const remMatch = path.match(/^\/subscriptions\/([^/]+)\/reminders(?:\/([^/]+))?\/?$/);
  if (remMatch) {
    const [, subId, ruleId] = remMatch;
    return handleReminderRoute(request, env, method, subId, ruleId);
  }

  // /subscriptions/:id/next-reminder
  const nrMatch = path.match(/^\/subscriptions\/([^/]+)\/next-reminder\/?$/);
  if (nrMatch && method === 'GET') {
    const [, subId] = nrMatch;
    const { getSubscription } = await import('../../data/subscriptions.js');
    const sub = await getSubscription(subId, env);
    if (!sub) return json({ success: false, message: '订阅不存在' }, 404);
    const rules = await remindersRepo.listForSubscription(env, subId);
    const nowIso = new Date().toISOString();
    const times = rules
      .map((r) => ({ ruleId: r.id, type: r.type, value: r.value, unit: r.unit, nextFireTime: getNextFireTime(r, sub.expiryDate, nowIso) }))
      .filter((t) => t.nextFireTime !== null)
      .sort((a, b) => new Date(a.nextFireTime).getTime() - new Date(b.nextFireTime).getTime());
    return json({ success: true, nextReminder: times[0] || null, allUpcoming: times });
  }

  // /notification-logs
  if (path === '/notification-logs' && method === 'GET') {
    return handleNotifyLogsList(request, env);
  }

  // v03.06.07 需求6：通知歷史刪除（單獨/批量，keys 陣列）與重置（清空全部）。
  // 權限與通知歷史讀取一致：router 統一登入（Admin）門禁之後才到此。
  if (path === '/notification-logs' && method === 'DELETE') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    if (!body || !Array.isArray(body.keys) || !body.keys.length) {
      return json({ success: false, message: 'keys 必须为非空数组' }, 400);
    }
    // v03.06.09 需求2：拆分行刪除需名稱映射回寫其餘塊的歸屬
    let nameById = {};
    try {
      for (const sub of await subscriptionsRepo.listAll(env) || []) {
        if (sub && sub.id) nameById[String(sub.id)] = String(sub.name || sub.id);
      }
    } catch { nameById = {}; }
    const result = await notifyLogsRepo.deleteByKeys(env, body.keys, nameById);
    return json({ success: true, ...result });
  }

  if (path === '/notification-logs/reset' && method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch { /* 空请求体視為未確認 */ }
    if (!body || body.confirm !== true) {
      return json({ success: false, message: '重置通知历史需要再次确认：将清空全部通知历史记录（不影响调度日志）' }, 400);
    }
    const result = await notifyLogsRepo.resetAll(env);
    return json({ success: true, ...result });
  }

  // /scheduler-logs
  if (path === '/scheduler-logs' && method === 'GET') {
    return handleSchedLogsList(request, env);
  }

  // /version
  if (path === '/version' && method === 'GET') {
    return json({ success: true, version: VERSION, tableEditProtocol: TABLE_EDIT_PROTOCOL });
  }

  // /menu-options：订阅名称 / 订阅类型 / 分类标签 / 会员级别 / 使用人的 D1 可配置菜单。
  // menus 保持舊形狀相容既有下拉；items 為基礎資料庫用的攤平明細（含排序與最後修改時間）。
  if (path === '/menu-options') {
    if (method === 'GET') {
      return json({ success: true, menus: await getMenuOptions(env), items: await getMenuOptionItems(env), strikethroughUsers: await getStrikethroughUsers(env) });
    }
    if (method === 'POST' || method === 'DELETE') {
      let body;
      try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
      const group = String((body && body.group) || '').trim();
      const name = String((body && body.name) || '').trim();
      if (!isValidMenuGroup(group)) return json({ success: false, message: '无效的菜单分组' }, 400);
      // v03.06.12 需求1：批量新增 names 陣列（前端逗號切分），去重/已存在跳過並回報數量
      if (method === 'POST' && body && Array.isArray(body.names)) {
        try {
          const { menus, added, skipped } = await addMenuOptionsBatch(env, group, body.names);
          return json({ success: true, menus, items: await getMenuOptionItems(env), added, skipped });
        } catch (error) {
          return json({ success: false, message: error && error.message ? error.message : '菜单更新失败' }, (error && error.status) || 400);
        }
      }
      if (!name) return json({ success: false, message: '菜单项不能为空' }, 400);
      try {
        const menus = method === 'POST'
          ? await addMenuOption(env, group, name)
          : await removeMenuOption(env, group, name);
        return json({ success: true, menus, items: await getMenuOptionItems(env) });
      } catch (error) {
        return json({ success: false, message: error && error.message ? error.message : '菜单更新失败' }, (error && error.status) || 400);
      }
    }
  }

  // v03.06.09 需求6：使用人刪除線標記/撤銷（只標記不刪除選項，
  // 新增訂閱下拉不加載被標記人員；訂閱數據不級聯）。
  if (path === '/menu-options/strikethrough' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const name = String((body && body.name) || '').trim();
    if (!name) return json({ success: false, message: '使用人不能为空' }, 400);
    if (typeof (body && body.marked) !== 'boolean') return json({ success: false, message: 'marked 必须为布尔值' }, 400);
    try {
      await setMenuOptionStrikethrough(env, name, body.marked);
      return json({ success: true, menus: await getMenuOptions(env), items: await getMenuOptionItems(env), strikethroughUsers: await getStrikethroughUsers(env) });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '標記失敗' }, (error && error.status) || 400);
    }
  }

  // /menu-options/rename：基礎資料庫改名，保留排序，不連動訂閱記錄
  if (path === '/menu-options/rename' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const group = String((body && body.group) || '').trim();
    const oldName = String((body && body.oldName) || '').trim();
    const newName = String((body && body.newName) || '').trim();
    if (!isValidMenuGroup(group)) return json({ success: false, message: '无效的菜单分组' }, 400);
    if (!oldName) return json({ success: false, message: '原菜单项不能为空' }, 400);
    if (!newName) return json({ success: false, message: '菜单项不能为空' }, 400);
    try {
      const menus = await renameMenuOption(env, group, oldName, newName);
      return json({ success: true, menus, items: await getMenuOptionItems(env) });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '菜单改名失败' }, (error && error.status) || 400);
    }
  }

  // v03.06.07 需求5：基礎資料庫批量編輯（雙擊單格/批量模式統一保存）。
  // changes: [{oldName,newName}]，newName 空 = 刪除；冪等，逐項回報失敗。
  // 權限與基礎資料庫既有寫操作一致（登入 Admin，router 統一驗證）。
  if (path === '/menu-options/batch-edit' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const group = String((body && body.group) || '').trim();
    if (!isValidMenuGroup(group)) return json({ success: false, message: '无效的菜单分组' }, 400);
    if (!body || !Array.isArray(body.changes)) return json({ success: false, message: 'changes 必须为数组' }, 400);
    try {
      const { menus, applied, failures } = await batchEditMenuOptions(env, group, body.changes);
      return json({ success: true, menus, items: await getMenuOptionItems(env), applied, failures });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '批量编辑失败' }, (error && error.status) || 400);
    }
  }

  // /menu-options/reorder：values 必須恰為該組現有值的排列
  if (path === '/menu-options/reorder' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const group = String((body && body.group) || '').trim();
    if (!isValidMenuGroup(group)) return json({ success: false, message: '无效的菜单分组' }, 400);
    if (!body || !Array.isArray(body.values)) return json({ success: false, message: 'values 必须为数组' }, 400);
    try {
      const menus = await reorderMenuOptions(env, group, body.values);
      return json({ success: true, menus, items: await getMenuOptionItems(env) });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '菜单排序失败' }, (error && error.status) || 400);
    }
  }

  // Batch J 需求 5：基礎資料庫導入——先對比預覽（不寫入），套用時後端重新對比。
  // 權限與基礎資料庫既有寫操作一致（登入 Admin 可，router 統一驗證）。
  if (path === '/menu-options/import-preview' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    try {
      const diff = await previewMenuImport(env, body && body.menus, body?.overwrite === true, body && body.strikethroughUsers);
      return json({ success: true, diff });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '导入对比失败' }, (error && error.status) || 400);
    }
  }

  if (path === '/menu-options/import' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
    const overwrite = body?.overwrite === true;
    if (overwrite && body?.confirmOverwrite !== true) {
      return json({ success: false, message: '覆盖导入需要再次确认：导入文件包含的组别将整组取代，未包含的既有选项会被删除' }, 400);
    }
    try {
      const { diff, menus } = await importMenuOptions(env, body && body.menus, { overwrite, strikethroughUsers: body && body.strikethroughUsers });
      return json({ success: true, diff, menus, items: await getMenuOptionItems(env) });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '导入失败' }, (error && error.status) || 400);
    }
  }

  if (path === '/menu-options/reset' && method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch { /* 允许空请求体 */ }
    const group = body && body.group ? String(body.group).trim() : null;
    if (group && !isValidMenuGroup(group)) return json({ success: false, message: '无效的菜单分组' }, 400);
    try {
      const menus = await resetMenuOptions(env, group);
      return json({ success: true, menus, items: await getMenuOptionItems(env) });
    } catch (error) {
      return json({ success: false, message: error && error.message ? error.message : '恢复默认菜单失败' }, (error && error.status) || 400);
    }
  }

  // /categories 为旧版兼容接口；新下拉菜单不再自动合并这里的数据。
  if (path === '/categories') {
    if (method === 'GET') {
      return json({ success: true, categories: await getCategories(env) });
    }
    if (method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
      const name = body && body.name;
      if (!name || !name.trim()) return json({ success: false, message: '分类名不能为空' }, 400);
      await addCategory(env, name);
      return json({ success: true });
    }
  }

  return null;
}

/**
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} method
 * @param {string} subId
 * @param {string} [ruleId]
 */
async function handleReminderRoute(request, env, method, subId, ruleId) {
  // GET /subscriptions/:id/reminders
  if (method === 'GET' && !ruleId) {
    const list = await remindersRepo.listForSubscription(env, subId);
    return json({ success: true, rules: list });
  }

  // POST /subscriptions/:id/reminders
  if (method === 'POST' && !ruleId) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: '请求体不是合法 JSON' }, 400);
    }
    if (body && body.preset === true) {
      // 一次性应用智能预设（覆盖现有规则）
      const presets = remindersRepo.defaultPresetRules();
      await remindersRepo.replaceForSubscription(env, subId, presets);
      await syncLegacyAfterRulesChange(env, subId);
      return json({ success: true, rules: presets });
    }
    const rule = await remindersRepo.addRule(env, subId, body || {});
    await syncLegacyAfterRulesChange(env, subId);
    return json({ success: true, rule });
  }

  // PUT /subscriptions/:id/reminders（不带 ruleId）→ 整体替换规则列表
  if (method === 'PUT' && !ruleId) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: '请求体不是合法 JSON' }, 400);
    }
    const rules = Array.isArray(body && body.rules) ? body.rules : [];
    await remindersRepo.replaceForSubscription(env, subId, rules);
    const saved = await remindersRepo.listForSubscription(env, subId);
    await syncLegacyAfterRulesChange(env, subId, saved);
    return json({ success: true, rules: saved });
  }

  // PUT /subscriptions/:id/reminders/:ruleId
  if (method === 'PUT' && ruleId) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: '请求体不是合法 JSON' }, 400);
    }
    const updated = await remindersRepo.updateRule(env, subId, ruleId, body || {});
    if (!updated) return json({ success: false, message: '规则不存在' }, 404);
    await syncLegacyAfterRulesChange(env, subId);
    return json({ success: true, rule: updated });
  }

  // DELETE /subscriptions/:id/reminders/:ruleId
  if (method === 'DELETE' && ruleId) {
    const ok = await remindersRepo.deleteRule(env, subId, ruleId);
    if (!ok) return json({ success: false, message: '规则不存在' }, 404);
    await syncLegacyAfterRulesChange(env, subId);
    return json({ success: true });
  }

  return json({ success: false, message: 'Method Not Allowed' }, 405);
}

/**
 * GET /api/notification-logs?subId=&channel=&status=&since=&limit=
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
async function handleNotifyLogsList(request, env) {
  const url = new URL(request.url);
  const filter = {
    subId: url.searchParams.get('subId') || undefined,
    channel: url.searchParams.get('channel') || undefined,
    status:
      /** @type {'success'|'failed'|undefined} */
      (url.searchParams.get('status') || undefined),
    since: url.searchParams.get('since') || undefined,
    until: url.searchParams.get('until') || undefined,
    limit: Number(url.searchParams.get('limit') || 100)
  };
  // v03.06.08 需求8/9：下拉以訂閱名稱去重，subName 命中該名全部訂閱；
  // 統計按工具（訂閱名稱）/渠道分類，不受列表 limit 截斷。
  const subName = String(url.searchParams.get('subName') || '').trim();
  let nameById = {};
  try {
    const subscriptions = await subscriptionsRepo.listAll(env);
    for (const sub of subscriptions || []) {
      if (sub && sub.id) nameById[String(sub.id)] = String(sub.name || sub.id);
    }
    if (subName) {
      filter.subIds = (subscriptions || [])
        .filter((sub) => String(sub?.name || '').trim() === subName)
        .map((sub) => String(sub.id));
      if (!filter.subIds.length) filter.subIds = ['__no_such_subscription__'];
    }
  } catch (error) {
    console.warn('[notify-logs] 讀取訂閱名稱映射跳過:', error?.message || error);
    nameById = {};
  }
  // v03.06.09 需求1：列表+統計單次掃描；需求4：渠道篩選只列系統設置
  // 已啟用渠道（歷史舊記錄未啟用渠道仍在「全部」下可查，統計照常顯示）。
  const [{ logs, stats }, config] = await Promise.all([
    notifyLogsRepo.queryWithStats(env, filter, nameById),
    getConfig(env).catch(() => null)
  ]);
  const enabledChannels = Array.isArray(config && config.ENABLED_NOTIFIERS)
    ? config.ENABLED_NOTIFIERS.map((name) => String(name))
    : [];
  return json({ success: true, logs, stats, enabledChannels });
}

/**
 * GET /api/scheduler-logs?limit=N
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
async function handleSchedLogsList(request, env) {
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get('limit') || 20);
  const logs = await schedLogsRepo.getRecent(env, limit);
  return json({ success: true, logs });
}
