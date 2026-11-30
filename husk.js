'use strict';
// Husk: list the hidden data in a PDF, then remove what you tick. pdf-lib reads and rewrites the file;
// pdf.js only checks that the text is still there.

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, decodePDFRawStream } = PDFLib;
const N = k => PDFName.of(k);
const MAX_BYTES = 100 * 1024 * 1024;
const ROWS_SHOWN = 6;

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

const S = { file: null, bytes: null, password: undefined, report: null, out: null, busy: false };

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fmtBytes = n => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
const ICON_OK = '<svg class="mt-0.5 shrink-0 gone" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const ICON_BAD = '<svg class="mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const ICON_DOT = '<svg class="mt-0.5 shrink-0 text-muted-foreground" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M7 12h10"/></svg>';

// ---------- Reading ----------
function txt(o) {
  if (!o) return '';
  if (typeof o.decodeText === 'function') { try { return o.decodeText(); } catch {} }
  if (typeof o.asString === 'function') return o.asString();
  if (typeof o.asNumber === 'function') return String(o.asNumber());
  const s = String(o);
  return s === 'null' ? '' : s;
}

function fmtDate(s) {
  const m = /^D:(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?/.exec(s);
  if (!m) return s;
  const [, y, mo = '01', d = '01', h = '00', mi = '00'] = m;
  return `${y}-${mo}-${d} ${h}:${mi}`;
}

// Every leaf value in the XMP packet, as [name, value]. Attributes on rdf:Description count too.
function parseXmp(text) {
  const xml = new DOMParser().parseFromString(text.replace(/^[^<]*/, ''), 'application/xml');
  if (xml.getElementsByTagName('parsererror').length) return [];
  const map = new Map();
  const add = (k, v) => { v = v.trim(); if (v) map.set(k, map.has(k) ? map.get(k) + ', ' + v : v); };
  for (const el of xml.getElementsByTagName('*')) {
    if (el.localName === 'Description') {
      for (const at of el.attributes) if (at.prefix !== 'xmlns' && !at.name.startsWith('xmlns') && at.name !== 'rdf:about') add(at.name, at.value);
    }
    if (el.children.length) continue;
    let k = el;
    while (k && /^(li|Seq|Bag|Alt)$/.test(k.localName)) k = k.parentElement;
    if (k && !/^(rdf|x|xpacket):/.test(k.nodeName)) add(k.nodeName, el.textContent);
  }
  return [...map];
}

function treeEntries(ctx, node, out = [], depth = 0) {
  node = ctx.lookup(node);
  if (!(node instanceof PDFDict) || depth > 20) return out;
  const names = ctx.lookup(node.get(N('Names')));
  if (names instanceof PDFArray) for (let i = 0; i + 1 < names.size(); i += 2) out.push([txt(ctx.lookup(names.get(i))), ctx.lookup(names.get(i + 1))]);
  const kids = ctx.lookup(node.get(N('Kids')));
  if (kids instanceof PDFArray) for (const k of kids.asArray()) treeEntries(ctx, k, out, depth + 1);
  return out;
}

const actionKind = (ctx, act) => {
  act = ctx.lookup(act);
  return act instanceof PDFDict ? String(ctx.lookup(act.get(N('S'))) || '').slice(1) : '';
};
const isRisky = kind => kind === 'JavaScript' || kind === 'Launch';

function fileSize(ctx, spec) {
  try {
    const ef = ctx.lookup(spec.get(N('EF')));
    const f = ctx.lookup(ef.get(N('F')) || ef.get(N('UF')));
    return f.getContentsSize();
  } catch { return 0; }
}

function reachable(ctx) {
  const seen = new Set(), stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info];
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) { if (!seen.has(o.tag)) { seen.add(o.tag); stack.push(ctx.lookup(o)); } }
    else if (o instanceof PDFStream) stack.push(o.dict);
    else if (o instanceof PDFDict) for (const [, v] of o.entries()) stack.push(v);
    else if (o instanceof PDFArray) for (const v of o.asArray()) stack.push(v);
  }
  return seen;
}

