// Batch P 後端測試（v03.06.14 需求1 升級通告）
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  maybeAnnounceUpgrade,
  buildUpgradeNotice,
  configuredEnabledChannels,
  UPGRADE_NOTICE_STATE_KEY
} from '../src/services/upgrade-notice.js';
import { query } from '../src/data/notification-logs.repo.js';

const CONFIG = {
  ENABLED_NOTIFIERS: ['dingtalk'],
  DINGTALK_WEBHOOK: 'https://example.invalid/robot?access_token=mock',
  TIMEZONE: 'Asia/Hong_Kong',
  UPGRADE_NOTICE_ENABLED: true
};

function mockDispatch(calls, result = { attempted: 1, successCount: 1, failedCount: 0, results: [], channelResults: { dingtalk: true } }) {
  return async (payload, config, options) => {
    calls.push({ payload, config, options });
    // 模擬 dispatch 寫通知歷史
    const { writeLog } = await import('../src/data/notification-logs.repo.js');
    await writeLog(options.env, {
      subId: options.subId, ruleId: options.ruleId, channel: 'dingtalk',
      status: result.successCount ? 'success' : 'failed',
      title: payload.title, content: payload.content
    });
    return result;
  };
}

async function clearState() {
  await env.SUBSCRIPTIONS_KV.delete(UPGRADE_NOTICE_STATE_KEY);
  const list = await env.SUBSCRIPTIONS_KV.list({ prefix: 'notify_log:' });
  for (const k of list.keys) await env.SUBSCRIPTIONS_KV.delete(k.name);
}

describe('需求1 升級通告', () => {
  beforeEach(clearState);

  it('版本變更只發一次：標題/內容含 v03.06.14 與升級時間，歷史可見', async () => {
    await env.SUBSCRIPTIONS_KV.put(UPGRADE_NOTICE_STATE_KEY,
      JSON.stringify({ lastAnnouncedVersion: '3.6.10', status: 'sent' }));
    const calls = [];
    const now = new Date('2026-12-30T07:40:00Z');
    const first = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: mockDispatch(calls), now });
    expect(first.announced).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0].payload.title).toContain('v03.06.14');
    expect(calls[0].payload.content).toContain('版本: v03.06.14');
    expect(calls[0].payload.content).toContain('上一版本: v03.06.10');
    expect(calls[0].payload.content).toContain('升级时间:');
    expect(calls[0].payload.content).toContain('Asia/Hong_Kong');
    expect(calls[0].options.subId).toBe('系统升级');

    const second = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: mockDispatch(calls), now });
    expect(second.announced).toBe(false);
    expect(second.reason).toBe('already-announced');
    expect(calls.length).toBe(1);

    const logs = await query(env, { subId: '系统升级' });
    expect(logs.length).toBe(1);
    expect(logs[0].title).toContain('v03.06.14');
    expect(logs[0].status).toBe('success');
  });

  it('首次無記錄+已配置渠道（既有部署升級）照常發通告', async () => {
    const calls = [];
    const res = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: mockDispatch(calls) });
    expect(res.announced).toBe(true);
    expect(calls[0].payload.content).not.toContain('上一版本');
  });

  it('首次無記錄+無已配置渠道（全新安裝）只寫 baseline 不誤發', async () => {
    const calls = [];
    const fresh = { ENABLED_NOTIFIERS: ['notifyx'], NOTIFYX_API_KEY: '', UPGRADE_NOTICE_ENABLED: true };
    const res = await maybeAnnounceUpgrade(env, { config: fresh, dispatchFn: mockDispatch(calls) });
    expect(res.announced).toBe(false);
    expect(res.reason).toBe('baseline-no-channel');
    expect(calls.length).toBe(0);
    const state = JSON.parse(await env.SUBSCRIPTIONS_KV.get(UPGRADE_NOTICE_STATE_KEY));
    expect(state.lastAnnouncedVersion).toBe('3.6.14');
  });

  it('既有部署升級但渠道未配置：不寫 claim，配置後補發一次', async () => {
    await env.SUBSCRIPTIONS_KV.put(UPGRADE_NOTICE_STATE_KEY,
      JSON.stringify({ lastAnnouncedVersion: '3.6.10', status: 'sent' }));
    const calls = [];
    const noChannel = { ENABLED_NOTIFIERS: [], UPGRADE_NOTICE_ENABLED: true };
    const res1 = await maybeAnnounceUpgrade(env, { config: noChannel, dispatchFn: mockDispatch(calls) });
    expect(res1.reason).toBe('no-configured-channel');
    expect(calls.length).toBe(0);
    const res2 = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: mockDispatch(calls) });
    expect(res2.announced).toBe(true);
    expect(calls.length).toBe(1);
  });

  it('開關關閉不發送且標記已見（重新開啟不補發舊版本）', async () => {
    await env.SUBSCRIPTIONS_KV.put(UPGRADE_NOTICE_STATE_KEY,
      JSON.stringify({ lastAnnouncedVersion: '3.6.10', status: 'sent' }));
    const calls = [];
    const off = { ...CONFIG, UPGRADE_NOTICE_ENABLED: false };
    const res = await maybeAnnounceUpgrade(env, { config: off, dispatchFn: mockDispatch(calls) });
    expect(res.reason).toBe('disabled');
    expect(calls.length).toBe(0);
    const res2 = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: mockDispatch(calls) });
    expect(res2.reason).toBe('already-announced');
    expect(calls.length).toBe(0);
  });

  it('發送失敗記錄狀態、不 throw、不重複發', async () => {
    await env.SUBSCRIPTIONS_KV.put(UPGRADE_NOTICE_STATE_KEY,
      JSON.stringify({ lastAnnouncedVersion: '3.6.10', status: 'sent' }));
    let count = 0;
    const failing = async () => { count++; throw new Error('mock channel down'); };
    const res = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: failing });
    expect(res.announced).toBe(false);
    expect(res.reason).toBe('dispatch-failed');
    const state = JSON.parse(await env.SUBSCRIPTIONS_KV.get(UPGRADE_NOTICE_STATE_KEY));
    expect(state.status).toBe('failed');
    expect(state.error).toContain('mock channel down');
    const res2 = await maybeAnnounceUpgrade(env, { config: CONFIG, dispatchFn: failing });
    expect(res2.reason).toBe('already-announced');
    expect(count).toBe(1);
  });

  it('configuredEnabledChannels 只計已啟用且已填憑證', () => {
    expect(configuredEnabledChannels(CONFIG)).toEqual(['dingtalk']);
    expect(configuredEnabledChannels({ ENABLED_NOTIFIERS: ['dingtalk'], DINGTALK_WEBHOOK: '' })).toEqual([]);
    expect(configuredEnabledChannels({ ENABLED_NOTIFIERS: ['telegram'], TG_BOT_TOKEN: 'x', TG_CHAT_ID: '' })).toEqual([]);
    expect(configuredEnabledChannels({ ENABLED_NOTIFIERS: ['telegram'], TG_BOT_TOKEN: 'x', TG_CHAT_ID: '1' })).toEqual(['telegram']);
  });

  it('buildUpgradeNotice 單塊格式（歷史不拆分）', () => {
    const n = buildUpgradeNotice({ fromVersion: '3.6.10', toVersion: '3.6.14', now: new Date('2026-12-30T07:40:00Z'), timezone: 'Asia/Hong_Kong' });
    expect(n.title).toBe('订阅管理系统升级通告 v03.06.14');
    expect(n.content).not.toContain('\n\n');
    expect(n.content).toContain('2026/12/30 15:40');
  });
});
