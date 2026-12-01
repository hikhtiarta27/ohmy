'use strict';
// Missive: turn .eml and .msg emails into PDFs. mailparse.js reads the message. The body is laid out by the browser in a
// sandboxed, network-blocked iframe; every word, box and picture is read back from that layout and drawn with pdf-lib, so the
// PDF keeps real, selectable text. PDF and picture attachments are appended with a bookmark each.

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);
const { PDFDocument, StandardFonts, rgb, PDFName, PDFHexString, PDFString } = PDFLib;

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

const MAX_FILES = 20;
const MAX_BYTES = 50 * 1024 * 1024;
const M = { l: 44, r: 44, t: 44, b: 58 };                        // page margins in points; the bottom one holds the footer
const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };
const S = { items: [], busy: false, uid: 0 };

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pl = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const fmtBytes = n => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
const tick = () => new Promise(r => setTimeout(r));
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const bin = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };
const b64 = u8 => btoa(bin(u8));
const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };

const ICON = (d, w = 14, extra = '') => `<svg class="shrink-0 ${extra}" width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I_OK = '<path d="M5 12.5l4.5 4.5L19 7.5"/>', I_X = '<path d="M18 6 6 18M6 6l12 12"/>', I_DASH = '<path d="M7 12h10"/>';
const I_DL = '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>';
const I_CHEV = '<path d="m6 9 6 6 6-6"/>';
const OK = ICON(I_OK, 14, 'mt-0.5 ink-c'), BAD = ICON(I_X, 14, 'mt-0.5'), DOT = ICON(I_DASH, 14, 'mt-0.5 text-muted-foreground');

// ---------- Controls (the same switch and segmented choice as Folio) ----------
const isOn = id => $(id).getAttribute('aria-checked') === 'true';
function makeSwitch(btn, onChange) {
  btn.onclick = () => {
    const on = btn.getAttribute('aria-checked') !== 'true', st = on ? 'checked' : 'unchecked';
    btn.setAttribute('aria-checked', on); btn.dataset.state = st; btn.firstElementChild.dataset.state = st;
    onChange();
  };
}
function makeChoice(group, onChange) {
  const btns = [...group.querySelectorAll('[role=radio]')];
  const set = (v, notify = true) => {
    btns.forEach((b, i) => { const on = b.dataset.value === v; b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; if (on) group.style.setProperty('--i', i); });
    group.dataset.value = v;
    if (notify) onChange();
  };
  group.addEventListener('click', e => { const b = e.target.closest('[role=radio]'); if (b) set(b.dataset.value); });
  group.addEventListener('keydown', e => {
    const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const i = btns.findIndex(b => b.dataset.value === group.dataset.value), j = Math.min(btns.length - 1, Math.max(0, i + d));
    set(btns[j].dataset.value); btns[j].focus();
  });
  set(btns.find(b => b.getAttribute('aria-checked') === 'true').dataset.value, false);
}
const opts = () => ({ size: $('pageSize').dataset.value, att: isOn('attOn'), foot: isOn('footOn') });
const optsKey = () => JSON.stringify(opts());
makeChoice($('pageSize'), () => render());
makeSwitch($('attOn'), () => render());
makeSwitch($('footOn'), () => render());

// ---------- Attachments: what can go into the PDF ----------
const FRIENDLY = { doc: 'Word file', docx: 'Word file', xls: 'Excel file', xlsx: 'Excel file', csv: 'Spreadsheet (CSV)', ppt: 'PowerPoint file', pptx: 'PowerPoint file',
  zip: 'Zip archive', txt: 'Text file', eml: 'Email message', msg: 'Email message', ics: 'Calendar invite', htm: 'Web page', html: 'Web page', svg: 'SVG picture', rtf: 'Rich text file' };
const friendly = a => FRIENDLY[(/\.([A-Za-z0-9]{1,5})$/.exec(a.name) || [])[1]?.toLowerCase()] || ((/\.([A-Za-z0-9]{1,5})$/.exec(a.name) || [])[1] ? `${/\.([A-Za-z0-9]{1,5})$/.exec(a.name)[1].toUpperCase()} file` : 'File');
const kindOf = a => a.note ? 'other' : a.type === 'application/pdf' || /\.pdf$/i.test(a.name) ? 'pdf' : /^image\/(png|jpeg|gif|webp|bmp)$/.test(a.type) ? 'image' : 'other';

// Opens each PDF and picture once, so the card can say what will happen and the build does not fail halfway.
async function inspectAttachment(a) {
  const info = { a, kind: kindOf(a), ok: false, reason: a.note || '', pages: 0, w: 0, h: 0 };
  try {
    if (info.kind === 'pdf') {
      const doc = await PDFDocument.load(a.bytes, { updateMetadata: false, throwOnInvalidObject: false });
      info.pages = doc.getPageCount(); info.ok = info.pages > 0;
      if (!info.ok) info.reason = 'the PDF has no pages';
    } else if (info.kind === 'image') {
      const bmp = await createImageBitmap(new Blob([a.bytes], { type: a.type }));
      info.w = bmp.width; info.h = bmp.height; info.ok = info.w > 0 && info.h > 0; bmp.close?.();
    }
  } catch (e) {
    info.reason = /encrypt|password/i.test(e.message || '') ? 'it is password-protected' : 'it could not be read';
  }
  return info;
}
// What will happen to one attachment under the current options. `added` is what the build uses, so the card cannot disagree with the file.
function attPlan(info, o) {
  if (info.kind === 'other') return { added: false, text: `${friendly(info.a)}. Not converted, so it is not in the PDF.` };
  if (!info.ok) return { added: false, text: `Not added, ${info.reason}.` };
  const what = info.kind === 'pdf' ? `PDF, ${pl(info.pages, 'page')}` : `Picture, ${info.w} × ${info.h}`;
  return o.att ? { added: true, text: `${what}. Added after the email.` } : { added: false, text: `${what}. Not added, because that option is off.` };
}

// ---------- The message as HTML ----------
const CSS_UNSAFE = /@import[^;]*;?|@font-face\s*\{[^}]*\}|url\(\s*(['"]?)(?!data:image)[^)]*\1\s*\)/gi;
const cleanCss = css => String(css).replace(CSS_UNSAFE, m => /^url/i.test(m) ? 'none' : '');

// Takes the sender's HTML apart in an inert document (nothing loads, nothing runs), drops what must not travel, and counts what was left out.
function prepareHtml(html, inline) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const stat = { blocked: 0 };
  doc.querySelectorAll('script,iframe,frame,frameset,object,embed,applet,link,base,meta,audio,video,source,track,canvas,noscript,template,svg,input,button,select,textarea,title').forEach(n => n.remove());
  const dataUrl = new Map();
  for (const [cid, v] of inline) dataUrl.set(cid, `data:${v.type};base64,${b64(v.bytes)}`);
  for (const img of doc.querySelectorAll('img')) {
    const src = (img.getAttribute('src') || '').trim();
    let ok = '';
    if (/^cid:/i.test(src)) { let c = src.slice(4); try { c = decodeURIComponent(c); } catch {} ok = dataUrl.get(c.toLowerCase()) || ''; }
    else if (/^data:image\//i.test(src)) ok = src;
    img.removeAttribute('srcset'); img.removeAttribute('loading');
    if (ok) { img.setAttribute('src', ok); continue; }
    stat.blocked++;
    const tiny = (+img.getAttribute('width') || 99) <= 3 || (+img.getAttribute('height') || 99) <= 3;
    if (tiny) { img.remove(); continue; }                                  // a tracking pixel: nothing to show
    const alt = (img.getAttribute('alt') || '').trim();
    const ph = doc.createElement('span');
    ph.setAttribute('style', 'color:#777;font-size:12px;border:1px solid #ccc;padding:1px 5px');
    ph.textContent = `[picture not loaded${alt ? ': ' + clip(alt, 60) : ''}]`;
    img.replaceWith(ph);
  }
  for (const el of doc.querySelectorAll('*')) {
    for (const at of [...el.attributes]) {
      const n = at.name.toLowerCase();
      if (n.startsWith('on') || n === 'background' || n === 'ping') el.removeAttribute(at.name);
      else if (n === 'style') el.setAttribute('style', cleanCss(at.value));
      else if ((n === 'href' || n === 'src' || n === 'action') && /^\s*(javascript|vbscript|data:text)/i.test(at.value)) el.removeAttribute(at.name);
    }
    if (el.tagName === 'A') el.removeAttribute('target');
  }
  const css = [...doc.querySelectorAll('style')].map(s => cleanCss(s.textContent)).join('\n');
  doc.querySelectorAll('style').forEach(s => s.remove());
  const bg = doc.body.getAttribute('bgcolor');
  return { css, body: doc.body.innerHTML, bodyStyle: (doc.body.getAttribute('style') || '') + (bg && /^#?[0-9a-z]{3,20}$/i.test(bg) ? `;background:${/^[0-9a-f]{6}$/i.test(bg) ? '#' : ''}${bg}` : ''), ...stat };
}

function headerHtml(it, o, plans) {
  const m = it.mail, td = 'padding:2px 0;vertical-align:top;word-break:break-word', th = 'width:78px;padding:2px 10px 2px 0;vertical-align:top;color:#666';
  const rows = [['From', m.from], ['To', m.to], ['Cc', m.cc], ['Bcc', m.bcc], ['Reply-To', m.replyTo], ['Date', m.date]].filter(r => r[1]);
  const att = plans.map((p, i) => `<div style="margin:0 0 2px">${esc(it.atts[i].a.name)} <span style="color:#666">(${esc(fmtBytes(it.atts[i].a.bytes.length || 0))}) ${p.added ? 'added after this email' : 'not added'}</span></div>`).join('');
  return `<div style="margin:0 0 18px;padding:0 0 14px;border-bottom:1px solid #bbb">
    <div style="font:600 19px/1.3 Arial,Helvetica,sans-serif;margin:0 0 10px">${esc(m.subject || '(no subject)')}</div>
    <table style="border-collapse:collapse;width:100%;font:13px/1.45 Arial,Helvetica,sans-serif;color:#111"><tbody>
      ${rows.map(([k, v]) => `<tr><td style="${th}">${esc(k)}</td><td style="${td}">${esc(v)}</td></tr>`).join('')}
      ${att ? `<tr><td style="${th}">Attachments</td><td style="${td}">${att}</td></tr>` : ''}
    </tbody></table></div>`;
}

function composeHtml(it, o, plans) {
  const m = it.mail;
  const prep = m.html ? prepareHtml(m.html, m.inline) : { css: '', body: '', bodyStyle: '', blocked: 0 };
  it.blocked = prep.blocked;
  const body = m.html ? prep.body : (m.text.trim() ? MailParse.textToHtml(m.text) : '<p style="color:#777;font-style:italic">This email has no message text.</p>');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>html,body{margin:0;padding:0;background:#fff;color:#111;font:13px/1.45 Arial,Helvetica,sans-serif}img{max-width:100%;height:auto}a{color:#1a55c8}</style>
<style>${prep.css}</style></head><body>${headerHtml(it, o, plans)}<div id="mb" style="${esc(prep.bodyStyle)}">${body}</div></body></html>`;
}

