pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);
const BASE = 1.4;                       // css px per PDF point at 100% zoom

let pdfDoc = null, pdfBytes = null, baseName = 'document';
let pages = [];                         // { num, page, w, h, el, holder, ov, text, tok, task, rendered }
let marks = [];                         // { id, page, cat, label, rects: [{x,y,w,h}], off }  (rects in PDF points, top-left origin)
let nextId = 1;
const ignored = new Set();              // keys of detected marks the user switched off
const catCounts = {};
const catState = new Map(PII.CATEGORIES.filter(c => c.on).map(c => [c.id, 'on']));   // id -> 'on' | 'paused'; missing = not added
let termList = [];                      // your own words: { text, off }
const enabled = new Set();              // derived from the chips, see syncFilters
let terms = [];
const termCounts = {};
let zoom = 1, dpi = 150, busy = false;
let lastOutput = null, lastLog = '';
let session = 0, ocrBusy = false, ocrWorker = null, ocrLang = null, ocrLabel = '';

// ---------- Sidebar toggle ----------
function setSidebar(open) {
  const b = $('sidebarBtn'), label = open ? 'Hide sidebar' : 'Show sidebar';
  $('sidebar').dataset.open = open;
  b.setAttribute('aria-expanded', open); b.setAttribute('aria-label', label); b.title = label;
  try { localStorage.setItem('sidebar', open ? 'open' : 'closed'); } catch {}
}
$('sidebarBtn').onclick = () => setSidebar($('sidebar').dataset.open !== 'true');
try { if (localStorage.getItem('sidebar') === 'closed') setSidebar(false); } catch {}

// ---------- Theme ----------
$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

// ---------- Sidebar ----------
const catById = Object.fromEntries(PII.CATEGORIES.map(c => [c.id, c]));
const ICON_X = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const ICON_SEARCH = '<svg class="shrink-0" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';

function syncFilters() {
  enabled.clear();
  for (const [id, st] of catState) if (st === 'on') enabled.add(id);
  terms = termList.filter(t => !t.off).map(t => t.text);
}
syncFilters();

function changeFilters() {
  syncFilters();
  if (pdfDoc) runDetect(); else renderChips();   // runDetect redraws the chips with fresh counts
}

function chipEl(kind, id, label, off, count) {
  const li = document.createElement('li');
  li.className = 'inline-flex h-7 max-w-full items-center rounded-md border text-xs transition-colors ' + (off ? 'border-dashed text-muted-foreground' : 'bg-muted');
  const key = `${kind}:${id}`;
  const t = document.createElement('button');
  t.type = 'button';
  t.dataset.act = 'toggle'; t.dataset.kind = kind; t.dataset.id = id; t.dataset.key = key + ':toggle';
  t.setAttribute('aria-pressed', String(!off));
  t.title = off ? 'Paused. Click to turn back on' : 'Click to pause';
  t.className = 'flex h-full min-w-0 items-center gap-1.5 rounded-l-md pl-2 pr-1.5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
  if (kind === 'term') t.insertAdjacentHTML('beforeend', ICON_SEARCH);
  const name = document.createElement('span');
  name.className = 'max-w-[12rem] shrink-0 truncate' + (off ? ' line-through' : '');
  name.textContent = label;
  t.appendChild(name);
  if (count) {
    const n = document.createElement('span');
    n.className = 'tabular-nums text-muted-foreground';
    n.textContent = count;
    t.appendChild(n);
  }
  const x = document.createElement('button');
  x.type = 'button';
  x.dataset.act = 'remove'; x.dataset.kind = kind; x.dataset.id = id; x.dataset.key = key + ':remove';
  x.setAttribute('aria-label', `Remove ${label}`);
  x.title = 'Remove';
  x.className = 'grid h-full w-6 shrink-0 place-items-center rounded-r-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
  x.innerHTML = ICON_X;
  li.append(t, x);
  return li;
}

function renderChips() {
  const host = $('chips');
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  host.replaceChildren();
  for (const t of termList) host.appendChild(chipEl('term', t.text, t.text, t.off, t.off ? 0 : termCounts[t.text]));
  for (const [id, st] of catState) host.appendChild(chipEl('cat', id, catById[id].short, st !== 'on', catCounts[id]));
  if (!host.children.length) {
    const li = document.createElement('li');
    li.className = 'text-xs text-muted-foreground';
    li.textContent = 'Nothing selected. Pick a category or type a word above.';
    host.appendChild(li);
  }
  if (focused) host.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  if (!$('qList').classList.contains('hidden')) renderList();
}

$('chips').addEventListener('click', e => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const { act, kind, id } = b.dataset;
  if (kind === 'cat') {
    if (act === 'remove') catState.delete(id);
    else catState.set(id, catState.get(id) === 'on' ? 'paused' : 'on');
  } else {
    const i = termList.findIndex(t => t.text === id);
    if (i < 0) return;
    if (act === 'remove') termList.splice(i, 1); else termList[i].off = !termList[i].off;
  }
  changeFilters();
});

function addTerm(text) {
  const have = termList.find(t => t.text.toLowerCase() === text.toLowerCase());
  if (have) have.off = false; else termList.unshift({ text, off: false });
}

