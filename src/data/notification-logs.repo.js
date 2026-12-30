// @ts-check
/**
 * 通知日志仓库
 *
 * 用途：每次发送通知（成功 / 失败）都记录一条；用于"通知历史"页和
 * "为什么没收到通知"自助排查。
 *
 * Key 规则：
 *   notify_log:{ymdh}:{subId}:{ruleId}:{channel}
 *     ymdh    = "YYYYMMDDHH"（UTC，方便按时间区间 list）
 *     subId   = 订阅 ID
 *     ruleId  = 触发的规则 ID（手动触发可填 'manual'，第三方 API 可填 'thirdparty'）
 *     channel = 通知渠道（telegram, bark, ...）
 *
 *   一条 KV 同时还存储进 metadata 里 ymdhmsRand，避免同小时内重复 key 覆盖。
 *
 * 默认 TTL：30 天，过期自动清理。失败日志可单独配置更长 TTL（这里统一 30 天即可，
 * 后续如需可改 writeLog 接受 ttl 参数）。
 *
 */

const PREFIX = 'notify_log:';
const DEFAULT_TTL_SEC = 30 * 24 * 3600;

/**
 * @typedef {Object} NotifyLogEntry
 * @property {string} key 完整 KV key
 * @property {string} timestamp ISO 时间
 * @property {string} subId
 * @property {string|null} ruleId 触发规则；手动 / 第三方为占位字符串
 * @property {string} channel
 * @property {'success'|'failed'} status
 * @property {string} [title]
 * @property {string} [content]
 * @property {string} [error] 失败原因
 * @property {any} [raw] 三方原始返回，便于排查
 */

/**
 * 把 Date 转成 'YYYYMMDDHH' UTC 字符串。
 *
 * @param {Date | string | number} date
 * @returns {string}
 */
export function ymdhUtc(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    return ymdhUtc(new Date());
  }
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return `${yyyy}${mm}${dd}${hh}`;
}

/**
 * 写入一条通知日志。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{
 *   subId: string,
 *   ruleId?: string|null,
 *   channel: string,
 *   status: 'success'|'failed',
 *   title?: string,
 *   content?: string,
 *   error?: string,
 *   raw?: any,
 *   timestamp?: string|Date|number,
 *   ttlSec?: number
 * }} entry
 * @returns {Promise<NotifyLogEntry>}
 */
export async function writeLog(env, entry) {
  const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
  // 增加随机后缀避免同小时同 sub/rule/channel 多次发送相互覆盖
  const rand = Math.floor(ts.getTime() % 100000)
    .toString(36)
    .padStart(4, '0');
  const ruleId = entry.ruleId || 'none';
  const key = `${PREFIX}${ymdhUtc(ts)}:${entry.subId}:${ruleId}:${entry.channel}:${rand}`;

  const stored = {
    timestamp: ts.toISOString(),
    subId: entry.subId,
    ruleId,
    channel: entry.channel,
    status: entry.status,
    title: entry.title,
    content: entry.content,
    error: entry.error,
    raw: entry.raw
  };

  await env.SUBSCRIPTIONS_KV.put(key, JSON.stringify(stored), {
    expirationTtl: Math.max(60, entry.ttlSec || DEFAULT_TTL_SEC)
  });

  return { key, ...stored };
}

/**
 * v03.06.09 需求2：聚合通知正文拆分。聚合正文由多個「⚠ 名稱」塊以空行
 * 分隔（formatNotificationContent 格式）；單塊或非此格式回 null（不拆）。
 * @param {any} content
 * @returns {Array<{name: string, block: string}>|null}
 */
export function splitNotifyContentBlocks(content) {
  const text = String(content || '').trim();
  if (!text) return null;
  const blocks = text.split(/\n[ \t]*\n/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length < 2) return null;
  const parsed = [];
  for (const block of blocks) {
    const firstLine = block.split('\n')[0].trim();
    const match = firstLine.match(/^⚠\s*(.+)$/);
    if (!match) return null;
    parsed.push({ name: match[1].trim(), block });
  }
  return parsed;
}

