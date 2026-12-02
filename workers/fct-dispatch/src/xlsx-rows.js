/* Dispatch workbook → GET /latest row objects.
 *
 * Power Automate posts the whole OneDrive xlsx (~15k board rows across
 * weekly/daily tabs). SheetJS used to inflate every sheet into a cell
 * object graph and blow the Workers 128 MB isolate (error 1102) even on
 * the Paid plan's 30s CPU budget. There is no [limits] cpu_ms override.
 *
 * This reader:
 *   - reads the zip central directory and inflates only workbook.xml,
 *     the rels, the sheets inside the row window, and sharedStrings
 *   - streams each chosen part (fflate Inflate chunks). Old sheets are
 *     never decompressed.
 *   - walks rows as they arrive and keeps only the window (plus future
 *     dates). Shared strings are resolved for kept cells only.
 *
 * Column order matches the calc: time, po, driver, origin, fb, commodity,
 * truck, status, extra. Values stay raw text (Excel serials included) so
 * parseDispatchRows / parseCellDate / fmtSheetTime keep working.
 *
 * ROW_WINDOW_DAYS is 60. Month-to-date is at most 31 days, week-to-date
 * is 7, calibration push uses at most 14, and preloads sit in the future.
 * Sixty days leaves room for late edits on the recent board. Older days
 * stay in KV (see ingest.js) because the day picker and the seasonal
 * year-to-date mix read every date /latest returns.
 */
import { Inflate } from 'fflate';

export const WORKER_FIELDS = ['time', 'po', 'driver', 'origin', 'fb', 'commodity', 'truck', 'status', 'extra'];
export const DISPATCH_SHEET = '2026';
export const DEFAULT_XLSX_NAME = '2026 FCT Dispatch Log.xlsx';
export const ROW_WINDOW_DAYS = 60;

const MONTH = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

function p2(n){ return (n < 10 ? '0' : '') + n; }

export function pacificTodayISO(now){
  const d = now ? new Date(now) : new Date();
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(d);
  } catch(_){
    return d.toISOString().slice(0, 10);
  }
}

export function addDaysISO(iso, days){
  const [y, m, d] = String(iso || '').split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days));
  return dt.toISOString().slice(0, 10);
}

export function windowStartISO(now){
  return addDaysISO(pacificTodayISO(now), -ROW_WINDOW_DAYS);
}

