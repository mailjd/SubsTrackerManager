// @ts-check
/**
 * Batch N 後端（v03.06.09）：通知歷史效能/拆分/啟用渠道（需求1/2/4）、
 * 使用人刪除線+每項時間（需求6/7）、訂閱歷史 SuperAdmin 編輯（需求8）、
 * 儀表板任務歷史映射（需求9）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import * as notifyLogsRepo from '../src/data/notification-logs.repo.js';
import * as menuOptions from '../src/data/menu-options.js';
import * as ledgerRepo from '../src/data/subscription-ledger.repo.js';
import { dispatch } from '../src/services/notify/dispatch.js';
import { generateJWT } from '../src/core/auth.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}
async function seedConfig(extra = {}) {
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin',
    ['ADMIN' + '_PASSWORD']: 'password',
    ['JWT' + '_SECRET']: 'test-secret',
    CREDENTIALS_ENCRYPTION_KEY: 'test-key',
    TIMEZONE: 'UTC',
    ...extra
  }));
}
async function loginCookie() {
  const login = await app.request('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'password' })
  }, env);
  return login.headers.get('Set-Cookie')?.split(';')[0] || '';
}

const AGG_CONTENT = [
  '⚠ TapNow\n类型: 开会员\n账号序号: 公司01号\n账号 : a@x\n使用人 : 张三\n到期日期: 2026-12-31\n自动续期: 否\n到期状态: 1 天后到期',
  '⚠ 火山引擎\n类型: 充积分\n账号序号: 公司02号\n账号 : b@x\n使用人 : 李四\n到期日期: 2026-12-31\n自动续期: 是\n到期状态: 今天到期！'
].join('\n\n');

describe('Batch N 需求2 聚合拆分', () => {
  beforeEach(clearKv);
  it('splitNotifyContentBlocks：多塊拆、單塊/非格式不拆', () => {
    const blocks = notifyLogsRepo.splitNotifyContentBlocks(AGG_CONTENT);
    expect(blocks.map((b) => b.name)).toEqual(['TapNow', '火山引擎']);
    expect(notifyLogsRepo.splitNotifyContentBlocks('⚠ TapNow\n类型: 开会员')).toBeNull();
    expect(notifyLogsRepo.splitNotifyContentBlocks('普通正文\n\n第二段')).toBeNull();
    expect(notifyLogsRepo.splitNotifyContentBlocks('')).toBeNull();
  });

  it('舊聚合記錄顯示拆分：每工具一條、各自正文/規則/狀態，篩選與統計跟隨', async () => {
    const nameById = { 'sub-tap': 'TapNow', 'sub-vol': '火山引擎' };
    await notifyLogsRepo.writeLog(env, {
      subId: 'sub-tap', ruleId: 'rule-tap', channel: 'telegram', status: 'success',
      title: '订阅到期/续费提醒', content: AGG_CONTENT,
      timestamp: '2026-12-30T10:00:00.000Z'
    });
    const { logs, stats } = await notifyLogsRepo.queryWithStats(env, { limit: 100 }, nameById);
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.subName).sort()).toEqual(['TapNow', '火山引擎']);
    const vol = logs.find((l) => l.subName === '火山引擎');
    expect(vol.subId).toBe('sub-vol');
    expect(vol.content).toContain('充积分');
    expect(vol.content).not.toContain('TapNow');
    expect(vol.key).toContain('#split:1');
    expect(stats.total).toBe(2);
    expect(stats.byTool.map((g) => [g.name, g.total]).sort())
      .toEqual([['TapNow', 1], ['火山引擎', 1]]);
    // 以火山引擎篩選命中拆分行（舊版歸屬 TapNow 會漏）
    const filtered = await notifyLogsRepo.queryWithStats(
      env, { subIds: ['sub-vol'], subName: '火山引擎' }, nameById);
    expect(filtered.logs).toHaveLength(1);
    expect(filtered.stats.total).toBe(1);
  });

  it('刪拆分行只移除該工具塊，不誤刪成組；全刪才刪 key', async () => {
    const nameById = { 'sub-tap': 'TapNow', 'sub-vol': '火山引擎' };
    const written = await notifyLogsRepo.writeLog(env, {
      subId: 'sub-tap', ruleId: 'r', channel: 'telegram', status: 'success',
      title: '订阅到期/续费提醒', content: AGG_CONTENT,
      timestamp: new Date().toISOString()
    });
    const result = await notifyLogsRepo.deleteByKeys(env, [`${written.key}#split:0`], nameById);
    expect(result.deleted).toBe(1);
    const remaining = await notifyLogsRepo.query(env, {}, nameById);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].subName).toBe('火山引擎');
    expect(remaining[0].content).not.toContain('TapNow');
    // 再刪剩餘拆分行（此時已單塊，key 為原 key）→ 整條消失
    await notifyLogsRepo.deleteByKeys(env, [remaining[0].key], nameById);
    expect(await notifyLogsRepo.query(env, {}, nameById)).toHaveLength(0);
  });

  it('新派發逐工具寫日誌：聚合發送一條訊息、logEntries 各寫一條', async () => {
    const result = await dispatch(
      { title: '订阅到期/续费提醒', content: AGG_CONTENT },
      { ENABLED_NOTIFIERS: ['webhook'] },
      {
        env, subId: 'sub-tap', ruleId: 'rule-tap',
        logEntries: [
          { subId: 'sub-tap', ruleId: 'rule-tap', title: '⚠ TapNow', content: AGG_CONTENT.split('\n\n')[0] },
          { subId: 'sub-vol', ruleId: 'rule-vol', title: '⚠ 火山引擎', content: AGG_CONTENT.split('\n\n')[1] }
        ]
      }
    );
    expect(result.attempted).toBe(1);
    const logs = await notifyLogsRepo.query(env, {}, { 'sub-tap': 'TapNow', 'sub-vol': '火山引擎' });
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.subName).sort()).toEqual(['TapNow', '火山引擎']);
    expect(logs.find((l) => l.subName === '火山引擎').ruleId).toBe('rule-vol');
  });
});

describe('Batch N 需求1 效能（key 剪枝+單掃描）', () => {
  it('since/channel 剪枝不 get 範圍外 key；列表+統計同源', async () => {
    const store = new Map();
    let gets = 0;
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      const ts = new Date(now - i * 3600 * 1000);
      const key = `notify_log:${notifyLogsRepo.ymdhUtc(ts)}:s${i % 3}:r:${i % 2 ? 'bark' : 'telegram'}:${String(i).padStart(4, '0')}`;
      store.set(key, JSON.stringify({
        timestamp: ts.toISOString(), subId: 's' + (i % 3), ruleId: 'r',
        channel: i % 2 ? 'bark' : 'telegram', status: 'success', content: '⚠ T\n类型: 开会员'
      }));
    }
    const fakeEnv = { SUBSCRIPTIONS_KV: {
      list: async ({ prefix }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true
      }),
      get: async (key) => { gets += 1; return store.get(key) ?? null; },
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k)
    } };
    const since = new Date(now - 10 * 3600 * 1000).toISOString();
    const { logs, stats } = await notifyLogsRepo.queryWithStats(
      fakeEnv, { since, channel: 'telegram', limit: 5 }, { s0: 'A', s1: 'B', s2: 'C' });
    // 11 小時窗口內 telegram 約 6 條；剪枝後 get 遠少於 100
    expect(gets).toBeLessThan(20);
    expect(logs).toHaveLength(5);
    expect(stats.total).toBeGreaterThanOrEqual(5);
    expect(stats.byChannel).toEqual([expect.objectContaining({ name: 'telegram' })]);
  });
});

describe('Batch N 需求4 啟用渠道', () => {
  beforeEach(clearKv);
  it('API 回 enabledChannels（系統設置勾選）', async () => {
    await seedConfig({ ENABLED_NOTIFIERS: ['telegram', 'bark'] });
    const cookie = await loginCookie();
    const res = await app.request('/api/notification-logs', { headers: { Cookie: cookie } }, env);
    const body = await res.json();
    expect(body.enabledChannels).toEqual(['telegram', 'bark']);
  });
});

describe('Batch N 需求6/7 刪除線與每項時間（KV fallback）', () => {
  beforeEach(clearKv);
  it('標記/撤銷持久化、改名跟隨、刪除清除、不存在 404', async () => {
    await menuOptions.setMenuOptions(env, { users: ['张三', '李四'] });
    await menuOptions.setMenuOptionStrikethrough(env, '张三', true);
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual(['张三']);
    const items = await menuOptions.getMenuOptionItems(env);
    expect(items.find((i) => i.value === '张三').strikethrough).toBe(true);
    expect(items.find((i) => i.value === '李四').strikethrough).toBe(false);
    await menuOptions.renameMenuOption(env, 'users', '张三', '张三丰');
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual(['张三丰']);
    await menuOptions.setMenuOptionStrikethrough(env, '张三丰', false);
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual([]);
    await expect(menuOptions.setMenuOptionStrikethrough(env, '不存在', true))
      .rejects.toMatchObject({ status: 404 });
    // 標記不刪除選項本身
    await menuOptions.setMenuOptionStrikethrough(env, '李四', true);
    expect((await menuOptions.getMenuOptions(env)).users).toContain('李四');
    await menuOptions.removeMenuOption(env, 'users', '李四');
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual([]);
  });

  it('導入帶刪除線：覆蓋以導入檔為準、不覆蓋取聯集；備份還原精確/舊備份保留', async () => {
    await menuOptions.setMenuOptions(env, { users: ['甲', '乙', '丙'] });
    await menuOptions.setMenuOptionStrikethrough(env, '甲', true);
    await menuOptions.importMenuOptions(env, { users: ['丁'] },
      { overwrite: false, strikethroughUsers: ['丁'] });
    expect((await menuOptions.getStrikethroughUsers(env)).sort()).toEqual(['丁', '甲']);
    await menuOptions.importMenuOptions(env, { users: ['甲', '乙'] },
      { overwrite: true, strikethroughUsers: ['乙'] });
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual(['乙']);
    // 備份還原：帶名單精確還原；舊備份無名單保留交集
    await menuOptions.setMenuOptions(env, { users: ['甲', '乙'] }, { strikethroughUsers: [] });
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual([]);
    await menuOptions.setMenuOptionStrikethrough(env, '甲', true);
    await menuOptions.setMenuOptions(env, { users: ['甲', '丙'] });
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual(['甲']);
  });
});

describe('Batch N 需求8 訂閱歷史 SuperAdmin 編輯', () => {
  beforeEach(clearKv);
  function fakeLedgerD1() {
    const rows = [{
      id: 'led-1', idempotency_key: 'k1', event_type: 'payment', source: 'manual',
      subscription_id: 'sub-1', name: 'TapNow', custom_type: '开会员', category: '',
      member_level: 'Pro会员', points: null, account: 'a@x', account_serial: '公司01号',
      user_name: '张三', amount: 100, currency: 'CNY', period_value: 1, period_unit: 'month',
      start_date: '2026-12-01', expiry_date: '2027-01-01', occurred_at: '2026-12-01',
      recorded_at: '2026-12-01T00:00:00.000Z', snapshot_json: null,
      metadata_json: JSON.stringify({ note: '舊備註' })
    }];
    const exec = (sql, binds) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^(CREATE|ALTER|PRAGMA)/.test(s)) return [];
      if (s.startsWith('INSERT OR IGNORE INTO account_credentials')) return [];
      if (s.startsWith('UPDATE accounts') || s.startsWith('INSERT OR IGNORE INTO account_serial_counters')) return [];
      if (s.startsWith('SELECT id, idempotency_key') && s.includes('WHERE id = ?')) {
        return rows.filter((r) => r.id === binds[0]);
      }
      if (s.startsWith('UPDATE subscription_ledger SET')) {
        const row = rows.find((r) => r.id === binds[18]);
        if (row) {
          [row.name, row.custom_type, row.category, row.member_level, row.points,
           row.account, row.account_serial, row.user_name, row.amount, row.currency,
           row.period_value, row.period_unit, row.start_date, row.expiry_date,
           row.occurred_at, row.event_type, row.source, row.metadata_json] = binds.slice(0, 18);
        }
        return [];
      }
      if (s.startsWith('DELETE FROM subscription_ledger WHERE id = ?')) {
        const idx = rows.findIndex((r) => r.id === binds[0]);
        if (idx >= 0) rows.splice(idx, 1);
        return { changes: idx >= 0 ? 1 : 0 };
      }
      throw new Error('fake D1 未支援 SQL: ' + s);
    };
    return {
      rows,
      prepare(sql) {
        return {
          bind(...binds) {
            return {
              first: async () => exec(sql, binds)[0] || null,
              all: async () => ({ results: exec(sql, binds) }),
              run: async () => ({ meta: exec(sql, binds) || {} })
            };
          },
          first: async () => exec(sql, [])[0] || null,
          all: async () => ({ results: exec(sql, []) }),
          run: async () => ({ meta: exec(sql, []) || {} })
        };
      },
      batch: async (stmts) => Promise.all(stmts.map((s) => s.run()))
    };
  }

  it('repo 編輯白名單/備註/驗證、刪除', async () => {
    const db = fakeLedgerD1();
    const fakeEnv = { ...env, SUBSCRIPTIONS_DB: db };
    const updated = await ledgerRepo.updateLedgerEntry(fakeEnv, 'led-1', {
      name: 'TapNow Pro', amount: '88.5', user: '李四', note: '修正備註',
      occurredAt: '2026-12-02', id: 'hacked', idempotencyKey: 'hacked'
    });
    expect(updated.name).toBe('TapNow Pro');
    expect(updated.amount).toBe(88.5);
    expect(updated.user).toBe('李四');
    expect(updated.metadata.note).toBe('修正備註');
    expect(updated.id).toBe('led-1');
    expect(updated.idempotencyKey).toBe('k1');
    await expect(ledgerRepo.updateLedgerEntry(fakeEnv, 'led-1', { name: '' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(ledgerRepo.updateLedgerEntry(fakeEnv, 'nope', { name: 'x' }))
      .rejects.toMatchObject({ status: 404 });
    expect(await ledgerRepo.deleteLedgerEntry(fakeEnv, 'led-1')).toBe(true);
    expect(await ledgerRepo.deleteLedgerEntry(fakeEnv, 'led-1')).toBe(false);
  });

  it('API：Admin PUT/DELETE 403；SuperAdmin 解鎖後可編輯/刪除', async () => {
    await seedConfig();
    const db = fakeLedgerD1();
    const fakeEnv = { ...env, SUBSCRIPTIONS_DB: db };
    const cookie = await loginCookie();
    const put = (headers) => app.request('/api/subscription-ledger/led-1', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ amount: 66 })
    }, fakeEnv);
    expect((await put({ Cookie: cookie })).status).toBe(403);
    const token = await generateJWT('admin', 'test-secret:superadmin',
      { ttlSeconds: 600, extra: { role: 'superadmin' } });
    const superCookie = cookie + '; superadmin_token=' + token;
    const okRes = await put({ Cookie: superCookie });
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).item.amount).toBe(66);
    const delAdmin = await app.request('/api/subscription-ledger/led-1',
      { method: 'DELETE', headers: { Cookie: cookie } }, fakeEnv);
    expect(delAdmin.status).toBe(403);
    const delOk = await app.request('/api/subscription-ledger/led-1',
      { method: 'DELETE', headers: { Cookie: superCookie } }, fakeEnv);
    expect(delOk.status).toBe(200);
    expect(db.rows).toHaveLength(0);
  });
});

describe('Batch N 需求9 儀表板任務歷史映射', () => {
  beforeEach(clearKv);
  it('sched_log 映射 lastRunAt/sent，保留 startedAt/sentCount/status', async () => {
    await seedConfig();
    await env.SUBSCRIPTIONS_KV.put('sched_log:2026-12-30T10:00:00.000Z', JSON.stringify({
      startedAt: '2026-12-30T10:00:00.000Z', finishedAt: '2026-12-30T10:00:05.000Z',
      timezone: 'Asia/Hong_Kong', currentHour: '18', configuredHours: ['18'],
      inWindow: true, checkedCount: 120, matchedCount: 3, dedupedCount: 1,
      sentCount: 2, autoRenewedCount: 1, status: 'ok', reason: '发送到 1 个渠道，成功 1 / 失败 0'
    }));
    await env.SUBSCRIPTIONS_KV.put('sched_log:2026-12-30T09:00:00.000Z', JSON.stringify({
      startedAt: '2026-12-30T09:00:00.000Z', finishedAt: '2026-12-30T09:00:02.000Z',
      timezone: 'Asia/Hong_Kong', currentHour: '17', configuredHours: ['18'],
      inWindow: false, checkedCount: 120, matchedCount: 0, dedupedCount: 0,
      sentCount: 0, autoRenewedCount: 0, status: 'skipped', reason: '不在窗口'
    }));
    const cookie = await loginCookie();
    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    const body = await res.json();
    const history = body.data.schedulerStatusHistory;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      lastRunAt: '2026-12-30T10:00:00.000Z', sent: true, sentCount: 2, status: 'ok'
    });
    expect(history[1]).toMatchObject({ sent: false, status: 'skipped' });
    expect(body.data.schedulerStatus.lastRunAt).toBe('2026-12-30T10:00:00.000Z');
  });
});
