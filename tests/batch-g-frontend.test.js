// Batch G 前端測試（v03.06.02：頂欄不換行、基礎資料庫五組並排欄、表頭功能保留）
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import databasePageHtml from '../src/views/databasePage.html';
import themeResourcesHtml from '../src/views/theme-resources.html';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';

function readView(fileName, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', fileName), 'utf8');
  } catch (_) { return imported; }
}
const html = readView('databasePage.html', databasePageHtml);
const theme = readView('theme-resources.html', themeResourcesHtml);

describe('Batch G 版本', () => {
  it('VERSION 3.6.10、TABLE_EDIT_PROTOCOL 不變', () => {
    expect(VERSION).toBe('3.6.10');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
  });
});

describe('Batch G 頂欄不換行', () => {
  it('共用 theme CSS：nowrap、自動欄寬、橫向捲動', () => {
    expect(theme).toContain('nav a, nav span { white-space: nowrap; }');
    expect(theme).toContain('overflow-x: auto');
    expect(theme).toContain('nav > div { max-width: none !important; }');
  });
});

describe('Batch G 基礎資料庫五組並排欄', () => {
  it('表頭順序：序號|使用人|訂閱名稱|會員級別|訂閱類型|分類標籤|最後修改時間|操作', () => {
    const cols = ['seq', 'users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories', 'updatedAt', 'actions'];
    const thead = html.slice(html.indexOf('id="basicMenuTable"'));
    const idx = cols.map((c) => thead.indexOf(`data-basic-col="${c}"`));
    idx.forEach((i) => expect(i).toBeGreaterThanOrEqual(0));
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
    expect(html).not.toContain('data-basic-col="group"');
    expect(html).not.toContain('data-basic-col="value"');
    expect(html).not.toContain('data-basic-col="sortOrder"');
  });
  it('zip 行五欄並排顯示；操作為編輯/刪除（v03.06.07 移除上移/下移，改名調成編輯）', () => {
    expect(html).toContain('BASIC_MENU_GROUPS.map((g) =>');
    expect(html).toContain('escapeHtml(item.value)');
    for (const a of ['edit', 'delete']) {
      expect(html).toContain(`actionBtn('${a}'`);
    }
    expect(html).not.toContain("actionBtn('move-up'");
    expect(html).not.toContain("actionBtn('move-down'");
    expect(html).not.toContain("actionBtn('rename'");
  });
  it('表頭功能保留：拖拽排序、雙擊排序、下拉篩選、欄寬', () => {
    expect(html).toContain("event.target.closest('#basicMenuTable thead th[data-basic-col]')");
    expect(html).toContain('function openBasicSortMenu(btn)');
    expect(html).toContain('function basicFacetValues(col)');
    expect(html).toContain("databaseBasicTableStateV2");
  });
  it('zip 顯示模型：五組按序並排、行數=最長組、短組尾部空白、行時間取最新', () => {
    const start = html.indexOf('function formatBasicSeq');
    const code = html.slice(start, html.indexOf('function basicDisplayRows', start));
    const groups = [
      { key: 'users', label: '使用人' }, { key: 'subscriptionNames', label: '訂閱名稱' },
      { key: 'memberLevels', label: '會員級別' }, { key: 'subscriptionTypes', label: '訂閱類型' },
      { key: 'categories', label: '分類標籤' }
    ];
    const { formatBasicSeq, basicZipRows } = new Function(
      'BASIC_MENU_GROUPS', code + '\nreturn { formatBasicSeq, basicZipRows };')(groups);
    expect(formatBasicSeq(1)).toBe('001');
    expect(formatBasicSeq(42)).toBe('042');
    expect(formatBasicSeq(999)).toBe('999');
    expect(formatBasicSeq(1000)).toBe('1000');
    const items = [
      { group: 'users', value: '蔡惠娴', updatedAt: '2026-09-23T17:51:45' },
      { group: 'users', value: '蔡慧娴', updatedAt: '2026-09-23T17:52:02' },
      { group: 'subscriptionNames', value: 'Tapnow', updatedAt: '2026-09-23T17:51:45' },
      { group: 'memberLevels', value: '高级会员', updatedAt: '2026-09-23T17:51:45' },
      { group: 'subscriptionTypes', value: '开会员', updatedAt: '2026-09-23T17:51:45' },
      { group: 'categories', value: '邮箱', updatedAt: '2026-09-23T17:51:45' }
    ];
    const rows = basicZipRows(items);
    expect(rows).toHaveLength(2); // 最長組 users=2
    expect(rows[0].cells.users.value).toBe('蔡惠娴');
    expect(rows[0].cells.subscriptionNames.value).toBe('Tapnow');
    expect(rows[0].cells.memberLevels.value).toBe('高级会员');
    expect(rows[0].cells.subscriptionTypes.value).toBe('开会员');
    expect(rows[0].cells.categories.value).toBe('邮箱');
    expect(rows[1].cells.users.value).toBe('蔡慧娴');
    expect(rows[1].cells.subscriptionNames).toBeNull(); // 短組尾部空白
    expect(rows[1].updatedAt).toBe('2026-09-23T17:52:02'); // 行級取最新
  });
});