// ---------- Laying the message out and reading the layout back ----------
// Fonts are forced to metric-compatible stacks (Arial for Helvetica, Times New Roman for Times, Courier New for Courier), so a word
// is as wide in the browser as in the PDF and every word can be placed exactly where the browser put it.
const STACK = { sans: 'Arial,"Liberation Sans",Helvetica,sans-serif', serif: '"Times New Roman","Liberation Serif",Times,serif', mono: '"Courier New","Liberation Mono",Courier,monospace' };
const BASELINE = { sans: .81, serif: .805, mono: .735 };         // share of the text box that sits above the baseline
const MONO_RE = /mono|courier|consolas|menlo|monaco|lucida console/, SERIF_RE = /times|georgia|garamond|cambria|palatino|bookman|century|(^|\s)serif$/;
const SANS_RE = /arial|helvetica|verdana|tahoma|trebuchet|segoe|calibri|roboto|sans|system-ui|apple-system|blinkmacsystemfont|inter$|lato|open sans/;
function famOf(ff) {
  const parts = ff.split(',').map(s => s.trim().replace(/^["']|["']$/g, '').toLowerCase()), f = parts[0];
  if (MONO_RE.test(f)) return 'mono';
  if (SERIF_RE.test(f)) return 'serif';
  if (SANS_RE.test(f)) return 'sans';
  const last = parts[parts.length - 1];
  return last === 'monospace' ? 'mono' : last === 'serif' ? 'serif' : 'sans';
}

const WIN = new Set();                                            // what the standard fonts can print (WinAnsi)
for (let c = 32; c < 127; c++) WIN.add(c);
for (let c = 160; c < 256; c++) WIN.add(c);
[0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x017E, 0x0178].forEach(c => WIN.add(c));
const tidy = s => s.normalize('NFC').replace(/[​-‍⁠﻿­]/g, '').replace(/[‐-‒−]/g, '-').replace(/ﬁ/g, 'fi').replace(/ﬂ/g, 'fl');
const printable = s => [...s].every(ch => WIN.has(ch.codePointAt(0)));

function parseColor(v) {
  const m = /rgba?\(([^)]+)\)/.exec(v || '');
  if (!m) return null;
  const n = m[1].split(/[\s,\/]+/).filter(Boolean).map(parseFloat);
  return { r: n[0] || 0, g: n[1] || 0, b: n[2] || 0, a: n.length > 3 ? (/%/.test(m[1]) ? n[3] / 100 : n[3]) : 1 };
}
const roman = n => { let s = ''; for (const [v, r] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]) while (n >= v) { s += r; n -= v; } return s; };
const alphaN = n => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(97 + (n - 1) % 26) + s; return s; };

