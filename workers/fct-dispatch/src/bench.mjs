/* Synthetic workbook benchmark. No customer data.
 *
 * Two shapes, each about 20k board rows:
 *   1. Many weekly tabs (the growing OneDrive file). Old tabs must not
 *      be inflated.
 *   2. One "2026" log. The sheet is streamed; only the 60-day window
 *      is kept.
 *
 * Peak heap is sampled inside the parser (no full-sheet string, no
 * SheetJS cell graph). maxChunk is the largest inflate output buffer.
 * Run `npm run bench` for a GC'd heap delta. `npm test` runs this too.
 */
import { strict as assert } from 'node:assert';
import * as XLSX from 'xlsx';
import {
  xlsxBytesToRows,
  addDaysISO,
  pacificTodayISO,
  isoToExcelSerial,
  ROW_WINDOW_DAYS
} from './xlsx-rows.js';

const TODAY = pacificTodayISO(new Date());
const HEADER = ['Time', 'PO / Rel #', 'Driver', 'Grower / Origin', 'FB #', 'Commodity', 'Truck', 'Status', 'Extra'];

function mb(n){ return (n / (1024 * 1024)); }

function heap(){
  return process.memoryUsage();
}

function appendWeek(wb, cursor, loadsPerDay, state){
  const aoa = [HEADER];
  for(let day = 0; day < 7; day++){
    const iso = addDaysISO(cursor, day);
    aoa.push(['', '', '', isoToExcelSerial(iso), '', '', '', '', '']);
    aoa.push(['', '', '', 'D.P. LATHROP', '', '', '', '', '']);
    state.rows += 2;
    for(let n = 0; n < loadsPerDay; n++){
      aoa.push(['9am', 'PO-' + state.rows, 'SAL', 'PNG', String(100000 + state.rows), 'Barley', '64/65', 'DELIVERED', '']);
      state.rows++;
    }
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Week of ' + cursor);
}

/* Most rows sit on old weekly tabs. The open window is the last 60 days
   plus two future weeks — the shape of the live book, not a pile of
   empty future tabs. */
function buildWeekBook(){
  const wb = XLSX.utils.book_new();
  const state = { rows: 0 };
  let cursor = addDaysISO(TODAY, -7 * 60);
  const windowEdge = addDaysISO(TODAY, -ROW_WINDOW_DAYS - 7);
  while(cursor < windowEdge){
    appendWeek(wb, cursor, 56, state);
    cursor = addDaysISO(cursor, 7);
  }
  cursor = addDaysISO(TODAY, -ROW_WINDOW_DAYS);
  const last = addDaysISO(TODAY, 14);
  while(cursor <= last){
    appendWeek(wb, cursor, 40, state);
    cursor = addDaysISO(cursor, 7);
  }
  const buf = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true }));
  return { buf: buf, rows: state.rows, sheets: wb.SheetNames.length };
}

function buildYearBook(){
  const aoa = [HEADER];
  const origin = addDaysISO(TODAY, -400);
  let rows = 1;
  let day = 0;
  while(rows < 20000){
    const iso = addDaysISO(origin, day);
    aoa.push(['', '', '', isoToExcelSerial(iso), '', '', '', '', '']);
    aoa.push(['', '', '', 'D.P. RIPON', '', '', '', '', '']);
    rows += 2;
    day++;
    for(let n = 0; n < 48 && rows < 20000; n++){
      aoa.push(['0.25', 'Y-' + rows, 'RAFA', 'PNG', String(200000 + rows), 'Fava', '49/50', 'DELIVERED', 'x']);
      rows++;
    }
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '2026');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['ignore']]), 'Notes');
  const buf = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true }));
  return { buf: buf, rows: rows };
}

