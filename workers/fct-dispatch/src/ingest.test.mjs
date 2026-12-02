import { strict as assert } from 'node:assert';
import * as XLSX from 'xlsx';
import worker from './index.js';
import {
  ingestKeyOk,
  looksLikeZipXlsx,
  decodeBase64,
  extractBase64FromEnvelope,
  normalizeIngestJson,
  latestPayloadFromRows
} from './ingest.js';
import {
  WORKER_FIELDS,
  DISPATCH_SHEET,
  aoaToWorkerRows,
  xlsxBytesToRows,
  sheetNameSpan,
  selectSheetNames,
  addDaysISO,
  pacificTodayISO,
  isoToExcelSerial,
  ROW_WINDOW_DAYS,
  isHeaderRow,
  rowDateBanner
} from './xlsx-rows.js';
import { commitIngest, rowsBeforeWindow, KV_LATEST } from './ingest.js';

const INGEST_KEY = 'test-ingest-key-not-for-prod';
const READ_KEY = 'test-read-key-not-for-prod';
const ORIGIN = 'https://fct-dispatch.jamesgrunsky.workers.dev';
const TODAY = pacificTodayISO(new Date());
const RECENT_ISO = addDaysISO(TODAY, -1);
const RECENT_SERIAL = isoToExcelSerial(RECENT_ISO);

function mockEnv(){
  const store = new Map();
  return {
    INGEST_KEY,
    READ_KEY,
    DISPATCH: {
      get: async (k) => (store.has(k) ? store.get(k) : null),
      put: async (k, v) => { store.set(k, v); },
      delete: async (k) => { store.delete(k); }
    },
    _store: store
  };
}

function blankNine(origin){
  return ['', '', '', origin, '', '', '', '', ''];
}

function buildDispatchXlsx(){
  const aoa = [
    ['Time', 'PO / Rel #', 'Driver', 'Grower / Origin', 'FB #', 'Commodity', 'Truck', 'Status', 'Extra'],
    blankNine(RECENT_SERIAL),
    ['', '', '', 'D.P. LATHROP', '', '', '', '', ''],
    ['9am', '75811-49', 'SAL', 'PNG', '192563', 'Barley-1850', '64/65', 'DELIVERED', ''],
    ['0.25', '75575-106', 'RAFA', 'PNG', '192886', 'Fava Beans-1623', '49/50', 'DELIVERED', '346-14']
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, DISPATCH_SHEET);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['ignore']]), 'Other');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return Buffer.from(buf);
}

