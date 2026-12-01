'use strict';
// Mail parsing for Missive: .eml (MIME) and .msg (Outlook, a Compound File). No DOM needed, so it also runs under Node for tests.
//   MailParse.parse(bytes, fileName) -> { kind, subject, from, to, cc, bcc, replyTo, date, messageId, html, text, attachments, inline }
//   attachments: [{ name, type, bytes, cid, note }]   (note is set when the bytes could not be read)
//   inline:      Map(lowercased content-id -> { type, bytes })   (pictures the HTML refers to as cid:...)
(function (root) {
  const bin = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };
  const toBytes = s => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; };
  const fromB64 = s => toBytes(atob(s.replace(/[^A-Za-z0-9+/]/g, '')));
  const fromQP = s => toBytes(s.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
  const fromQ = s => toBytes(s.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));

  // Bytes to text in a named charset. Unknown or broken charsets fall back to UTF-8, then Windows-1252, so something readable always comes out.
  function decodeText(u8, cs) {
    cs = String(cs || 'utf-8').trim().replace(/^"|"$/g, '').toLowerCase();
    if (cs === 'utf8' || cs === 'unknown-8bit' || cs === 'x-unknown') cs = 'utf-8';
    try { return new TextDecoder(cs).decode(u8); } catch {}
    try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch {}
    return new TextDecoder('windows-1252').decode(u8);
  }
  const utf8OrNull = u8 => { try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch { return null; } };

  // ---------- Headers ----------
  // RFC 2047 words (=?utf-8?B?...?=). Raw 8-bit text between them is read as UTF-8 when it is valid UTF-8.
  function decodeHeader(raw) {
    raw = String(raw || '').replace(/(\?=)\s+(?==\?)/g, '$1');
    return raw.split(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/).map((seg, i) => {
      if (i % 2) {
        const m = /^=\?([^?*\s]+)(?:\*[^?\s]*)?\?([bBqQ])\?([^?\s]*)\?=$/.exec(seg);
        if (!m) return seg;
        try { return decodeText(m[2].toLowerCase() === 'b' ? fromB64(m[3]) : fromQ(m[3]), m[1]); } catch { return seg; }
      }
      return /[\x80-\xff]/.test(seg) ? (utf8OrNull(toBytes(seg)) ?? seg) : seg;
    }).join('').replace(/\s+/g, ' ').trim();
  }

  function parseHeaders(head) {
    const map = new Map();
    for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i < 1) continue;
      const k = line.slice(0, i).trim().toLowerCase();
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(line.slice(i + 1).trim());
    }
    return map;
  }
  const first = (h, k) => (h.get(k) || [])[0] || '';

  // "text/plain; charset=utf-8; name*0*=utf-8''a%20b" -> { value: 'text/plain', params: { charset, name } }, RFC 2231 pieces joined.
  function parseValue(v) {
    v = String(v || '');
    const semi = v.indexOf(';');
    const value = (semi < 0 ? v : v.slice(0, semi)).trim().toLowerCase();
    const raw = {}, re = /;\s*([^=;\s]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g;
    let m;
    while (semi >= 0 && (m = re.exec(v.slice(semi)))) {
      let x = m[2].trim();
      if (x[0] === '"') x = x.slice(1, -1).replace(/\\(.)/g, '$1');
      raw[m[1].toLowerCase()] = x;
    }
    const params = {}, parts = {};
    for (const [k, x] of Object.entries(raw)) {
      const mm = /^(.+?)\*(\d+)?(\*)?$/.exec(k);
      if (!mm) { params[k] = decodeHeader(x); continue; }
      (parts[mm[1]] ||= []).push({ i: +(mm[2] || 0), enc: mm[2] === undefined || !!mm[3], x });
    }
    for (const [k, list] of Object.entries(parts)) {
      list.sort((a, b) => a.i - b.i);
      let cs = 'utf-8', out = '';
      list.forEach((p, n) => {
        let x = p.x;
        if (p.enc && n === 0) { const q = /^([^']*)'[^']*'([\s\S]*)$/.exec(x); if (q) { cs = q[1] || 'utf-8'; x = q[2]; } }
        out += p.enc ? decodeText(toBytes(x.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))), cs) : x;
      });
      params[k] = out;
    }
    return { value, params };
  }

  // ---------- MIME tree ----------
  function splitHead(s) {
    s = s.replace(/^(?:\r?\n)+/, '');
    if (/^From \S/.test(s)) s = s.slice(s.indexOf('\n') + 1);       // mbox "From " line
    const m = /\r?\n\r?\n/.exec(s);
    return m ? [s.slice(0, m.index), s.slice(m.index + m[0].length)] : [s, ''];
  }

  function splitMultipart(body, boundary) {
    const delim = '--' + boundary, parts = [];
    const find = from => {                                           // a delimiter line: at a line start, followed by end of line or "--"
      let p = from;
      while ((p = body.indexOf(delim, p)) !== -1) {
        const c = body[p + delim.length];
        if ((p === 0 || body[p - 1] === '\n') && (c === undefined || c === '\r' || c === '\n' || c === '-' || c === ' ' || c === '\t')) return p;
        p += delim.length;
      }
      return -1;
    };
    let p = find(0);
    while (p >= 0) {
      const eol = body.indexOf('\n', p);
      if (eol < 0 || body.slice(p + delim.length, p + delim.length + 2) === '--') break;
      const next = find(eol + 1);
      parts.push(body.slice(eol + 1, next < 0 ? body.length : next).replace(/\r?\n$/, ''));
      p = next;
    }
    return parts;
  }

  function parseEntity(s, depth = 0) {
    const [head, body] = splitHead(s);
    const h = parseHeaders(head);
    const ct = parseValue(first(h, 'content-type') || 'text/plain'), dp = parseValue(first(h, 'content-disposition'));
    const e = { h, type: ct.value || 'text/plain', params: ct.params, disp: dp.value, cte: first(h, 'content-transfer-encoding').trim().toLowerCase(),
                fileName: dp.params.filename || ct.params.name || '', body, children: [] };
    if (e.type.startsWith('multipart/') && ct.params.boundary && depth < 12) e.children = splitMultipart(body, ct.params.boundary).map(x => parseEntity(x, depth + 1));
    return e;
  }

  function bodyBytes(e) {
    try {
      if (e.cte === 'base64') return fromB64(e.body);
      if (e.cte === 'quoted-printable') return fromQP(e.body);
    } catch {}
    return toBytes(e.body);
  }

  const EXT_TYPES = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
    txt: 'text/plain', csv: 'text/csv', htm: 'text/html', html: 'text/html', eml: 'message/rfc822', msg: 'application/vnd.ms-outlook', ics: 'text/calendar',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', zip: 'application/zip' };
  const extOf = n => (/\.([A-Za-z0-9]{1,5})$/.exec(n || '') || [])[1]?.toLowerCase() || '';
  function guessType(name, type) {
    type = String(type || '').toLowerCase();
    return !type || type === 'application/octet-stream' ? EXT_TYPES[extOf(name)] || type || 'application/octet-stream' : type;
  }

  // Walk the tree: collect the readable body parts and everything else as attachments.
  function walk(e, ctx) {
    if (e.type.startsWith('multipart/')) {
      if (e.type === 'multipart/alternative') {
        for (let i = e.children.length - 1; i >= 0; i--) {         // richest version is last; take the last one that has a body
          const sub = { segs: [], atts: [] };
          walk(e.children[i], sub);
          ctx.atts.push(...sub.atts);
          if (sub.segs.length) { ctx.segs.push(...sub.segs); break; }
        }
      } else for (const c of e.children) walk(c, ctx);
      return;
    }
    if ((e.type === 'text/plain' || e.type === 'text/html') && e.disp !== 'attachment' && !e.fileName) {
      ctx.segs.push({ kind: e.type === 'text/html' ? 'html' : 'text', text: decodeText(bodyBytes(e), e.params.charset) });
      return;
    }
    const cid = first(e.h, 'content-id').replace(/^\s*<|>\s*$/g, '').trim().toLowerCase();
    const type = guessType(e.fileName, e.type);
    ctx.atts.push({ name: e.fileName || (e.type === 'message/rfc822' ? 'message.eml' : 'attachment' + (ctx.atts.length + 1) + (Object.keys(EXT_TYPES).find(k => EXT_TYPES[k] === type) ? '.' + Object.keys(EXT_TYPES).find(k => EXT_TYPES[k] === type) : '')),
                    type, bytes: bodyBytes(e), cid, note: '' });
  }

  const escHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function textToHtml(t) {
    const body = escHtml(t.replace(/\r\n?/g, '\n')).replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, u => `<a href="${u}">${u}</a>`);
    return `<div style="white-space:pre-wrap">${body}</div>`;
  }

  // Pictures the HTML shows with cid: move out of the attachment list into `inline`.
  function settle(mail) {
    const refs = new Set();
    String(mail.html || '').replace(/cid:([^"'\s)>]+)/gi, (_, c) => { let x = c; try { x = decodeURIComponent(c); } catch {} refs.add(x.toLowerCase()); });
    const keep = [];
    mail.inline = new Map();
    for (const a of mail.attachments) {
      if (a.cid && refs.has(a.cid) && /^image\//.test(a.type) && a.bytes.length) mail.inline.set(a.cid, { type: a.type, bytes: a.bytes });
      else keep.push(a);
    }
    mail.attachments = keep;
    return mail;
  }

  function parseEml(u8) {
    const e = parseEntity(bin(u8));
    const ctx = { segs: [], atts: [] };
    walk(e, ctx);
    const h = e.h, dh = k => decodeHeader(first(h, k));
    const anyHtml = ctx.segs.some(s => s.kind === 'html');
    if (!['from', 'to', 'subject', 'date', 'message-id'].some(k => first(h, k))) throw new Error('No email headers found.');
    return settle({
      kind: 'eml', subject: dh('subject'), from: dh('from'), to: dh('to'), cc: dh('cc'), bcc: dh('bcc'), replyTo: dh('reply-to'), date: first(h, 'date'), messageId: first(h, 'message-id'),
      html: anyHtml ? ctx.segs.map(s => s.kind === 'html' ? s.text : textToHtml(s.text)).join('<br>') : '',
      text: anyHtml ? '' : ctx.segs.map(s => s.text).join('\n\n'),
      attachments: ctx.atts,
    });
  }

  // ---------- Outlook .msg (Compound File Binary) ----------
  const END = 0xFFFFFFFA;                                            // any sector number at or above this is a marker, not a sector
  function parseCFB(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8.length < 512 || dv.getUint32(0, true) !== 0xE011CFD0 || dv.getUint32(4, true) !== 0xE11AB1A1) throw new Error('Not an Outlook message file.');
    const ss = 1 << dv.getUint16(0x1E, true), mss = 1 << dv.getUint16(0x20, true);
    const nFat = dv.getUint32(0x2C, true), dirStart = dv.getUint32(0x30, true), cutoff = dv.getUint32(0x38, true);
    const miniStart = dv.getUint32(0x3C, true);
    const off = n => (n + 1) * ss;
    const fatSecs = [];
    for (let i = 0; i < 109 && fatSecs.length < nFat; i++) { const s = dv.getUint32(0x4C + i * 4, true); if (s < END) fatSecs.push(s); }
    for (let d = dv.getUint32(0x44, true), g = 0; d < END && fatSecs.length < nFat && g < 5000; g++) {
      if (off(d) + ss > u8.length) break;
      for (let i = 0; i < ss / 4 - 1 && fatSecs.length < nFat; i++) { const s = dv.getUint32(off(d) + i * 4, true); if (s < END) fatSecs.push(s); }
      d = dv.getUint32(off(d) + ss - 4, true);
    }
    const per = ss / 4, fat = new Uint32Array(fatSecs.length * per);
    fatSecs.forEach((s, i) => { if (off(s) + ss <= u8.length) for (let j = 0; j < per; j++) fat[i * per + j] = dv.getUint32(off(s) + j * 4, true); });
    const chain = (start, table) => { const out = []; for (let s = start, g = 0; s < END && s < table.length && g <= table.length; g++) { out.push(s); s = table[s]; } return out; };
    const readBig = (start, size) => {
      const secs = chain(start, fat), out = new Uint8Array(secs.length * ss);
      secs.forEach((s, i) => out.set(u8.subarray(off(s), off(s) + ss), i * ss));
      return size == null ? out : out.subarray(0, size);
    };
    const dir = readBig(dirStart), ddv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength), entries = [];
    for (let o = 0; o + 128 <= dir.length; o += 128) {
      const len = Math.max(0, ddv.getUint16(o + 64, true) - 2);
      let name = '';
      for (let i = 0; i < len; i += 2) name += String.fromCharCode(ddv.getUint16(o + i, true));
      entries.push({ name, type: dir[o + 66], left: ddv.getUint32(o + 68, true), right: ddv.getUint32(o + 72, true), child: ddv.getUint32(o + 76, true),
                     start: ddv.getUint32(o + 116, true), size: ddv.getUint32(o + 120, true) });
    }
    if (!entries.length) throw new Error('The message file has no directory.');
    const mini = readBig(entries[0].start, entries[0].size);
    const miniChain = readBig(miniStart);
    const mdv = new DataView(miniChain.buffer, miniChain.byteOffset, miniChain.byteLength), miniFat = new Uint32Array(miniChain.length / 4);
    for (let i = 0; i < miniFat.length; i++) miniFat[i] = mdv.getUint32(i * 4, true);
    const read = e => {
      if (e.size >= cutoff) return readBig(e.start, e.size);
      const out = new Uint8Array(e.size);
      chain(e.start, miniFat).forEach((s, i) => { if (i * mss < e.size) out.set(mini.subarray(s * mss, s * mss + mss).subarray(0, Math.min(mss, e.size - i * mss)), i * mss); });
      return out;
    };
    const kids = e => {                                              // siblings form a tree; read it in order
      const out = [], seen = new Set();
      (function rec(id) {
        if (id >= END || seen.has(id) || !entries[id]) return;
        seen.add(id); rec(entries[id].left); out.push(entries[id]); rec(entries[id].right);
      })(e.child);
      return out;
    };
    return { root: entries[0], kids, read };
  }

  const PT = { INT: '0003', STR8: '001E', STR: '001F', TIME: '0040', BIN: '0102' };
  function parseMsg(u8) {
    const cfb = parseCFB(u8), top = cfb.kids(cfb.root);
    const props = (children, isTop) => {                              // fixed-size values from __properties_version1.0
      const m = new Map(), p = children.find(k => k.name === '__properties_version1.0');
      if (!p) return m;
      const b = cfb.read(p), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      for (let o = isTop ? 32 : 8; o + 16 <= b.length; o += 16) {
        m.set(dv.getUint16(o + 2, true).toString(16).toUpperCase().padStart(4, '0') + dv.getUint16(o, true).toString(16).toUpperCase().padStart(4, '0'),
              { int: dv.getInt32(o + 8, true), time: (dv.getUint32(o + 12, true) * 4294967296 + dv.getUint32(o + 8, true)) / 10000 - 11644473600000 });
      }
      return m;
    };
    const stream = (children, id) => {
      const k = children.find(c => c.type === 2 && c.name.toUpperCase().startsWith('__SUBSTG1.0_' + id) && [PT.STR, PT.STR8, PT.BIN].includes(c.name.slice(-4).toUpperCase()));
      return k ? { type: k.name.slice(-4).toUpperCase(), bytes: cfb.read(k) } : null;
    };
    const text = (children, id, cp) => {
      const s = stream(children, id);
      if (!s) return '';
      const t = s.type === PT.STR ? new TextDecoder('utf-16le').decode(s.bytes) : decodeText(s.bytes, cp);
      return t.replace(/\u0000+$/, '');
    };
    const mp = props(top, true), cpid = mp.get('3FDE' + '0003')?.int;
    const cp = { 65001: 'utf-8', 1252: 'windows-1252', 28591: 'iso-8859-1', 20127: 'windows-1252', 1251: 'windows-1251', 1250: 'windows-1250', 936: 'gb18030', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr' }[cpid] || 'utf-8';

    const th = parseHeaders(text(top, '007D', cp));
    const addr = (name, mail) => (name && mail && name !== mail ? `${name} <${mail}>` : mail || name || '');
    const people = { 1: [], 2: [], 3: [] };
    for (const k of top.filter(c => c.type === 1 && /^__recip_version1\.0_#/i.test(c.name))) {
      const ch = cfb.kids(k), rp = props(ch, false), t = rp.get('0C150003')?.int || 1;
      const mail = text(ch, '39FE', cp) || text(ch, '3003', cp);
      (people[t] || people[1]).push(addr(text(ch, '3001', cp), /@/.test(mail) ? mail : ''));
    }
    const sender = addr(text(top, '0C1A', cp) || text(top, '0042', cp), text(top, '5D01', cp) || (/@/.test(text(top, '0C1F', cp)) ? text(top, '0C1F', cp) : '') || (/@/.test(text(top, '0065', cp)) ? text(top, '0065', cp) : ''));
    const when = mp.get('00390040')?.time || mp.get('0E060040')?.time;

    let html = '';
    const hs = stream(top, '1013');
    if (hs) html = hs.type === PT.BIN ? (utf8OrNull(hs.bytes) ?? decodeText(hs.bytes, cp === 'utf-8' ? 'windows-1252' : cp)) : text(top, '1013', cp);
    const body = text(top, '1000', cp);

    const attachments = [];
    for (const k of top.filter(c => c.type === 1 && /^__attach_version1\.0_#/i.test(c.name))) {
      const ch = cfb.kids(k), ap = props(ch, false), method = ap.get('37050003')?.int ?? 1;
      const name = text(ch, '3707', cp) || text(ch, '3704', cp) || text(ch, '3001', cp) || 'attachment' + (attachments.length + 1);
      const data = stream(ch, '3701'), cid = text(ch, '3712', cp).replace(/^<|>$/g, '').trim().toLowerCase();
      const type = guessType(name, text(ch, '370E', cp));
      if (method === 5 || !data) attachments.push({ name: method === 5 ? name.replace(/(\.msg)?$/i, '.msg') : name, type, bytes: new Uint8Array(0), cid, note: method === 5 ? 'An Outlook message attached to this one. Save it and open it in Missive on its own.' : 'Outlook did not store the file inside the message.' });
      else attachments.push({ name, type, bytes: data.bytes, cid, note: '' });
    }
    const dh = k => decodeHeader(first(th, k));
    return settle({
      kind: 'msg', subject: text(top, '0037', cp).replace(/^\u0001./, '') || dh('subject'),
      from: dh('from') || sender, to: dh('to') || people[1].join('; ') || text(top, '0E04', cp), cc: dh('cc') || people[2].join('; ') || text(top, '0E03', cp),
      bcc: people[3].join('; ') || text(top, '0E02', cp), replyTo: dh('reply-to'),
      date: first(th, 'date') || (when ? new Date(when).toUTCString() : ''), messageId: first(th, 'message-id'),
      html: html.trim() ? html : '', text: html.trim() ? '' : body, attachments,
    });
  }

  function parse(bytes, fileName) {
    const msg = bytes.length > 8 && bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0;
    return msg ? parseMsg(bytes) : parseEml(bytes);
  }

  const api = { parse, parseEml, parseMsg, decodeHeader, guessType, textToHtml, escHtml };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.MailParse = api;
})(typeof window !== 'undefined' ? window : globalThis);
