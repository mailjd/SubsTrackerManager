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
  it('VERSION 3.6.6、TABLE_EDIT_PROTOCOL 不變', () => {
    expect(VERSION).toBe('3.6.6');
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
  it('表頭順序：使用人|訂閱名稱|會員級別|訂閱類型|分類標籤|最後修改時間|操作', () => {
    const cols = ['users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories', 'updatedAt', 'actions'];
    const thead = html.slice(html.indexOf('id="basicMenuTable"'));
    const idx = cols.map((c) => thead.indexOf(`data-basic-col="${c}"`));
    idx.forEach((i) => expect(i).toBeGreaterThanOrEqual(0));
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
    expect(html).not.toContain('data-basic-col="group"');
    expect(html).not.toContain('data-basic-col="value"');
    expect(html).not.toContain('data-basic-col="sortOrder"');
  });
  it('每行所屬組別欄顯示選項、其餘留空；操作保留上移/下移/改名/刪除', () => {
    expect(html).toContain('BASIC_MENU_GROUPS.map((g) =>');
    expect(html).toContain("item.group === g.key ? escapeHtml(item.value) : ''");
    for (const a of ['move-up', 'move-down', 'rename', 'delete']) {
      expect(html).toContain(`actionBtn('${a}'`);
    }
  });
  it('表頭功能保留：拖拽排序、雙擊排序、下拉篩選、欄寬', () => {
    expect(html).toContain("event.target.closest('#basicMenuTable thead th[data-basic-col]')");
    expect(html).toContain('function openBasicSortMenu(btn)');
    expect(html).toContain('function basicFacetValues(col)');
    expect(html).toContain("databaseBasicTableStateV2");
  });
  it('篩選/排序值：組別欄只回所屬組選項名', () => {
    const start = html.indexOf('function basicFilterValue');
    const code = html.slice(start, html.indexOf('function basicGroupIndexMap', start));
    const basicFilterValue = new Function('formatTime', code + '\nreturn basicFilterValue;')(() => 'T');
    expect(basicFilterValue({ group: 'users', value: '阿華' }, 'users', 0)).toBe('阿華');
    expect(basicFilterValue({ group: 'users', value: '阿華' }, 'categories', 0)).toBe('');
    expect(basicFilterValue({ group: 'users', value: '阿華', updatedAt: null }, 'updatedAt', 0)).toBe('—');
  });
});