async function call(env, path, opts){
  const options = Object.assign({ method: 'GET' }, opts || {});
  if(options.method === 'GET' && (path === '/latest' || path.indexOf('/latest?') === 0)){
    options.headers = Object.assign({ 'X-FCT-Read-Key': READ_KEY }, options.headers || {});
  }
  const res = await worker.fetch(new Request(ORIGIN + path, options), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch(_){}
  return { status: res.status, text, json, headers: res.headers };
}

{
  assert.equal(WORKER_FIELDS.join(','), 'time,po,driver,origin,fb,commodity,truck,status,extra');
  const mapped = aoaToWorkerRows([['9am', '1', 'SAL', 'PNG', '192563', 'Barley', '64/65', 'DELIVERED', 'x']]);
  assert.equal(mapped[0].po, '1');
  assert.equal(mapped[0].extra, 'x');
}

{
  const req = { headers: { get: k => k === 'X-FCT-Key' ? INGEST_KEY : null } };
  assert.equal(ingestKeyOk(req, { INGEST_KEY }), true);
  assert.equal(ingestKeyOk({ headers: { get: () => null } }, { INGEST_KEY }), false);
  assert.equal(ingestKeyOk(req, { INGEST_KEY: '' }), false);
  assert.equal(ingestKeyOk({ headers: { get: () => 'nope' } }, { INGEST_KEY }), false);
}

{
  const rows = [{ time: '6am', po: '1', driver: 'HUGO', origin: 'PNG', fb: '1', commodity: 'Corn', truck: '1', status: 'DELIVERED', extra: '' }];
  const a = normalizeIngestJson({ rows });
  assert.equal(a.kind, 'rows');
  assert.equal(a.source, 'json');
  assert.equal(a.rows.length, 1);
  const b = normalizeIngestJson({ value: rows });
  assert.equal(b.kind, 'rows');
  assert.equal(b.rows[0].po, '1');
  const c = normalizeIngestJson(rows);
  assert.equal(c.kind, 'rows');
}

{
  assert.equal(normalizeIngestJson({ hello: 1 }).kind, 'bad');
  assert.equal(normalizeIngestJson(null).kind, 'bad');
  assert.equal(normalizeIngestJson({ hello: 1 }).error, 'no_rows_or_file');
}

{
  const p = latestPayloadFromRows([{ po: '1' }, { po: '2' }]);
  assert.equal(p.rowCount, 2);
  assert.ok(p.ingestedAt);
  assert.equal(p.rows[1].po, '2');
  assert.equal(Object.prototype.hasOwnProperty.call(p, 'format'), false);
}

{
  const xlsx = buildDispatchXlsx();
  assert.ok(looksLikeZipXlsx(xlsx));
  const b64 = xlsx.toString('base64');
  assert.ok(extractBase64FromEnvelope({ $content: b64 }).length > 20);
  assert.ok(extractBase64FromEnvelope({ fileContent: b64 }).length > 20);
  assert.ok(extractBase64FromEnvelope({ body: { $content: b64 } }).length > 20);
  assert.ok(extractBase64FromEnvelope({ fileContent: { $content: b64, '$content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } }).length > 20);

  const n = normalizeIngestJson({
    '$content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    $content: b64,
    fileName: '2026 FCT Dispatch Log.xlsx'
  });
  assert.equal(n.kind, 'rows');
  assert.equal(n.source, 'xlsx');
  assert.equal(n.sheet, '2026');
  assert.ok(n.rows.length >= 4);
  assert.equal(n.rows[0].time, 'Time');
  assert.equal(n.rows[1].origin, String(RECENT_SERIAL));
  assert.equal(n.rows[2].origin, 'D.P. LATHROP');
  assert.equal(n.rows[3].driver, 'SAL');
  assert.equal(n.rows[3].fb, '192563');
  assert.equal(n.rows[4].time, '0.25');
  assert.equal(n.rows[4].extra, '346-14');

  const decoded = decodeBase64(b64);
  assert.ok(looksLikeZipXlsx(decoded));
}

{
  const env = mockEnv();
  const rows = [
    { time: 'Time', po: 'PO / Rel #', driver: 'Driver', origin: 'Grower / Origin', fb: 'FB #', commodity: 'x', truck: '', status: '', extra: '' },
    { time: '', po: '', driver: '', origin: '46023', fb: '', commodity: '', truck: '', status: '', extra: '' },
    { time: '9am', po: '75811-49', driver: 'SAL', origin: 'PNG', fb: '192563', commodity: 'Barley-1850', truck: '64/65', status: 'DELIVERED', extra: '' }
  ];
  const posted = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify({ rows })
  });
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.json.ok, true);
  assert.equal(posted.json.rowCount, 3);
  assert.ok(posted.json.ingestedAt);
  assert.equal(JSON.stringify(posted.json).includes(INGEST_KEY), false);

  const latest = await call(env, '/latest');
  assert.equal(latest.status, 200);
  assert.equal(latest.json.rowCount, 3);
  assert.equal(latest.json.rows[2].driver, 'SAL');
  assert.ok(latest.headers.get('Access-Control-Allow-Origin') === '*');
}

{
  const env = mockEnv();
  const valueRows = [{ time: '1pm', po: '2', driver: 'JOEL', origin: 'PNG', fb: '9', commodity: 'Barley', truck: '', status: '', extra: '' }];
  const posted = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify({ value: valueRows })
  });
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.json.rowCount, 1);
}

{
  const env = mockEnv();
  const xlsx = buildDispatchXlsx();
  const envelope = {
    '$content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    $content: xlsx.toString('base64')
  };
  const posted = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify(envelope)
  });
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.json.ok, true);
  assert.ok(posted.json.rowCount >= 4, 'xlsx ingest should return rowCount');
  assert.equal(JSON.stringify(posted.json).includes(INGEST_KEY), false);

  const latest = await call(env, '/latest');
  assert.equal(latest.status, 200);
  assert.equal(latest.json.rows[3].po, '75811-49');
  assert.equal(latest.json.rows[1].origin, String(RECENT_SERIAL));
}

{
  const env = mockEnv();
  const xlsx = buildDispatchXlsx();
  const posted = await call(env, '/ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'X-FCT-Key': INGEST_KEY
    },
    body: xlsx
  });
  assert.equal(posted.status, 200, posted.text);
  assert.ok(posted.json.rowCount >= 4);
}