function measure(label, buf){
  if(typeof global.gc === 'function') global.gc();
  const before = heap();
  const t0 = performance.now();
  const parsed = xlsxBytesToRows(buf);
  const ms = performance.now() - t0;
  const after = heap();
  const peakDelta = Math.max(0, parsed.stats.peakHeap - before.heapUsed);
  const endDelta = Math.max(0, after.heapUsed - before.heapUsed);
  const retained = JSON.stringify(parsed.rows).length;
  const report = {
    label: label,
    zipBytes: buf.length,
    ms: Math.round(ms * 10) / 10,
    rowsScanned: parsed.stats.rowsScanned,
    rowsEmitted: parsed.stats.rowsEmitted,
    sheetsParsed: parsed.stats.sheetsParsed.length,
    sheetsSkipped: parsed.stats.sheetsSkipped.length,
    skippedBytes: parsed.stats.skippedBytes,
    bytesStreamed: parsed.stats.bytesStreamed,
    sheetBytesStreamed: parsed.stats.sheetBytesStreamed,
    maxChunk: parsed.stats.maxChunk,
    maxCarry: parsed.stats.maxCarry,
    sharedStringsKept: parsed.stats.sharedStringsKept,
    retainedJsonBytes: retained,
    peakHeapDeltaMB: Math.round(mb(peakDelta) * 100) / 100,
    endHeapDeltaMB: Math.round(mb(endDelta) * 100) / 100,
    rssMB: Math.round(mb(after.rss) * 10) / 10
  };
  console.log(JSON.stringify(report));
  return { report: report, parsed: parsed };
}

function sheetJsHeap(buf){
  if(typeof global.gc === 'function') global.gc();
  const before = heap().heapUsed;
  const t0 = performance.now();
  const wb = XLSX.read(buf, { type: 'array', cellDates: false, raw: true });
  const ms = performance.now() - t0;
  const after = heap().heapUsed;
  const names = wb.SheetNames.length;
  console.log(JSON.stringify({
    label: 'sheetjs-read',
    ms: Math.round(ms * 10) / 10,
    sheets: names,
    heapDeltaMB: Math.round(mb(Math.max(0, after - before)) * 100) / 100
  }));
  return wb;
}

const week = buildWeekBook();
console.log('built weekly workbook rows=' + week.rows + ' sheets=' + week.sheets + ' zip=' + week.buf.length);
const weekRun = measure('weekly-tabs', week.buf);
assert.ok(week.rows >= 20000);
assert.ok(weekRun.report.rowsScanned > 0);
assert.ok(weekRun.report.rowsScanned < week.rows);
assert.ok(weekRun.report.sheetsSkipped > weekRun.report.sheetsParsed, 'old weekly tabs must be skipped');
assert.ok(weekRun.report.skippedBytes > weekRun.report.sheetBytesStreamed, 'old tabs are not inflated');
assert.ok(weekRun.report.rowsEmitted < 8000);
assert.ok(weekRun.report.maxChunk < 512 * 1024, 'inflate chunk ' + weekRun.report.maxChunk);
assert.ok(weekRun.report.peakHeapDeltaMB < 64, 'peak heap delta ' + weekRun.report.peakHeapDeltaMB);
assert.ok(weekRun.report.rowsEmitted < week.rows / 2);
assert.ok(weekRun.report.ms < 5000);

const year = buildYearBook();
console.log('built year sheet rows=' + year.rows + ' zip=' + year.buf.length);
const yearRun = measure('single-sheet', year.buf);
assert.ok(year.rows >= 20000);
assert.ok(yearRun.report.rowsScanned >= year.rows - 5);
assert.ok(yearRun.report.rowsEmitted < yearRun.report.rowsScanned / 3);
assert.ok(yearRun.report.rowsEmitted > 0);
assert.equal(yearRun.report.sheetsParsed, 1);
assert.ok(yearRun.report.sheetsSkipped >= 1);
assert.ok(yearRun.report.maxChunk < 512 * 1024, 'inflate chunk ' + yearRun.report.maxChunk);
assert.ok(yearRun.report.peakHeapDeltaMB < 64, 'peak heap delta ' + yearRun.report.peakHeapDeltaMB);
assert.ok(yearRun.report.ms < 5000);
assert.ok(yearRun.parsed.rows.some(r => r.po && r.po.charAt(0) === 'Y'));

sheetJsHeap(week.buf);

console.log('bench.mjs ok windowDays=' + ROW_WINDOW_DAYS);