function ymd(y, m, d){
  if(m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if(dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/* Excel day-zero is 1899-12-30; 25569 is the Unix epoch serial. UTC, same
   as the calc's excelSerialToDate, so Pacific doesn't shift the banner. */
export function excelSerialToISO(serial){
  const n = Number(serial);
  if(!(n > 32874 && n < 73415)) return null;
  const dt = new Date((n - 25569) * 86400 * 1000);
  if(isNaN(dt.getTime())) return null;
  const y = dt.getUTCFullYear();
  if(y < 1990 || y > 2100) return null;
  return y + '-' + p2(dt.getUTCMonth() + 1) + '-' + p2(dt.getUTCDate());
}

export function isoToExcelSerial(iso){
  const [y, m, d] = String(iso).split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000 + 25569);
}

/* Same acceptance rules as index.html parseCellDate. */
export function parseCellDate(v){
  if(v == null || v === '') return null;
  if(typeof v === 'number') return excelSerialToISO(v);
  const s = String(v).trim();
  if(/^\d{5}(\.\d+)?$/.test(s)){
    const n = Number(s);
    if(n > 32874 && n < 73415) return excelSerialToISO(n);
    return null;
  }
  let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if(m){
    const y = +m[1];
    if(y >= 1990 && y <= 2100) return ymd(y, +m[2], +m[3]);
  }
  m = s.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if(m){
    const mo = +m[1], da = +m[2];
    let yr = +m[3];
    if(yr < 100) yr += 2000;
    if(mo >= 1 && mo <= 12 && da >= 1 && da <= 31 && yr >= 1990 && yr <= 2100) return ymd(yr, mo, da);
  }
  return null;
}

function monthNum(token){
  return MONTH[String(token || '').toLowerCase().slice(0, 3)] || 0;
}

function inferYear(month, day, todayISO){
  const y = Number(String(todayISO).slice(0, 4));
  let iso = ymd(y, month, day);
  if(iso && iso > addDaysISO(todayISO, 180)) iso = ymd(y - 1, month, day);
  return iso;
}

function isoWeekStart(year, week){
  const jan4 = Date.UTC(year, 0, 4);
  const dow = new Date(jan4).getUTCDay() || 7;
  const monday = jan4 - (dow - 1) * 86400000 + (week - 1) * 7 * 86400000;
  return new Date(monday).toISOString().slice(0, 10);
}

/* Dates named by a sheet tab. Excel forbids / \ ? * [ ] : in the name,
   so tabs look like "2026-12-01", "Dec 1", "12-01", "Week of 11-24". */
export function sheetNameSpan(name, todayISO){
  const raw = String(name || '').trim();
  if(!raw) return null;
  const weekNum = raw.match(/^(?:week|wk|w)\s*0*(\d{1,2})$/i);
  if(weekNum){
    const w = Number(weekNum[1]);
    if(w < 1 || w > 53) return null;
    const year = Number(String(todayISO).slice(0, 4));
    let start = isoWeekStart(year, w);
    if(start > addDaysISO(todayISO, 180)) start = isoWeekStart(year - 1, w);
    return { start: start, end: addDaysISO(start, 6) };
  }
  const dates = datesInSheetName(raw, todayISO);
  if(!dates.length) return null;
  let start = dates[0];
  let end = dates[dates.length - 1];
  if(end < start){ const t = start; start = end; end = t; }
  if(dates.length === 1 && /week\s+of/i.test(raw)) end = addDaysISO(start, 6);
  return { start: start, end: end };
}

function datesInSheetName(raw, todayISO){
  const hits = [];
  const take = (re, build) => {
    re.lastIndex = 0;
    let m;
    while((m = re.exec(raw))){
      const iso = build(m);
      if(!iso) continue;
      hits.push({ iso: iso, from: m.index, to: m.index + m[0].length });
    }
  };
  take(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g, m => ymd(+m[1], +m[2], +m[3]));
  take(/\b(\d{1,2})[.\-](\d{1,2})[.\-](20\d{2})\b/g, m => ymd(+m[3], +m[1], +m[2]));
  take(/\b(\d{1,2})[.\-](\d{1,2})[.\-](\d{2})\b/g, m => {
    let y = +m[3];
    if(y < 100) y += 2000;
    return ymd(y, +m[1], +m[2]);
  });
  take(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:\s*,?\s*(20\d{2}))?\b/ig, m => {
    const mo = monthNum(m[1]);
    if(m[3]) return ymd(+m[3], mo, +m[2]);
    return inferYear(mo, +m[2], todayISO);
  });
  take(/\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:\s+(20\d{2}))?\b/ig, m => {
    const mo = monthNum(m[2]);
    if(m[3]) return ymd(+m[3], mo, +m[1]);
    return inferYear(mo, +m[1], todayISO);
  });
  take(/\b(\d{1,2})[.\-](\d{1,2})\b/g, m => inferYear(+m[1], +m[2], todayISO));
  hits.sort((a, b) => a.from - b.from || (b.to - b.from) - (a.to - a.from));
  const kept = [];
  let cover = -1;
  for(let i = 0; i < hits.length; i++){
    const h = hits[i];
    if(h.from < cover) continue;
    kept.push(h.iso);
    cover = h.to;
  }
  return kept;
}

/* Dated tabs inside the window are the board. A lone "2026" (or the
   first sheet) is the fallback when the file is still one log. */
