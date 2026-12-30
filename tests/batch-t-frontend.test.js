// Batch T 前端測試（v03.06.15 已標記使用人移最後+原序號後綴+序號留空）
import { describe, it, expect } from 'vitest';
import { VERSION, DISPLAY_VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import database from '../src/views/databasePage.html';
import packageJson from '../package.json';
import readmeMd from '../README.md?raw';

describe('Batch T 版本', () => {
  it('3.6.15 三處同步，顯示 v03.06.15', () => {
    expect(VERSION).toBe('3.6.15');
    expect(DISPLAY_VERSION).toBe('v03.06.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
    expect(packageJson.version).toBe('3.6.15');
    expect(readmeMd).not.toContain('3.6.15');
  });
});

describe('已標記使用人顯示', () => {
  const groups = [
    { key: 'users', label: '使用人' }, { key: 'subscriptionNames', label: '訂閱名稱' },
    { key: 'memberLevels', label: '會員級別' }, { key: 'subscriptionTypes', label: '訂閱類型' },
    { key: 'categories', label: '分類標籤' }
  ];
  function extract() {
    const start = database.indexOf('function formatBasicSeq');
    const code = database.slice(start, database.indexOf('function basicDisplayRows', start));
    return new Function('BASIC_MENU_GROUPS',
      code + '\nreturn { formatBasicSeq, basicZipRows, basicMarkedUserLabel };')(groups);
  }
  const items = [
    { group: 'users', value: '甲', sortOrder: 0, originalSerial: 1, strikethrough: false },
    { group: 'users', value: '乙', sortOrder: 1, originalSerial: 2, strikethrough: true },
    { group: 'users', value: '丙', sortOrder: 2, originalSerial: 3, strikethrough: false },
    { group: 'users', value: '丁', sortOrder: 3, originalSerial: 4, strikethrough: true },
    { group: 'subscriptionNames', value: 'Tapnow', sortOrder: 0 }
  ];
  it('全部類別：未標記 zip 在前，已標記按原序號移表格最後', () => {
    const { basicZipRows } = extract();
    const rows = basicZipRows(items);
    expect(rows.map((r) => r.cells.users && r.cells.users.value))
      .toEqual(['甲', '丙', '乙', '丁']);
    expect(rows[0].cells.subscriptionNames.value).toBe('Tapnow');
    expect(rows[2].markedUserRow).toBe(true);
    expect(rows[3].markedUserRow).toBe(true);
    expect(rows[0].markedUserRow).toBeUndefined();
  });
  it('名字後綴（已標記_原序號）三字元', () => {
    const { basicMarkedUserLabel } = extract();
    expect(basicMarkedUserLabel(items[1])).toBe('乙（已標記_002）');
    expect(basicMarkedUserLabel({ value: '张三', originalSerial: 3 })).toBe('张三（已標記_003）');
  });
  it('序號欄：已標記行留空、未標記連續；個別類別一致；右擊照常', () => {
    expect(database).toContain('row.markedUserRow ? \'\' : formatBasicSeq(++basicSeqCounter)');
    expect(database).toContain('markedUserRow: filterGroup === \'users\' && !!item.strikethrough');
    expect(database).toContain('（已標記_');
    expect(database).toContain('openBasicUserContextMenu');
    expect(database).toContain('插回原序號');
    // 儲存原名不變：批量編輯輸入仍用 item.value（無後綴）
    expect(database).toContain('value="\' + escapeHtml(item.value) + \'"');
  });
});