// Walks the laid-out document in paint order and returns plain drawing instructions in CSS pixels.
function capture(doc, win) {
  const ops = [], stats = { words: 0, loose: 0 };
  const rootBg = [doc.documentElement, doc.body].map(e => parseColor(win.getComputedStyle(e).backgroundColor)).filter(c => c && c.a > .02).pop();
  const pageBg = rootBg && !(rootBg.r > 250 && rootBg.g > 250 && rootBg.b > 250) ? rootBg : null;
  const clipMemo = new Map();
  const clippedAway = el => {                                      // text hidden by a 0-height or 0-width overflow:hidden box (preheaders)
    if (clipMemo.has(el)) return clipMemo.get(el);
    let r = false;
    for (let a = el, n = 0; a && a !== doc.body && n < 14; a = a.parentElement, n++) {
      const cs = win.getComputedStyle(a);
      if ((cs.overflow === 'hidden' || cs.overflowX === 'hidden' || cs.overflowY === 'hidden' || cs.overflow === 'clip') && a !== doc.body) {
        const b = a.getBoundingClientRect();
        if (b.height < 2 || b.width < 2) { r = true; break; }
      }
    }
    clipMemo.set(el, r);
    return r;
  };
  const NF = NodeFilter;
  const walker = doc.createTreeWalker(doc.body, NF.SHOW_ELEMENT | NF.SHOW_TEXT, { acceptNode(n) {
    if (n.nodeType === 1) { const cs = win.getComputedStyle(n); return cs.display === 'none' || cs.opacity === '0' ? NF.FILTER_REJECT : NF.FILTER_ACCEPT; }
    return /\S/.test(n.nodeValue) ? NF.FILTER_ACCEPT : NF.FILTER_SKIP;
  } });
  const textStyle = el => {
    const cs = win.getComputedStyle(el);
    const w = cs.fontWeight, style = cs.fontStyle;
    return { cs, fam: famOf(cs.fontFamily), bold: w === 'bold' || +w >= 600, italic: style === 'italic' || style === 'oblique', size: parseFloat(cs.fontSize) || 13,
             color: parseColor(cs.color) || { r: 0, g: 0, b: 0, a: 1 } };
  };
  const decos = el => {                                            // underline and strike-through pass down from inline ancestors
    let ul = false, st = false;
    for (let a = el, n = 0; a && a !== doc.body && n < 8; a = a.parentElement, n++) {
      const cs = win.getComputedStyle(a), d = cs.textDecorationLine || '';
      ul = ul || d.includes('underline'); st = st || d.includes('line-through');
      if (!/^inline/.test(cs.display)) break;
    }
    return { ul, st };
  };
  const firstBox = li => {                                         // where the first line of a list item starts, for its bullet
    const w = doc.createTreeWalker(li, NF.SHOW_TEXT);
    for (let t; (t = w.nextNode());) {
      if (!/\S/.test(t.nodeValue)) continue;
      const r = doc.createRange(), at = t.nodeValue.search(/\S/);
      r.setStart(t, at); r.setEnd(t, at + 1);
      const b = r.getClientRects()[0];
      if (b) return b;
    }
    return null;
  };

  for (let n; (n = walker.nextNode());) {
    if (n.nodeType === 1) {
      const cs = win.getComputedStyle(n), seen = cs.visibility === 'visible';
      const bg = parseColor(cs.backgroundColor);
      if (seen && bg && bg.a > .02) for (const r of n.getClientRects()) if (r.width > .5 && r.height > .5) ops.push({ t: 'rect', x: r.left, y: r.top, w: r.width, h: r.height, c: bg });
      if (seen && !/^inline$/.test(cs.display)) {
        const r = n.getBoundingClientRect();
        for (const [side, f] of [['Top', r => [r.left, r.top, r.width, 0]], ['Bottom', r => [r.left, r.bottom, r.width, 0]], ['Left', r => [r.left, r.top, 0, r.height]], ['Right', r => [r.right, r.top, 0, r.height]]]) {
          const w = parseFloat(cs['border' + side + 'Width']), st = cs['border' + side + 'Style'], c = parseColor(cs['border' + side + 'Color']);
          if (!(w > 0) || st === 'none' || st === 'hidden' || !c || c.a < .05) continue;
          const [x, y, bw, bh] = f(r);
          ops.push({ t: 'rect', x: side === 'Right' ? x - w : x, y: side === 'Bottom' ? y - w : y, w: bw || w, h: bh || w, c });
        }
      }
      if (n.tagName === 'IMG' && seen && n.complete && n.naturalWidth && !clippedAway(n)) {
        const r = n.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) ops.push({ t: 'img', x: r.left, y: r.top, w: r.width, h: r.height, src: n.currentSrc || n.src });
      }
      if (seen && cs.display === 'list-item' && cs.listStyleType !== 'none' && !clippedAway(n)) {
        const box = firstBox(n);
        if (box) {
          let mark = '•';
          const par = n.parentElement, lt = cs.listStyleType;
          if (par && par.tagName === 'OL') {
            const idx = [...par.children].filter(c => c.tagName === 'LI').indexOf(n) + (parseInt(par.getAttribute('start'), 10) || 1);
            mark = (lt === 'lower-alpha' || lt === 'lower-latin' ? alphaN(idx) : lt === 'upper-alpha' || lt === 'upper-latin' ? alphaN(idx).toUpperCase() : lt === 'lower-roman' ? roman(idx) : lt === 'upper-roman' ? roman(idx).toUpperCase() : String(idx)) + '.';
          } else if (lt === 'circle') mark = 'o';
          const ts = textStyle(n);
          ops.push({ t: 'text', right: box.left - 5, x: box.left - 5, top: box.top, h: box.height, w: 0, str: mark, fam: ts.fam, bold: ts.bold, italic: ts.italic, size: ts.size, color: ts.color });
        }
      }
      continue;
    }
    // text node
    const par = n.parentElement;
    if (!par) continue;
    const ts = textStyle(par);
    if (ts.cs.visibility !== 'visible' || ts.size < 1 || clippedAway(par)) continue;
    const dc = decos(par), a = par.closest('a[href]'), href = a && /^(https?:|mailto:)/i.test(a.getAttribute('href') || '') ? a.getAttribute('href').trim() : '';
    const tt = ts.cs.textTransform, value = n.nodeValue;
    const mine = [];
    const word = (str, r) => {
      str = tidy(tt === 'uppercase' ? str.toUpperCase() : tt === 'lowercase' ? str.toLowerCase() : str);
      if (!str || r.width < .3 || r.height < 1) return;
      const op = { t: 'text', x: r.left, top: r.top, h: r.height, w: r.width, str, fam: ts.fam, bold: ts.bold, italic: ts.italic, size: ts.size, color: ts.color, ul: dc.ul, st: dc.st, href };
      mine.push(op); ops.push(op); stats.words++;
    };
    const range = doc.createRange();
    const re = /\S+/g;
    for (let m; (m = re.exec(value));) {
      let start = m.index, end = m.index + m[0].length;
      range.setStart(n, start); range.setEnd(n, end);
      const rects = [...range.getClientRects()].filter(r => r.width > 0);
      let str = m[0];
      if (tt === 'capitalize') str = str.charAt(0).toUpperCase() + str.slice(1);
      if (rects.length <= 1) { if (rects[0]) word(str, rects[0]); continue; }
      // A word the browser broke across lines (at a hyphen, or by wrapping): split it by line.
      let seg = '', line = null;
      for (let i = start; i < end; i++) {
        range.setStart(n, i); range.setEnd(n, i + 1);
        const r = range.getClientRects()[0];
        if (!r) continue;
        if (line && Math.abs(r.top - line.top) > 2) { word(seg, line); seg = ''; line = null; }
        seg += value[i];
        line = line ? { left: line.left, top: line.top, width: r.right - line.left, height: line.height } : { left: r.left, top: r.top, width: r.width, height: r.height };
      }
      if (seg) word(seg, line);
    }
    for (let i = 0; i + 1 < mine.length; i++) if (Math.abs(mine[i].top - mine[i + 1].top) < 2) mine[i].ulTo = mine[i + 1].x;   // carry an underline across the space
  }
  return { ops, stats, pageBg };
}