// Search box: filters the categories you have not added yet. Whatever you type can also be added as a word.
const qIn = $('q'), qList = $('qList');
let opts = [], activeOpt = -1;

function buildOpts() {
  const raw = qIn.value.trim(), s = raw.toLowerCase();
  opts = PII.CATEGORIES
    .filter(c => !catState.has(c.id) && (!s || `${c.label} ${c.short} ${c.hint || ''}`.toLowerCase().includes(s)))
    .map(c => ({ kind: 'cat', c }));
  if (raw.length >= 2) opts.push({ kind: 'term', text: raw });
}

function renderList() {
  buildOpts();
  if (activeOpt >= opts.length) activeOpt = opts.length - 1;
  if (activeOpt < 0 && opts.length) activeOpt = 0;
  qList.replaceChildren();
  opts.forEach((o, i) => {
    const li = document.createElement('li');
    li.id = 'opt-' + i; li.dataset.i = i; li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === activeOpt));
    li.className = 'flex cursor-pointer items-start justify-between gap-3 rounded-sm px-2 py-1.5 ' + (i === activeOpt ? 'bg-accent' : '');
    const left = document.createElement('span');
    left.className = 'min-w-0';
    const main = document.createElement('span');
    main.className = 'block leading-tight';
    const sub = document.createElement('span');
    sub.className = 'block text-xs text-muted-foreground';
    if (o.kind === 'cat') {
      main.textContent = o.c.label;
      if (o.c.hint) sub.textContent = o.c.hint;
    } else {
      main.textContent = `Search for “${o.text}”`;
      sub.textContent = 'Finds this exact text on every page';
    }
    left.appendChild(main);
    if (sub.textContent) left.appendChild(sub);
    li.appendChild(left);
    const n = o.kind === 'cat' ? catCounts[o.c.id] : 0;
    if (n) {
      const c = document.createElement('span');
      c.className = 'text-xs tabular-nums text-muted-foreground';
      c.textContent = n;
      li.appendChild(c);
    }
    qList.appendChild(li);
  });
  if (!opts.length) {
    const li = document.createElement('li');
    li.className = 'px-2 py-1.5 text-xs text-muted-foreground';
    li.textContent = qIn.value.trim() ? 'Keep typing to search for a word.' : 'Every category is added. Type a word to search for it.';
    qList.appendChild(li);
  }
  qIn.setAttribute('aria-activedescendant', activeOpt >= 0 ? 'opt-' + activeOpt : '');
}

function openList() {
  if (qList.classList.contains('hidden')) { activeOpt = -1; qList.classList.remove('hidden'); qIn.setAttribute('aria-expanded', 'true'); }
  renderList();
}
function closeList() { qList.classList.add('hidden'); qIn.setAttribute('aria-expanded', 'false'); activeOpt = -1; }

function choose(o) {
  if (!o) return;
  if (o.kind === 'cat') catState.set(o.c.id, 'on'); else addTerm(o.text);
  qIn.value = '';
  closeList();
  changeFilters();
}

qIn.addEventListener('focus', openList);
qIn.addEventListener('click', openList);
qIn.addEventListener('input', () => { activeOpt = -1; openList(); });
qIn.addEventListener('keydown', e => {
  const open = !qList.classList.contains('hidden');
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open) { openList(); return; }
    if (!opts.length) return;
    activeOpt = (activeOpt + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
    renderList();
    document.getElementById('opt-' + activeOpt)?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (open && opts[activeOpt]) choose(opts[activeOpt]);
    else if (qIn.value.trim().length >= 2) choose({ kind: 'term', text: qIn.value.trim() });
  } else if (e.key === 'Escape') {
    if (open) { e.stopPropagation(); closeList(); } else qIn.value = '';
  } else if (e.key === 'Tab') closeList();
});
qList.addEventListener('pointerdown', e => e.preventDefault());   // keep focus in the input
qList.addEventListener('click', e => {
  const li = e.target.closest('[data-i]');
  if (li) choose(opts[+li.dataset.i]);
});
document.addEventListener('pointerdown', e => { if (!$('qWrap').contains(e.target)) closeList(); });
renderChips();

// Help popover next to the section title
function setInfo(open) {
  $('infoPop').classList.toggle('hidden', !open);
  $('infoBtn').setAttribute('aria-expanded', String(open));
}
$('infoBtn').onclick = () => setInfo($('infoPop').classList.contains('hidden'));
document.addEventListener('pointerdown', e => { if (!$('infoWrap').contains(e.target)) setInfo(false); });
$('infoWrap').addEventListener('keydown', e => { if (e.key === 'Escape') { setInfo(false); $('infoBtn').focus(); } });

$('dpiGroup').addEventListener('click', e => {
  const b = e.target.closest('[data-dpi]');
  if (!b) return;
  dpi = +b.dataset.dpi;
  $('dpiGroup').querySelectorAll('[data-dpi]').forEach(x => x.setAttribute('aria-checked', String(x === b)));
});

