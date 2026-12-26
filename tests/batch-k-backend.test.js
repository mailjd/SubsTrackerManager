// Batch K 後端測試（v03.06.06 需求13：釘釘機器人加簽/派發/密鑰保護）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import { dingtalkChannel, signDingTalk, buildDingTalkUrl } from '../src/services/notify/dingtalk.js';
import { dispatch, ALL_CHANNELS, testChannel } from '../src/services/notify/dispatch.js';
import { SECRET_FIELDS } from '../src/api/handlers/config.js';
import app from '../src/app.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(async () => {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
});
afterEach(() => vi.restoreAllMocks());

describe('Batch K 釘釘加簽算法', () => {
  it('HMAC-SHA256(timestamp\\nsecret) base64 已知向量', async () => {
    // python hmac 獨立計算：ts=1700000000000 secret=SECtestsecret
    await expect(signDingTalk('1700000000000', 'SECtestsecret'))
      .resolves.toBe('7LVwF0dAF3/+MRRulbpE4y72Ogzykc6bS2nG4I99T4s=');
  });
  it('buildDingTalkUrl 附加 timestamp 與 urlencode sign；無密鑰原樣', async () => {
    const url = await buildDingTalkUrl(
      'https://oapi.dingtalk.com/robot/send?access_token=abc', 'SECtestsecret', 1700000000000);
    expect(url).toBe('https://oapi.dingtalk.com/robot/send?access_token=abc&timestamp=1700000000000&sign=7LVwF0dAF3%2F%2BMRRulbpE4y72Ogzykc6bS2nG4I99T4s%3D');
    await expect(buildDingTalkUrl('https://x.example/hook', '')).resolves.toBe('https://x.example/hook');
    const noQuery = await buildDingTalkUrl('https://x.example/hook', 'SECtestsecret', 1700000000000);
    expect(noQuery).toContain('?timestamp=1700000000000&sign=');
  });
});

describe('Batch K 釘釘渠道 send', () => {
  it('validateConfig 缺 webhook 報錯；dispatch 已註冊 dingtalk', () => {
    expect(dingtalkChannel.validateConfig({}).ok).toBe(false);
    expect(dingtalkChannel.validateConfig({ DINGTALK_WEBHOOK: 'https://x' }).ok).toBe(true);
    expect(ALL_CHANNELS.dingtalk).toBe(dingtalkChannel);
  });
  it('markdown 預設：title/text/at 正確，errcode=0 成功', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ errcode: 0, errmsg: 'ok' });
    });
    const r = await dingtalkChannel.send(
      { title: '到期提醒', content: '**Netflix** 明天到期' },
      { DINGTALK_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=abc', DINGTALK_AT_MOBILES: '13800138000, 13900139000', DINGTALK_AT_ALL: 'false' });
    expect(r.success).toBe(true);
    const body = JSON.parse(captured.mock.calls[0][1].body);
    expect(body.msgtype).toBe('markdown');
    expect(body.markdown.title).toBe('到期提醒');
    expect(body.markdown.text).toContain('## 到期提醒');
    expect(body.markdown.text).toContain('Netflix');
    expect(body.at.atMobiles).toEqual(['13800138000', '13900139000']);
    expect(body.at.isAtAll).toBe(false);
  });
  it('text 模式去 markdown、@所有人；errcode!=0 失敗不拋', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse({ errcode: 310000, errmsg: 'keywords not in content' }));
    const r = await dingtalkChannel.send(
      { title: 'T', content: '**bold**' },
      { DINGTALK_WEBHOOK: 'https://x.example/hook', DINGTALK_MSG_TYPE: 'text', DINGTALK_AT_ALL: 'true' });
    expect(r.success).toBe(false);
    expect(r.error).toContain('310000');
  });
  it('有密鑰時請求 URL 帶 timestamp/sign', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ errcode: 0, errmsg: 'ok' });
    });
    await dingtalkChannel.send({ title: 'T', content: 'C' },
      { DINGTALK_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=abc', DINGTALK_SECRET: 'SECabc' });
    expect(captured.mock.calls[0][0]).toMatch(/timestamp=\d+&sign=[^&]+/);
  });
});

describe('Batch K 派發含釘釘', () => {
  it('ENABLED_NOTIFIERS 含 dingtalk 時派發；釘釘失敗不影響其他渠道', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('dingtalk')) return jsonResponse({ errcode: 310000, errmsg: 'sign not match' });
      return jsonResponse({ errcode: 0, errmsg: 'ok' });
    });
    const result = await dispatch(
      { title: '到期提醒', content: '內容' },
      {
        ENABLED_NOTIFIERS: ['wechatbot', 'dingtalk'],
        WECHATBOT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
        DINGTALK_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=abc'
      });
    expect(result.attempted).toBe(2);
    expect(result.channelResults.wechatbot).toBe(true);
    expect(result.channelResults.dingtalk).toBe(false);
    expect(result.successCount).toBe(1);
    expect(result.failedCount).toBe(1);
  });
  it('testChannel dingtalk 走 test()', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ errcode: 0, errmsg: 'ok' }));
    const r = await testChannel('dingtalk', { DINGTALK_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=abc' });
    expect(r.success).toBe(true);
    expect(r.channel).toBe('dingtalk');
  });
});

describe('Batch K 釘釘密鑰保護', () => {
  it('DINGTALK_WEBHOOK/DINGTALK_SECRET 在 SECRET_FIELDS（備份普通導出不洩）', () => {
    expect(SECRET_FIELDS).toContain('DINGTALK_WEBHOOK');
    expect(SECRET_FIELDS).toContain('DINGTALK_SECRET');
  });
  it('GET /api/config 不下發釘釘密鑰明文，只給 CONFIGURED 標記', async () => {
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'test-jwt-secret',
      DINGTALK_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=SECRETTOKEN',
      DINGTALK_SECRET: 'SECtopsecret',
      ENABLED_NOTIFIERS: ['dingtalk']
    }));
    const login = await app.request('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    }, env);
    const cookie = login.headers.get('Set-Cookie')?.split(';')[0] || '';
    const res = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('SECRETTOKEN');
    expect(text).not.toContain('SECtopsecret');
    const cfg = JSON.parse(text);
    expect(cfg.DINGTALK_WEBHOOK).toBe('');
    expect(cfg.DINGTALK_SECRET).toBe('');
    expect(cfg.DINGTALK_WEBHOOK_CONFIGURED).toBe(true);
    expect(cfg.DINGTALK_SECRET_CONFIGURED).toBe(true);
  });
});