export function selectSheetNames(names, windowStart, todayISO){
  const dated = [];
  const undated = [];
  for(let i = 0; i < names.length; i++){
    const span = sheetNameSpan(names[i], todayISO);
    if(span) dated.push({ name: names[i], index: i, span: span });
    else undated.push({ name: names[i], index: i });
  }
  const inWindow = dated.filter(d => d.span.end >= windowStart);
  const parsed = [];
  const skipped = [];
  if(inWindow.length){
    inWindow.sort((a, b) => a.span.start < b.span.start ? -1 : a.span.start > b.span.start ? 1 : a.index - b.index);
    const keep = new Set();
    for(let i = 0; i < inWindow.length; i++){
      parsed.push(inWindow[i].name);
      keep.add(inWindow[i].name);
    }
    for(let i = 0; i < names.length; i++){
      if(!keep.has(names[i])) skipped.push(names[i]);
    }
    return { parsed: parsed, skipped: skipped };
  }
  let chosen = null;
  for(let i = 0; i < undated.length; i++){
    if(undated[i].name === DISPATCH_SHEET){ chosen = undated[i]; break; }
  }
  if(!chosen) chosen = undated[0] || null;
  if(!chosen && dated.length){
    chosen = dated.slice().sort((a, b) => a.span.end < b.span.end ? 1 : a.span.end > b.span.end ? -1 : b.index - a.index)[0];
  }
  if(chosen) parsed.push(chosen.name);
  for(let i = 0; i < names.length; i++){
    if(!chosen || names[i] !== chosen.name) skipped.push(names[i]);
  }
  return { parsed: parsed, skipped: skipped };
}

export function cellToText(v){
  if(v == null || v === '') return '';
  if(typeof v === 'number' && !Number.isFinite(v)) return '';
  return String(v);
}

export function aoaToWorkerRows(aoa){
  return (Array.isArray(aoa) ? aoa : []).map(row => {
    const r = Array.isArray(row) ? row : [];
    const obj = {};
    for(let i = 0; i < WORKER_FIELDS.length; i++) obj[WORKER_FIELDS[i]] = cellToText(r[i]);
    return obj;
  });
}

export function isHeaderRow(row){
  if(!row) return false;
  return /^time$/i.test(String(row.time || '').trim()) && /driver/i.test(String(row.driver || '').trim());
}

function filledFields(row){
  let n = 0;
  for(let i = 0; i < WORKER_FIELDS.length; i++){
    if(String(row[WORKER_FIELDS[i]] == null ? '' : row[WORKER_FIELDS[i]]).trim() !== '') n++;
  }
  return n;
}

/* Date banner the calc walker would latch onto. Shared-string indexes are
   not dates; callers resolve those before asking. */
export function rowDateBanner(row){
  if(!row) return null;
  const origin = row.origin;
  const direct = parseCellDate(origin);
  if(direct) return direct;
  if(filledFields(row) > 2) return null;
  for(let i = 0; i < WORKER_FIELDS.length; i++){
    const d = parseCellDate(row[WORKER_FIELDS[i]]);
    if(d) return d;
  }
  return null;
}