$('previewBtn').onclick = () => {
  const on = $('previewBtn').getAttribute('aria-pressed') !== 'true';
  $('previewBtn').setAttribute('aria-pressed', String(on));
  $('viewer').classList.toggle('pv', on);
};

// ---------- Opening a file ----------
$('openBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => {
  e.preventDefault();
  const f = [...e.dataTransfer.files].find(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (f) openFile(f);
});

function setStatus(t) { $('status').textContent = t || ''; }

async function openFile(file) {
  if (busy) return;
  session++; ocrBusy = false;
  setStatus('Opening…');
  try {
    pdfBytes = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ data: pdfBytes.slice() });
    task.onPassword = (cb, reason) => {
      const p = prompt(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'Wrong password. Try again:' : 'This PDF is password-protected. Password:');
      if (p === null) task.destroy(); else cb(p);
    };
    const doc = await task.promise;
    if (pdfDoc) pdfDoc.destroy();
    pdfDoc = doc;
  } catch (err) {
    setStatus('Could not open this file. Is it a valid, unlocked PDF?');
    return;
  }
  baseName = file.name.replace(/\.pdf$/i, '') || 'document';
  marks = []; ignored.clear(); nextId = 1; lastOutput = null;
  $('fileLabel').textContent = `${file.name} · ${pdfDoc.numPages} page${pdfDoc.numPages === 1 ? '' : 's'}`;
  await buildPages();
  $('drop').classList.add('hidden');
  $('toolbar').classList.replace('hidden', 'flex');
  $('fileInfo').dataset.ready = 'true';
  $('tagline').style.display = 'none';
  $('sidebar').dataset.ready = 'true';
  await extractAll();
  runDetect();
  histReset();                          // the previous file's undo list must not apply to this one
  setStatus('');
  await ocrScanned();
}

// ---------- Pages ----------
const io = new IntersectionObserver(entries => {
  for (const en of entries) {
    const p = pages[+en.target.dataset.i];
    if (en.isIntersecting && !p.rendered) renderPage(p);
  }
}, { root: $('viewer'), rootMargin: '800px 0px' });

async function buildPages() {
  io.disconnect();
  const host = $('pages');
  host.replaceChildren();
  pages = [];
  for (let n = 1; n <= pdfDoc.numPages; n++) {
    const page = await pdfDoc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.i = n - 1;
    el.innerHTML = '<div class="holder"><div class="shimmer"></div></div><div class="ov"></div>';
    const p = { num: n, page, vp, w: vp.width, h: vp.height, el, holder: el.firstChild, ov: el.lastChild, text: null, tok: 0, task: null, rendered: false };
    wireDraw(p);
    pages.push(p);
    host.appendChild(el);
  }
  zoom = 1;                             // every file opens at 100%, like Penned
  applyZoom();
}

function applyZoom() {
  $('zoomReset').textContent = Math.round(zoom * 100) + '%';
  for (const p of pages) {
    p.el.style.width = p.w * BASE * zoom + 'px';
    p.el.style.height = p.h * BASE * zoom + 'px';
    p.rendered = false;
    io.unobserve(p.el); io.observe(p.el);
  }
}
// Same steps as Penned: 10% per click, and the middle button goes back to 100%
const setZoom = z => { zoom = Math.round(Math.min(3, Math.max(0.3, z)) * 100) / 100; applyZoom(); };
$('zoomIn').onclick = () => setZoom(zoom + 0.1);
$('zoomOut').onclick = () => setZoom(zoom - 0.1);
$('zoomReset').onclick = () => setZoom(1);

async function renderPage(p) {
  const tok = ++p.tok;
  if (p.task) p.task.cancel();
  const vp = p.page.getViewport({ scale: BASE * zoom * Math.min(devicePixelRatio || 1, 2) });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  p.task = p.page.render({ canvasContext: c.getContext('2d'), viewport: vp });
  try { await p.task.promise; } catch { return; }
  if (tok !== p.tok) return;
  c.className = 'loading';              // fades in over the placeholder, like Penned
  p.holder.replaceChildren(c);
  p.holder.getBoundingClientRect();     // commit the hidden state so the fade runs
  c.classList.remove('loading');
  p.rendered = true;
}

// ---------- Text extraction ----------
const mctx = document.createElement('canvas').getContext('2d');
function frac(sp, i) {
  if (i <= 0) return 0;
  if (i >= sp.str.length) return 1;
  mctx.font = `100px ${sp.font || 'sans-serif'}`;
  const full = mctx.measureText(sp.str).width;
  return full ? mctx.measureText(sp.str.slice(0, i)).width / full : i / sp.str.length;
}

async function extractAll() {
  for (const p of pages) {
    setStatus(`Reading page ${p.num} of ${pages.length}…`);
    p.text = await extractText(p);
    if (p.num % 5 === 0) await new Promise(r => setTimeout(r));
  }
  for (const p of pages) p.scanned = p.text.str.replace(/\s/g, '').length < 20;
  updateScanNote();
}

