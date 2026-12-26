// @ts-check
/**
 * 釘釘（DingTalk）自定義機器人通知渠道（Batch K 需求 13）
 *
 * 設定：DINGTALK_WEBHOOK（機器人 Webhook URL，含 access_token，屬密鑰）、
 *       DINGTALK_SECRET（加簽密鑰，SEC 開頭，可選）、
 *       DINGTALK_MSG_TYPE（markdown | text，預設 markdown）、
 *       DINGTALK_AT_MOBILES（@手機號，逗號分隔，可選）、
 *       DINGTALK_AT_ALL（'true' 時 @所有人）。
 *
 * 加簽（釘釘官方算法）：timestamp = 當前毫秒時間戳；
 *   sign = urlencode(base64(HMAC-SHA256(key=secret, msg=timestamp + "\n" + secret)))
 * 拼到 Webhook URL 的 timestamp / sign 查詢參數。
 */
import { ok, fail, errorMessage, stripMarkdown } from './channel.js';

/**
 * 計算釘釘加簽（base64 原值，未 urlencode）。
 * @param {string|number} timestamp 毫秒時間戳
 * @param {string} secret 加簽密鑰（SEC 開頭）
 * @returns {Promise<string>}
 */
export async function signDingTalk(timestamp, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}\n${secret}`));
  let binary = '';
  for (const byte of new Uint8Array(sig)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * 組裝最終請求 URL：有密鑰時附加 timestamp 與 urlencode 後的 sign。
 * @param {string} webhook
 * @param {string} [secret]
 * @param {number} [now] 毫秒時間戳（測試注入用）
 * @returns {Promise<string>}
 */
export async function buildDingTalkUrl(webhook, secret, now = Date.now()) {
  if (!secret) return webhook;
  const timestamp = String(now);
  const sign = encodeURIComponent(await signDingTalk(timestamp, secret));
  const sep = webhook.includes('?') ? '&' : '?';
  return `${webhook}${sep}timestamp=${timestamp}&sign=${sign}`;
}

/** @type {import('./channel.js').Channel} */
export const dingtalkChannel = {
  name: 'dingtalk',

  validateConfig(config) {
    if (!config.DINGTALK_WEBHOOK) return { ok: false, error: '缺少 DINGTALK_WEBHOOK' };
    return { ok: true };
  },

  async send(payload, config) {
    const v = dingtalkChannel.validateConfig(config);
    if (!v.ok) return fail('dingtalk', v.error || '配置无效');

    const msgType = config.DINGTALK_MSG_TYPE === 'text' ? 'text' : 'markdown';
    const mobiles = String(config.DINGTALK_AT_MOBILES || '')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    const at = { atMobiles: mobiles, isAtAll: config.DINGTALK_AT_ALL === 'true' };

    let messageData;
    if (msgType === 'markdown') {
      messageData = {
        msgtype: 'markdown',
        markdown: { title: payload.title, text: `## ${payload.title}\n\n${payload.content}` },
        at
      };
    } else {
      messageData = {
        msgtype: 'text',
        text: { content: `${payload.title}\n\n${stripMarkdown(payload.content)}` },
        at
      };
    }

    try {
      const url = await buildDingTalkUrl(config.DINGTALK_WEBHOOK, config.DINGTALK_SECRET || '');
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(messageData)
      });
      const text = await r.text();
      if (!r.ok) return fail('dingtalk', `HTTP ${r.status}`, text);

      let result;
      try {
        result = JSON.parse(text);
      } catch {
        return fail('dingtalk', '响应非 JSON', text);
      }
      return result.errcode === 0
        ? ok('dingtalk', result)
        : fail('dingtalk', `钉钉返回 errcode=${result.errcode} ${result.errmsg || ''}`, result);
    } catch (err) {
      return fail('dingtalk', errorMessage(err));
    }
  },

  async test(config) {
    return dingtalkChannel.send(
      { title: '订阅管理 - 测试通知', content: '这是一条钉钉机器人测试通知。' },
      config
    );
  }
};

/** @deprecated 旧版兼容函数（與其他渠道一致） */
export async function sendDingTalkNotification(title, content, config) {
  const r = await dingtalkChannel.send({ title, content }, config);
  if (!r.success) console.error('[钉钉]', r.error);
  return r.success;
}
