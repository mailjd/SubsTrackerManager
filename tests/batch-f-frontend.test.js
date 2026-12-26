// Batch F 前端測試：新增三種結果提示、匯入五類統計與結果保留、文案更新。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import adminPageRaw from '../src/views/adminPage.html';

const viewsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'views');
function readView(fileName, imported) {
  try {
    return fs.readFileSync(path.join(viewsDir, fileName), 'utf8');
  } catch (_) {
    return imported;
  }
}
const html = readView('adminPage.html', adminPageRaw);

describe('Batch F 新增結果提示', () => {
  it('依 action 區分新建/更新/僅歷史/重複', () => {
    expect(html).toContain("result.action === 'updated'");
    expect(html).toContain('已更新既有订阅并写入订阅历史');
    expect(html).toContain("result.action === 'history_only'");
    expect(html).toContain('已写入订阅历史（未建立订阅记录，不会显示在订阅记录）');
    expect(html).toContain("result.action === 'duplicate'");
    expect(html).toContain('subscription.clientRequestId = crypto.randomUUID()');
  });
});

describe('Batch F 匯入結果', () => {
  it('五類計數與衝突清單', () => {
    expect(html).toContain('function tallyImportItem(item)');
    for (const action of ['created', 'updated', 'history_only', 'duplicate', 'conflict']) {
      expect(html).toContain(`action === '${action}'`);
    }
    expect(html).toContain('仅写入历史');
    expect(html).toContain('冲突待人工处理');
    expect(html).toContain('重复跳过');
  });

  it('結果區渲染後不被 clearImportState 清掉', () => {
    expect(html).toContain('function clearImportState(preserveResult)');
    expect(html).toContain('clearImportState(true)');
    expect(html).toContain('if (result && !preserveResult)');
  });

  it('匯入文案不再宣稱只新增不覆蓋', () => {
    expect(html).not.toContain('只新增、不覆盖原有订阅');
    expect(html).not.toContain('绝不会覆盖原记录');
    expect(html).toContain('非「开会员」只写入订阅历史、不建订阅记录');
  });

  it('匯入空欄不送預設值，命中更新空欄保留舊值', () => {
    expect(html).toContain("if (rawEmpty('autoRenew')) delete data.autoRenew;");
    expect(html).toContain("if (rawEmpty('currency')) delete data.currency;");
    expect(html).toContain("if (rawEmpty('periodUnit')) delete data.periodUnit;");
  });
});