function updateScanNote() {
  const scanned = pages.filter(p => p.scanned).map(p => p.num);
  $('scanNote').classList.toggle('hidden', !scanned.length);
  if (!scanned.length) return;
  const list = scanned.length === pages.length ? 'All pages are' : `Page${scanned.length > 1 ? 's' : ''} ${scanned.length > 6 ? scanned.slice(0, 6).join(', ') + '…' : scanned.join(', ')} ${scanned.length > 1 ? 'are' : 'is'}`;
  $('scanNoteText').textContent = `${list} scanned images with no text. Sable reads them with OCR on this device. OCR can misread, so check the boxes and draw any it missed.`;
}

// A "comb" field prints one character per cell (NIK, KTP and account numbers on Indonesian forms).
// Find runs of 5+ single characters with cell-sized gaps, so they read as one value and get one bar.
// entries: { single, gap (null if not on the same line as the one before), h, pos }
function findCombs(entries) {
  const comb = entries.map(() => null);
  let start = -1;
  const close = end => {
    if (start >= 0 && end - start + 1 >= 5) {
      const pitch = (entries[end].pos - entries[start].pos) / (end - start);
      for (let k = start; k <= end; k++) comb[k] = { run: start, pitch };
    }
    start = -1;
  };
  entries.forEach((e, i) => {
    if (e.single && start >= 0 && e.gap != null && e.gap > 0.3 * e.h && e.gap < 4 * e.h) return;
    close(i - 1);
    if (e.single) start = i;
  });
  close(entries.length - 1);
  return comb;
}

async function extractText(p) {
  const tc = await p.page.getTextContent();
  const list = [];
  let prev = null;
  for (const it of tc.items) {
    if (!it.str) continue;
    const tx = pdfjsLib.Util.transform(p.vp.transform, it.transform);
    const lx = Math.hypot(tx[0], tx[1]) || 1, h = Math.hypot(tx[2], tx[3]) || 1;
    const u = [tx[0] / lx, tx[1] / lx], up = [tx[2] / h, tx[3] / h];
    const base = [tx[4], tx[5]];
    let along = 0, perp = 0;
    if (prev) {
      const dx = base[0] - prev.end[0], dy = base[1] - prev.end[1];
      along = dx * prev.u[0] + dy * prev.u[1];
      perp = dx * prev.up[0] + dy * prev.up[1];
    }
    const sameLine = !prev || Math.abs(perp) <= h * 0.5;
    const e = { it, base, u, up, h, along, newline: !sameLine, font: tc.styles[it.fontName]?.fontFamily,
                end: [base[0] + u[0] * it.width, base[1] + u[1] * it.width] };
    list.push(e);
    prev = e;
  }
  const combs = findCombs(list.map((e, i) => ({
    single: e.it.str.length === 1 && /[A-Za-z0-9]/.test(e.it.str),
    gap: i && !e.newline ? e.along : null, h: e.h, pos: e.base[0] * e.u[0] + e.base[1] * e.u[1],
  })));
  let str = '';
  const spans = [];
  list.forEach((e, i) => {
    const cb = combs[i], same = cb && combs[i - 1] && combs[i - 1].run === cb.run;
    if (i) {
      if (e.newline) str += '\n';
      else if (!same && e.along > e.h * 0.2 && !/\s$/.test(str) && !/^\s/.test(e.it.str)) str += ' ';
    }
    spans.push({ s0: str.length, s1: str.length + e.it.str.length, str: e.it.str, base: e.base, u: e.u, up: e.up, h: e.h,
                 W: e.it.width, font: e.font, pitch: cb ? cb.pitch : 0 });
    // Dotted or underscored fill-in lines ("........") sit between the words of a filled form field. For matching they
    // become spaces of the same length, so a value is not cut in two and the box positions stay exact.
    str += e.it.str.replace(/[._\-–—·…]{4,}/g, m => ' '.repeat(m.length));
  });
  return { str, spans };
}

