// 通知內容格式測試（Mile 指定格式，併入 v03.06.07）
import { describe, it, expect } from 'vitest';
import { formatNotificationContent } from '../src/services/notify/reminder.js';

const base = {
  name: 'LibTV', customType: '开会员', periodValue: 1, periodUnit: 'month',
  accountSerial: '公司02号', account: '19147826176', users: '邱展金,周鑫',
  expiryDate: '2026-12-26T00:00:00+08:00', autoRenew: false, daysRemaining: 0
};
const cfg = { TIMEZONE: 'Asia/Shanghai' };

describe('通知內容格式', () => {
  it('與 Mile 範例逐行一致', () => {
    expect(formatNotificationContent([base], cfg)).toBe([
      '⚠ LibTV',
      '类型: 开会员 (周期: 1 月)',
      '账号序号: 公司02号',
      '账号 : 19147826176',
      '使用人 : 邱展金,周鑫',
      '到期日期: 2026/12/26',
      '自动续期: 否',
      '到期状态: 今天到期！'
    ].join('\n'));
  });

  it('自動續期是、明天到期、多人使用人正規化', () => {
    const out = formatNotificationContent([{ ...base, autoRenew: true, daysRemaining: 1, users: '邱展金， 周鑫 ' }], cfg);
    expect(out).toContain('自动续期: 是');
    expect(out).toContain('到期状态: 明天到期');
    expect(out).toContain('使用人 : 邱展金,周鑫');
  });

  it('X 天后到期與已过期', () => {
    expect(formatNotificationContent([{ ...base, daysRemaining: 7 }], cfg)).toContain('到期状态: 7 天后到期');
    expect(formatNotificationContent([{ ...base, daysRemaining: -3 }], cfg)).toContain('到期状态: 已过期 3 天');
  });

  it('缺欄位省略該行；單次周期顯示单次', () => {
    const out = formatNotificationContent([{ name: 'X', customType: '开会员', periodUnit: 'single', expiryDate: base.expiryDate, autoRenew: false, daysRemaining: 0 }], cfg);
    expect(out).toContain('类型: 开会员 (周期: 单次)');
    expect(out).not.toContain('账号序号');
    expect(out).not.toContain('账号 :');
    expect(out).not.toContain('使用人');
    const noType = formatNotificationContent([{ name: 'X', expiryDate: base.expiryDate, autoRenew: false, daysRemaining: 0 }], cfg);
    expect(noType).not.toContain('类型:');
  });

  it('多條訂閱以空行分隔', () => {
    const out = formatNotificationContent([base, { ...base, name: '豆包' }], cfg);
    expect(out).toContain('⚠ LibTV');
    expect(out).toContain('\n\n⚠ 豆包');
  });
});
