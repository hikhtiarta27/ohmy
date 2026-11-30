'use strict';
// Amber: PDF to PDF/A. Ghostscript (WASM) does the conversion in a worker; pdf-lib reads the file before and after.

const $ = id => document.getElementById(id);
const GS_CDN = 'https://cdn.jsdelivr.net/npm/@jspawn/ghostscript-wasm@0.0.2/';
const MAX_BYTES = 100 * 1024 * 1024;

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

const MAX_FILES = 5;
const S = { items: [], busy: false, worker: null, cur: null, cancelled: false, uid: 0, warmed: false };

const ICON_OK = '<svg class="mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
// Passing checks on the new file carry the one accent (amber); findings on the input stay plain.
const ICON_PASS = ICON_OK.replace('<svg ', '<svg style="color:hsl(var(--keep))" ');
const ICON_BAD = '<svg class="mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
const ICON_DOT = '<svg class="mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1"/></svg>';

const fmtBytes = n => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const level = () => +document.querySelector('input[name=level]:checked').value;

const rowsHtml = items => items.map(([icon, text]) => `<li class="flex gap-2">${icon}<span>${text}</span></li>`).join('');

// ---------- Reading a PDF (before and after) ----------
// One pass over every object. Returns what PDF/A cares about.
async function scan(bytes) {
  const { PDFDocument, PDFName, PDFDict, PDFRawStream, decodePDFRawStream } = PDFLib;
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  const ctx = doc.context;
  const r = { pages: doc.getPageCount(), encrypted: !!ctx.trailerInfo.Encrypt, hasId: !!ctx.trailerInfo.ID,
              fonts: 0, unembedded: 0, js: 0, embeddedFiles: false, transparency: false, xmpPart: 0, xmpConf: '', intent: false };
  if (r.encrypted) return r;                       // strings and streams are scrambled; stop here
  const N = k => PDFName.of(k);
  const dictOf = o => o instanceof PDFDict ? o : o instanceof PDFRawStream ? o.dict : null;
  const nm = (d, k) => { const v = d.lookup(N(k)); return v ? v.toString() : ''; };

  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    const d = dictOf(obj);
    if (!d) continue;
    const type = nm(d, 'Type'), sub = nm(d, 'Subtype');
    if (type === '/Font' && sub !== '/Type3' && sub !== '/Type0') {
      r.fonts++;
      const fd = dictOf(d.lookup(N('FontDescriptor')));
      if (!fd || !['FontFile', 'FontFile2', 'FontFile3'].some(k => fd.has(N(k)))) r.unembedded++;
    }
    const s = nm(d, 'S');
    if (s === '/JavaScript' || s === '/Launch' || d.has(N('JS'))) r.js++;
    const sm = d.lookup(N('SMask'));
    if (sm && sm.toString() !== '/None') r.transparency = true;
    for (const k of ['CA', 'ca']) { const v = d.lookup(N(k)); if (v && typeof v.asNumber === 'function' && v.asNumber() < 1) r.transparency = true; }
    const bm = nm(d, 'BM');
    if (bm && bm !== '/Normal' && bm !== '/Compatible') r.transparency = true;
  }

  const cat = doc.catalog;
  const intents = cat.lookup(N('OutputIntents'));
  if (intents && intents.size && intents.size() > 0) {
    const oi = dictOf(intents.lookup(0));
    r.intent = !!oi && nm(oi, 'S') === '/GTS_PDFA1' && oi.has(N('DestOutputProfile'));
  }
  if (cat.has(N('OpenAction')) && dictOf(cat.lookup(N('OpenAction')))) r.js++;
  const names = dictOf(cat.lookup(N('Names')));
  r.embeddedFiles = !!names && names.has(N('EmbeddedFiles'));

  const md = cat.lookup(N('Metadata'));
  if (md instanceof PDFRawStream) {
    try {
      const xmp = new TextDecoder().decode(decodePDFRawStream(md).decode());
      r.xmpPart = +(xmp.match(/pdfaid:part(?:>|=["'])\s*(\d)/)?.[1] || 0);
      r.xmpConf = (xmp.match(/pdfaid:conformance(?:>|=["'])\s*([A-Za-z])/)?.[1] || '').toUpperCase();
    } catch {}
  }
  return r;
}

function describeInput(i, part) {
  if (i.encrypted) return [[ICON_BAD, 'Encrypted. If it needs a password to open, type it below. Encryption is removed in the copy.']];
  const out = [];
  if (i.xmpPart) out.push([ICON_DOT, `Already says it is PDF/A-${i.xmpPart}${i.xmpConf.toLowerCase()}. It will be rebuilt to the target you pick.`]);
  out.push(i.unembedded
    ? [ICON_BAD, `${i.unembedded} of ${pl(i.fonts, 'font')} ${i.unembedded === 1 ? 'is' : 'are'} not embedded. ${i.unembedded === 1 ? 'It' : 'They'} will be embedded.`]
    : [ICON_OK, i.fonts ? (i.fonts === 1 ? 'The font is already embedded.' : `All ${i.fonts} fonts are already embedded.`) : 'No fonts found.']);
  if (i.js) out.push([ICON_BAD, `Contains JavaScript or launch actions (${i.js}). They will be removed.`]);
  if (i.embeddedFiles) out.push([ICON_BAD, part === 3 ? 'Has attached files. PDF/A-3 can keep them.' : part === 2 ? 'Has attached files. PDF/A-2 only allows attached PDF/A files, so others may be dropped.' : 'Has attached files. PDF/A-1 does not allow them, so they may be dropped.']);
  if (i.transparency && part === 1) out.push([ICON_BAD, 'Uses transparency. PDF/A-1 does not allow it, so it will be flattened.']);
  out.push([ICON_DOT, 'Colours will be converted to sRGB and a colour profile attached.']);
  return out.slice(0, 5);
}

function verify(o, part) {
  const checks = [];
  const add = (ok, good, bad) => checks.push([ok ? ICON_PASS : ICON_BAD, ok ? good : bad]);
  add(o.xmpPart === part && o.xmpConf === 'B', `Marked as PDF/A-${part}b in its metadata.`, `Not marked as PDF/A-${part}b (metadata says part ${o.xmpPart || 'none'}${o.xmpConf || ''}).`);
  add(o.intent, 'sRGB colour profile attached.', 'No colour profile (output intent) found.');
  add(!o.unembedded, o.fonts ? (o.fonts === 1 ? 'The font is embedded.' : `All ${o.fonts} fonts embedded.`) : 'No fonts to embed.', `${o.unembedded} of ${pl(o.fonts, 'font')} still not embedded.`);
  add(!o.encrypted, 'Not encrypted.', 'Still encrypted.');
  add(!o.js, 'No JavaScript or launch actions.', `${o.js} JavaScript or launch actions remain.`);
  add(o.hasId, 'File ID present.', 'File ID missing in the trailer.');
  if (part === 1) add(!o.transparency, 'No transparency.', 'Still uses transparency, which PDF/A-1 forbids.');
  if (part === 1) add(!o.embeddedFiles, 'No attached files.', 'Has attached files, which PDF/A-1 does not allow.');
  return checks;
}

// ---------- Worker (Ghostscript) ----------
// Written as a function so it can be turned into a Blob worker: works from file:// and any host, no extra file to serve.
function workerMain() {
  const CDN = '__CDN__';
  let create = null;

  const PDFA_DEF = `%!
/ICCProfile (%rom%iccprofiles/default_rgb.icc) def
[/_objdef {icc_PDFA} /type /stream /OBJ pdfmark
[{icc_PDFA} <</N 3>> /PUT pdfmark
[{icc_PDFA} ICCProfile (r) file /PUT pdfmark
[/_objdef {OutputIntent_PDFA} /type /dict /OBJ pdfmark
[{OutputIntent_PDFA} <<
  /Type /OutputIntent
  /S /GTS_PDFA1
  /DestOutputProfile {icc_PDFA}
  /OutputConditionIdentifier (sRGB)
>> /PUT pdfmark
[{Catalog} <</OutputIntents [ {OutputIntent_PDFA} ]>> /PUT pdfmark
`;

  onmessage = async ({ data: { bytes, part, password } }) => {
    const log = [];
    try {
      postMessage({ t: 'phase', v: 'engine' });
      if (!create) {
        self.exports = {};
        importScripts(CDN + 'gs.js');
        create = self.exports.Module;
        delete self.exports;
      }
      const line = s => { log.push(s); const m = /^Page (\d+)/.exec(s); if (m) postMessage({ t: 'page', v: +m[1] }); };
      // This Ghostscript build ignores the print/printErr options and writes to console, so catch it there.
      console.log = console.warn = console.error = line;
      const gs = await create({ locateFile: f => CDN + f });

      postMessage({ t: 'phase', v: 'convert' });
      gs.FS.writeFile('in.pdf', new Uint8Array(bytes));
      gs.FS.writeFile('def.ps', PDFA_DEF);
      const args = ['-dBATCH', '-dNOPAUSE', '-sDEVICE=pdfwrite',
        `-dPDFA=${part}`, '-dPDFACompatibilityPolicy=1',
        '-sColorConversionStrategy=RGB', '-sProcessColorModel=DeviceRGB',
        '-dEmbedAllFonts=true', '-dSubsetFonts=true',
        '-sOutputFile=out.pdf'];
      if (password) args.push('-sPDFPassword=' + password);
      args.push('def.ps', 'in.pdf');

      let code = 0;
      try { code = gs.callMain(args); } catch (e) { if (e && typeof e.status === 'number') code = e.status; else throw e; }

      let out = null;
      try { out = gs.FS.readFile('out.pdf'); } catch {}
      if (!out || out.length < 100) { postMessage({ t: 'fail', log, code }); return; }
      const buf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
      postMessage({ t: 'done', out: buf, log, code }, [buf]);
    } catch (e) {
      postMessage({ t: 'fail', log, code: -1, error: String(e && e.message || e) });
    }
  };
}

function startWorker() {
  const src = `(${workerMain.toString().replace('__CDN__', GS_CDN)})()`;
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const w = new Worker(url);
  URL.revokeObjectURL(url);
  return w;
}

// ---------- UI ----------
const SEAL = '<svg class="shrink-0" style="color:hsl(var(--keep))" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z"/><path d="m9 12 2 2 4-4"/></svg>';
const X_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
const CHEV = '<svg class="chev shrink-0 transition-transform duration-150" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const DL_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>';

const needs = it => it.status !== 'done' || it.part !== level();   // not converted yet, or converted for another target
const byId = id => S.items.find(i => i.id === +id);

function itemHtml(it, part) {
  const meta = it.info ? `${fmtBytes(it.size)}, ${pl(it.info.pages, 'page')}` : fmtBytes(it.size);
  const active = it.status === 'queued' || it.status === 'working';
  let body = '';
  if (active) {
    body = `<div class="bar h-1.5 w-full overflow-hidden rounded-full bg-muted"><i style="width:${it.pct}%"></i></div>
            <p data-ptext class="text-xs text-muted-foreground">${esc(it.text)}</p>`;
  } else {
    if (it.status === 'fail') body += `<p class="rounded-md border bg-muted p-3 text-sm" role="alert">${esc(it.err)}</p>`;
    if (it.status === 'done') {
      const bad = it.checks.filter(c => c[0] === ICON_BAD).length;
      body += `<div class="flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0">
            <p class="flex items-center gap-2 text-sm font-semibold">${bad ? '' : SEAL}<span>${bad ? `Converted, but ${pl(bad, 'check')} did not pass` : `Converted to PDF/A-${it.part}b`}</span></p>
            <p class="mt-0.5 text-xs text-muted-foreground">${esc(it.sizeLine)}</p>
          </div>
          <button type="button" data-dl="${it.id}" class="btn btn-primary h-9 px-4">${DL_ICON}Download</button>
        </div>
        <details${bad ? ' open' : ''}>
          <summary class="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">${CHEV}<span>${bad ? `${bad} of ${it.checks.length} checks did not pass` : 'Checked: fonts, colour profile, metadata, no encryption or scripts'}</span></summary>
          <ul class="mt-3 space-y-1.5 text-sm">${rowsHtml(it.checks)}</ul>
        </details>`;
      if (it.part !== part) body += `<p class="text-xs text-muted-foreground">Converted as PDF/A-${it.part}b. Press Convert to redo it as PDF/A-${part}b.</p>`;
    } else if (it.info) {
      body += `<details${S.items.length === 1 ? ' open' : ''}>
          <summary class="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">${CHEV}<span>What we found</span></summary>
          <ul class="mt-3 space-y-1.5 text-sm">${rowsHtml(describeInput(it.info, part))}</ul>
        </details>`;
    }
    if (it.status !== 'done' && it.info?.encrypted) {
      body += `<div><label for="pw${it.id}" class="h">Password to open this file</label>
        <input id="pw${it.id}" data-pw="${it.id}" type="password" autocomplete="off" value="${esc(it.pw)}" class="input mt-2"></div>`;
    }
  }
  return `<li data-id="${it.id}" class="space-y-3 rounded-xl border p-4">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <p class="truncate text-sm font-medium">${esc(it.name)}</p>
        <p class="mt-0.5 text-xs text-muted-foreground">${esc(meta)}${it.status === 'queued' ? ' · waiting' : ''}</p>
      </div>
      <button type="button" data-rm="${it.id}" class="btn-icon -mr-1 -mt-1 shrink-0" aria-label="Remove ${esc(it.name)}" title="Remove"${S.busy ? ' disabled' : ''}>${X_ICON}</button>
    </div>${body ? '\n    ' + body : ''}
  </li>`;
}

function render() {
  const part = level();
  $('list').innerHTML = S.items.map(it => itemHtml(it, part)).join('');
  const n = S.items.length, pending = S.items.filter(needs).length, done = S.items.filter(i => i.status === 'done').length;
  $('goBtn').disabled = S.busy || !pending;
  $('goBtn').textContent = pending > 1 ? `Convert ${pending} files` : 'Convert to PDF/A';
  $('goBtn').title = n ? '' : 'Open a PDF first';
  $('cancelBtn').classList.toggle('hidden', !S.busy);
  $('zipBtn').classList.toggle('hidden', S.busy || done < 2);
  $('levels').disabled = S.busy;
  $('drop').classList.toggle('hidden', n >= MAX_FILES);
  $('drop').disabled = S.busy;
  $('drop').classList.toggle('py-10', !n); $('drop').classList.toggle('py-5', !!n);
  $('dropTitle').textContent = n ? 'Add more PDFs' : 'Drop PDFs here, or click to choose';
  $('dropSub').textContent = n ? `${n} of ${MAX_FILES} added` : `Up to ${MAX_FILES} files, about 100 MB each. They stay on your device.`;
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
    if (S.items.length >= MAX_FILES) { msgs.push(`Only ${MAX_FILES} files at a time, so ${pl(files.length - k, 'file')} ${files.length - k === 1 ? 'was' : 'were'} skipped.`); break; }
    if (S.items.some(i => i.name === f.name && i.size === f.size)) { msgs.push(`${f.name} is already in the list.`); continue; }
    if (f.size > MAX_BYTES) { msgs.push(`${f.name} is ${fmtBytes(f.size)}. Amber handles up to about 100 MB per file, because the converter runs inside the browser tab.`); continue; }
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (String.fromCharCode(...bytes.subarray(0, 1024)).indexOf('%PDF-') < 0) { msgs.push(`${f.name} does not look like a PDF.`); continue; }
    const it = { id: ++S.uid, name: f.name, base: f.name.replace(/\.pdf$/i, ''), size: f.size, bytes, info: null, status: 'ready', pw: '', pct: 0, text: '', err: '', out: null, part: 0, checks: [], sizeLine: '' };
    S.items.push(it);
    render();
    try { it.info = await scan(bytes); } catch { it.info = null; }
    render();
  }
  if (msgs.length) showError(msgs.join(' '));
  if (S.items.length && !S.warmed) {
    S.warmed = true;     // warm the cache so the first conversion does not wait on the 15 MB download
    fetch(GS_CDN + 'gs.wasm').then(r => r.arrayBuffer()).catch(() => {});
  }
}

function setProg(it, pct, text) {
  it.pct = pct; it.text = text;
  const li = $('list').querySelector(`[data-id="${it.id}"]`);
  if (!li) return;
  const bar = li.querySelector('.bar i'), t = li.querySelector('[data-ptext]');
  if (bar) bar.style.width = pct + '%';
  if (t) t.textContent = text;
}

function convertOne(it, part) {
  return new Promise((resolve, reject) => {
    S.cur = { reject };
    const w = S.worker, pages = it.info?.pages || 0;
    it.status = 'working';
    render();
    setProg(it, 4, 'Loading the converter (about 15 MB, once)...');
    w.onmessage = async ({ data: m }) => {
      if (m.t === 'phase') {
        if (m.v === 'convert') setProg(it, 10, 'Converting...');
      } else if (m.t === 'page') {
        setProg(it, 10 + 85 * (pages ? Math.min(1, m.v / pages) : 0.5), pages ? `Converting page ${m.v} of ${pages}...` : `Converting page ${m.v}...`);
      } else if (m.t === 'done') {
        try { await finish(it, new Uint8Array(m.out), part); resolve(); } catch (e) { reject(e); }
      } else if (m.t === 'fail') {
        const hint = it.info?.encrypted ? ' This file is encrypted: check the password.' : '';
        const last = m.error || m.log.filter(l => /error|unable|cannot|password/i.test(l)).pop() || '';
        reject(new Error(`The converter could not produce a file.${hint}${last ? ' ' + last : ''}`));
      }
    };
    w.onerror = () => reject(new Error('The converter failed to start. It loads from a CDN, so check your connection and try again.'));
    w.postMessage({ bytes: it.bytes.slice().buffer, part, password: it.pw });
  });
}

async function finish(it, out, part) {
  setProg(it, 98, 'Checking the new file...');
  let checks;
  try { checks = verify(await scan(out), part); }
  catch { checks = [[ICON_BAD, 'The new file could not be read back, so it was not checked.']]; }
  checks.sort((x, y) => (y[0] === ICON_BAD) - (x[0] === ICON_BAD));      // failures first
  const diff = out.length - it.bytes.length;
  const why = diff > 0 && it.info?.unembedded ? ', fonts are now embedded' : '';
  it.sizeLine = `${fmtBytes(it.bytes.length)} → ${fmtBytes(out.length)} (${diff < 0 ? '−' : '+'}${fmtBytes(Math.abs(diff))}${why})`;
  it.out = out; it.part = part; it.checks = checks; it.status = 'done';
}

async function run() {
  if (S.busy) return;
  hideError();
  const part = level();
  const queue = S.items.filter(needs);
  if (!queue.length) return;
  queue.forEach(it => { it.status = 'queued'; it.pct = 0; it.text = 'Waiting...'; it.err = ''; it.out = null; });
  S.busy = true; S.cancelled = false;
  render();
  S.worker = startWorker();
  for (const it of queue) {
    if (S.cancelled) break;
    try { await convertOne(it, part); }
    catch (e) {
      if (S.cancelled) break;
      it.status = 'fail'; it.err = e.message;
    }
    render();
  }
  S.worker?.terminate(); S.worker = null; S.cur = null;
  queue.forEach(it => { if (it.status === 'queued' || it.status === 'working') it.status = 'ready'; });
  S.busy = false;
  if (S.cancelled) showError('Cancelled. Files already converted are kept.');
  render();
}

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);   // after the file is on its way, so the ask never delays the download
}
const outName = it => `${it.base}-pdfa${it.part}b.pdf`;

$('drop').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
document.querySelectorAll('input[name=level]').forEach(r => r.onchange = () => { if (!S.busy) render(); });
addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('over'); addFiles(e.dataTransfer.files); });

$('list').addEventListener('click', e => {
  const rm = e.target.closest('[data-rm]'), dl = e.target.closest('[data-dl]');
  if (rm && !S.busy) { S.items = S.items.filter(i => i.id !== +rm.dataset.rm); hideError(); render(); }
  if (dl) { const it = byId(dl.dataset.dl); if (it?.out) save(new Blob([it.out], { type: 'application/pdf' }), outName(it)); }
});
$('list').addEventListener('input', e => { const pw = e.target.closest('[data-pw]'); if (pw) { const it = byId(pw.dataset.pw); if (it) it.pw = pw.value; } });

$('goBtn').onclick = run;
$('cancelBtn').onclick = () => {
  S.cancelled = true;
  S.worker?.terminate(); S.worker = null;
  S.cur?.reject(new Error('Cancelled'));
};
$('zipBtn').onclick = () => {
  const done = S.items.filter(i => i.status === 'done' && i.out);
  const used = new Set(), files = [];
  for (const it of done) {
    let n = outName(it), k = 1;
    while (used.has(n)) n = outName(it).replace(/\.pdf$/, `-${++k}.pdf`);
    used.add(n); files.push([n, it]);
  }
  if (typeof fflate === 'undefined') { files.forEach(([n, it], i) => setTimeout(() => save(new Blob([it.out], { type: 'application/pdf' }), n), i * 400)); return; }
  const zip = fflate.zipSync(Object.fromEntries(files.map(([n, it]) => [n, it.out])), { level: 0 });   // PDFs are already compressed
  save(new Blob([zip], { type: 'application/zip' }), 'amber-pdfa.zip');
};

render();