// Box (PDF points, top-left origin) around chars [a, b) of one text item.
function spanRect(sp, a, b) {
  if (sp.box) {                          // OCR word: axis-aligned box, characters spread evenly
    const n = sp.str.length;
    if (sp.pitch) {                      // one character in its own cell: cover the whole cell
      const cx = sp.box.x + sp.box.w / 2;
      return { x: cx - sp.pitch / 2, y: sp.box.y - 0.3 * sp.box.h, w: sp.pitch, h: 1.6 * sp.box.h };
    }
    const pad = Math.max(1.5, sp.box.h * 0.08);
    return { x: sp.box.x + sp.box.w * a / n - pad, y: sp.box.y - 1, w: sp.box.w * (b - a) / n + 2 * pad, h: sp.box.h + 2 };
  }
  let x0, x1, y0 = -0.2 * sp.h, y1 = 0.88 * sp.h;
  if (sp.pitch) {                        // one character in its own cell: cover the whole cell, borders included
    x0 = sp.W / 2 - sp.pitch / 2; x1 = sp.W / 2 + sp.pitch / 2; y0 = -0.32 * sp.h; y1 = 1.04 * sp.h;
  } else {
    const pad = sp.h * 0.1;
    x0 = sp.W * frac(sp, a) - pad; x1 = sp.W * frac(sp, b) + pad;
  }
  const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    .map(([x, y]) => [sp.base[0] + sp.u[0] * x + sp.up[0] * y, sp.base[1] + sp.u[1] * x + sp.up[1] * y]);
  const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

// Boxes that sit on one line and touch (or nearly) become one bar, so a value split over many items is one box.
function mergeLine(rects) {
  const out = [];
  for (const r of rects) {
    const m = out.find(o => {
      const ov = Math.min(o.y + o.h, r.y + r.h) - Math.max(o.y, r.y);
      const gap = Math.max(o.x, r.x) - Math.min(o.x + o.w, r.x + r.w);
      return ov > 0.5 * Math.min(o.h, r.h) && gap < 0.6 * Math.max(o.h, r.h);
    });
    if (!m) { out.push({ ...r }); continue; }
    const x0 = Math.min(m.x, r.x), y0 = Math.min(m.y, r.y), x1 = Math.max(m.x + m.w, r.x + r.w), y1 = Math.max(m.y + m.h, r.y + r.h);
    Object.assign(m, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return out;
}

function rangeRects(p, s, e) {
  const out = [];
  for (const sp of p.text.spans) {
    if (sp.s1 <= s || sp.s0 >= e) continue;
    out.push(spanRect(sp, Math.max(s, sp.s0) - sp.s0, Math.min(e, sp.s1) - sp.s0));
  }
  return mergeLine(out);
}

// ---------- Detection ----------
function runDetect() {
  marks = marks.filter(m => m.cat === 'manual');
  for (const k in catCounts) delete catCounts[k];
  for (const k in termCounts) delete termCounts[k];
  for (const p of pages) {
    if (!p.text) continue;
    const str = p.text.str, claimed = [];
    const add = (cat, label, found, count) => {
      if (count) catCounts[cat] = (catCounts[cat] || 0) + found.length;
      if (!enabled.has(cat) && cat !== 'custom') return;
      for (const [s, e] of found) {
        if (claimed.some(([a, b]) => s < b && e > a)) continue;
        const rects = rangeRects(p, s, e);
        if (!rects.length) continue;
        claimed.push([s, e]);
        const key = `${p.num}:${cat}:${Math.round(rects[0].x)}:${Math.round(rects[0].y)}`;
        marks.push({ id: nextId++, page: p.num, cat, label, rects, key, off: ignored.has(key) });
      }
    };
    if (terms.length) {
      for (const t of terms) termCounts[t] = (termCounts[t] || 0) + PII.findTerms(str, [t]).length;
      add('custom', 'Your terms', PII.findTerms(str, terms), false);
    }
    for (const c of PII.CATEGORIES) {
      const found = c.find(str);
      if (!found.length) continue;
      if (enabled.has(c.id)) add(c.id, c.label, found, true);
      else catCounts[c.id] = (catCounts[c.id] || 0) + found.length;
    }
  }
  renderChips();
  refresh();
}

// ---------- Marks ----------
function drawMarks(p) {
  p.ov.querySelectorAll('.mk').forEach(n => n.remove());
  for (const m of marks) {
    if (m.page !== p.num) continue;
    for (const r of m.rects) {
      const d = document.createElement('div');
      d.className = 'mk' + (m.off ? ' off' : '');
      d.dataset.id = m.id;
      d.title = (m.cat === 'manual' ? 'Drawn box' : m.label) + (m.off ? ' · click to redact again' : ' · click to keep');
      d.style.cssText = `left:${r.x / p.w * 100}%;top:${r.y / p.h * 100}%;width:${r.w / p.w * 100}%;height:${r.h / p.h * 100}%`;
      p.ov.appendChild(d);
    }
  }
}

function refresh() {
  pages.forEach(drawMarks);
  const active = marks.filter(m => !m.off);
  const onPages = new Set(active.map(m => m.page)).size;
  $('summary').textContent = active.length
    ? `${active.length} redaction${active.length === 1 ? '' : 's'} on ${onPages} page${onPages === 1 ? '' : 's'}`
    : (pdfDoc ? 'Nothing marked yet' : 'Open a PDF to start');
  $('redactBtn').disabled = busy || ocrBusy || !active.length;
  $('redactBtn').title = ocrBusy ? 'Still reading scanned pages' : active.length ? '' : 'Mark something first';
}

$('pages').addEventListener('click', e => {
  const d = e.target.closest('.mk');
  if (!d) return;
  const m = marks.find(m => m.id === +d.dataset.id);
  if (!m) return;
  if (m.cat === 'manual') marks = marks.filter(x => x !== m);
  else { m.off = !m.off; m.off ? ignored.add(m.key) : ignored.delete(m.key); }
  refresh();
  commit();
});

// Draw a box by dragging on empty page area
function wireDraw(p) {
  let start = null, ghost = null;
  const pt = e => {
    const r = p.ov.getBoundingClientRect();
    return [Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1) * p.w, Math.min(Math.max((e.clientY - r.top) / r.height, 0), 1) * p.h];
  };
  p.ov.addEventListener('pointerdown', e => {
    if (e.target !== p.ov || e.button !== 0) return;
    start = pt(e);
    ghost = document.createElement('div'); ghost.className = 'draft'; p.ov.appendChild(ghost);
    p.ov.setPointerCapture(e.pointerId);
  });
  p.ov.addEventListener('pointermove', e => {
    if (!start) return;
    const [x, y] = pt(e);
    const l = Math.min(start[0], x), t = Math.min(start[1], y);
    ghost.style.cssText = `left:${l / p.w * 100}%;top:${t / p.h * 100}%;width:${Math.abs(x - start[0]) / p.w * 100}%;height:${Math.abs(y - start[1]) / p.h * 100}%`;
  });
  const end = e => {
    if (!start) return;
    const [x, y] = pt(e);
    ghost.remove(); ghost = null;
    const r = { x: Math.min(start[0], x), y: Math.min(start[1], y), w: Math.abs(x - start[0]), h: Math.abs(y - start[1]) };
    start = null;
    if (r.w * BASE * zoom < 6 || r.h * BASE * zoom < 6) return;
    marks.push({ id: nextId++, page: p.num, cat: 'manual', label: 'Drawn box', rects: [r], off: false });
    refresh();
    commit();
  };
  p.ov.addEventListener('pointerup', end);
  p.ov.addEventListener('pointercancel', () => { start = null; ghost?.remove(); ghost = null; });
}

// ---------- Undo / redo ----------
// Covers what you do by hand on the pages: keeping or redacting a box again, drawing a box, removing a drawn box.
// Chips (categories and your own words) are settings, so they are not part of it. The list is cleared when another file opens.
const hist = { list: [], i: -1 };
const HIST_MAX = 100;
const snapshot = () => JSON.stringify({
  ignored: [...ignored].sort(),
  manual: marks.filter(m => m.cat === 'manual').map(m => ({ page: m.page, rects: m.rects })),
});
function applySnapshot(s) {
  const d = JSON.parse(s);
  ignored.clear();
  d.ignored.forEach(k => ignored.add(k));
  marks = marks.filter(m => m.cat !== 'manual');
  for (const m of d.manual) marks.push({ id: nextId++, page: m.page, cat: 'manual', label: 'Drawn box', rects: m.rects, off: false });
  for (const m of marks) if (m.cat !== 'manual') m.off = ignored.has(m.key);
  refresh();
}
function syncHistory() {
  $('undoBtn').disabled = hist.i <= 0;
  $('redoBtn').disabled = hist.i >= hist.list.length - 1;
}
function histReset() { hist.list = [snapshot()]; hist.i = 0; syncHistory(); }
function commit() {
  const s = snapshot();
  if (s === hist.list[hist.i]) return;
  hist.list.length = hist.i + 1;          // a new edit drops whatever could have been redone
  hist.list.push(s);
  if (hist.list.length > HIST_MAX) hist.list.shift();
  hist.i = hist.list.length - 1;
  syncHistory();
}
function step(d) {
  const i = hist.i + d;
  if (busy || i < 0 || i >= hist.list.length) return;
  hist.i = i;
  applySnapshot(hist.list[i]);
  syncHistory();
}
$('undoBtn').onclick = () => step(-1);
$('redoBtn').onclick = () => step(1);

// Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo. The search box and the dialogs keep their own undo.
document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  const isUndo = k === 'z' && !e.shiftKey;
  const isRedo = (k === 'z' && e.shiftKey) || (k === 'y' && e.ctrlKey && !e.metaKey);
  if (!isUndo && !isRedo) return;
  if (e.target.closest?.('textarea, input[type=text], select, dialog')) return;
  e.preventDefault();
  step(isUndo ? -1 : 1);
});
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
$('undoBtn').title = `Undo (${isMac ? '⌘' : 'Ctrl'}+Z)`;
$('redoBtn').title = isMac ? 'Redo (⌘+Shift+Z)' : 'Redo (Ctrl+Shift+Z or Ctrl+Y)';