// Everything the file carries that a reader does not see. Rows are [label, value] and may hold untrusted text.
function scan(doc) {
  const ctx = doc.context, lk = v => ctx.lookup(v), cat = doc.catalog;
  const r = { pages: doc.getPageCount(), props: [], xmp: [], comments: [], attachments: [], scripts: [], appData: [], layers: [], fields: 0, orphans: 0 };

  const info = lk(ctx.trailerInfo.Info);
  if (info instanceof PDFDict) for (const [k, v] of info.entries()) {
    let val = txt(lk(v));
    if (!val) continue;
    if (/^D:\d{4}/.test(val)) val = fmtDate(val);
    r.props.push([k.toString().slice(1), val]);
  }

  const meta = lk(cat.get(N('Metadata')));
  if (meta instanceof PDFStream) {
    try { r.xmp = parseXmp(new TextDecoder().decode(decodePDFRawStream(meta).decode())); } catch {}
    if (!r.xmp.length) r.xmp = [['XMP packet', 'present, no readable fields']];
  }

  const names = lk(cat.get(N('Names')));
  if (names instanceof PDFDict) {
    for (const [name, spec] of treeEntries(ctx, names.get(N('EmbeddedFiles')))) {
      const size = spec instanceof PDFDict ? fileSize(ctx, spec) : 0;
      r.attachments.push([name || 'Attached file', size ? fmtBytes(size) : '']);
    }
    for (const [name, act] of treeEntries(ctx, names.get(N('JavaScript')))) {
      let code = '';
      if (act instanceof PDFDict) { const js = lk(act.get(N('JS'))); code = js instanceof PDFStream ? '(script)' : txt(js); }
      r.scripts.push(['Document script', clip((name ? name + ': ' : '') + code.replace(/\s+/g, ' '), 90)]);
    }
  }
  const oa = lk(cat.get(N('OpenAction')));
  if (oa instanceof PDFDict) r.scripts.push(['Runs when opened', actionKind(ctx, oa) || 'action']);
  if (cat.has(N('AA'))) r.scripts.push(['Document events', 'actions on close, save or print']);
  if (cat.has(N('PieceInfo'))) r.appData.push(['Document', 'data private to the app that made the file']);
  const af = lk(cat.get(N('AF')));
  if (af instanceof PDFArray && af.size() && !r.attachments.length) r.attachments.push(['Associated files', pl(af.size(), 'file')]);

  const oc = lk(cat.get(N('OCProperties')));
  if (oc instanceof PDFDict) {
    const ocgs = lk(oc.get(N('OCGs')));
    if (ocgs instanceof PDFArray) for (const g of ocgs.asArray()) { const d = lk(g); if (d instanceof PDFDict) r.layers.push(txt(lk(d.get(N('Name')))) || 'Unnamed layer'); }
  }
  const form = lk(cat.get(N('AcroForm')));
  if (form instanceof PDFDict) { const f = lk(form.get(N('Fields'))); if (f instanceof PDFArray) r.fields = f.size(); }

  let pieceInfo = 0, thumbs = 0, pageMeta = 0;
  doc.getPages().forEach((page, i) => {
    const node = page.node;
    if (node.has(N('PieceInfo'))) pieceInfo++;
    if (node.has(N('Thumb'))) thumbs++;
    if (node.has(N('Metadata'))) pageMeta++;
    if (node.has(N('AA'))) r.scripts.push([`Page ${i + 1}`, 'actions when the page opens or closes']);
    const annots = lk(node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) return;
    for (const entry of annots.asArray()) {
      const a = lk(entry);
      if (!(a instanceof PDFDict)) continue;
      const sub = String(lk(a.get(N('Subtype'))) || '').slice(1);
      if (sub === 'Link' || sub === 'Widget') {
        const kind = actionKind(ctx, a.get(N('A')));
        if (isRisky(kind)) r.scripts.push([`Page ${i + 1} ${sub.toLowerCase()}`, kind]);
        if (a.has(N('AA'))) r.scripts.push([`Page ${i + 1} ${sub.toLowerCase()}`, 'event actions']);
      } else if (sub === 'FileAttachment') {
        r.attachments.push([txt(lk(a.get(N('Contents')))) || `Attachment on page ${i + 1}`, `page ${i + 1}`]);
      } else if (sub !== 'Popup') {
        const author = txt(lk(a.get(N('T')))), text = txt(lk(a.get(N('Contents')))).replace(/\s+/g, ' ');
        r.comments.push([`Page ${i + 1} · ${sub || 'Annotation'}`, [author, text && '“' + clip(text, 110) + '”'].filter(Boolean).join(': ') || 'no text']);
      }
    }
  });
  if (pieceInfo) r.appData.push(['Pages', `${pl(pieceInfo, 'page')} carry app data`]);
  if (thumbs) r.appData.push(['Thumbnails', `${pl(thumbs, 'page')} have a stored preview image`]);
  if (pageMeta) r.xmp.push(['Per-page metadata', `${pl(pageMeta, 'page')}`]);

  const seen = reachable(ctx);
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (seen.has(ref.tag)) continue;
    const d = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    const type = d ? String(lk(d.get(N('Type'))) || '') : '';
    if (type !== '/ObjStm' && type !== '/XRef') r.orphans++;
  }
  return r;
}

