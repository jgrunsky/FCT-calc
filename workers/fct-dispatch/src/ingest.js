/* POST /ingest body → { rows } for GET /latest.
 *
 * Accepts:
 *   1. Office Script JSON  { rows: [...] } or { value: [...] } (or a top-level array)
 *   2. Power Automate / OneDrive Get file content envelopes
 *      ($content / fileContent / body base64 xlsx)
 *   3. Raw xlsx bytes (PK zip magic)
 *
 * Never log or return the ingest key.
 */
import {
  xlsxBytesToRows,
  DEFAULT_XLSX_NAME,
  isHeaderRow,
  rowDateBanner
} from './xlsx-rows.js';

export const KV_LATEST = 'latest';
/* Older-than-window rows, kept as a JSON array string so the next ingest
   does not JSON.parse or re-stringify the whole history. */
export const KV_ARCHIVE = 'ingest-archive';
export const KV_META = 'ingest-meta';
/* Previous in-window rows only (small). The next day's window slides
   forward and graduates the day that aged out of this blob. */
export const KV_WINDOW = 'ingest-window';

export function ingestKeyOk(request, env){
  const key = request.headers.get('X-FCT-Key');
  const expected = env && env.INGEST_KEY;
  return !!(expected && key === expected);
}

export function looksLikeZipXlsx(bytes){
  if(!bytes || bytes.length < 4) return false;
  return bytes[0] === 0x50 && bytes[1] === 0x4b; // PK
}