/**
 * v03.06.09 需求2：把一條原始記錄展開為顯示行。舊聚合記錄（正文多塊）
 * 拆成每工具一條：key = 原 key + '#split:<序號>'（虛擬 key，刪除時
 * 只移除該塊並回寫其餘塊，見 deleteByKeys）；subName 為該塊工具名，
 * subId 以名稱映射回訂閱 id（同名多訂閱取其一，篩選另以 subName 命中；
 * 訂閱已刪除時 subId 保留原歸屬、顯示以 subName 為準）。
 * 新派發已逐工具寫入（單塊），不拆。nameById: id→名稱。
 */
export function expandNotifyLog(log, nameById = {}) {
  const blocks = splitNotifyContentBlocks(log && log.content);
  if (!blocks) {
    return [{ ...log, subName: nameById[log.subId] || undefined }];
  }
  const idByName = {};
  for (const [id, name] of Object.entries(nameById || {})) {
    if (name && !(name in idByName)) idByName[name] = id;
  }
  return blocks.map((part, index) => ({
    ...log,
    key: `${log.key}#split:${index}`,
    baseKey: log.key,
    splitIndex: index,
    splitCount: blocks.length,
    subId: idByName[part.name] || log.subId,
    subName: part.name,
    title: `⚠ ${part.name}`,
    content: part.block
  }));
}

/** 解析 notify_log key 各段（subId 可含 ':'，故由尾段倒拆）。 */
export function parseNotifyLogKey(key) {
  const text = String(key || '');
  if (!text.startsWith(PREFIX)) return null;
  const parts = text.slice(PREFIX.length).split(':');
  if (parts.length < 5) return null;
  const rand = parts.pop();
  const channel = parts.pop();
  const ruleId = parts.pop();
  const ymdh = parts.shift();
  return { ymdh, subId: parts.join(':'), ruleId, channel, rand };
}

const GET_CONCURRENCY = 50;

/**
 * v03.06.09 需求1：單次掃描（列表+統計共用，舊版 query 與 queryStats
 * 各掃一次、且逐條 await get，600 條即 1200 次串行往返）。
 * 優化：①key 前綴剪枝——ymdh 超出 since/until 小時、channel 段不符的
 * key 不 get（subId 段不剪枝：舊聚合記錄歸屬第一工具，其他工具只在
 * 正文，剪了會漏拆分行）；②並行 get（併發 50）；③展開拆分行後才
 * 篩選/統計，byTool/byChannel 跟隨篩選且與列表同源，正確性不變。
 * 回傳篩選後全部顯示行（時間倒序），limit 由呼叫端截斷。
 */
async function scanNotifyLogs(env, filter = {}, nameById = {}) {
  const sinceTs = filter.since ? new Date(filter.since).getTime() : 0;
  const untilTs = filter.until ? new Date(filter.until).getTime() : Number.POSITIVE_INFINITY;
  const sinceYmdh = filter.since ? ymdhUtc(new Date(sinceTs)) : '';
  const untilYmdh = filter.until ? ymdhUtc(new Date(untilTs)) : '';

  const keys = [];
  let cursor;
  do {
    const res = await env.SUBSCRIPTIONS_KV.list({ prefix: PREFIX, cursor, limit: 1000 });
    for (const k of res.keys) {
      const parsed = parseNotifyLogKey(k.name);
      if (parsed) {
        if (sinceYmdh && parsed.ymdh < sinceYmdh) continue;
        if (untilYmdh && parsed.ymdh > untilYmdh) continue;
        if (filter.channel && parsed.channel !== filter.channel) continue;
      }
      keys.push(k.name);
    }
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor && keys.length < 5000);

  const rows = [];
  for (let i = 0; i < keys.length; i += GET_CONCURRENCY) {
    const batch = keys.slice(i, i + GET_CONCURRENCY);
    const raws = await Promise.all(batch.map((key) => env.SUBSCRIPTIONS_KV.get(key)));
    raws.forEach((raw, idx) => {
      if (!raw) return;
      try {
        const obj = JSON.parse(raw);
        for (const row of expandNotifyLog({ key: batch[idx], ...obj }, nameById)) {
          if (filter.subId && row.subId !== filter.subId && !(filter.subName && row.subName === filter.subName)) continue;
          if (Array.isArray(filter.subIds) && filter.subIds.length
            && !filter.subIds.includes(row.subId)
            && !(filter.subName && row.subName === filter.subName)) continue;
          if (filter.channel && row.channel !== filter.channel) continue;
          if (filter.status && row.status !== filter.status) continue;
          const tsMs = new Date(row.timestamp).getTime();
          if (tsMs < sinceTs || tsMs > untilTs) continue;
          rows.push(row);
        }
      } catch { /* skip */ }
    });
  }
  rows.sort((a, b) =>
    String(b.timestamp || '').localeCompare(String(a.timestamp || ''))
    || String(b.key).localeCompare(String(a.key)));
  return rows;
}