// ---------- The groups shown to the user ----------
const GROUPS = [
  { id: 'props', title: 'Document properties', blurb: 'Who made the file, with what, and when.', rows: r => r.props },
  { id: 'xmp', title: 'XMP metadata', blurb: 'A second copy of the above in XML, with IDs and edit history.', rows: r => r.xmp },
  { id: 'comments', title: 'Comments and markup', blurb: 'Notes, highlights and drawings, with their authors.', rows: r => r.comments },
  { id: 'attachments', title: 'Attached files', blurb: 'Files embedded inside the PDF.', rows: r => r.attachments },
  { id: 'scripts', title: 'Scripts and actions', blurb: 'Code that runs when the file is opened or clicked.', rows: r => r.scripts },
  { id: 'appData', title: 'App-private data', blurb: 'Extra data the authoring app stored for itself.', rows: r => r.appData },
];

const rowHtml = ([k, v]) => `<div class="flex gap-3"><dt class="w-32 shrink-0 text-muted-foreground">${esc(k)}</dt><dd class="min-w-0 gone">${esc(v) || '&nbsp;'}</dd></div>`;

// Same switch as Penned. `id` names the group; a disabled one is checked and cannot be turned off.
const switchHtml = (id, disabled = false) => {
  const dis = disabled ? ' disabled aria-label="Always removed"' : '';
  return `<button id="sw-${id}" type="button" role="switch" aria-checked="true" data-state="checked" data-g="${id}"${dis}
        class="inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-transparent data-[state=checked]:bg-primary data-[state=unchecked]:border-muted-foreground data-[state=unchecked]:bg-background">
        <span data-state="checked" class="group pointer-events-none grid h-4 w-4 place-items-center rounded-full shadow-lg transition-[transform,background-color] data-[state=checked]:translate-x-4 data-[state=checked]:bg-background data-[state=unchecked]:translate-x-0 data-[state=unchecked]:bg-muted-foreground"><svg class="hidden h-3 w-3 text-primary group-data-[state=checked]:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>
      </button>`;
};