// Page breaks that never cut through a line of text or a picture.
function paginate(ops, Hpx) {
  const boxes = ops.filter(o => o.t === 'text' || o.t === 'img').map(o => ({ top: o.top ?? o.y, bottom: (o.top ?? o.y) + o.h }));
  const total = Math.max(1, ...boxes.map(b => b.bottom));
  const breaks = [0];
  let start = 0;
  while (start + Hpx < total - .5) {
    let cut = start + Hpx;
    for (let moved = true; moved;) {
      moved = false;
      for (const b of boxes) if (b.top < cut - .5 && b.bottom > cut + .5 && b.top > start + 1 && b.bottom - b.top < Hpx) { cut = b.top; moved = true; }
    }
    if (cut < start + Hpx * .25) cut = start + Hpx;
    breaks.push(cut); start = cut;
  }
  return { breaks, total };
}

async function layoutEmail(html, size) {
  const [W, H] = size, cw = W - M.l - M.r, ch = H - M.t - M.b, Wpx = cw / .75;
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');             // no scripts: same-origin only so this page can read the layout
  frame.setAttribute('aria-hidden', 'true'); frame.tabIndex = -1;
  Object.assign(frame.style, { position: 'fixed', left: '0', top: '0', width: Wpx + 'px', height: '1200px', border: '0', opacity: '0', pointerEvents: 'none', zIndex: '-1', colorScheme: 'light' });
  const loaded = new Promise((res, rej) => { frame.onload = res; setTimeout(() => rej(new Error('The email took too long to lay out.')), 30000); });
  frame.srcdoc = html;
  document.body.appendChild(frame);
  try {
    await loaded;
    const doc = frame.contentDocument, win = frame.contentWindow;
    await Promise.all([...doc.images].map(i => i.decode ? i.decode().catch(() => {}) : 0));
    const els = [...doc.body.querySelectorAll('*'), doc.body], fam = els.map(e => famOf(win.getComputedStyle(e).fontFamily));
    els.forEach((e, i) => e.style.setProperty('font-family', STACK[fam[i]], 'important'));
    let need = Math.max(doc.documentElement.scrollWidth, Wpx);
    if (need > Wpx + 1) {                                           // wider than the page: lay it out at its own width, then shrink to fit
      frame.style.width = need + 'px';
      need = Math.max(doc.documentElement.scrollWidth, need);
    }
    const u = .75 * (Wpx / need), Hpx = ch / u;
    frame.style.height = Math.max(doc.documentElement.scrollHeight, 100) + 'px';
    const cap = capture(doc, win);
    const { breaks, total } = paginate(cap.ops, Hpx);
    return { ...cap, breaks, total, u, Hpx, pages: breaks.length };
  } finally { frame.remove(); }
}

