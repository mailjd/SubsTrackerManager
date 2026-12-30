// @ts-check
/**
 * v03.06.11 需求1：系統升級更新，透過通知發通告。
 *
 * 機制：KV `upgrade_notice_state` 記錄上次已通告版本；與當前 VERSION
 * 不同時，透過已啟用且已配置的通知渠道發一次升級通告（標題/內容含
 * 新版本號 v00.00.00 與升級時間），通知歷史可見（subId=系统升级）。
 * - 發送前先寫入 claim（lastAnnouncedVersion=當前版本），多 isolate
 *   併發/重試都不重複發；失敗只記錄狀態，不阻塞系統、不自動重發。
 * - 首次部署無記錄：已有已配置渠道視為既有部署升級（例如生產
 *   v03.06.10 → v03.06.11），照常發通告；無任何已配置渠道視為全新
 *   安裝，只寫 baseline 不誤發，之後每次升級正常通告。
 * - 已有記錄的升級若當下無已配置渠道，不寫 claim，待渠道配置後
 *   下一次檢查（新 isolate 首訪或每小時 cron）補發一次。
 * - 系統配置可開關（UPGRADE_NOTICE_ENABLED，默認開）；關閉期間的
 *   版本標記為已見，重新開啟不補發舊版本通告。
 * 觸發點：app 中間件每 isolate 首個請求（waitUntil 背景執行）+
 * scheduled cron。任何錯誤都被吞掉記錄，絕不影響請求/排程。
 */

import { VERSION, formatDisplayVersion } from '../version.js';
import { getConfig } from '../data/config.js';
import { dispatch } from './notify/dispatch.js';

export const UPGRADE_NOTICE_STATE_KEY = 'upgrade_notice_state';
export const UPGRADE_NOTICE_SUB_ID = '系统升级';

/** 各渠道視為「已配置」所需的 config 字段（全部非空才算）。 */
const CHANNEL_CREDENTIAL_FIELDS = {
  telegram: ['TG_BOT_TOKEN', 'TG_CHAT_ID'],
  notifyx: ['NOTIFYX_API_KEY'],
  webhook: ['WEBHOOK_URL'],
  wechatbot: ['WECHATBOT_WEBHOOK'],
  dingtalk: ['DINGTALK_WEBHOOK'],
  email: ['RESEND_API_KEY', 'EMAIL_TO'],
  bark: ['BARK_DEVICE_KEY'],
  gotify: ['GOTIFY_SERVER_URL', 'GOTIFY_APP_TOKEN'],
  serverchan: ['SERVERCHAN_SENDKEY'],
  pushplus: ['PUSHPLUS_TOKEN'],
  ntfy: ['NTFY_TOPIC']
};

/**
 * 已啟用渠道中是否有至少一個已填好憑證（全新安裝預設啟用 notifyx
 * 但無 API key，不算已配置，避免誤發/失敗記錄）。
 * @param {any} config
 * @returns {string[]} 已啟用且已配置的渠道名
 */
export function configuredEnabledChannels(config) {
  const enabled = Array.isArray(config?.ENABLED_NOTIFIERS) ? config.ENABLED_NOTIFIERS : [];
  return enabled.filter((name) => {
    const fields = CHANNEL_CREDENTIAL_FIELDS[name];
    if (!fields) return false;
    return fields.every((field) => typeof config[field] === 'string' && config[field].trim().length > 0);
  });
}

/**
 * @param {Date} now
 * @param {string} [timezone]
 * @returns {string} 如 2026/12/30 15:40（Asia/Hong_Kong）
 */
export function formatUpgradeTime(now, timezone) {
  const tz = timezone || 'Asia/Shanghai';
  try {
    const text = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).format(now);
    return `${text}（${tz}）`;
  } catch {
    return `${now.toISOString()}（UTC）`;
  }
}

/**
 * 通告標題/內容（單塊 ⚠ 格式，通知歷史不拆分；無空行）。
 * @param {{ fromVersion?: string|null, toVersion?: string, now?: Date, timezone?: string }} [opts]
 */
export function buildUpgradeNotice(opts = {}) {
  const toDisplay = formatDisplayVersion(opts.toVersion || VERSION);
  const now = opts.now || new Date();
  const lines = [
    '⚠ 系统升级通告',
    `版本: ${toDisplay}`
  ];
  if (opts.fromVersion && opts.fromVersion !== (opts.toVersion || VERSION)) {
    lines.push(`上一版本: ${formatDisplayVersion(opts.fromVersion)}`);
  }
  lines.push(`升级时间: ${formatUpgradeTime(now, opts.timezone)}`);
  lines.push('订阅管理系统已完成升级更新。');
  return {
    title: `订阅管理系统升级通告 ${toDisplay}`,
    content: lines.join('\n')
  };
}