// ---------- OCR for scanned pages ----------
async function getWorker(lang) {
  if (ocrWorker && ocrLang === lang) return ocrWorker;
  if (ocrWorker) { await ocrWorker.terminate(); ocrWorker = null; }
  ocrWorker = await Tesseract.createWorker(lang, 1, {
    logger: m => { if (m.status === 'recognizing text') setStatus(`${ocrLabel} · ${Math.round(m.progress * 100)}%`); },
  });
  ocrLang = lang;
  return ocrWorker;
}

async function ocrPage(p, worker) {
  const scale = 250 / 72;
  const vp = p.page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await p.page.render({ canvasContext: ctx, viewport: vp }).promise;
  const { data } = await worker.recognize(c);
  c.width = c.height = 0;
  let str = '';
  const spans = [];
  const lines = data.lines?.length ? data.lines : [{ words: data.words || [] }];
  for (const ln of lines) {
    // Box borders can be read as | [ ] between characters; drop them, then spot one-character-per-cell runs
    const ws = (ln.words || []).map(w => ({ w, t: (w.text || '').trim().replace(/(?<=[0-9A-Za-z])[|\[\]!_](?=[0-9A-Za-z])/g, '').replace(/[._\-–—·…]{4,}/g, '').trim() })).filter(x => x.t);
    const sc = 1 / scale;
    const combs = findCombs(ws.map((x, i) => ({
      single: x.t.length === 1 && /[A-Za-z0-9]/.test(x.t),
      gap: i ? (x.w.bbox.x0 - ws[i - 1].w.bbox.x1) * sc : null,
      h: (x.w.bbox.y1 - x.w.bbox.y0) * sc, pos: x.w.bbox.x0 * sc,
    })));
    ws.forEach(({ w, t }, i) => {
      const cb = combs[i], same = cb && combs[i - 1] && combs[i - 1].run === cb.run;
      if (i && !same) str += ' ';
      const b = w.bbox;
      spans.push({ s0: str.length, s1: str.length + t.length, str: t, pitch: cb ? cb.pitch : 0,
                   box: { x: b.x0 / scale, y: b.y0 / scale, w: (b.x1 - b.x0) / scale, h: (b.y1 - b.y0) / scale } });
      str += t;
    });
    if (ws.length) str += '\n';
  }
  return { str, spans };
}