// ---------- Drawing ----------
const FONTS = { sans: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'], serif: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'], mono: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'] };
const fontCache = new WeakMap();
async function fontFor(out, fam, bold, italic) {
  if (!fontCache.has(out)) fontCache.set(out, new Map());
  const c = fontCache.get(out), k = fam + (bold ? 'b' : '') + (italic ? 'i' : '');
  if (!c.has(k)) c.set(k, await out.embedFont(StandardFonts[FONTS[fam][(bold ? 1 : 0) + (italic ? 2 : 0)]]));
  return c.get(k);
}
const col = c => rgb(c.r / 255, c.g / 255, c.b / 255);

// Words with characters the standard fonts cannot print (Arabic, Chinese, emoji, arrows) are drawn as small pictures instead of being replaced by "?".
const rasterCache = new Map();
async function rasterWord(op, doc) {
  const key = [op.str, op.fam, op.bold, op.italic, op.size, op.color.r, op.color.g, op.color.b].join('|');
  if (rasterCache.has(key)) return rasterCache.get(key);
  const sc = 3, c = document.createElement('canvas');
  c.width = Math.max(2, Math.ceil(op.w * sc)); c.height = Math.max(2, Math.ceil(op.h * sc));
  const g = c.getContext('2d');
  g.font = `${op.italic ? 'italic ' : ''}${op.bold ? 'bold ' : ''}${op.size * sc}px ${STACK[op.fam]}, "Noto Sans", sans-serif`;
  g.fillStyle = `rgb(${op.color.r},${op.color.g},${op.color.b})`; g.textBaseline = 'alphabetic';
  g.fillText(op.str, 0, c.height * BASELINE[op.fam], c.width);
  const bytes = unb64(c.toDataURL('image/png').split(',')[1]);
  rasterCache.set(key, bytes);
  return bytes;
}

// Pictures: JPEG and PNG go in as they are. GIF, WebP and BMP are redrawn once as PNG.
async function embedPicture(out, src, cache) {
  if (cache.has(src)) return cache.get(src);
  let pic = null;
  const m = /^data:(image\/[a-z0-9.+-]+)(;base64)?,(.*)$/is.exec(src);
  try {
    if (m && m[2]) {
      const bytes = unb64(m[3]);
      if (/jpe?g/i.test(m[1])) pic = await out.embedJpg(bytes);
      else if (/png/i.test(m[1])) pic = await out.embedPng(bytes);
    }
  } catch { pic = null; }
  if (!pic) {
    try {
      const img = new Image(); img.src = src; await img.decode();
      const sc = Math.min(1, 2400 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * sc)); c.height = Math.max(1, Math.round(img.naturalHeight * sc));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      pic = await out.embedPng(unb64(c.toDataURL('image/png').split(',')[1]));
    } catch { pic = null; }
  }
  cache.set(src, pic);
  return pic;
}

async function drawEmail(out, lay, size) {
  const [W, H] = size, { u, breaks, Hpx } = lay, cache = new Map();
  const pageOf = y => { let p = 0; while (p + 1 < breaks.length && breaks[p + 1] <= y + .5) p++; return p; };
  const pages = breaks.map(() => out.addPage(size));
  let loose = 0;
  if (lay.pageBg) pages.forEach(p => p.drawRectangle({ x: 0, y: 0, width: W, height: H, color: col(lay.pageBg) }));
  const Y = (p, y) => H - M.t - (y - breaks[p]) * u;               // CSS pixel to PDF y, on page p
  for (const op of lay.ops) {
    if (op.t === 'rect') {
      for (let p = pageOf(op.y); p <= pageOf(op.y + op.h - .01) && p < pages.length; p++) {
        const y0 = Math.max(op.y, breaks[p]), y1 = Math.min(op.y + op.h, p + 1 < breaks.length ? breaks[p + 1] : Infinity);
        if (y1 - y0 <= 0) continue;
        pages[p].drawRectangle({ x: M.l + op.x * u, y: Y(p, y1), width: op.w * u, height: (y1 - y0) * u, color: col(op.c), opacity: op.c.a < 1 ? op.c.a : undefined });
      }
    } else if (op.t === 'img') {
      const p = pageOf(op.y), pic = await embedPicture(out, op.src, cache);
      if (!pic) continue;
      let { w, h } = op;
      if (h > Hpx) { w *= Hpx / h; h = Hpx; }                       // taller than a page: shrink it to fit one
      pages[p].drawImage(pic, { x: M.l + op.x * u, y: Y(p, op.y + h), width: w * u, height: h * u });
    } else if (op.t === 'text') {
      const p = pageOf(op.top), page = pages[p];
      let size_ = op.size * u, x = M.l + op.x * u;
      const base = Y(p, op.top + op.h * BASELINE[op.fam]);
      if (printable(op.str)) {
        const font = await fontFor(out, op.fam, op.bold, op.italic);
        let w = font.widthOfTextAtSize(op.str, size_);
        if (op.right != null) x = M.l + op.right * u - w;
        else if (op.w > 0 && w > op.w * u * 1.02) { size_ = Math.max(size_ * .8, size_ * (op.w * u) / w); w = font.widthOfTextAtSize(op.str, size_); }
        page.drawText(op.str, { x, y: base, size: size_, font, color: col(op.color) });
        const wEnd = op.ulTo != null ? M.l + op.ulTo * u : x + w;
        if (op.ul) page.drawLine({ start: { x, y: base - size_ * .12 }, end: { x: wEnd, y: base - size_ * .12 }, thickness: Math.max(.5, size_ * .06), color: col(op.color) });
        if (op.st) page.drawLine({ start: { x, y: base + size_ * .3 }, end: { x: wEnd, y: base + size_ * .3 }, thickness: Math.max(.5, size_ * .06), color: col(op.color) });
      } else {
        loose++;
        const pic = await out.embedPng(await rasterWord(op));
        page.drawImage(pic, { x, y: Y(p, op.top + op.h), width: op.w * u, height: op.h * u });
      }
      if (op.href) {
        const ctx = out.context, y1 = Y(p, op.top + op.h), link = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [x, y1, x + op.w * u, y1 + op.h * u], Border: [0, 0, 0], A: { Type: 'Action', S: 'URI', URI: PDFString.of(op.href) } });
        page.node.addAnnot(ctx.register(link));
      }
    }
  }
  return { pages, loose };
}

