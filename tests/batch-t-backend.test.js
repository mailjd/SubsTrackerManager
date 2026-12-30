// @ts-check
/** Batch T 後端（v03.06.15）：已標記使用人原序號、移最後顯示、取消插回。 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import * as menuOptions from '../src/data/menu-options.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'password', JWT_SECRET: 'test-secret',
    CREDENTIALS_ENCRYPTION_KEY: 'test-key', TIMEZONE: 'UTC'
  }));
}
async function userItems() {
  const items = await menuOptions.getMenuOptionItems(env);
  return items.filter((i) => i.group === 'users');
}

describe('v03.06.15 原序號', () => {
  beforeEach(clearKv);
  it('items 回 originalSerial（原列表位置），非使用人為 null', async () => {
    await menuOptions.setMenuOptions(env, { users: ['甲', '乙', '丙', '丁'] });
    const users = await userItems();
    expect(users.map((i) => [i.value, i.originalSerial]))
      .toEqual([['甲', 1], ['乙', 2], ['丙', 3], ['丁', 4]]);
    const items = await menuOptions.getMenuOptionItems(env);
    expect(items.find((i) => i.group !== 'users').originalSerial).toBeNull();
  });
  it('標記不改原順序/儲存原名，取消標記插回原序號', async () => {
    await menuOptions.setMenuOptions(env, { users: ['甲', '乙', '丙', '丁'] });
    await menuOptions.setMenuOptionStrikethrough(env, '乙', true);
    // 儲存順序與原名不變（顯示層移最後+後綴）
    expect((await menuOptions.getMenuOptions(env)).users).toEqual(['甲', '乙', '丙', '丁']);
    let users = await userItems();
    expect(users.find((i) => i.value === '乙'))
      .toMatchObject({ strikethrough: true, originalSerial: 2 });
    await menuOptions.setMenuOptionStrikethrough(env, '乙', false);
    users = await userItems();
    expect(users.map((i) => i.value)).toEqual(['甲', '乙', '丙', '丁']);
    expect(users[1]).toMatchObject({ value: '乙', strikethrough: false, originalSerial: 2 });
  });
  it('多個標記原序號不重複；新增排原列表末、改名跟隨、刪除清除', async () => {
    await menuOptions.setMenuOptions(env, { users: ['甲', '乙', '丙', '丁'] });
    await menuOptions.setMenuOptionStrikethrough(env, '丙', true);
    await menuOptions.setMenuOptionStrikethrough(env, '乙', true);
    await menuOptions.addMenuOption(env, 'users', '戊');
    let users = await userItems();
    expect(users.filter((i) => i.strikethrough).map((i) => i.originalSerial)).toEqual([2, 3]);
    expect(users.find((i) => i.value === '戊').originalSerial).toBe(5);
    await menuOptions.renameMenuOption(env, 'users', '乙', '乙二');
    users = await userItems();
    expect(users.find((i) => i.value === '乙二'))
      .toMatchObject({ strikethrough: true, originalSerial: 2 });
    await menuOptions.removeMenuOption(env, 'users', '乙二');
    expect(await menuOptions.getStrikethroughUsers(env)).toEqual(['丙']);
  });
  it('備份還原/覆蓋導入保留原順序與標記，原序號一致', async () => {
    await menuOptions.setMenuOptions(env, { users: ['甲', '乙', '丙'] },
      { strikethroughUsers: ['乙'] });
    let users = await userItems();
    expect(users.find((i) => i.value === '乙'))
      .toMatchObject({ strikethrough: true, originalSerial: 2 });
    await menuOptions.importMenuOptions(env, { users: ['甲', '乙', '丙'] },
      { overwrite: true, strikethroughUsers: ['丙'] });
    users = await userItems();
    expect(users.map((i) => [i.value, i.originalSerial, i.strikethrough]))
      .toEqual([['甲', 1, false], ['乙', 2, false], ['丙', 3, true]]);
  });
});