async function ocrScanned() {
  const todo = pages.filter(p => p.scanned);
  if (!todo.length) return;
  const my = session;
  ocrBusy = true; refresh();
  try {
    ocrLabel = 'Loading OCR engine';
    setStatus('Loading OCR engine…');
    const worker = await getWorker(ocrChoice);
    let i = 0;
    for (const p of todo) {
      if (my !== session) return;
      ocrLabel = `Reading scanned page ${++i} of ${todo.length}`;
      setStatus(ocrLabel + '…');
      p.text = await ocrPage(p, worker);
      if (my !== session) return;
      runDetect();                       // marks appear page by page
    }
    setStatus('');
  } catch (err) {
    console.error(err);
    if (my === session) setStatus('Could not read scanned pages (the OCR engine needs a connection to load once). Draw boxes by hand or try again.');
  } finally {
    if (my === session) { ocrBusy = false; refresh(); }
  }
}
// Scan language: a custom listbox, same pattern as a select menu (arrow keys, Enter, Esc, click outside)
const LANGS = [['eng', 'English'], ['ind', 'Indonesian'], ['ind+eng', 'Indonesian + English'], ['spa', 'Spanish'],
               ['fra', 'French'], ['deu', 'German'], ['ita', 'Italian'], ['por', 'Portuguese'], ['nld', 'Dutch']];
let ocrChoice = 'eng';
const langBtn = $('ocrLangBtn'), langList = $('ocrLangList');
let langActive = 0;
const CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function renderLangs() {
  langList.replaceChildren();
  LANGS.forEach(([code, name], i) => {
    const li = document.createElement('li');
    li.id = 'lang-' + i; li.dataset.i = i; li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(code === ocrChoice));
    li.className = 'flex h-8 cursor-pointer items-center justify-between gap-2 rounded-sm px-2 ' + (i === langActive ? 'bg-accent' : '');
    const t = document.createElement('span'); t.textContent = name;
    li.appendChild(t);
    if (code === ocrChoice) li.insertAdjacentHTML('beforeend', CHECK);
    langList.appendChild(li);
  });
  langList.setAttribute('aria-activedescendant', 'lang-' + langActive);
}
function openLangs() {
  langActive = Math.max(0, LANGS.findIndex(l => l[0] === ocrChoice));
  renderLangs();
  langList.classList.remove('hidden');
  langBtn.setAttribute('aria-expanded', 'true');
  langList.focus();
}
function closeLangs(refocus = true) {
  langList.classList.add('hidden');
  langBtn.setAttribute('aria-expanded', 'false');
  if (refocus) langBtn.focus();
}
function pickLang(i) {
  const [code, name] = LANGS[i];
  closeLangs();
  if (code === ocrChoice) return;
  ocrChoice = code;
  $('ocrLangName').textContent = name;
  if (pdfDoc && !ocrBusy) { session++; ocrScanned(); }
}
langBtn.addEventListener('click', () => langList.classList.contains('hidden') ? openLangs() : closeLangs());
langBtn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openLangs(); } });
langList.addEventListener('click', e => { const li = e.target.closest('[data-i]'); if (li) pickLang(+li.dataset.i); });
langList.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    langActive = (langActive + (e.key === 'ArrowDown' ? 1 : -1) + LANGS.length) % LANGS.length;
    renderLangs();
  } else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickLang(langActive); }
  else if (e.key === 'Escape') { e.preventDefault(); closeLangs(); }
  else if (e.key === 'Tab') closeLangs(false);
});
document.addEventListener('pointerdown', e => { if (!langBtn.parentElement.contains(e.target)) closeLangs(false); });

// ---------- Redact & download ----------
const sha256 = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');

function busyUI(text, frac) {
  if (!$('busyDlg').open) $('busyDlg').showModal();
  $('busyText').textContent = text;
  $('busyBar').style.width = Math.round(frac * 100) + '%';
}