function addOutline(out, entries) {                              // the same bookmark tree as Folio
  if (!entries.length) return;
  const ctx = out.context, root = ctx.nextRef(), refs = entries.map(() => ctx.nextRef());
  entries.forEach((e, i) => {
    ctx.assign(refs[i], ctx.obj({
      Title: PDFHexString.fromText(e.title), Parent: root, Dest: [e.page.ref, PDFName.of('Fit')],
      ...(i > 0 && { Prev: refs[i - 1] }), ...(i < entries.length - 1 && { Next: refs[i + 1] }),
    }));
  });
  ctx.assign(root, ctx.obj({ Type: 'Outlines', First: refs[0], Last: refs[refs.length - 1], Count: entries.length }));
  out.catalog.set(PDFName.of('Outlines'), root);
  out.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}

// Links inside an attached PDF point at its own pages. Copied alone they would drag the whole source file along, so they are dropped.
function dropInternalLinks(doc) {
  const ctx = doc.context, N = k => PDFName.of(k);
  for (const page of doc.getPages()) {
    const annots = ctx.lookup(page.node.get(N('Annots')));
    if (!annots || typeof annots.asArray !== 'function') continue;
    const keep = annots.asArray().filter(ref => {
      const a = ctx.lookup(ref);
      if (!a || typeof a.get !== 'function') return true;
      if (a.has(N('Dest'))) return false;
      const act = ctx.lookup(a.get(N('A')));
      return !(act && typeof act.get === 'function' && String(ctx.lookup(act.get(N('S'))) || '') === '/GoTo');
    });
    if (keep.length !== annots.size()) page.node.set(N('Annots'), ctx.obj(keep));
  }
}

async function build(it, o, step) {
  const size = SIZES[o.size], m = it.mail;
  const plans = it.atts.map(i => attPlan(i, o));
  step(.06, 'Reading the message…');
  const html = composeHtml(it, o, plans);
  step(.18, 'Laying out the email…');
  const lay = await layoutEmail(html, size);
  const out = await PDFDocument.create({ updateMetadata: false });
  out.setProducer('Missive'); out.setCreator('Missive');
  out.setTitle(m.subject || it.base); if (m.from) out.setAuthor(clip(m.from, 200));
  step(.4, 'Drawing the pages…');
  const { pages: emailPages, loose } = await drawEmail(out, lay, size);
  const n = emailPages.length;
  if (o.foot) {
    const f = await out.embedFont(StandardFonts.Helvetica), grey = rgb(.4, .4, .4);
    const name = clip(it.name, 70);
    emailPages.forEach((p, i) => {
      const t = `Email page ${i + 1} of ${n}`;
      p.drawText(name, { x: M.l, y: 30, size: 8, font: f, color: grey });
      p.drawText(t, { x: size[0] - M.r - f.widthOfTextAtSize(t, 8), y: 30, size: 8, font: f, color: grey });
    });
  }
  const marks = [{ title: clip(m.subject || it.base, 120), page: emailPages[0] }];
  const added = [];
  const todo = it.atts.map((info, i) => ({ info, plan: plans[i] })).filter(x => x.plan.added);
  for (let i = 0; i < todo.length; i++) {
    const { info } = todo[i];
    step(.55 + .35 * (i / todo.length), `Adding attachment ${i + 1} of ${todo.length}…`);
    await tick();
    const before = out.getPageCount();
    if (info.kind === 'pdf') {
      const src = await PDFDocument.load(info.a.bytes, { updateMetadata: false, throwOnInvalidObject: false });
      dropInternalLinks(src);
      for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
    } else {
      const page = out.addPage(size), f = await out.embedFont(StandardFonts.Helvetica);
      page.drawText(clip(info.a.name, 90), { x: M.l, y: size[1] - M.t - 10, size: 11, font: f, color: rgb(.2, .2, .2) });
      const pic = await embedPicture(out, `data:${info.a.type};base64,${b64(info.a.bytes)}`, new Map());
      if (!pic) throw new Error(`${info.a.name} could not be drawn.`);
      const boxW = size[0] - M.l - M.r, boxH = size[1] - M.t - M.b - 24, sc = Math.min(boxW / pic.width, boxH / pic.height, 1.5);
      page.drawImage(pic, { x: M.l, y: size[1] - M.t - 24 - pic.height * sc, width: pic.width * sc, height: pic.height * sc });
    }
    marks.push({ title: 'Attachment: ' + clip(info.a.name, 100), page: out.getPage(before) });
    added.push({ name: info.a.name, pages: out.getPageCount() - before });
  }
  addOutline(out, marks);
  step(.93, 'Saving…');
  const bytes = await out.save({ updateFieldAppearances: false });
  return { bytes, emailPages: n, total: out.getPageCount(), added, loose, words: lay.stats.words, blocked: it.blocked };
}

// Reopen the saved file: the page count must match and the text must be real text.
async function verify(bytes, r, mail) {
  const checks = [];
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  try {
    checks.push(doc.numPages === r.total ? [OK, `Saved file re-opened: ${pl(doc.numPages, 'page')}, as planned`] : [BAD, `Saved file has ${pl(doc.numPages, 'page')}, expected ${r.total}`]);
    if (r.words) {
      const tc = await (await doc.getPage(1)).getTextContent();
      const text = tc.items.map(i => i.str).join('').replace(/\s+/g, '').toLowerCase();
      const addr = (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/.exec(mail.from || '') || [])[0];
      if (text.length < 10) checks.push([BAD, 'No text found on page 1']);
      else checks.push([OK, `Text is real text: ${text.length.toLocaleString()} characters read back from page 1${addr ? (text.includes(addr.toLowerCase()) ? ', including the sender address' : ', but the sender address was not found') : ''}`]);
    }
  } finally { doc.destroy(); }
  return checks;
}

// ---------- Cards ----------
const outName = it => it.base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').trim() + '.pdf';
const safeName = n => String(n).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').trim() || 'file';
const byId = id => S.items.find(i => i.id === +id);
const stale = it => it.status === 'done' && it.key !== optsKey();
const needs = it => it.status !== 'done' || stale(it) || it.status === 'fail';

