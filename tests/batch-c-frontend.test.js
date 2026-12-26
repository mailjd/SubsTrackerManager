// @ts-check
/** Batch C 前端：公/私下拉、自動填序號、表格欄、匯入表頭、舊模板相容。 */
import { describe, it, expect } from 'vitest';
import databasePageHtml from '../src/views/databasePage.html';

const html = databasePageHtml;

describe('Batch C Database 前端', () => {
  it('新增公/私下拉只有公司/个人（未分類僅編輯時顯示）且預設公司', () => {
    const select = html.match(/<select id="accountOwnership"[\s\S]*?<\/select>/)?.[0] || '';
    expect(select).toContain('<option value="公司" selected>公司</option>');
    expect(select).toContain('<option value="个人">个人</option>');
    expect(select).toContain('id="accountOwnershipUnclassified" class="hidden"');
    expect(html).toContain("document.getElementById('accountOwnership').value = '公司'");
    expect(html).toContain("document.getElementById('accountOwnershipUnclassified').classList.add('hidden')");
    expect(html).toContain("document.getElementById('accountOwnershipUnclassified').classList.remove('hidden')");
  });
  it('切換公/私（新增模式）呼叫預覽 API 自動填序號；編輯不觸發', () => {
    expect(html).toContain("api('/api/accounts/next-serial?ownership=' + encodeURIComponent(ownership))");
    expect(html).toContain("document.getElementById('accountOwnership').addEventListener('change'");
    expect(html).toContain("if (!document.getElementById('originalAccount').value) fillAutoSerial()");
    expect(html).toContain('fillAutoSerial();');
    // 編輯開啟只填既有值，不呼叫 fillAutoSerial 重編
    const editBlock = html.slice(html.indexOf('async function openEditModal'), html.indexOf('function closeModal'));
    expect(editBlock).not.toContain('fillAutoSerial');
    expect(editBlock).toContain("document.getElementById('accountOwnership').value = item.ownership || ''");
  });
  it('保存 payload 帶 ownership，預覽未手改時帶 autoSerial', () => {
    expect(html).toContain("ownership: document.getElementById('accountOwnership').value");
    expect(html).toContain('payload.autoSerial = true');
  });
  it('帳號密碼表格有公/私欄（表頭、儲存格、COLS 可排序）', () => {
    expect(html).toContain('<th data-col="ownership"');
    expect(html).toContain('data-col="ownership"');
    expect(html).toContain('data-label="公/私"');
    expect(html).toContain("{id:'ownership',label:'公/私',editable:true,sortable:true,width:100}");
  });
  it('舊顯示模板無 ownership 時插入序號欄之後，不破壞既有順序', () => {
    expect(html).toContain("if(id==='ownership'){const i=dataOrder.indexOf('accountSerial')");
  });
  it('匯入表頭公/私/公私/ownership 等效，預覽與模板下載含公/私', () => {
    expect(html).toContain("ownership: ['公/私', '公私', 'ownership']");
    expect(html).toContain("ownership:'公/私'");
    expect(html).toContain('<th class="px-3 py-2 text-left font-semibold text-gray-600">公/私</th>');
  });
});