async function readState(env) {
  const raw = await env.SUBSCRIPTIONS_KV.get(UPGRADE_NOTICE_STATE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function writeState(env, state) {
  await env.SUBSCRIPTIONS_KV.put(UPGRADE_NOTICE_STATE_KEY, JSON.stringify(state));
}

/**
 * 檢查並在需要時發升級通告。永不 throw。
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ config?: any, now?: Date, currentVersion?: string,
 *           dispatchFn?: typeof dispatch }} [options]
 * @returns {Promise<{ announced: boolean, reason: string,
 *   fromVersion?: string|null, toVersion: string,
 *   successCount?: number, failedCount?: number, error?: string }>}
 */
export async function maybeAnnounceUpgrade(env, options = {}) {
  const currentVersion = options.currentVersion || VERSION;
  const now = options.now || new Date();
  try {
    if (!env?.SUBSCRIPTIONS_KV) return { announced: false, reason: 'no-kv', toVersion: currentVersion };
    const state = await readState(env);
    const lastAnnounced = state?.lastAnnouncedVersion || null;
    if (lastAnnounced === currentVersion) {
      return { announced: false, reason: 'already-announced', fromVersion: lastAnnounced, toVersion: currentVersion };
    }

    const config = options.config || (await getConfig(env));
    if (config.UPGRADE_NOTICE_ENABLED === false) {
      await writeState(env, {
        lastAnnouncedVersion: currentVersion,
        previousVersion: lastAnnounced,
        status: 'disabled',
        updatedAt: now.toISOString()
      });
      return { announced: false, reason: 'disabled', fromVersion: lastAnnounced, toVersion: currentVersion };
    }

    const channels = configuredEnabledChannels(config);
    if (channels.length === 0) {
      if (!state) {
        // 全新安裝：無渠道可發，只寫 baseline，之後升級正常通告。
        await writeState(env, {
          lastAnnouncedVersion: currentVersion,
          previousVersion: null,
          status: 'baseline-no-channel',
          updatedAt: now.toISOString()
        });
        return { announced: false, reason: 'baseline-no-channel', fromVersion: null, toVersion: currentVersion };
      }
      // 既有部署升級但渠道未配置：不寫 claim，配置後補發一次。
      return { announced: false, reason: 'no-configured-channel', fromVersion: lastAnnounced, toVersion: currentVersion };
    }

    // 先 claim 再發送：併發 isolate / 重試都不重複發。
    await writeState(env, {
      lastAnnouncedVersion: currentVersion,
      previousVersion: lastAnnounced,
      status: 'sending',
      claimedAt: now.toISOString(),
      updatedAt: now.toISOString()
    });

    const payload = buildUpgradeNotice({
      fromVersion: lastAnnounced,
      toVersion: currentVersion,
      now,
      timezone: config.TIMEZONE
    });
    const dispatchFn = options.dispatchFn || dispatch;
    let result;
    try {
      result = await dispatchFn(payload, config, {
        env,
        subId: UPGRADE_NOTICE_SUB_ID,
        ruleId: `upgrade-${formatDisplayVersion(currentVersion)}`,
        logPrefix: '[upgrade-notice]'
      });
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      await writeState(env, {
        lastAnnouncedVersion: currentVersion,
        previousVersion: lastAnnounced,
        status: 'failed',
        error: message,
        updatedAt: new Date().toISOString()
      }).catch(() => {});
      console.error('[upgrade-notice] 發送失敗（不阻塞系統）:', message);
      return { announced: false, reason: 'dispatch-failed', fromVersion: lastAnnounced, toVersion: currentVersion, error: message };
    }

    const ok = result.successCount > 0;
    await writeState(env, {
      lastAnnouncedVersion: currentVersion,
      previousVersion: lastAnnounced,
      status: ok ? 'sent' : 'failed',
      channels,
      successCount: result.successCount,
      failedCount: result.failedCount,
      announcedAt: now.toISOString(),
      updatedAt: new Date().toISOString()
    }).catch(() => {});
    console.log(`[upgrade-notice] ${formatDisplayVersion(currentVersion)} 通告${ok ? '已發送' : '發送失敗'}（成功 ${result.successCount} / 失敗 ${result.failedCount}）`);
    return {
      announced: ok,
      reason: ok ? 'sent' : 'all-channels-failed',
      fromVersion: lastAnnounced,
      toVersion: currentVersion,
      successCount: result.successCount,
      failedCount: result.failedCount
    };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.error('[upgrade-notice] 檢查失敗（不阻塞系統）:', message);
    return { announced: false, reason: 'error', toVersion: currentVersion, error: message };
  }
}

let checkedInIsolate = false;

/**
 * 每 isolate 首個請求背景檢查一次（waitUntil，不拖慢請求）。
 * @param {any} env
 * @param {{ waitUntil?: (p: Promise<any>) => void } | null} [ctx]
 */
export function scheduleUpgradeNoticeCheck(env, ctx) {
  if (checkedInIsolate) return;
  checkedInIsolate = true;
  const task = maybeAnnounceUpgrade(env).catch(() => {});
  try {
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
  } catch { /* 無 executionCtx 時任由 promise 背景完成 */ }
}

/** 測試用：重置 isolate 檢查標記。 */
export function __resetUpgradeNoticeCheckForTests() {
  checkedInIsolate = false;
}