function attRows(it, o) {
  return it.atts.map(info => {
    const p = attPlan(info, o);
    return `<li class="flex gap-2.5"><span class="att-dot ${p.added ? '' : 'bg-muted-foreground/40'}" ${p.added ? 'style="background:hsl(var(--ink))"' : ''} aria-hidden="true"></span>
      <span class="min-w-0"><span class="block break-words font-medium">${esc(info.a.name)}</span><span class="block text-xs text-muted-foreground">${esc(p.text)}</span></span></li>`;
  }).join('');
}
const fieldRow = (k, v) => v ? `<div class="flex gap-3"><dt class="w-16 shrink-0 text-muted-foreground">${k}</dt><dd class="min-w-0 break-words">${esc(clip(v, 400))}</dd></div>` : '';

function cardHtml(it, o, k) {
  const m = it.mail;
  const active = it.status === 'queued' || it.status === 'working';
  const meta = [fmtBytes(it.size), m && m.date && clip(m.date, 40)].filter(Boolean).join(' · ');
  let body = '';
  if (active) {
    body = `<div class="prog" style="--p:${it.pct / 100}"><i></i></div><p data-ptext class="text-xs text-muted-foreground">${esc(it.text)}</p>`;
  } else {
    if (it.status === 'fail') body += `<p class="rounded-md border bg-muted p-3 text-sm" role="alert">${esc(it.err)}</p>`;
    if (it.status === 'done') {
      const bad = it.checks.filter(c => c[0] === BAD).length, old = stale(it);
      const left = it.atts.filter(i => !attPlan(i, it.optsUsed).added);
      const anim = it.fresh ? ' tick' : '';
      body += `<div class="${it.fresh ? 'pop ' : ''}flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0">
            <p class="flex items-center gap-2 text-sm font-semibold">${bad ? '' : ICON('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 18, 'ink-c' + anim)}<span>${bad ? `Converted, but ${pl(bad, 'check')} did not pass` : `PDF ready: ${pl(it.res.total, 'page')}`}</span></p>
            <p class="mt-0.5 text-xs text-muted-foreground">${esc(it.sizeLine)}</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <button type="button" data-dl="${it.id}" class="btn btn-primary h-9 px-4">${ICON(I_DL, 16)}Download PDF</button>
            ${it.atts.length ? `<button type="button" data-att="${it.id}" class="btn btn-outline h-9 px-3">${ICON(I_DL, 16)}${it.atts.length === 1 ? 'Original attachment' : `Original attachments (${it.atts.length})`}</button>` : ''}
          </div>
        </div>
        <details${bad ? ' open' : ''}>
          <summary class="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">${ICON(I_CHEV, 14, 'chev transition-transform duration-150')}<span>${bad ? `${bad} of ${it.checks.length} checks did not pass` : 'Checked: page count and text'}</span></summary>
          <ul class="mt-3 space-y-1.5 text-sm">${it.checks.map(c => `<li class="flex gap-2">${c[0]}<span>${esc(c[1])}</span></li>`).join('')}${it.notes.map(t => `<li class="flex gap-2">${DOT}<span>${esc(t)}</span></li>`).join('')}</ul>
        </details>
        ${old ? '<p class="text-xs text-muted-foreground">An option changed after this was made. Press Convert to redo it.</p>' : ''}
        ${left.length && !old ? `<p class="text-xs text-muted-foreground">${pl(left.length, 'attachment')} ${left.length === 1 ? 'is' : 'are'} not in the PDF. Use the original attachments download to get ${left.length === 1 ? 'it' : 'them'}.</p>` : ''}`;
    } else if (m) {
      body += `<details${S.items.length === 1 ? ' open' : ''}>
          <summary class="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">${ICON(I_CHEV, 14, 'chev transition-transform duration-150')}<span>What we found</span></summary>
          <dl class="mt-3 space-y-1 text-sm">${fieldRow('Subject', m.subject || '(no subject)')}${fieldRow('From', m.from)}${fieldRow('To', m.to)}${fieldRow('Cc', m.cc)}${fieldRow('Date', m.date)}</dl>
          ${it.atts.length ? `<p class="mt-3 text-xs font-medium text-foreground">${pl(it.atts.length, 'attachment')}</p><ul class="mt-2 space-y-2 text-sm">${attRows(it, o)}</ul>` : '<p class="mt-3 text-xs text-muted-foreground">No attachments.</p>'}
        </details>`;
    }
  }
  return `<li data-id="${it.id}" class="${it.enter ? 'enter ' : ''}space-y-3 rounded-xl border p-4" style="--n:${it.enter ? k : 0}">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <p class="truncate text-sm font-medium">${esc(m && m.subject ? m.subject : it.name)}</p>
        <p class="mt-0.5 truncate text-xs text-muted-foreground">${esc(it.name)} · ${esc(meta)}${it.status === 'queued' ? ' · waiting' : ''}</p>
      </div>
      <button type="button" data-rm="${it.id}" class="btn-icon -mr-1 -mt-1 shrink-0" aria-label="Remove ${esc(it.name)}" title="Remove"${S.busy ? ' disabled' : ''}>${ICON(I_X, 16)}</button>
    </div>${body ? '\n    ' + body : ''}
  </li>`;
}

function render() {
  const o = opts();
  let k = 0;
  $('list').innerHTML = S.items.map(it => cardHtml(it, o, it.enter ? k++ : 0)).join('');
  S.items.forEach(it => { it.enter = false; it.fresh = false; });
  const n = S.items.length, pending = S.items.filter(needs).length, done = S.items.filter(i => i.status === 'done' && !stale(i)).length;
  $('goBtn').disabled = S.busy || !pending || !S.items.some(i => i.mail);
  $('goBtn').textContent = pending > 1 ? `Convert ${pending} emails` : 'Convert to PDF';
  $('goBtn').title = n ? '' : 'Add an email first';
  $('zipBtn').classList.toggle('hidden', S.busy || done < 2);
  $('opts').inert = S.busy; $('opts').style.opacity = S.busy ? '.6' : '';
  $('drop').classList.toggle('hidden', n >= MAX_FILES);
  $('drop').disabled = S.busy;
  $('drop').classList.toggle('py-10', !n); $('drop').classList.toggle('py-5', !!n);
  $('dropTitle').textContent = n ? 'Add more emails' : 'Drop emails here, or click to choose';
  $('dropSub').textContent = n ? `${n} of ${MAX_FILES} added` : `.eml or .msg, up to ${MAX_FILES} files. They stay on your device.`;
}
function showError(msg) { $('err').textContent = msg; $('err').classList.remove('hidden'); }
function hideError() { $('err').classList.add('hidden'); }