function render(r) {
  const list = $('groups');
  list.textContent = '';
  const empty = [];
  for (const g of GROUPS) {
    const rows = g.rows(r);
    if (!rows.length) { empty.push(g.title.toLowerCase()); continue; }
    const li = document.createElement('li');
    li.className = 'grp rounded-lg border';
    const head = rows.slice(0, ROWS_SHOWN).map(rowHtml).join('');
    const more = rows.length > ROWS_SHOWN
      ? `<details class="mt-1"><summary class="cursor-pointer text-muted-foreground">Show ${rows.length - ROWS_SHOWN} more</summary><div class="mt-1 space-y-1">${rows.slice(ROWS_SHOWN).map(rowHtml).join('')}</div></details>` : '';
    li.innerHTML = `<div class="flex items-start justify-between gap-4 p-3">
      <div class="min-w-0 space-y-1"><label for="sw-${g.id}" class="flex cursor-pointer items-center gap-2 text-sm font-medium">${g.title}<span class="count">${rows.length}</span></label>
      <p class="text-xs text-muted-foreground">${g.blurb}</p></div>${switchHtml(g.id)}</div>
      <dl class="space-y-1 border-t px-3 py-2.5 text-xs">${head}${more}</dl>`;
    list.appendChild(li);
  }
  if (r.orphans) {
    const li = document.createElement('li');
    li.className = 'rounded-lg border';
    li.innerHTML = `<div class="flex items-start justify-between gap-4 p-3">
      <div class="min-w-0 space-y-1"><p class="flex items-center gap-2 text-sm font-medium">Leftovers from earlier edits<span class="count">${r.orphans}</span></p>
      <p class="text-xs text-muted-foreground">${pl(r.orphans, 'object')} no longer used by any page, such as deleted content or older versions. Always removed with the rest, or the other removals would not be real.</p></div>${switchHtml('orphans', true)}</div>`;
    list.appendChild(li);
  }
  const none = $('none');
  none.classList.toggle('hidden', !empty.length);
  none.textContent = empty.length === GROUPS.length ? 'Husk checked document properties, XMP, comments, attachments, scripts and app data, and all of them are empty.'
    : empty.length ? `Not found: ${empty.join(', ')}.` : '';

  const notes = [];
  if (r.layers.length) notes.push(`<p><span class="font-medium text-foreground">Layers stay.</span> ${pl(r.layers.length, 'layer')} found (${esc(clip(r.layers.join(', '), 120))}). Hidden layers can still hold content; Husk lists them but does not remove them.</p>`);
  if (r.fields) notes.push(`<p><span class="font-medium text-foreground">Form fields stay.</span> ${pl(r.fields, 'field')}, and anything typed into them, is kept.</p>`);
  notes.push('<p><span class="font-medium text-foreground">Kept as they are:</span> every page, the text, links and bookmarks.</p>');
  $('notes').innerHTML = notes.join('');
  $('notes').classList.remove('hidden');

  const total = GROUPS.reduce((n, g) => n + g.rows(r).length, 0);
  const head = [total && pl(total, 'hidden item'), r.orphans && pl(r.orphans, 'leftover object')].filter(Boolean).join(' and ');
  $('foundHead').textContent = head ? 'Found ' + head : 'No hidden data found';
  $('foundSub').classList.toggle('hidden', !total);
  update();
}

const selected = () => new Set([...document.querySelectorAll('#groups [role=switch][aria-checked=true]:not(:disabled)')].map(b => b.dataset.g));

function update() {
  const sel = selected(), r = S.report;
  let n = 0;
  for (const g of GROUPS) if (sel.has(g.id)) n += g.rows(r).length;
  document.querySelectorAll('#groups .grp').forEach(li => { li.dataset.off = li.querySelector('[role=switch]').getAttribute('aria-checked') !== 'true'; });
  $('goBtn').disabled = S.busy || (!sel.size && !r.orphans);
  const anything = GROUPS.some(g => g.rows(r).length);
  $('summary').textContent = n || r.orphans ? `Will remove ${pl(n, 'item')}${r.orphans ? ` and ${pl(r.orphans, 'leftover object')}` : ''}` : anything ? 'Nothing selected' : 'Nothing to remove';
}
$('groups').addEventListener('click', e => {
  const b = e.target.closest('[role=switch]');
  if (!b || b.disabled) return;
  const on = b.getAttribute('aria-checked') !== 'true', st = on ? 'checked' : 'unchecked';
  b.setAttribute('aria-checked', on); b.dataset.state = st; b.firstElementChild.dataset.state = st;
  update();
});