$('redactBtn').onclick = async () => {
  const active = marks.filter(m => !m.off);
  if (!active.length || busy) return;
  busy = true; refresh();
  try {
    const scale = dpi / 72;
    const out = await PDFLib.PDFDocument.create({ updateMetadata: false });
    for (const p of pages) {
      busyUI(`Redacting page ${p.num} of ${pages.length}…`, (p.num - 1) / pages.length);
      const vp = p.page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await p.page.render({ canvasContext: ctx, viewport: vp }).promise;
      // Black boxes go onto the pixels before the page is encoded, so nothing underneath survives.
      ctx.fillStyle = '#000';
      for (const m of active) if (m.page === p.num)
        for (const r of m.rects) ctx.fillRect(Math.floor(r.x * scale) - 1, Math.floor(r.y * scale) - 1, Math.ceil(r.w * scale) + 2, Math.ceil(r.h * scale) + 2);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
      c.width = c.height = 0;
      const img = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const page = out.addPage([p.w, p.h]);
      page.drawImage(img, { x: 0, y: 0, width: p.w, height: p.h });
      await new Promise(r => setTimeout(r));
    }
    busyUI('Checking the result…', 0.97);
    const bytes = await out.save({ useObjectStreams: false });
    const checks = await verify(bytes);
    lastOutput = { bytes, name: `${baseName}-redacted.pdf` };
    lastLog = await buildLog(active, bytes, checks);
    download(lastOutput);
    showReport(active, checks);
  } catch (err) {
    console.error(err);
    $('busyDlg').close();
    setStatus('Redaction failed: ' + (err.message || err));
  } finally {
    busy = false; $('busyDlg').open && $('busyDlg').close(); refresh();
  }
};

// Re-open the output and confirm there is nothing left to leak.
async function verify(bytes) {
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  let chars = 0, annots = 0;
  for (let i = 1; i <= doc.numPages; i++) {
    const pg = await doc.getPage(i);
    chars += (await pg.getTextContent()).items.reduce((n, it) => n + it.str.trim().length, 0);
    annots += (await pg.getAnnotations()).length;
  }
  const meta = await doc.getMetadata();
  const props = Object.keys(meta.info || {}).filter(k => !/^Is|^PDFFormatVersion$/.test(k));
  const attachments = await doc.getAttachments();
  const result = { pages: doc.numPages, chars, annots, props, xmp: !!meta.metadata, attachments: attachments ? Object.keys(attachments).length : 0 };
  doc.destroy();
  return result;
}

async function buildLog(active, bytes, v) {
  const by = {};
  for (const m of active) {
    const k = m.cat === 'manual' ? 'Drawn box' : m.label;
    const row = (by[m.page] ??= {});
    row[k] = (row[k] || 0) + 1;
  }
  return [
    'Sable redaction log',
    'This log lists categories and counts only. It contains none of the redacted content.',
    '',
    `Source file:  ${baseName}.pdf`,
    `Output file:  ${baseName}-redacted.pdf`,
    `Date:         ${new Date().toISOString()}`,
    `Source SHA-256: ${await sha256(pdfBytes)}`,
    `Output SHA-256: ${await sha256(bytes)}`,
    `Redactions:   ${active.length}`,
    `Method:       pages re-rendered at ${dpi} dpi with black boxes burned into the pixels, rebuilt as an image-only PDF`,
    `Verified:     ${v.chars} text characters, ${v.annots} annotations, ${v.props.length} document properties, ${v.attachments} attachments in output`,
    '',
    ...Object.keys(by).map(Number).sort((a, b) => a - b).map(pg =>
      `Page ${pg}: ` + Object.entries(by[pg]).map(([k, n]) => `${k} x${n}`).join(', ')),
    '',
  ].join('\n');
}

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);   // after the file is on its way, so the ask never delays the download
}
const download = o => save(new Blob([o.bytes], { type: 'application/pdf' }), o.name);

function showReport(active, v) {
  const ok = '<svg class="mt-0.5 shrink-0" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const bad = '<svg class="mt-0.5 shrink-0" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  const row = (pass, text) => `<li class="flex gap-2.5">${pass ? ok : bad}<span>${text}</span></li>`;
  const pg = new Set(active.map(m => m.page)).size;
  $('reportSub').textContent = `${lastOutput.name}`;
  $('reportChecks').innerHTML = [
    row(true, `${active.length} redaction${active.length === 1 ? '' : 's'} burned in across ${pg} page${pg === 1 ? '' : 's'}`),
    row(v.chars === 0, v.chars === 0 ? 'No text layer left in the file (re-checked after saving)' : `Output still contains ${v.chars} characters of text`),
    row(!v.props.length && !v.xmp, !v.props.length && !v.xmp ? 'Author, title, dates and other document properties removed' : 'Some document properties remain: ' + v.props.join(', ')),
    row(!v.annots && !v.attachments, !v.annots && !v.attachments ? 'Comments, form data and attachments removed' : 'Annotations or attachments remain'),
  ].join('');
  if ($('busyDlg').open) $('busyDlg').close();
  $('reportDlg').showModal();
}
$('closeReport').onclick = () => $('reportDlg').close();
$('againBtn').onclick = () => lastOutput && download(lastOutput);
$('logBtn').onclick = () => save(new Blob([lastLog], { type: 'text/plain' }), `${baseName}-redaction-log.txt`);