async function addFiles(files) {
  if (S.busy) return;
  hideError();
  const msgs = [];
  files = [...files];
  for (let k = 0; k < files.length; k++) {
    const f = files[k];
    if (S.items.length >= MAX_FILES) { msgs.push(`Only ${MAX_FILES} emails at a time, so ${pl(files.length - k, 'file')} ${files.length - k === 1 ? 'was' : 'were'} skipped.`); break; }
    if (!/\.(eml|msg)$/i.test(f.name) && !/^(message\/rfc822|application\/vnd\.ms-outlook)$/.test(f.type)) { msgs.push(`${f.name} is not an .eml or .msg file.`); continue; }
    if (S.items.some(i => i.name === f.name && i.size === f.size)) { msgs.push(`${f.name} is already in the list.`); continue; }
    if (f.size > MAX_BYTES) { msgs.push(`${f.name} is ${fmtBytes(f.size)}. Missive handles up to 50 MB per email, because it all happens in memory.`); continue; }
    const it = { id: ++S.uid, name: f.name, base: f.name.replace(/\.(eml|msg)$/i, '') || 'email', size: f.size, mail: null, atts: [], status: 'ready', pct: 0, text: '', err: '', out: null,
                 checks: [], notes: [], sizeLine: '', res: null, key: '', optsUsed: null, enter: true, fresh: false, blocked: 0 };
    try {
      it.mail = MailParse.parse(new Uint8Array(await f.arrayBuffer()), f.name);
    } catch (e) {
      console.error(e);
      msgs.push(`${f.name} could not be read${/Outlook|directory/.test(e.message || '') ? ': ' + e.message : '. Is it a valid email file?'}`);
      continue;
    }
    S.items.push(it);
    render();
    it.atts = await Promise.all(it.mail.attachments.map(inspectAttachment));
    render();
  }
  if (msgs.length) showError(msgs.join(' '));
}

function setProg(it, frac, text) {
  it.pct = Math.round(frac * 100); it.text = text;
  const li = $('list').querySelector(`[data-id="${it.id}"]`);
  if (!li) return;
  const bar = li.querySelector('.prog'), t = li.querySelector('[data-ptext]');
  if (bar) bar.style.setProperty('--p', frac);
  if (t) t.textContent = text;
}

async function run() {
  if (S.busy) return;
  hideError();
  const todo = S.items.filter(i => i.mail && needs(i));
  if (!todo.length) return;
  S.busy = true;
  todo.forEach(i => { i.status = 'queued'; i.pct = 0; i.text = 'Waiting'; });
  render();
  for (const it of todo) {
    const o = opts();
    it.status = 'working';
    render();
    try {
      await tick();
      const r = await build(it, o, (f, t) => setProg(it, f, t));
      setProg(it, .96, 'Checking the saved file…');
      it.checks = await verify(r.bytes, r, it.mail);
      it.res = r; it.out = r.bytes; it.optsUsed = o; it.key = JSON.stringify(o);
      const notes = [];
      if (r.blocked) notes.push(`${pl(r.blocked, 'picture')} hosted on the web ${r.blocked === 1 ? 'was' : 'were'} not loaded, so the sender cannot see you opened this.`);
      if (r.loose) notes.push(`${pl(r.loose, 'word')} with characters the PDF's built-in fonts cannot print ${r.loose === 1 ? 'is' : 'are'} drawn as small pictures. They show correctly but cannot be searched.`);
      if (r.added.length) notes.push(`Added after the email: ${r.added.map(a => `${a.name} (${pl(a.pages, 'page')})`).join(', ')}.`);
      it.notes = notes;
      it.sizeLine = `${outName(it)} · ${pl(r.emailPages, 'email page')}${r.added.length ? ` + ${pl(r.total - r.emailPages, 'attachment page')}` : ''} · ${fmtBytes(r.bytes.length)}`;
      it.status = 'done'; it.fresh = true;
    } catch (e) {
      console.error(e);
      it.status = 'fail'; it.err = 'Could not make the PDF: ' + (e.message || e);
    }
    render();
  }
  S.busy = false;
  render();
}

function save(blob, name, ask = true) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  if (ask) setTimeout(() => window.askSupport?.(), 700);        // after the file is on its way, so the ask never delays the download
}
const uniq = (used, n) => { let x = n, k = 1; const dot = n.lastIndexOf('.'), stem = dot > 0 ? n.slice(0, dot) : n, ext = dot > 0 ? n.slice(dot) : ''; while (used.has(x)) x = `${stem}-${++k}${ext}`; used.add(x); return x; };

$('list').addEventListener('click', e => {
  const dl = e.target.closest('[data-dl]'), att = e.target.closest('[data-att]'), rm = e.target.closest('[data-rm]');
  if (dl) { const it = byId(dl.dataset.dl); if (it?.out) save(new Blob([it.out], { type: 'application/pdf' }), outName(it)); }
  else if (att) {
    const it = byId(att.dataset.att), list = it?.mail.attachments.filter(a => a.bytes.length);
    if (!list?.length) return;
    if (list.length === 1) save(new Blob([list[0].bytes], { type: list[0].type }), safeName(list[0].name));
    else {
      const used = new Set(), files = {};
      for (const a of list) files[uniq(used, safeName(a.name))] = a.bytes;
      save(new Blob([fflate.zipSync(files, { level: 0 })], { type: 'application/zip' }), safeName(it.base) + '-attachments.zip');
    }
  } else if (rm && !S.busy) {
    const li = rm.closest('li');
    const drop = () => { S.items = S.items.filter(i => i.id !== +rm.dataset.rm); render(); };
    if (reduced()) drop(); else { li.classList.add('leaving'); setTimeout(drop, 150); }
  }
});

$('goBtn').onclick = run;
$('zipBtn').onclick = () => {
  const used = new Set(), files = {};
  for (const it of S.items) if (it.status === 'done' && it.out && !stale(it)) files[uniq(used, outName(it))] = it.out;
  save(new Blob([fflate.zipSync(files, { level: 0 })], { type: 'application/zip' }), 'missive-emails.zip');
};

$('drop').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) addFiles(f); };
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); $('drop').classList.add('over'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); $('drop').classList.remove('over'); addFiles(e.dataTransfer.files); });

render();