// ---------- Opening ----------
async function loadDoc(bytes, password) {
  return PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false, password });
}

async function openWithPassword(bytes) {
  let pw;
  for (let tries = 0; ; tries++) {
    try { return { doc: await loadDoc(bytes, pw), pw }; }
    catch (e) {
      if (!/encrypt|password/i.test(e.message || '')) throw e;
      if (tries >= 3) throw new Error('That password did not work.');
      pw = prompt(tries ? 'Wrong password. Try again:' : 'This PDF is password-protected. Password:');
      if (pw === null) throw new Error('A password is needed to open this file.');
    }
  }
}

function showError(msg) { $('err').textContent = msg; $('err').classList.toggle('hidden', !msg); }

async function openFile(file) {
  if (S.busy) return;
  showError('');
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return showError('That is not a PDF.');
  if (file.size > MAX_BYTES) return showError('That file is over 100 MB. Husk holds the whole file in memory, so it stays under that.');
  S.busy = true; $('dropTitle').textContent = 'Reading…';
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { doc, pw } = await openWithPassword(bytes);
    await new Promise(r => setTimeout(r));
    S.file = file; S.bytes = bytes; S.password = pw; S.report = scan(doc); S.out = null;
    $('fileName').textContent = file.name;
    $('fileMeta').textContent = `${fmtBytes(file.size)} · ${pl(S.report.pages, 'page')}`;
    $('drop').classList.add('hidden');
    $('found').classList.remove('hidden');
    $('result').classList.add('hidden');
    render(S.report);
  } catch (e) {
    console.error(e);
    showError(/password/i.test(e.message || '') ? e.message : 'Could not read this file. Is it a valid PDF?');
  } finally {
    S.busy = false; $('dropTitle').textContent = 'Drop a PDF here, or click to choose';
    if (S.report) update();
  }
}

function reset() {
  S.file = S.bytes = S.report = S.out = null; S.password = undefined;
  $('found').classList.add('hidden'); $('result').classList.add('hidden'); $('drop').classList.remove('hidden');
  showError('');
}

$('drop').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('otherBtn').onclick = reset;
$('againBtn').onclick = reset;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); $('drop').classList.add('over'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); $('drop').classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) openFile(f); });

// ---------- Cleaning ----------
function clean(doc, sel) {
  const ctx = doc.context, lk = v => ctx.lookup(v), cat = doc.catalog;
  if (sel.has('props')) ctx.trailerInfo.Info = undefined;
  if (sel.has('xmp')) cat.delete(N('Metadata'));
  if (sel.has('appData')) cat.delete(N('PieceInfo'));
  if (sel.has('attachments')) cat.delete(N('AF'));
  if (sel.has('scripts')) {
    cat.delete(N('AA'));
    if (lk(cat.get(N('OpenAction'))) instanceof PDFDict) cat.delete(N('OpenAction'));
  }
  const names = lk(cat.get(N('Names')));
  if (names instanceof PDFDict) {
    if (sel.has('attachments')) names.delete(N('EmbeddedFiles'));
    if (sel.has('scripts')) names.delete(N('JavaScript'));
  }
  for (const page of doc.getPages()) {
    const node = page.node;
    if (sel.has('xmp')) node.delete(N('Metadata'));
    if (sel.has('appData')) { node.delete(N('PieceInfo')); node.delete(N('Thumb')); }
    if (sel.has('scripts')) node.delete(N('AA'));
    const annots = lk(node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) continue;
    const keep = [];
    for (const entry of annots.asArray()) {
      const a = lk(entry);
      const sub = a instanceof PDFDict ? String(lk(a.get(N('Subtype'))) || '') : '';
      if (sub === '/Link' || sub === '/Widget') {
        if (sel.has('scripts')) {
          a.delete(N('AA'));
          if (isRisky(actionKind(ctx, a.get(N('A'))))) a.delete(N('A'));
        }
        keep.push(entry);
      } else if (sub === '/FileAttachment' ? !sel.has('attachments') : !sel.has('comments')) keep.push(entry);
    }
    if (keep.length === annots.size()) continue;
    if (keep.length) node.set(N('Annots'), ctx.obj(keep)); else node.delete(N('Annots'));
  }
  // Drop everything no longer reachable. Without this, removed items would stay in the file as orphan objects.
  const seen = reachable(ctx);
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) ctx.delete(ref);
}