export function decodeBase64(b64){
  const clean = String(b64 || '').replace(/\s+/g, '').replace(/^data:[^;]+;base64,/i, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function asObj(v){
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function longString(v){
  return (typeof v === 'string' && v.replace(/\s+/g, '').length > 20) ? v : '';
}

/* OneDrive Get file content / HTTP body wrappers used by Flow 1. */
export function extractBase64FromEnvelope(body){
  if(typeof body === 'string') return longString(body);
  const o = asObj(body);
  if(!o) return '';
  const fileContent = o.fileContent;
  const inner = asObj(o.body);
  const nestedFile = asObj(fileContent);
  return longString(o.$content)
    || longString(o.fileBase64)
    || longString(o.file_content)
    || longString(o.contentBytes)
    || longString(typeof fileContent === 'string' ? fileContent : '')
    || longString(nestedFile && nestedFile.$content)
    || longString(nestedFile && nestedFile.contentBytes)
    || longString(typeof o.body === 'string' ? o.body : '')
    || longString(inner && inner.$content)
    || longString(inner && inner.fileBase64)
    || longString(inner && inner.contentBytes)
    || longString(inner && typeof inner.fileContent === 'string' ? inner.fileContent : '')
    || longString(asObj(inner && inner.fileContent) && asObj(inner.fileContent).$content)
    || '';
}

export function envelopeFileName(body){
  const o = asObj(body) || {};
  const inner = asObj(o.body) || {};
  const fileContent = asObj(o.fileContent) || {};
  return o.fileName || o.name || o.file_name
    || fileContent.fileName
    || inner.fileName
    || DEFAULT_XLSX_NAME;
}

function asRows(raw){
  return Array.isArray(raw) ? raw : null;
}

export function rowsFromXlsxBytes(bytes, fileName){
  const parsed = xlsxBytesToRows(bytes);
  return {
    kind: 'rows',
    source: 'xlsx',
    rows: parsed.rows,
    fileName: fileName || parsed.fileName,
    sheet: parsed.sheetName,
    windowStart: parsed.windowStart,
    stats: parsed.stats
  };
}

/* Rows whose banner date is strictly before windowStart. Header and
   not-yet-dated preamble stay out so the fresh parse can own them. */
export function rowsBeforeWindow(rows, windowStart){
  const aged = [];
  let cur = '';
  const list = Array.isArray(rows) ? rows : [];
  for(let i = 0; i < list.length; i++){
    const row = list[i];
    if(isHeaderRow(row)) continue;
    const banner = rowDateBanner(row);
    if(banner) cur = banner;
    if(cur && cur < windowStart) aged.push(row);
  }
  return aged;
}

function concatJsonArrays(parts){
  const bodies = [];
  for(let i = 0; i < parts.length; i++){
    const p = parts[i];
    if(!p || p === '[]') continue;
    bodies.push(p.charAt(0) === '[' ? p.slice(1, -1) : p);
  }
  if(!bodies.length) return '[]';
  return '[' + bodies.join(',') + ']';
}

function splitHeader(rows){
  if(rows.length && isHeaderRow(rows[0])) return { header: rows[0], rest: rows.slice(1) };
  return { header: null, rest: rows };
}

export function latestBody(archiveJson, archiveCount, freshRows, ingestedAt){
  const fresh = Array.isArray(freshRows) ? freshRows : [];
  if(!archiveCount){
    const payload = {
      rows: fresh,
      ingestedAt: ingestedAt,
      rowCount: fresh.length
    };
    return { body: JSON.stringify(payload), rowCount: payload.rowCount };
  }
  const split = splitHeader(fresh);
  const parts = [];
  if(split.header) parts.push(JSON.stringify([split.header]));
  parts.push(archiveJson || '[]');
  if(split.rest.length) parts.push(JSON.stringify(split.rest));
  const rowsJson = concatJsonArrays(parts);
  const rowCount = (split.header ? 1 : 0) + archiveCount + split.rest.length;
  const body = '{"rows":' + rowsJson + ',"ingestedAt":' + JSON.stringify(ingestedAt) + ',"rowCount":' + rowCount + '}';
  return { body: body, rowCount: rowCount };
}

async function kvDel(kv, key){
  if(kv && typeof kv.delete === 'function') await kv.delete(key);
}

export function normalizeIngestJson(body){
  if(typeof body === 'string'){
    const b64 = longString(body);
    if(!b64) return { kind: 'bad', error: 'bad_json' };
    try {
      const bytes = decodeBase64(b64);
      if(!looksLikeZipXlsx(bytes)) return { kind: 'bad', error: 'bad_xlsx' };
      return rowsFromXlsxBytes(bytes, DEFAULT_XLSX_NAME);
    } catch(_){
      return { kind: 'bad', error: 'bad_xlsx' };
    }
  }
  if(body == null) return { kind: 'bad', error: 'bad_json' };

  const b64 = extractBase64FromEnvelope(body);
  if(b64){
    try {
      const bytes = decodeBase64(b64);
      if(!looksLikeZipXlsx(bytes)) return { kind: 'bad', error: 'bad_xlsx' };
      return rowsFromXlsxBytes(bytes, envelopeFileName(body));
    } catch(_){
      return { kind: 'bad', error: 'bad_xlsx' };
    }
  }

  const rows = asRows(body.rows)
    || asRows(body.value)
    || (asObj(body.body) && (asRows(body.body.rows) || asRows(body.body.value)))
    || (Array.isArray(body) ? body : null);
  if(rows){
    return {
      kind: 'rows',
      source: 'json',
      rows,
      fileName: (asObj(body) && (body.fileName || body.name)) || 'worker · /latest'
    };
  }
  return { kind: 'bad', error: 'no_rows_or_file' };
}

export async function readIngestRequest(request){
  const buf = new Uint8Array(await request.arrayBuffer());
  if(looksLikeZipXlsx(buf)){
    try {
      const cd = request.headers.get('Content-Disposition') || '';
      const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
      const fileName = (m && m[1])
        ? decodeURIComponent(m[1].replace(/"/g, ''))
        : DEFAULT_XLSX_NAME;
      return rowsFromXlsxBytes(buf, fileName);
    } catch(_){
      return { kind: 'bad', error: 'bad_xlsx' };
    }
  }
  let text;
  try {
    text = new TextDecoder().decode(buf).replace(/^\uFEFF/, '').trim();
  } catch(_){
    return { kind: 'bad', error: 'bad_json' };
  }
  if(!text) return { kind: 'bad', error: 'bad_json' };
  let body;
  try {
    body = JSON.parse(text);
  } catch(_){
    return { kind: 'bad', error: 'bad_json' };
  }
  return normalizeIngestJson(body);
}

export function latestPayloadFromRows(rows){
  const list = Array.isArray(rows) ? rows : [];
  return {
    rows: list,
    ingestedAt: new Date().toISOString(),
    rowCount: list.length
  };
}

/* xlsx ingest keeps rows older than the parse window from the previous
   snapshot. JSON ingest (Office Script) still replaces the snapshot. */
export async function commitIngest(env, parsed){
  const ingestedAt = new Date().toISOString();
  const kv = env && env.DISPATCH;
  if(!kv) throw new Error('no_kv');
  if(!parsed || parsed.source !== 'xlsx'){
    const payload = latestPayloadFromRows(parsed && parsed.rows);
    payload.ingestedAt = ingestedAt;
    await kv.put(KV_LATEST, JSON.stringify(payload));
    await kvDel(kv, KV_ARCHIVE);
    await kvDel(kv, KV_META);
    await kvDel(kv, KV_WINDOW);
    return {
      ingestedAt: payload.ingestedAt,
      rowCount: payload.rowCount,
      freshRows: payload.rowCount,
      archiveRows: 0,
      sheetsParsed: 0,
      sheetsSkipped: 0,
      rowsScanned: 0,
      maxChunk: 0
    };
  }
  const fresh = Array.isArray(parsed.rows) ? parsed.rows : [];
  const windowStart = parsed.windowStart || '';
  const stats = parsed.stats || {};
  let archiveJson = '[]';
  let archiveCount = 0;
  const metaRaw = await kv.get(KV_META);
  if(metaRaw){
    let meta = {};
    try { meta = JSON.parse(metaRaw) || {}; } catch(_){ meta = {}; }
    archiveCount = Number(meta.archiveCount) || 0;
    archiveJson = (await kv.get(KV_ARCHIVE)) || '[]';
    const through = meta.archiveThrough || '';
    if(through && windowStart && through < windowStart){
      const windowRaw = await kv.get(KV_WINDOW);
      if(windowRaw){
        let prevWindow = [];
        try { prevWindow = JSON.parse(windowRaw) || []; } catch(_){ prevWindow = []; }
        const aged = rowsBeforeWindow(prevWindow, windowStart);
        if(aged.length){
          archiveJson = concatJsonArrays([archiveJson, JSON.stringify(aged)]);
          archiveCount += aged.length;
        }
      }
    }
  } else {
    const prevRaw = await kv.get(KV_LATEST);
    if(prevRaw){
      let prevRows = [];
      try {
        const prev = JSON.parse(prevRaw);
        prevRows = prev && Array.isArray(prev.rows) ? prev.rows : [];
      } catch(_){ prevRows = []; }
      const aged = rowsBeforeWindow(prevRows, windowStart);
      archiveJson = JSON.stringify(aged);
      archiveCount = aged.length;
    }
  }
  const built = latestBody(archiveJson, archiveCount, fresh, ingestedAt);
  const windowJson = JSON.stringify(fresh);
  await kv.put(KV_ARCHIVE, archiveCount ? archiveJson : '[]');
  await kv.put(KV_WINDOW, windowJson);
  await kv.put(KV_LATEST, built.body);
  await kv.put(KV_META, JSON.stringify({
    archiveThrough: windowStart,
    archiveCount: archiveCount
  }));
  return {
    ingestedAt: ingestedAt,
    rowCount: built.rowCount,
    freshRows: fresh.length,
    archiveRows: archiveCount,
    sheetsParsed: stats.sheetsParsed ? stats.sheetsParsed.length : 0,
    sheetsSkipped: stats.sheetsSkipped ? stats.sheetsSkipped.length : 0,
    rowsScanned: stats.rowsScanned || 0,
    maxChunk: stats.maxChunk || 0
  };
}