{
  const env = mockEnv();
  const xlsx = buildDispatchXlsx();
  const posted = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify({ body: { $content: xlsx.toString('base64'), fileName: '2026 FCT Dispatch Log.xlsx' } })
  });
  assert.equal(posted.status, 200, posted.text);
  assert.ok(posted.json.rowCount >= 4);
}

{
  const env = mockEnv();
  const bad = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: '{not json'
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'bad_json');
  assert.equal(JSON.stringify(bad.json).includes(INGEST_KEY), false);
}

{
  const env = mockEnv();
  const unauth = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ po: '1' }] })
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.json.error, 'unauthorized');
}

{
  const env = mockEnv();
  const latest = await call(env, '/latest');
  assert.equal(latest.status, 404);
  const health = await call(env, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  const opt = await call(env, '/ingest', { method: 'OPTIONS' });
  assert.ok(opt.status === 200 || opt.status === 204);
  assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
}

{
  const env = mockEnv();
  const junk = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify({ hello: 1 })
  });
  assert.equal(junk.status, 400);

  const notXlsx = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify({
      '$content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      $content: Buffer.from('this is not an xlsx file at all!!').toString('base64')
    })
  });
  assert.equal(notXlsx.status, 400);
  assert.equal(notXlsx.json.error, 'bad_xlsx');
}

{
  const env = mockEnv();
  const denied = await worker.fetch(new Request(ORIGIN + '/latest'), env);
  assert.equal(denied.status, 401);
}

{
  assert.equal(ROW_WINDOW_DAYS, 60);
  const today = TODAY;
  const start = addDaysISO(today, -ROW_WINDOW_DAYS);
  assert.equal(sheetNameSpan('2026', today), null);
  assert.equal(sheetNameSpan('Other', today), null);
  const week = sheetNameSpan('Week of ' + addDaysISO(today, -14), today);
  assert.ok(week && week.start <= addDaysISO(today, -14) && week.end >= addDaysISO(today, -14));
  const old = sheetNameSpan('Week of ' + addDaysISO(today, -200), today);
  assert.ok(old && old.end < start);
  const picked = selectSheetNames(
    ['Week of ' + addDaysISO(today, -200), '2026', 'Week of ' + addDaysISO(today, -7), 'Dec 15'],
    start,
    today
  );
  assert.ok(picked.parsed.indexOf('Week of ' + addDaysISO(today, -7)) >= 0);
  assert.ok(picked.skipped.indexOf('Week of ' + addDaysISO(today, -200)) >= 0);
  assert.ok(picked.skipped.indexOf('2026') >= 0);
}

{
  const oldISO = addDaysISO(TODAY, -200);
  const futureISO = addDaysISO(TODAY, 5);
  const oldName = 'Week of ' + oldISO;
  const recentName = 'Week of ' + RECENT_ISO;
  const futureName = 'Week of ' + futureISO;
  const wb = XLSX.utils.book_new();
  const header = ['Time', 'PO / Rel #', 'Driver', 'Grower / Origin', 'FB #', 'Commodity', 'Truck', 'Status', 'Extra'];
  function daySheet(iso, po){
    return [
      header,
      blankNine(isoToExcelSerial(iso)),
      ['', '', '', 'D.P. LATHROP', '', '', '', '', ''],
      ['9am', po, 'SAL', 'PNG', '192563', 'Fish & Chips', '64/65', 'DELIVERED', '']
    ];
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(daySheet(oldISO, 'OLD-SHEET')), oldName);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['notes']]), 'Notes');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(daySheet(RECENT_ISO, 'NEW-SHEET')), recentName);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(daySheet(futureISO, 'FUTURE-SHEET')), futureName);
  const buf = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true }));
  const parsed = xlsxBytesToRows(buf);
  assert.ok(parsed.stats.sheetsSkipped.indexOf(oldName) >= 0);
  assert.ok(parsed.stats.sheetsSkipped.indexOf('Notes') >= 0);
  assert.ok(parsed.stats.sheetsParsed.indexOf(recentName) >= 0);
  assert.ok(parsed.stats.sheetsParsed.indexOf(futureName) >= 0);
  assert.ok(parsed.stats.skippedBytes > 0);
  const streamed = parsed.stats.streamed.join(' ');
  assert.equal(streamed.indexOf('sheet1.xml') >= 0, false);
  const pos = parsed.rows.map(r => r.po);
  assert.equal(pos.indexOf('OLD-SHEET'), -1);
  assert.ok(pos.indexOf('NEW-SHEET') >= 0);
  assert.ok(pos.indexOf('FUTURE-SHEET') >= 0);
  assert.equal(parsed.rows.find(r => r.po === 'NEW-SHEET').commodity, 'Fish & Chips');
  assert.ok(parsed.stats.maxChunk < 512 * 1024);
}