async function textChars(bytes) {
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  let n = 0;
  const upto = Math.min(doc.numPages, 10);
  for (let i = 1; i <= upto; i++) n += (await (await doc.getPage(i)).getTextContent()).items.reduce((s, it) => s + it.str.trim().length, 0);
  const pages = doc.numPages;
  doc.destroy();
  return { n, upto, pages };
}

$('goBtn').onclick = async () => {
  if (S.busy || !S.report) return;
  const sel = selected(), before = S.report;
  S.busy = true; update(); showError('');
  $('goBtn').textContent = 'Cleaning…';
  try {
    await new Promise(r => setTimeout(r));
    const doc = await loadDoc(S.bytes, S.password);
    clean(doc, sel);
    const bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
    const after = scan(await loadDoc(bytes, undefined));
    let text = null;
    try { text = await textChars(bytes); } catch {}
    const base = S.file.name.replace(/\.pdf$/i, '') || 'document';
    S.out = { bytes, name: `${base}-clean.pdf` };
    download();
    showResult(sel, before, after, text, bytes.length);
  } catch (e) {
    console.error(e);
    showError('Cleaning failed: ' + (e.message || e));
  } finally {
    S.busy = false; $('goBtn').textContent = 'Clean & download'; update();
  }
};

function download() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([S.out.bytes], { type: 'application/pdf' }));
  a.download = S.out.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);   // after the file is on its way, so the ask never delays the download
}
$('dlPdf').onclick = () => S.out && download();

function showResult(sel, before, after, text, size) {
  const row = (icon, t) => `<li class="flex gap-2">${icon}<span>${t}</span></li>`;
  const rows = [];
  for (const g of GROUPS) {
    const was = g.rows(before).length, now = g.rows(after).length;
    if (!was) continue;
    if (!sel.has(g.id)) rows.push(row(ICON_DOT, `${g.title}: kept, as you chose`));
    else if (!now) rows.push(row(ICON_OK, `${g.title}: ${pl(was, 'item')} removed (checked again in the saved file)`));
    else rows.push(row(ICON_BAD, `${g.title}: ${pl(now, 'item')} still in the file`));
  }
  if (before.orphans) rows.push(row(after.orphans ? ICON_BAD : ICON_OK, after.orphans ? `${pl(after.orphans, 'leftover object')} still in the file` : `${pl(before.orphans, 'leftover object')} from earlier edits dropped`));
  if (text) rows.push(row(ICON_OK, text.n ? `Text is still selectable (read from ${text.upto < text.pages ? 'the first ' + pl(text.upto, 'page') : pl(text.upto, 'page')})` : 'No text layer in this file, so nothing to keep'));
  const ok = !rows.some(r => r.includes('still in the file'));
  $('resTitle').innerHTML = (ok ? ICON_OK.replace('mt-0.5 ', '').replace('width="14" height="14"', 'width="18" height="18"') : ICON_BAD.replace('mt-0.5 ', '').replace('width="14" height="14"', 'width="18" height="18"')) + (ok ? 'Clean file downloaded' : 'Downloaded, but some data remains');
  $('resMeta').textContent = `${S.out.name} · ${fmtBytes(S.file.size)} → ${fmtBytes(size)}`;
  $('resChecks').innerHTML = rows.join('') || row(ICON_DOT, 'The file was rewritten; there was nothing hidden to remove.');
  $('result').classList.remove('hidden');
  $('result').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