function normZip(name){
  return String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function joinZip(baseFile, target){
  const t = normZip(target);
  if(target && String(target).replace(/\\/g, '/').charAt(0) === '/') return t;
  const dir = normZip(baseFile).split('/').slice(0, -1);
  const parts = t.split('/');
  for(let i = 0; i < parts.length; i++){
    const part = parts[i];
    if(!part || part === '.') continue;
    if(part === '..') dir.pop();
    else dir.push(part);
  }
  return dir.join('/');
}

function u16(b, o){ return b[o] | (b[o + 1] << 8); }
function u32(b, o){
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function u64(b, o){
  return Number(new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0, true));
}

function zip64Extra(extra, flags){
  let o = 0;
  while(o + 4 <= extra.length){
    const id = u16(extra, o);
    const sz = u16(extra, o + 2);
    const body = extra.subarray(o + 4, o + 4 + sz);
    o += 4 + sz;
    if(id !== 1) continue;
    let p = 0;
    const out = {};
    if(flags.uncomp && p + 8 <= body.length){ out.uncomp = u64(body, p); p += 8; }
    if(flags.comp && p + 8 <= body.length){ out.comp = u64(body, p); p += 8; }
    if(flags.local && p + 8 <= body.length){ out.local = u64(body, p); p += 8; }
    return out;
  }
  return null;
}

function listEntries(b){
  let eocd = -1;
  const min = Math.max(0, b.length - 22 - 65536);
  for(let i = b.length - 22; i >= min; i--){
    if(b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06){ eocd = i; break; }
  }
  if(eocd < 0) throw new Error('bad_xlsx');
  let count = u16(b, eocd + 8);
  let cdOff = u32(b, eocd + 16);
  if(count === 0xffff || cdOff === 0xffffffff){
    const loc = eocd - 20;
    if(loc < 0 || u32(b, loc) !== 0x07064b50) throw new Error('bad_xlsx');
    const z64 = u64(b, loc + 8);
    if(u32(b, z64) !== 0x06064b50) throw new Error('bad_xlsx');
    count = u64(b, z64 + 32);
    cdOff = u64(b, z64 + 48);
  }
  const entries = [];
  let o = cdOff;
  for(let n = 0; n < count; n++){
    if(o + 46 > b.length || u32(b, o) !== 0x02014b50) throw new Error('bad_xlsx');
    const method = u16(b, o + 10);
    let compSize = u32(b, o + 20);
    let uncompSize = u32(b, o + 24);
    const nameLen = u16(b, o + 28);
    const extraLen = u16(b, o + 30);
    const commentLen = u16(b, o + 32);
    let localOff = u32(b, o + 42);
    const name = new TextDecoder('utf-8').decode(b.subarray(o + 46, o + 46 + nameLen));
    const extra = b.subarray(o + 46 + nameLen, o + 46 + nameLen + extraLen);
    const flags = {
      uncomp: uncompSize === 0xffffffff,
      comp: compSize === 0xffffffff,
      local: localOff === 0xffffffff
    };
    if(flags.uncomp || flags.comp || flags.local){
      const z = zip64Extra(extra, flags);
      if(!z) throw new Error('bad_xlsx');
      if(flags.uncomp) uncompSize = z.uncomp;
      if(flags.comp) compSize = z.comp;
      if(flags.local) localOff = z.local;
    }
    entries.push({
      name: normZip(name),
      method: method,
      compSize: compSize,
      uncompSize: uncompSize,
      localOff: localOff
    });
    o += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function findEntry(entries, name){
  const n = normZip(name);
  const lower = n.toLowerCase();
  for(let i = 0; i < entries.length; i++) if(entries[i].name === n) return entries[i];
  for(let i = 0; i < entries.length; i++) if(entries[i].name.toLowerCase() === lower) return entries[i];
  return null;
}

function entryBytes(zip, entry){
  const o = entry.localOff;
  if(o + 30 > zip.length || u32(zip, o) !== 0x04034b50) throw new Error('bad_xlsx');
  const nameLen = u16(zip, o + 26);
  const extraLen = u16(zip, o + 28);
  const start = o + 30 + nameLen + extraLen;
  const end = start + entry.compSize;
  if(end > zip.length) throw new Error('bad_xlsx');
  return zip.subarray(start, end);
}

function inflateEntry(zip, entry, stats, onChunk){
  const comp = entryBytes(zip, entry);
  stats.streamed.push(entry.name);
  const note = (chunk) => {
    const n = chunk ? chunk.length : 0;
    if(n > stats.maxChunk) stats.maxChunk = n;
    stats.bytesStreamed += n;
  };
  if(entry.method === 0){
    const STEP = 32 * 1024;
    if(!comp.length){ note(comp); onChunk(comp, true); return; }
    for(let i = 0; i < comp.length; i += STEP){
      const end = Math.min(comp.length, i + STEP);
      const slice = comp.subarray(i, end);
      note(slice);
      onChunk(slice, end === comp.length);
    }
    return;
  }
  if(entry.method !== 8) throw new Error('bad_xlsx');
  const inf = new Inflate();
  let failed = null;
  inf.ondata = (chunk, final) => {
    if(failed) return;
    note(chunk);
    try { onChunk(chunk || new Uint8Array(0), !!final); }
    catch(e){ failed = e; }
  };
  const STEP = 16 * 1024;
  if(!comp.length){ onChunk(new Uint8Array(0), true); return; }
  for(let i = 0; i < comp.length && !failed; i += STEP){
    const end = Math.min(comp.length, i + STEP);
    inf.push(comp.subarray(i, end), end === comp.length);
  }
  if(failed) throw failed;
}

function streamText(zip, entry, stats, onText){
  const dec = new TextDecoder('utf-8');
  inflateEntry(zip, entry, stats, (chunk, final) => {
    const text = dec.decode(chunk, { stream: !final });
    if(text) onText(text);
    if(final){
      const tail = dec.decode();
      if(tail) onText(tail);
    }
  });
}

function readEntryText(zip, entry, stats){
  let out = '';
  streamText(zip, entry, stats, (text) => { out += text; });
  return out;
}

function indexTag(s, from, tag){
  const needle = '<' + tag;
  let i = from;
  while(i < s.length){
    const at = s.indexOf(needle, i);
    if(at < 0) return -1;
    const n = s.charCodeAt(at + needle.length);
    /* End of this chunk: the tag may still be incomplete. */
    if(Number.isNaN(n)) return at;
    if(n === 32 || n === 62 || n === 47 || n === 9 || n === 10 || n === 13) return at;
    i = at + needle.length;
  }
  return -1;
}

function drainTagged(carry, tag, onInner, final){
  const close = '</' + tag + '>';
  /* Keep a split "<row" / "<si" across inflate chunks. tag.length drops the '<'. */
  const keep = tag.length + 1;
  let i = 0;
  while(i < carry.length){
    const at = indexTag(carry, i, tag);
    if(at < 0) return final ? '' : carry.slice(Math.max(0, carry.length - keep));
    const gt = carry.indexOf('>', at);
    if(gt < 0) return carry.slice(at);
    if(carry.charCodeAt(gt - 1) === 47){
      onInner('', carry.slice(at, gt + 1));
      i = gt + 1;
      continue;
    }
    const end = carry.indexOf(close, gt);
    if(end < 0) return final ? '' : carry.slice(at);
    onInner(carry.slice(gt + 1, end), carry.slice(at, gt + 1));
    i = end + close.length;
  }
  return '';
}

function streamRows(zip, entry, stats, onRow){
  let carry = '';
  streamText(zip, entry, stats, (text) => {
    carry += text;
    carry = drainTagged(carry, 'row', (inner, open) => {
      const n = open.length + inner.length;
      if(n > stats.maxCarry) stats.maxCarry = n;
      onRow(inner);
    }, false);
  });
  drainTagged(carry, 'row', (inner) => onRow(inner), true);
}

function attr(open, name){
  const key = name + '=';
  const at = open.indexOf(key);
  if(at < 0) return '';
  const q = open.charAt(at + key.length);
  if(q !== '"' && q !== "'") return '';
  const end = open.indexOf(q, at + key.length + 1);
  if(end < 0) return '';
  return open.slice(at + key.length + 1, end);
}

function decodeXml(s){
  if(!s || s.indexOf('&') < 0) return s || '';
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e) => {
    if(e === 'amp') return '&';
    if(e === 'lt') return '<';
    if(e === 'gt') return '>';
    if(e === 'quot') return '"';
    if(e === 'apos') return "'";
    if(e.charAt(1) === 'x') return String.fromCodePoint(parseInt(e.slice(2), 16));
    return String.fromCodePoint(parseInt(e.slice(1), 10));
  });
}

function concatT(xml){
  const stripped = xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
  let out = '';
  let i = 0;
  while(i < stripped.length){
    const at = indexTag(stripped, i, 't');
    if(at < 0) break;
    const gt = stripped.indexOf('>', at);
    if(gt < 0) break;
    if(stripped.charCodeAt(gt - 1) === 47){ i = gt + 1; continue; }
    const end = stripped.indexOf('</t>', gt);
    if(end < 0) break;
    out += stripped.slice(gt + 1, end);
    i = end + 4;
  }
  return decodeXml(out);
}

function textOf(xml, tag){
  const at = indexTag(xml, 0, tag);
  if(at < 0) return '';
  const gt = xml.indexOf('>', at);
  if(gt < 0 || xml.charCodeAt(gt - 1) === 47) return '';
  const end = xml.indexOf('</' + tag + '>', gt);
  if(end < 0) return '';
  return xml.slice(gt + 1, end);
}

function colIndex(ref){
  let n = 0;
  for(let i = 0; i < ref.length; i++){
    const c = ref.charCodeAt(i);
    if(c >= 65 && c <= 90) n = n * 26 + (c - 64);
    else if(c >= 97 && c <= 122) n = n * 26 + (c - 96);
    else break;
  }
  return n - 1;
}

function cellValue(t, inner){
  if(t === 'inlineStr') return concatT(inner);
  if(t === 's'){
    const v = textOf(inner, 'v').trim();
    if(!v) return '';
    const n = Number(v);
    return Number.isFinite(n) ? n : '';
  }
  if(t === 'e') return '';
  return decodeXml(textOf(inner, 'v'));
}

function fillCells(rowXml, cells){
  for(let i = 0; i < WORKER_FIELDS.length; i++) cells[i] = '';
  let filled = 0;
  let auto = 0;
  let i = 0;
  while(i < rowXml.length){
    const at = indexTag(rowXml, i, 'c');
    if(at < 0) break;
    const gt = rowXml.indexOf('>', at);
    if(gt < 0) break;
    const open = rowXml.slice(at, gt + 1);
    let inner = '';
    let next = gt + 1;
    if(rowXml.charCodeAt(gt - 1) !== 47){
      const end = rowXml.indexOf('</c>', gt);
      if(end < 0) break;
      inner = rowXml.slice(gt + 1, end);
      next = end + 4;
    }
    const ref = attr(open, 'r');
    let col;
    if(ref){ col = colIndex(ref); auto = col + 1; }
    else col = auto++;
    if(col >= 0 && col < WORKER_FIELDS.length){
      const val = cellValue(attr(open, 't'), inner);
      cells[col] = val === 0 ? 0 : (val || '');
      if(cells[col] !== '') filled++;
    }
    i = next;
  }
  return filled;
}

function snapshot(cells){
  const row = {};
  for(let i = 0; i < WORKER_FIELDS.length; i++){
    const v = cells[i];
    row[WORKER_FIELDS[i]] = (v == null || v === '') ? '' : v;
  }
  return row;
}

function collectNeed(cells, need){
  for(let i = 0; i < cells.length; i++){
    if(typeof cells[i] === 'number') need.add(cells[i]);
  }
}

function resolveMaybe(v, bannerMap){
  if(typeof v === 'number'){
    if(!bannerMap) return null;
    return bannerMap.get(v) || '';
  }
  return v == null ? '' : String(v);
}

/* Returns a date, or unresolved when a sparse shared-string cell might
   be a text date banner we have not loaded yet. */
function dateFromCells(cells, filled, bannerMap){
  const origin = cells[3];
  if(typeof origin !== 'number'){
    const d = parseCellDate(origin);
    if(d) return { date: d };
  } else if(filled <= 2){
    if(!bannerMap) return { unresolved: true, ss: origin };
    const d = parseCellDate(bannerMap.get(origin) || '');
    if(d) return { date: d };
  }
  if(filled <= 2){
    for(let i = 0; i < cells.length; i++){
      const v = cells[i];
      if(typeof v === 'number'){
        if(!bannerMap) return { unresolved: true, ss: v };
        const d = parseCellDate(bannerMap.get(v) || '');
        if(d) return { date: d };
      } else {
        const d = parseCellDate(v);
        if(d) return { date: d };
      }
    }
  }
  return {};
}

function scanSheet(zip, entry, opts){
  const cells = new Array(WORKER_FIELDS.length);
  const rows = [];
  const need = new Set();
  const bannerNeed = new Set();
  let cur = '';
  let unresolved = false;
  let rowsScanned = 0;
  streamRows(zip, entry, opts.stats, (rowXml) => {
    rowsScanned++;
    if((rowsScanned & 511) === 0) sampleHeap(opts.stats);
    if(unresolved && !opts.bannerMap){
      const filled = fillCells(rowXml, cells);
      const info = dateFromCells(cells, filled, null);
      if(info.unresolved && info.ss != null) bannerNeed.add(info.ss);
      return;
    }
    const filled = fillCells(rowXml, cells);
    const info = dateFromCells(cells, filled, opts.bannerMap || null);
    if(info.unresolved){
      unresolved = true;
      if(info.ss != null) bannerNeed.add(info.ss);
      return;
    }
    if(info.date) cur = info.date;
    if(cur && cur < opts.windowStart) return;
    rows.push(snapshot(cells));
    collectNeed(cells, need);
  });
  return { rows: rows, need: need, bannerNeed: bannerNeed, unresolved: unresolved, rowsScanned: rowsScanned };
}

function loadSharedStrings(zip, entry, need, stats){
  const map = new Map();
  if(!entry || !need || !need.size) return map;
  let max = -1;
  need.forEach(n => { if(n > max) max = n; });
  let idx = 0;
  let carry = '';
  let stop = false;
  streamText(zip, entry, stats, (text) => {
    if(stop) return;
    carry += text;
    carry = drainTagged(carry, 'si', (inner) => {
      if(stop) return;
      if(need.has(idx)) map.set(idx, concatT(inner));
      idx++;
      if(idx > max) stop = true;
    }, false);
  });
  if(!stop){
    drainTagged(carry, 'si', (inner) => {
      if(idx > max) return;
      if(need.has(idx)) map.set(idx, concatT(inner));
      idx++;
    }, true);
  }
  return map;
}

function resolveRow(row, map){
  const out = {};
  for(let i = 0; i < WORKER_FIELDS.length; i++){
    const k = WORKER_FIELDS[i];
    const v = row[k];
    if(typeof v === 'number') out[k] = map.get(v) || '';
    else out[k] = v == null ? '' : String(v);
  }
  return out;
}

function dropExtraHeaders(rows){
  const out = [];
  let seen = false;
  for(let i = 0; i < rows.length; i++){
    if(isHeaderRow(rows[i])){
      if(seen) continue;
      seen = true;
    }
    out.push(rows[i]);
  }
  return out;
}

function parseSheetList(xml){
  const sheets = [];
  let carry = xml;
  drainTagged(carry, 'sheet', (inner, open) => {
    const name = decodeXml(attr(open, 'name'));
    const rid = attr(open, 'r:id') || attr(open, 'id');
    if(name) sheets.push({ name: name, rid: rid });
  }, true);
  return sheets;
}

function parseRels(xml){
  const map = new Map();
  drainTagged(xml, 'Relationship', (inner, open) => {
    const id = attr(open, 'Id');
    const type = attr(open, 'Type');
    const target = attr(open, 'Target');
    if(id && type.indexOf('/worksheet') >= 0) map.set(id, decodeXml(target));
  }, true);
  return map;
}

function sampleHeap(stats){
  if(typeof process !== 'undefined' && process.memoryUsage){
    const h = process.memoryUsage().heapUsed;
    if(h > stats.peakHeap) stats.peakHeap = h;
  }
}

function emptyStats(){
  return {
    sheetsParsed: [],
    sheetsSkipped: [],
    streamed: [],
    rowsScanned: 0,
    rowsEmitted: 0,
    sharedStringsKept: 0,
    skippedBytes: 0,
    sheetBytesStreamed: 0,
    maxChunk: 0,
    maxCarry: 0,
    bytesStreamed: 0,
    peakHeap: 0,
    heapAtStart: 0
  };
}

export function xlsxBytesToRows(bytes, opts){
  const now = opts && opts.now ? new Date(opts.now) : new Date();
  const today = pacificTodayISO(now);
  const windowStart = opts && opts.windowStart ? opts.windowStart : windowStartISO(now);
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const stats = emptyStats();
  sampleHeap(stats);
  stats.heapAtStart = stats.peakHeap;
  const entries = listEntries(u8);
  const wbEntry = findEntry(entries, 'xl/workbook.xml');
  if(!wbEntry) throw new Error('no_sheets');
  const relEntry = findEntry(entries, 'xl/_rels/workbook.xml.rels');
  const wbXml = readEntryText(u8, wbEntry, stats);
  const relXml = relEntry ? readEntryText(u8, relEntry, stats) : '';
  const sheets = parseSheetList(wbXml);
  if(!sheets.length) throw new Error('no_sheets');
  const rels = parseRels(relXml);
  const sel = selectSheetNames(sheets.map(s => s.name), windowStart, today);
  stats.sheetsParsed = sel.parsed.slice();
  stats.sheetsSkipped = sel.skipped.slice();
  const byName = new Map();
  for(let i = 0; i < sheets.length; i++) byName.set(sheets[i].name, sheets[i]);
  const skippedSet = new Set(sel.skipped);
  for(let i = 0; i < sheets.length; i++){
    if(!skippedSet.has(sheets[i].name)) continue;
    const target = rels.get(sheets[i].rid);
    if(!target) continue;
    const entry = findEntry(entries, joinZip('xl/workbook.xml', target));
    if(entry) stats.skippedBytes += entry.uncompSize || 0;
  }
  const sst = findEntry(entries, 'xl/sharedStrings.xml');
  const kept = [];
  const need = new Set();
  for(let s = 0; s < sel.parsed.length; s++){
    const sh = byName.get(sel.parsed[s]);
    const target = sh && rels.get(sh.rid);
    if(!target) throw new Error('no_sheet');
    const entry = findEntry(entries, joinZip('xl/workbook.xml', target));
    if(!entry) throw new Error('no_sheet');
    const streamedBefore = stats.bytesStreamed;
    let pass = scanSheet(u8, entry, { windowStart: windowStart, bannerMap: null, stats: stats });
    if(pass.unresolved){
      const bannerMap = loadSharedStrings(u8, sst, pass.bannerNeed, stats);
      pass = scanSheet(u8, entry, { windowStart: windowStart, bannerMap: bannerMap, stats: stats });
    }
    for(let r = 0; r < pass.rows.length; r++) kept.push(pass.rows[r]);
    pass.need.forEach(n => need.add(n));
    stats.sheetBytesStreamed += stats.bytesStreamed - streamedBefore;
    stats.rowsScanned += pass.rowsScanned;
    sampleHeap(stats);
  }
  const stringMap = loadSharedStrings(u8, sst, need, stats);
  stats.sharedStringsKept = stringMap.size;
  const resolved = [];
  for(let i = 0; i < kept.length; i++) resolved.push(resolveRow(kept[i], stringMap));
  const rows = dropExtraHeaders(resolved);
  stats.rowsEmitted = rows.length;
  sampleHeap(stats);
  return {
    rows: rows,
    sheetName: sel.parsed.length === 1 ? sel.parsed[0] : sel.parsed.join(', '),
    fileName: DEFAULT_XLSX_NAME,
    windowStart: windowStart,
    today: today,
    stats: stats
  };
}
