// 总表回收站恢复子进程：把回收站里的行补回已保存的总表 xlsx（流式读写），更新行数并刷新分类计数。
// 按表头名对齐列：删除后总表重新上传过、列顺序变了也能对上；文件里已经有的 SKU 不重复补。
//
// 由 routes/adminProducts.js 通过 child_process.fork 启动，IPC 通信：
//   收到 { type:'restore', country, filePath|null, items:[{ sku, header, row }] }（header/row 是 JSON 字符串）
//   回发 { type:'progress', rows } / { type:'done', rows, added } / { type:'error', error }
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const ExcelJS = require('exceljs');
const { refreshCategoryStats } = require('../categoryStats');
const { normalizeHeader, cellText, matchSku } = require('./masterImport');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'erp.db');

// 旧表头下的一行 → 按当前表头的列位置重排（同名列按出现次序一一对应）
function remap(oldHeader, oldRow, curHeader) {
  if (!Array.isArray(oldHeader) || !oldHeader.length) return oldRow;
  const pos = new Map();
  curHeader.forEach((v, c) => {
    const n = normalizeHeader(cellText(v));
    if (!n) return;
    if (!pos.has(n)) pos.set(n, []);
    pos.get(n).push(c);
  });
  const used = new Map();
  const out = [];
  oldHeader.forEach((v, c) => {
    const n = normalizeHeader(cellText(v));
    const list = pos.get(n);
    if (!n || !list) return;
    const k = used.get(n) || 0;
    used.set(n, k + 1);
    if (k < list.length && oldRow[c] != null) out[list[k]] = oldRow[c];
  });
  return out;
}

async function appendRows(filePath, items, send) {
  const tmpPath = `${filePath}.restore-${Date.now()}.xlsx`;
  try {
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(filePath, {
      sharedStrings: 'cache', styles: 'ignore', hyperlinks: 'ignore', worksheets: 'emit',
    });
    const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: tmpPath, useStyles: false, useSharedStrings: false });
    let skuCol = -1, kept = 0, scanned = 0, header = [], added = 0;
    const present = new Set();
    for await (const ws of reader) {
      const out = writer.addWorksheet(ws.name || 'Sheet1');
      for await (const row of ws) {
        if (skuCol < 0) {
          scanned++;
          row.eachCell({ includeEmpty: false }, (cell, c) => { if (skuCol < 0 && matchSku(normalizeHeader(cell.value))) skuCol = c; });
          if (skuCol >= 0) header = row.values;
          out.addRow(row.values).commit();
          if (skuCol < 0 && scanned >= 25) throw new Error('未找到 SKU 列，总表文件未修改');
          continue;
        }
        const sku = cellText(row.getCell(skuCol).value).trim();
        if (sku) { present.add(sku); kept++; }
        out.addRow(row.values).commit();
        if (kept % 20000 === 0) send({ type: 'progress', rows: kept });
      }
      if (skuCol < 0) throw new Error('未找到 SKU 列，总表文件未修改');
      for (const it of items) {
        if (present.has(it.sku)) continue;
        let h = null, r = null;
        try { h = JSON.parse(it.header); r = JSON.parse(it.row); } catch { continue; }
        if (!Array.isArray(r)) continue;
        const vals = remap(h, r, header);
        if (!vals[skuCol]) vals[skuCol] = it.sku;
        out.addRow(vals).commit();
        present.add(it.sku);
        kept++; added++;
      }
      await out.commit();
      break; // 总表只读第一个工作表（与导入一致）
    }
    await writer.commit();
    fs.renameSync(tmpPath, filePath);
    return { kept, added };
  } catch (e) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw e;
  }
}

async function run({ country, filePath, items }) {
  const send = (m) => { if (process.send) process.send(m); };
  try {
    let res = null;
    if (filePath && items && items.length) res = await appendRows(filePath, items, send);
    const db = new Database(DB_PATH);
    db.pragma('busy_timeout = 30000');
    if (res) db.prepare('UPDATE country_master_uploads SET rows_count = ? WHERE country = ?').run(res.kept, country);
    refreshCategoryStats(db, country);
    const rows = db.prepare('SELECT rows_count FROM country_master_uploads WHERE country = ?').get(country)?.rows_count || 0;
    db.close();
    send({ type: 'done', rows, added: res ? res.added : 0 });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (msg) => { if (msg && msg.type === 'restore') run(msg); });

module.exports = { remap };
