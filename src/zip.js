// 串流 zip 寫出器：邊產生邊送出，不把整個檔案放在記憶體裡（Worker 每個 isolate 只有 128MB）。
// 每個檔案以 deflate 壓縮（平台內建的 CompressionStream），檔名為 UTF-8，大小與 CRC 寫在檔案後的 data descriptor。

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(crc, buf) {
  let c = ~crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const enc = new TextEncoder();

function dosTime(d) {
  // 以台北時間記錄（與原本 Mac mini 上產生的檔案一致）
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const time = (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | (t.getUTCSeconds() >> 1);
  const date = ((t.getUTCFullYear() - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate();
  return [time, date];
}

export class ZipStream {
  constructor() {
    const ts = new TransformStream();
    this.readable = ts.readable;
    this.w = ts.writable.getWriter();
    this.offset = 0;
    this.entries = [];
    [this.time, this.date] = dosTime(new Date());
  }

  async raw(bytes) {
    this.offset += bytes.length;
    await this.w.write(bytes);
  }

  // source：字串、Uint8Array，或產生字串／Uint8Array 的 async iterable
  async add(name, source) {
    const nb = enc.encode(name);
    const head = new Uint8Array(30 + nb.length);
    const v = new DataView(head.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 0x0808, true);        // bit 3：data descriptor；bit 11：UTF-8 檔名
    v.setUint16(8, 8, true);             // deflate
    v.setUint16(10, this.time, true);
    v.setUint16(12, this.date, true);
    v.setUint16(26, nb.length, true);
    head.set(nb, 30);
    const start = this.offset;
    await this.raw(head);

    const cs = new CompressionStream('deflate-raw');
    const cw = cs.writable.getWriter();
    let csize = 0;
    const pump = (async () => {
      const r = cs.readable.getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        csize += value.length;
        await this.raw(value);
      }
    })();
    let crc = 0, usize = 0;
    const put = async (chunk) => {
      const b = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
      if (!b.length) return;
      crc = crc32(crc, b);
      usize += b.length;
      await cw.write(b);
    };
    try {
      if (typeof source === 'string' || source instanceof Uint8Array) await put(source);
      else for await (const ch of source) await put(ch);
      await cw.close();
    } catch (e) {
      try { await cw.abort(e); } catch (_) { /* ignore */ }
      throw e;
    }
    await pump;

    const dd = new Uint8Array(16);
    const dv = new DataView(dd.buffer);
    dv.setUint32(0, 0x08074b50, true);
    dv.setUint32(4, crc, true);
    dv.setUint32(8, csize, true);
    dv.setUint32(12, usize, true);
    await this.raw(dd);
    this.entries.push({ nb, crc, csize, usize, start });
  }

  async finish() {
    const cdStart = this.offset;
    for (const e of this.entries) {
      const b = new Uint8Array(46 + e.nb.length);
      const v = new DataView(b.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true);
      v.setUint16(6, 20, true);
      v.setUint16(8, 0x0808, true);
      v.setUint16(10, 8, true);
      v.setUint16(12, this.time, true);
      v.setUint16(14, this.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, e.csize, true);
      v.setUint32(24, e.usize, true);
      v.setUint16(28, e.nb.length, true);
      v.setUint32(42, e.start, true);
      b.set(e.nb, 46);
      await this.raw(b);
    }
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, this.entries.length, true);
    v.setUint16(10, this.entries.length, true);
    v.setUint32(12, this.offset - cdStart, true);
    v.setUint32(16, cdStart, true);
    await this.raw(end);
    await this.w.close();
  }

  async fail(e) {
    try { await this.w.abort(e); } catch (_) { /* ignore */ }
  }
}

// 把小字串累積成約 64KB 再送出，減少壓縮串流的呼叫次數
export async function* buffered(gen, size = 65536) {
  let buf = [], n = 0;
  for await (const s of gen) {
    buf.push(s);
    n += s.length;
    if (n >= size) {
      yield buf.join('');
      buf = [];
      n = 0;
    }
  }
  if (buf.length) yield buf.join('');
}

// ---------- CSV（與 Python csv 模組預設格式相同：必要時加引號、\r\n 換行） ----------
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'boolean' ? (v ? 'True' : 'False') : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function csvLine(row) {
  return row.map(csvCell).join(',') + '\r\n';
}

export async function* csvGen(head, rows) {
  yield '\ufeff' + csvLine(head);
  for await (const r of rows) yield csvLine(r);
}

// ---------- Excel（.xlsx，與原本以標準函式庫產生的格式相同） ----------
function colName(n) {
  let s = '';
  n += 1;
  while (n) {
    const r = (n - 1) % 26;
    n = Math.floor((n - 1) / 26);
    s = String.fromCharCode(65 + r) + s;
  }
  return s;
}
const BAD = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

function xcell(ref, v, head) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'boolean') v = v ? 1 : 0;
  if (typeof v === 'number' && !head) {
    if (Number.isNaN(v)) return '';
    const s = Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6);
    return `<c r="${ref}"><v>${s}</v></c>`;
  }
  let t = String(v).replace(BAD, '');
  if (t.length > 32767) t = t.slice(0, 32700) + '…（已截斷）';
  t = t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<c r="${ref}" t="inlineStr"${head ? ' s="1"' : ''}><is><t xml:space="preserve">${t}</t></is></c>`;
}

async function* sheetGen(head, rows) {
  yield '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>';
  yield '<row r="1">' + head.map((h, k) => xcell(colName(k) + '1', h, true)).join('') + '</row>';
  let r = 2;
  for await (const row of rows) {
    yield `<row r="${r}">` + row.map((v, k) => xcell(colName(k) + r, v, false)).join('') + '</row>';
    r++;
  }
  yield '</sheetData></worksheet>';
}

// tables：[{name, head, rows}]，rows 為（async）iterable；每張表依序產生，不同時放在記憶體
export async function writeXlsx(zip, tables) {
  const n = tables.length;
  const names = tables.map((t) => t.name.slice(0, 31));
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  await zip.add('[Content_Types].xml', X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>');
  await zip.add('_rels/.rels', X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  await zip.add('xl/workbook.xml', X + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    names.map((nm, i) => `<sheet name="${nm}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>');
  await zip.add('xl/_rels/workbook.xml.rels', X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  await zip.add('xl/styles.xml', X + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  for (let i = 0; i < n; i++) {
    await zip.add(`xl/worksheets/sheet${i + 1}.xml`, buffered(sheetGen(tables[i].head, tables[i].rows)));
  }
}