{
  const env = mockEnv();
  const oldISO = addDaysISO(TODAY, -200);
  const oldSerial = String(isoToExcelSerial(oldISO));
  const seeded = await call(env, '/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-FCT-Key': INGEST_KEY },
    body: JSON.stringify({ rows: [
      { time: 'Time', po: 'PO / Rel #', driver: 'Driver', origin: 'Grower / Origin', fb: '', commodity: '', truck: '', status: '', extra: '' },
      { time: '', po: '', driver: '', origin: oldSerial, fb: '', commodity: '', truck: '', status: '', extra: '' },
      { time: '6am', po: 'OLD-KV', driver: 'HUGO', origin: 'PNG', fb: '1', commodity: 'Corn', truck: '1', status: 'DELIVERED', extra: '' }
    ] })
  });
  assert.equal(seeded.status, 200, seeded.text);
  const xlsx = buildDispatchXlsx();
  const posted = await call(env, '/ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'X-FCT-Key': INGEST_KEY
    },
    body: xlsx
  });
  assert.equal(posted.status, 200, posted.text);
  const latest = await call(env, '/latest');
  assert.equal(latest.status, 200, latest.text);
  assert.equal(latest.json.rowCount, latest.json.rows.length);
  assert.equal(Object.keys(latest.json).join(','), 'rows,ingestedAt,rowCount');
  const pos = latest.json.rows.map(r => r.po);
  assert.ok(pos.indexOf('OLD-KV') >= 0, 'older KV rows stay on /latest');
  assert.ok(pos.indexOf('75811-49') >= 0);
  assert.ok(pos.indexOf('OLD-KV') < pos.indexOf('75811-49'));
  assert.equal(latest.json.rows.filter(isHeaderRow).length, 1);
  const again = await call(env, '/ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'X-FCT-Key': INGEST_KEY
    },
    body: xlsx
  });
  assert.equal(again.status, 200, again.text);
  const latest2 = await call(env, '/latest');
  assert.equal(latest2.json.rows.filter(r => r.po === 'OLD-KV').length, 1);
  assert.equal(latest2.json.rowCount, latest.json.rowCount);
}

{
  const env = mockEnv();
  const dayA = addDaysISO(TODAY, -10);
  const dayB = addDaysISO(TODAY, -1);
  const header = { time: 'Time', po: 'PO / Rel #', driver: 'Driver', origin: 'Grower / Origin', fb: '', commodity: '', truck: '', status: '', extra: '' };
  const banner = iso => ({ time: '', po: '', driver: '', origin: String(isoToExcelSerial(iso)), fb: '', commodity: '', truck: '', status: '', extra: '' });
  const load = (po, time) => ({ time: time, po: po, driver: 'SAL', origin: 'PNG', fb: '1', commodity: 'Corn', truck: '1', status: 'DELIVERED', extra: '' });
  await commitIngest(env, {
    kind: 'rows', source: 'xlsx', windowStart: dayA, stats: {},
    rows: [header, banner(dayA), load('KEEP-A', '6am'), banner(dayB), load('DROP-B', '7am')]
  });
  await commitIngest(env, {
    kind: 'rows', source: 'xlsx', windowStart: dayB, stats: {},
    rows: [header, banner(dayB), load('NEW-B', '8am')]
  });
  const latest = JSON.parse(env._store.get(KV_LATEST));
  const pos = latest.rows.map(r => r.po);
  assert.ok(pos.indexOf('KEEP-A') >= 0);
  assert.ok(pos.indexOf('NEW-B') >= 0);
  assert.equal(pos.indexOf('DROP-B'), -1);
  assert.equal(rowDateBanner(latest.rows.find(r => r.origin === String(isoToExcelSerial(dayA)))), dayA);
  assert.equal(latest.rowCount, latest.rows.length);
  const aged = rowsBeforeWindow(latest.rows, dayB);
  assert.ok(aged.some(r => r.po === 'KEEP-A'));
  assert.equal(aged.some(r => r.po === 'NEW-B'), false);
}

console.log('ingest.test.mjs ok');