/**
 * 查询通知日志（顯示行，舊聚合已拆分）。
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {any} [filter] { subId, subIds, subName, channel, status, since, until, limit }
 * @param {Record<string,string>} [nameById]
 * @returns {Promise<NotifyLogEntry[]>}
 */
export async function query(env, filter = {}, nameById = {}) {
  const limit = Math.min(500, Math.max(1, filter.limit || 100));
  const rows = await scanNotifyLogs(env, filter, nameById);
  return rows.slice(0, limit);
}

/**
 * v03.06.09 需求1/2：列表+統計單次掃描。stats 對篩選後全集計算
 * （不受 limit 截斷），logs 為前 limit 條。
 */
export async function queryWithStats(env, filter = {}, nameById = {}) {
  const limit = Math.min(500, Math.max(1, filter.limit || 100));
  const rows = await scanNotifyLogs(env, filter, nameById);
  return { logs: rows.slice(0, limit), stats: groupNotifyLogStats(rows, nameById) };
}

/**
 * 取某订阅最近 N 条日志（仪表盘 / 详情页用）。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {number} [limit=20]
 */
export async function recentForSubscription(env, subId, limit = 20) {
  return query(env, { subId, limit });
}

/**
 * v03.06.07 需求6：刪除通知歷史（單獨/批量）。
 * notify_log 為扁平 KV key（無索引/分片），刪除只動 notify_log: 前綴，
 * 不影響 sched_log 與提醒派發。冪等：不存在的 key 刪除視為成功；
 * 非 notify_log: 前綴的 key 一律忽略（防誤刪其他資料），計入 rejected。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string[]} keys
 * @returns {Promise<{requested:number, deleted:number, rejected:string[]}>}
 */
export async function deleteByKeys(env, keys, nameById = {}) {
  const unique = [...new Set((Array.isArray(keys) ? keys : []).map((k) => String(k || '')))];
  const plain = [];
  const splitByBase = new Map(); // baseKey -> Set<splitIndex>
  const rejected = [];
  for (const key of unique) {
    const match = key.match(/^(notify_log:.+)#split:(\d+)$/);
    if (match) {
      if (!splitByBase.has(match[1])) splitByBase.set(match[1], new Set());
      splitByBase.get(match[1]).add(Number(match[2]));
    } else if (key.startsWith(PREFIX) && key.length > PREFIX.length) {
      plain.push(key);
    } else {
      rejected.push(key);
    }
  }
  let deleted = 0;
  for (const key of plain.slice(0, 1000)) {
    await env.SUBSCRIPTIONS_KV.delete(key);
    deleted += 1;
    splitByBase.delete(key); // 整條已刪，同組拆分行一併計入下方不重複處理
  }
  // v03.06.09 需求2：拆分行刪除只移除該工具塊，其餘塊回寫原記錄，
  // 不誤刪成組；塊全刪才刪 key。回寫 TTL 按原 timestamp+30 天剩餘計。
  const idByName = {};
  for (const [id, name] of Object.entries(nameById || {})) {
    if (name && !(name in idByName)) idByName[name] = id;
  }
  for (const [baseKey, indexes] of splitByBase) {
    const raw = await env.SUBSCRIPTIONS_KV.get(baseKey);
    if (!raw) { deleted += indexes.size; continue; }
    let obj;
    try { obj = JSON.parse(raw); } catch { obj = null; }
    const blocks = obj ? splitNotifyContentBlocks(obj.content) : null;
    if (!blocks) {
      await env.SUBSCRIPTIONS_KV.delete(baseKey);
      deleted += indexes.size;
      continue;
    }
    const remaining = blocks.filter((_, i) => !indexes.has(i));
    deleted += blocks.length - remaining.length;
    if (!remaining.length) {
      await env.SUBSCRIPTIONS_KV.delete(baseKey);
      continue;
    }
    const tsMs = new Date(obj.timestamp).getTime();
    const ttlSec = Number.isFinite(tsMs)
      ? Math.max(60, Math.floor((tsMs + DEFAULT_TTL_SEC * 1000 - Date.now()) / 1000))
      : DEFAULT_TTL_SEC;
    await env.SUBSCRIPTIONS_KV.put(baseKey, JSON.stringify({
      ...obj,
      subId: idByName[remaining[0].name] || obj.subId,
      title: remaining.length === 1 ? `⚠ ${remaining[0].name}` : obj.title,
      content: remaining.map((part) => part.block).join('\n\n')
    }), { expirationTtl: ttlSec });
  }
  return { requested: unique.length, deleted, rejected };
}

/**
 * v03.06.07 需求6：重置通知歷史 = 清空全部 notify_log: 記錄。
 * 分頁 list 後逐一刪除；冪等（無記錄時 deleted=0）。不動 sched_log。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @returns {Promise<{deleted:number}>}
 */
export async function resetAll(env) {
  let deleted = 0;
  // KV list 刪除後游標可能失效，改為每輪從頭 list 直到無 key（上限防無限迴圈）。
  for (let round = 0; round < 100; round++) {
    const res = await env.SUBSCRIPTIONS_KV.list({ prefix: PREFIX, limit: 1000 });
    const names = (res.keys || []).map((k) => k.name).filter((n) => n.startsWith(PREFIX));
    if (!names.length) break;
    for (const name of names) {
      await env.SUBSCRIPTIONS_KV.delete(name);
      deleted += 1;
    }
    if (res.list_complete && names.length < 1000) break;
  }
  return { deleted };
}

/**
 * v03.06.08 需求8：通知統計按工具（訂閱名稱）/渠道自動分類。
 * 純函數：logs 為已篩選記錄，nameById 把 subId 映射為訂閱名稱
 * （同名多訂閱合併為同一工具；無名稱時以 subId 顯示）。
 * 每組回 total/success/failed/latestAt/latestSuccessAt，依 total 降序。
 */
export function groupNotifyLogStats(logs, nameById = {}) {
  const byTool = new Map();
  const byChannel = new Map();
  const bump = (map, key, log) => {
    if (!map.has(key)) {
      map.set(key, { name: key, total: 0, success: 0, failed: 0, latestAt: '', latestSuccessAt: '' });
    }
    const group = map.get(key);
    group.total += 1;
    if (log.status === 'success') {
      group.success += 1;
      if (String(log.timestamp || '') > group.latestSuccessAt) group.latestSuccessAt = String(log.timestamp || '');
    } else if (log.status === 'failed') {
      group.failed += 1;
    }
    if (String(log.timestamp || '') > group.latestAt) group.latestAt = String(log.timestamp || '');
  };
  for (const log of Array.isArray(logs) ? logs : []) {
    const toolName = String(log.subName || nameById[log.subId] || log.subId || '未知訂閱');
    bump(byTool, toolName, log);
    bump(byChannel, String(log.channel || '未知渠道'), log);
  }
  const sortGroups = (map) => [...map.values()]
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const list = Array.isArray(logs) ? logs : [];
  return {
    total: list.length,
    success: list.filter((l) => l.status === 'success').length,
    failed: list.filter((l) => l.status === 'failed').length,
    latestAt: list.reduce((max, l) => (String(l.timestamp || '') > max ? String(l.timestamp || '') : max), ''),
    byTool: sortGroups(byTool),
    byChannel: sortGroups(byChannel)
  };
}

/**
 * 統計查詢：與 query 同篩選語意、單次掃描（v03.06.09 需求1，
 * 舊版先 query 掃一次、滿 500 再全量重掃）。
 */
export async function queryStats(env, filter = {}, nameById = {}) {
  const rows = await scanNotifyLogs(env, filter, nameById);
  return groupNotifyLogStats(rows, nameById);
}
