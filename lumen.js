'use strict';
// Lumen: add an invisible text layer to a scanned PDF, and show where every word came from.
// pdf.js shows the pages, counts the text on each and draws pages for OCR; Tesseract.js (in a worker) reads the words;
// pdf-lib writes them onto the original pages; pdf.js then reads the saved file back to check it.

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);
const { PDFDocument, PDFString } = PDFLib;

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

function setSidebar(open) {
  const b = $('sidebarBtn'), label = open ? 'Hide sidebar' : 'Show sidebar';
  $('sidebar').dataset.open = open;
  b.setAttribute('aria-expanded', open); b.setAttribute('aria-label', label); b.title = label;
  try { localStorage.setItem('sidebar', open ? 'open' : 'closed'); } catch {}
}
$('sidebarBtn').onclick = () => setSidebar($('sidebar').dataset.open !== 'true');
try { if (localStorage.getItem('sidebar') === 'closed') setSidebar(false); } catch {}

const BASE = 1.4;                             // css px per PDF point at 100% zoom
const MAX_BYTES = 100 * 1024 * 1024;
const MIN_TEXT = 20;                          // a page with fewer characters than this counts as an image
const MAX_PX = 30e6;                          // a page is never drawn bigger than this for OCR (A3 at 300 dpi is about 17 million)
const MIN_CONF = 25;                          // words Tesseract is less sure of than this are left out
const LOW_CONF = 70;                          // under this a word is drawn dashed, and a page whose words average under it is flagged
const MAX_HITS_SHOWN = 300;
const S = { file: null, bytes: null, password: undefined, doc: null, pages: [], out: null, phase: 'empty', busy: false, run: null,
  lang: 'eng', lang2: 'ind', note: '', plan: null, cur: 0, pick: null, hits: [], hitI: -1, hitScrolled: false, q: '', zoom: 1, paneOpen: false, hov: -1 };

const pl = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const fmtBytes = n => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const tick = () => new Promise(r => setTimeout(r));
const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const SVG_OK = '<svg class="read mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const ICON_BAD = '<svg class="mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const ICON_DOT = '<svg class="mt-0.5 shrink-0 text-muted-foreground" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M7 12h10"/></svg>';
const big = icon => icon.replace('mt-0.5 ', '').replace('width="14" height="14"', 'width="18" height="18"');
const fold = s => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();       // case and accents do not matter when searching

// Page numbers as a short text: 1-3, 5, 8-9
function spans(list) {
  const out = [];
  for (let i = 0; i < list.length;) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(j > i ? `${list[i]}-${list[j]}` : `${list[i]}`);
    i = j + 1;
  }
  return out.join(', ');
}

// ---------- Controls ----------
// The same components as Penned and Folio: switch (with a reveal), segmented choice with a sliding highlight, and a custom listbox.
const isOn = id => $(id).getAttribute('aria-checked') === 'true';
const onOpt = () => {
  S.note = '';
  if (S.phase === 'done') newJob();                         // a changed setting is a new job: the old result no longer matches it
  refreshPlan();
};

function makeSwitch(btn, onChange) {
  const reveal = btn.dataset.reveals && $(btn.dataset.reveals);
  const set = on => {
    const st = on ? 'checked' : 'unchecked';
    btn.setAttribute('aria-checked', on); btn.dataset.state = st; btn.firstElementChild.dataset.state = st;
    if (reveal) { reveal.dataset.open = on; reveal.inert = !on; }
  };
  btn.onclick = () => { set(btn.getAttribute('aria-checked') !== 'true'); onChange(); };
  set(btn.getAttribute('aria-checked') === 'true');
}

function makeChoice(group, attr, cols, onChange) {
  const btns = [...group.querySelectorAll('[role=radio]')];
  const set = (v, notify = true) => {
    btns.forEach((b, i) => {
      const on = b.dataset[attr] === v;
      b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1;
      if (on) group.style.setProperty('--i', i);
    });
    group.dataset.value = v;
    if (notify) onChange();
  };
  group.addEventListener('click', e => { const b = e.target.closest('[role=radio]'); if (b) set(b.dataset[attr]); });
  group.addEventListener('keydown', e => {
    const d = cols ? { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key] : { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const i = btns.findIndex(b => b.dataset[attr] === group.dataset.value);
    let j = i + d;
    if (cols && Math.abs(d) === 1 && Math.floor(j / cols) !== Math.floor(i / cols)) j = i;
    j = Math.min(btns.length - 1, Math.max(0, j));
    set(btns[j].dataset[attr]); btns[j].focus();
  });
  set(btns.find(b => b.getAttribute('aria-checked') === 'true').dataset[attr], false);
  return set;
}

// Custom listbox: a button that opens a list under it (or above, when there is no room), with arrow-key control.
function makeListbox({ btn, list, items, onPick }) {
  const opts = () => [...list.querySelectorAll('[role=option]')];
  const isOpen = () => !list.classList.contains('hidden');
  items.forEach((it, i) => {
    const o = document.createElement('div');
    o.id = `${list.id}-${i}`; o.dataset.value = it.value;
    o.setAttribute('role', 'option'); o.setAttribute('aria-selected', 'false');
    o.className = 'flex cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 data-[active=true]:bg-accent data-[active=true]:text-accent-foreground';
    o.innerHTML = '<span class="truncate"></span><svg class="invisible shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
    o.firstElementChild.textContent = it.label;
    list.append(o);
  });
  const setActive = o => { opts().forEach(x => { x.dataset.active = x === o; }); list.setAttribute('aria-activedescendant', o.id); o.scrollIntoView({ block: 'nearest' }); };
  const open = () => {
    const r = btn.getBoundingClientRect(), below = innerHeight - r.bottom - 12, above = r.top - 12, up = below < 180 && above > below;
    Object.assign(list.style, { left: r.left + 'px', width: r.width + 'px', maxHeight: Math.min(288, up ? above : below) + 'px',
      top: up ? 'auto' : r.bottom + 4 + 'px', bottom: up ? innerHeight - r.top + 4 + 'px' : 'auto' });
    list.classList.remove('hidden'); btn.setAttribute('aria-expanded', 'true'); btn.lastElementChild.classList.add('rotate-180');
    setActive(opts().find(o => o.getAttribute('aria-selected') === 'true') || opts()[0]);
    list.focus();
  };
  const close = refocus => {
    list.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); btn.lastElementChild.classList.remove('rotate-180');
    if (refocus) btn.focus();
  };
  const pick = v => { close(true); onPick(v); };
  btn.onclick = () => (isOpen() ? close(false) : open());
  btn.onkeydown = e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } };
  list.onclick = e => { const o = e.target.closest('[role=option]'); if (o) pick(o.dataset.value); };
  list.onmousemove = e => { const o = e.target.closest('[role=option]'); if (o && o.dataset.active !== 'true') setActive(o); };
  list.onkeydown = e => {
    const all = opts(), i = all.findIndex(o => o.dataset.active === 'true');
    switch (e.key) {
      case 'ArrowDown': setActive(all[Math.min(i + 1, all.length - 1)]); break;
      case 'ArrowUp': setActive(all[Math.max(i - 1, 0)]); break;
      case 'Home': setActive(all[0]); break;
      case 'End': setActive(all[all.length - 1]); break;
      case 'Enter': case ' ': pick(all[i].dataset.value); break;
      case 'Escape': close(true); break;
      case 'Tab': close(false); return;
      default: return;
    }
    e.preventDefault();
  };
  document.addEventListener('pointerdown', e => { if (isOpen() && !list.contains(e.target) && !btn.contains(e.target)) close(false); });
  addEventListener('resize', () => isOpen() && close(false));
  for (const t of ['wheel', 'touchmove']) addEventListener(t, e => { if (isOpen() && !list.contains(e.target)) close(false); }, { passive: true });
  return { select(v) { opts().forEach(o => { const on = o.dataset.value === v; o.setAttribute('aria-selected', on); o.lastElementChild.classList.toggle('invisible', !on); }); } };
}

// Tesseract language codes. Same list as Sable. Two languages are read together as "eng+ind".
const LANGS = [['eng', 'English'], ['ind', 'Indonesian'], ['spa', 'Spanish'], ['fra', 'French'],
               ['deu', 'German'], ['ita', 'Italian'], ['por', 'Portuguese'], ['nld', 'Dutch']];
const langName = c => LANGS.find(l => l[0] === c)[1];

const DPI_NOTES = {
  150: 'Fastest. Fine for large, clean print; small print and faint scans may be missed.',
  200: 'Balanced. Reads most office scans well and takes about half the time of 300.',
  300: 'Slowest, about twice as long as 200. Best for small print, faint ink and fax-quality scans.',
};
makeChoice($('dpi'), 'value', 0, () => { $('dpiNote').textContent = DPI_NOTES[$('dpi').dataset.value]; onOpt(); });
$('dpiNote').textContent = DPI_NOTES[$('dpi').dataset.value];

const mkLang = (which, key) => makeListbox({ btn: $(which + 'Btn'), list: $(which + 'List'), items: LANGS.map(([value, label]) => ({ value, label })),
  onPick: v => { S[key] = v; syncLangs(); onOpt(); } });
const langBox = mkLang('lang', 'lang'), lang2Box = mkLang('lang2', 'lang2');
function syncLangs() {
  if (S.lang2 === S.lang) S.lang2 = S.lang === 'eng' ? 'ind' : 'eng';     // a second language must be a different one
  $('langName').textContent = langName(S.lang); langBox.select(S.lang);
  $('lang2Name').textContent = langName(S.lang2); lang2Box.select(S.lang2);
}
syncLangs();

makeSwitch($('skipOn'), onOpt);
makeSwitch($('rangeOn'), onOpt);
makeSwitch($('lang2On'), () => { syncLangs(); onOpt(); });
$('rangeText').addEventListener('input', onOpt);

const langCode = () => isOn('lang2On') && S.lang2 !== S.lang ? `${S.lang}+${S.lang2}` : S.lang;

// ---------- Choosing pages ----------
// "1-5, 9" -> [1,2,3,4,5,9]. Returns { pages } or { error }.
function parseRange(text, n) {
  const set = new Set();
  const parts = text.split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) return { error: 'Type the pages to read, such as 1-5, 9.' };
  for (const p of parts) {
    const m = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(p);
    if (!m) return { error: `Could not read “${clip(p, 20)}”. Use numbers and ranges such as 1-5, 9.` };
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b < 1 || a > n || b > n) return { error: `This file has ${pl(n, 'page')}, so ${a < 1 || a > n ? a : b} is out of range.` };
    if (b < a) return { error: `“${p}” runs backwards. Write it as ${b}-${a}.` };
    for (let i = a; i <= b; i++) set.add(i);
  }
  return { pages: [...set].sort((x, y) => x - y) };
}

function selection() {
  const n = S.pages.length;
  let cand = S.pages.map(p => p.n), error = '';
  if (isOn('rangeOn')) {
    const r = parseRange($('rangeText').value, n);
    if (r.error) { error = r.error; cand = []; } else cand = r.pages;
  }
  const skip = isOn('skipOn');
  return { pages: cand.filter(k => !(skip && S.pages[k - 1].has)), error };
}

// ---------- Page strip, badges, summary ----------
const STATE_LABEL = { has: 'has text', todo: 'no text yet', doing: 'being read now', done: 'text added', none: 'nothing found to read', fail: 'could not be read' };

function buildMap() {
  const host = $('map');
  host.replaceChildren();
  S.pages.forEach((p, i) => { const c = document.createElement('i'); c.dataset.i = i; p.cell = c; host.append(c); });
  host.dataset.size = S.pages.length <= 60 ? 'l' : 's';
  host.setAttribute('aria-label', `One square for each of the ${pl(S.pages.length, 'page')}. Click one to go to the page.`);
}
$('map').addEventListener('click', e => { const c = e.target.closest('i'); if (c) goPage(+c.dataset.i); });

function paintPage(p) {
  p.cell.dataset.s = p.state;
  p.cell.dataset.off = !!(S.plan && !p.has && p.state === 'todo' && !S.plan.set.has(p.n));
  p.cell.title = `Page ${p.n}: ${STATE_LABEL[p.state]}`;
  badge(p);
}

// The note on the page itself: what is known about this page right now.
function badge(p) {
  let k = 'none', text, found = false;
  const ocr = p.ocr;
  if (p.state === 'doing') { k = 'doing'; text = 'Reading…'; }
  else if (p.state === 'fail') text = 'Could not be read';
  else if (ocr && ocr.words.length) {
    const avg = Math.round(ocr.conf);
    if (ocr.words.length >= 5 && avg < LOW_CONF) { k = 'low'; text = `Low confidence · ${avg}%`; }
    else { k = 'found'; found = true; text = `${pl(ocr.words.length, 'word')} read · ${avg}%`; }
  } else if (ocr) text = 'Read: no words found';
  else if (p.has) { k = 'found'; found = true; text = 'Text in the file'; }
  else text = S.plan && !S.plan.set.has(p.n) && S.phase !== 'done' ? 'No text yet · not selected' : 'No text yet';
  p.badge.dataset.k = k;
  p.badge.replaceChildren();
  if (found) p.badge.insertAdjacentHTML('beforeend', '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>');
  p.badge.append(document.createTextNode(text));
}

function refreshPlan() {
  if (!S.pages.length) return;
  const sel = selection();
  sel.set = new Set(sel.pages);
  S.plan = sel;
  const rErr = $('rangeErr');
  rErr.textContent = sel.error; rErr.classList.toggle('hidden', !sel.error);
  $('rangeText').setAttribute('aria-invalid', sel.error ? 'true' : 'false');
  S.pages.forEach(paintPage);
  const n = sel.pages.length;
  const why = sel.error ? 'Fix the page numbers first.'
    : n ? '' : (S.pages.every(p => p.has) && isOn('skipOn') ? 'Every page already has text. Turn off “Skip pages that already have text” to read them anyway.' : 'No pages are selected.');
  S.why = why;
  if (S.phase !== 'running') $('summary').textContent = S.note || (n ? `Will read ${pl(n, 'page')} in ${isOn('lang2On') && S.lang2 !== S.lang ? langName(S.lang) + ' and ' + langName(S.lang2) : langName(S.lang)}.` : why);
  syncMain();
  syncSearch();
}

function renderScan() {
  const total = S.pages.length, none = S.pages.filter(p => !p.has).length, has = total - none;
  const head = $('scanHead'), sub = $('scanSub');
  if (!none) {
    head.textContent = total === 1 ? 'This page already has text' : `All ${pl(total, 'page')} already have text`;
    sub.textContent = 'There is nothing to read. You can still search the text, or turn off “Skip pages that already have text” to read the images again.';
  } else {
    head.textContent = none === total ? (total === 1 ? 'This page has no text' : `None of the ${pl(total, 'page')} has text`) : `${none} of ${total} pages have no text`;
    sub.textContent = has ? `${pl(has, 'page')} already ${has === 1 ? 'has' : 'have'} text and ${has === 1 ? 'is' : 'are'} skipped by default.` : 'Every page is an image. Lumen will read them one by one.';
  }
  $('fileLabel').textContent = `${S.file.name} · ${pl(total, 'page')} · ${fmtBytes(S.file.size)}`;
}

// ---------- Phase and header button ----------
function setPhase(ph) {
  S.phase = ph;
  $('sidebar').dataset.phase = ph;
  $('sidebar').dataset.ready = ph !== 'empty';
  syncMain(); syncSearch();
}

function syncMain() {
  const b = $('mainBtn'), ph = S.phase;
  const SEARCHICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/></svg>';
  const DLICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>';
  const done = ph === 'done';
  $('mainLabel').textContent = done ? 'Download' : ph === 'running' ? 'Reading…' : 'Make searchable';
  $('mainIcon').innerHTML = done ? DLICON : SEARCHICON;
  b.disabled = ph === 'empty' || ph === 'running' || (ph === 'ready' && !(S.plan && S.plan.pages.length));
  b.title = ph === 'empty' ? 'Open a PDF first' : ph === 'running' ? 'Reading the pages' : done ? 'Download the searchable PDF' : (S.why || 'Read the pages that have no text');
  $('secRun').classList.toggle('hidden', ph !== 'running');
  $('opts').inert = ph === 'running';
  $('openBtn').disabled = ph === 'running';
}
$('mainBtn').onclick = () => { if (S.phase === 'done') download(); else if (S.phase === 'ready') runJob(); };

function showError(msg) { $('err').textContent = msg; $('err').classList.toggle('hidden', !msg); }

// ---------- Opening a file ----------
const mctx = document.createElement('canvas').getContext('2d');
function frac(font, str, i) {
  if (i <= 0) return 0;
  if (i >= str.length) return 1;
  mctx.font = `100px ${font || 'sans-serif'}`;
  const full = mctx.measureText(str).width;
  return full ? mctx.measureText(str.slice(0, i)).width / full : i / str.length;
}

// The words already in the file's text layer, with boxes in page points (top-left origin, as the reader sees the page).
function fileWords(tc, vp) {
  const words = [];
  let chars = 0, ln = 0, prev = null;
  for (const it of tc.items) {
    if (!it.str || !it.str.trim() || !(it.width > 0)) continue;
    const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
    const lx = Math.hypot(tx[0], tx[1]) || 1, h = Math.hypot(tx[2], tx[3]) || 1;
    const u = [tx[0] / lx, tx[1] / lx], up = [tx[2] / h, tx[3] / h], base = [tx[4], tx[5]];
    if (prev) {
      const perp = (base[0] - prev.end[0]) * prev.up[0] + (base[1] - prev.end[1]) * prev.up[1];
      if (Math.abs(perp) > prev.h * 0.5) ln++;
    }
    prev = { end: [base[0] + u[0] * it.width, base[1] + u[1] * it.width], up, h };
    const font = tc.styles[it.fontName]?.fontFamily;
    for (const m of it.str.matchAll(/\S+/g)) {
      const a = m.index, b = a + m[0].length, pad = h * 0.04;
      const x0 = it.width * frac(font, it.str, a) - pad, x1 = it.width * frac(font, it.str, b) + pad, y0 = -0.2 * h, y1 = 0.88 * h;
      const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [base[0] + u[0] * x + up[0] * y, base[1] + u[1] * x + up[1] * y]);
      const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]), x = Math.min(...xs), y = Math.min(...ys);
      words.push({ t: m[0], c: null, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, ln, src: 'file' });
      chars += m[0].length;
    }
  }
  return { words, chars };
}

async function openFile(file) {
  if (S.busy || S.phase === 'running') return;
  showError('');
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return showError('That is not a PDF. Choose a file that ends in .pdf.');
  if (file.size > MAX_BYTES) return showError('That file is over 100 MB. Lumen holds the whole file in memory, so it stays under that. Split it and read the parts.');
  S.busy = true;
  const title = $('dropTitle'), old = title.textContent;
  title.textContent = 'Opening…';
  $('drop').classList.remove('hidden');
  let bytes, doc, password, denied = false;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ data: bytes.slice() });
    task.onPassword = (cb, reason) => {
      const p = prompt(`${reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'Wrong password. Try again' : 'This PDF is password-protected. Password'}:`);
      if (p === null) { denied = true; task.destroy(); } else { password = p; cb(p); }
    };
    doc = await task.promise;
    // Look at every page: its size, and the characters and words in its text layer. A page with almost none is an image.
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      title.textContent = `Checking page ${n} of ${doc.numPages}…`;
      const pg = await doc.getPage(n);
      const vp = pg.getViewport({ scale: 1 });
      let fw = { words: [], chars: 0 };
      try { fw = fileWords(await pg.getTextContent(), vp); } catch (e) { console.error(e); }
      pg.cleanup();
      const has = fw.chars >= MIN_TEXT;
      pages.push({ n, w: vp.width, h: vp.height, chars: fw.chars, has, state: has ? 'has' : 'todo', file: fw.words, ocr: null, dataVer: 0, ovVer: -1 });
      if (n % 6 === 0) await tick();
    }
    if (S.doc) S.doc.destroy();
    Object.assign(S, { file, bytes, password, doc, pages, out: null, plan: null, cur: 0, pick: null, hits: [], hitI: -1, q: '', note: '' });
    $('q').value = ''; $('pageInd').textContent = ''; S.hitsByPage = new Map();
    setPane(paneWanted(), false);          // before the pages, so "fit to width" counts the pane
    buildPages(); buildMap(); renderScan();
    $('drop').classList.add('hidden');
    $('toolbar').classList.replace('hidden', 'flex');
    $('fileInfo').dataset.ready = 'true';
    $('intro').classList.add('hidden'); $('secScan').classList.remove('hidden');
    hideResult(); clearWord(); setWords(false);
    $('viewer').scrollTop = 0;
    setPhase('ready');
    refreshPlan(); updateCur(); renderSearch();
  } catch (e) {
    if (!denied) console.error(e);
    if (doc) doc.destroy();
    showError(denied ? 'A password is needed to open this file.' : /password/i.test(e.message || '') ? 'That password did not work.' : 'Could not read this file. Is it a valid PDF?');
    if (!S.pages.length) title.textContent = old;
  } finally {
    S.busy = false;
    if (S.pages.length) title.textContent = old;
  }
}

$('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('openBtn').onclick = () => $('fileInput').click();
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); $('drop').classList.add('bg-accent/50'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('bg-accent/50'); });
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); $('drop').classList.remove('bg-accent/50');
  const f = [...e.dataTransfer.files].find(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf') || e.dataTransfer.files[0];
  if (f) openFile(f);
});

// ---------- The viewer ----------
const io = new IntersectionObserver(entries => {
  for (const en of entries) {
    const p = S.pages[+en.target.dataset.i];
    p.inView = en.isIntersecting;
    if (en.isIntersecting) { if (!p.rendered) renderPage(p); ensureOverlay(p); }
  }
}, { root: $('viewer'), rootMargin: '800px 0px' });

function buildPages() {
  io.disconnect();
  const host = $('pages');
  host.replaceChildren();
  S.pages.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'page'; el.dataset.i = i; el.dataset.n = p.n;
    el.innerHTML = '<div class="holder"><div class="shimmer"></div></div><div class="ov"></div><span class="pbadge"></span>';
    Object.assign(p, { el, holder: el.children[0], ov: el.children[1], badge: el.children[2], rendered: false, tok: 0, task: null, inView: false });
    p.el.setAttribute('aria-label', `Page ${p.n}`);
    host.appendChild(el);
  });
  // On a narrow screen start with the page fitted to the width, so words are not cut off.
  const fit = ($('viewer').clientWidth - 32) / (Math.max(...S.pages.map(p => p.w)) * BASE);
  S.zoom = Math.max(0.3, Math.min(1, Math.floor(fit * 100) / 100));
  applyZoom();
}

function applyZoom() {
  $('zoomReset').textContent = Math.round(S.zoom * 100) + '%';
  for (const p of S.pages) {
    p.el.style.width = p.w * BASE * S.zoom + 'px';
    p.el.style.height = p.h * BASE * S.zoom + 'px';
    p.rendered = false;
    io.unobserve(p.el); io.observe(p.el);
  }
}
const setZoom = z => { S.zoom = Math.round(Math.min(3, Math.max(0.3, z)) * 100) / 100; applyZoom(); requestAnimationFrame(updateCur); };
$('zoomIn').onclick = () => setZoom(S.zoom + 0.1);
$('zoomOut').onclick = () => setZoom(S.zoom - 0.1);
$('zoomReset').onclick = () => setZoom(1);

async function renderPage(p) {
  const tok = ++p.tok;
  if (p.task) p.task.cancel();
  let pg;
  try { pg = await S.doc.getPage(p.n); } catch { return; }
  const vp = pg.getViewport({ scale: BASE * S.zoom * Math.min(devicePixelRatio || 1, 2) });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  p.task = pg.render({ canvasContext: c.getContext('2d'), viewport: vp });
  try { await p.task.promise; } catch { return; }
  if (tok !== p.tok) return;
  c.className = 'loading';
  p.holder.replaceChildren(c);
  p.holder.getBoundingClientRect();
  c.classList.remove('loading');
  p.rendered = true;
}

function goPage(i) {
  const p = S.pages[i];
  if (!p) return;
  $('viewer').scrollTo({ top: Math.max(0, p.el.offsetTop - 56), behavior: reduced() ? 'auto' : 'smooth' });
}

// The page in the middle of the viewer is the "current" page: the page strip and the page counter follow it.
function updateCur() {
  const v = $('viewer');
  if (!S.pages.length) return;
  const mid = v.scrollTop + v.clientHeight / 2;
  let lo = 0, hi = S.pages.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (S.pages[m].el.offsetTop <= mid) lo = m; else hi = m - 1; }
  if (lo !== S.cur || !$('pageInd').textContent) {
    S.pages[S.cur] && S.pages[S.cur].cell && delete S.pages[S.cur].cell.dataset.cur;
    S.cur = lo;
    S.pages[lo].cell.dataset.cur = 'true';
    $('pageInd').textContent = `Page ${lo + 1} of ${S.pages.length}`;
  }
}
let curRaf = 0;
$('viewer').addEventListener('scroll', () => { if (!curRaf) curRaf = requestAnimationFrame(() => { curRaf = 0; updateCur(); }); }, { passive: true });
addEventListener('resize', () => requestAnimationFrame(updateCur));

// ---------- Recognized words on the pages ----------
const tier = c => c >= 90 ? 'hi' : c >= LOW_CONF ? 'mid' : 'low';
const pct = (v, of) => (v / of * 100).toFixed(3) + '%';
const boxStyle = (w, p) => `left:${pct(w.x, p.w)};top:${pct(w.y, p.h)};width:${pct(w.w, p.w)};height:${pct(w.h, p.h)}`;

function ensureOverlay(p) {
  if (!p.ov) return;
  if (p.ovVer !== p.dataVer) {
    p.ov.replaceChildren();
    if (p.ocr) {
      const frag = document.createDocumentFragment();
      p.ocr.words.forEach((w, i) => {
        const d = document.createElement('div');
        d.className = 'wd'; d.dataset.i = i; d.dataset.t = tier(w.c);
        d.tabIndex = i === 0 ? 0 : -1;
        d.setAttribute('role', 'button');
        d.setAttribute('aria-label', `${w.t}, ${w.c}% confident`);
        d.style.cssText = boxStyle(w, p);
        if (S.pick && S.pick.p === p && S.pick.i === i) d.classList.add('sel');
        frag.append(d);
      });
      p.ov.append(frag);
    }
    p.ovVer = p.dataVer;
    drawHits(p);
  }
}

function setOcr(p, ocr) {
  p.ocr = ocr; p.dataVer++;
  if (p.inView) ensureOverlay(p); else if (p.ov) { p.ov.replaceChildren(); p.ovVer = -1; drawHits(p); }
  badge(p);
  syncWordsBtn();
}

function setWords(on) {
  $('pages').dataset.words = on;
  $('wordsBtn').setAttribute('aria-pressed', on);
}
$('wordsBtn').onclick = () => setWords($('pages').dataset.words !== 'true');
const hasOcr = () => S.pages.some(p => p.ocr && p.ocr.words.length);
function syncWordsBtn() {
  const ok = hasOcr();
  $('wordsBtn').disabled = !ok;
  $('wordsBtn').title = ok ? 'Draw a box around every word Lumen read. Outline strength shows confidence; dashed means under 70%.' : 'Run Make searchable first';
}

// Tooltip on hover and focus
const tip = $('tip');
function wordOf(el) {
  const d = el.closest && el.closest('.wd');
  if (!d) return null;
  const p = S.pages[+d.closest('.page').dataset.i];
  return { d, p, i: +d.dataset.i, w: p.ocr && p.ocr.words[+d.dataset.i] };
}
function showTip(d, w) {
  tip.textContent = `${w.t} · ${w.c}% confident${w.c < LOW_CONF ? ' (check it)' : ''}`;
  tip.classList.remove('hidden');
  const r = d.getBoundingClientRect(), t = tip.getBoundingClientRect();
  const x = Math.min(innerWidth - t.width - 8, Math.max(8, r.left + r.width / 2 - t.width / 2));
  const y = r.top - t.height - 6 < 8 ? r.bottom + 6 : r.top - t.height - 6;
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
const hideTip = () => tip.classList.add('hidden');
$('pages').addEventListener('mouseover', e => { const o = wordOf(e.target); if (o && o.w) showTip(o.d, o.w); });
$('pages').addEventListener('mouseout', e => { if (e.target.closest && e.target.closest('.wd')) hideTip(); });
$('pages').addEventListener('focusin', e => { const o = wordOf(e.target); if (o && o.w) showTip(o.d, o.w); });
$('pages').addEventListener('focusout', hideTip);
$('viewer').addEventListener('scroll', hideTip, { passive: true });

// Click or Enter selects a word. Left and Right move between the words of a page, Home and End jump to the first and last.
$('pages').addEventListener('click', e => { const o = wordOf(e.target); if (o && o.w) selectWord(o.p, o.i); });
$('pages').addEventListener('keydown', e => {
  const o = wordOf(e.target);
  if (!o) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectWord(o.p, o.i); return; }
  const kids = o.d.parentElement.querySelectorAll('.wd');
  const j = { ArrowRight: o.i + 1, ArrowLeft: o.i - 1, Home: 0, End: kids.length - 1 }[e.key];
  if (j === undefined) return;
  e.preventDefault();
  const to = kids[Math.min(kids.length - 1, Math.max(0, j))];
  o.d.tabIndex = -1; to.tabIndex = 0; to.focus();
});

function selectWord(p, i) {
  S.pick = { p, i };
  document.querySelectorAll('.wd.sel').forEach(x => x.classList.remove('sel'));
  const d = p.ov.querySelector(`.wd[data-i="${i}"]`);
  if (d) d.classList.add('sel');
  const w = p.ocr.words[i];
  $('secWord').classList.remove('hidden');
  $('side').scrollTop = 0;
  $('wordText').textContent = w.t;
  const dl = $('wordMeta');
  dl.replaceChildren();
  const row = (k, v) => { const a = document.createElement('dt'), b = document.createElement('dd'); a.className = 'text-muted-foreground'; a.textContent = k; b.textContent = v; dl.append(a, b); };
  row('Confidence', `${w.c}%${w.c < LOW_CONF ? ' (low, check it against the page)' : ''}`);
  row('Page', String(p.n));
  row('Source', 'Read by OCR');
  row('Line', String(w.ln + 1));
}
function clearWord() {
  S.pick = null;
  document.querySelectorAll('.wd.sel').forEach(x => x.classList.remove('sel'));
  $('secWord').classList.add('hidden');
}
$('wordClose').onclick = clearWord;

// ---------- The right pane: Search ----------
// Same place and shape as Vigil's Changes pane: beside the viewer on wide screens, below it on narrow ones, toggled from the toolbar.
function paneWanted() {
  try { const v = sessionStorage.getItem('lumenPane'); if (v) return v === 'open'; } catch {}
  return innerWidth >= 768;                    // open by default; on a phone it would cover most of the page, so it starts closed there
}
function setPane(open, remember = true) {
  S.paneOpen = open;
  $('pane').classList.toggle('hidden', !open); $('pane').classList.toggle('flex', open);
  $('paneBtn').setAttribute('aria-expanded', open);
  if (remember) { try { sessionStorage.setItem('lumenPane', open ? 'open' : 'closed'); } catch {} }
  requestAnimationFrame(updateCur);
}
$('paneBtn').onclick = () => setPane(!S.paneOpen);
$('paneClose').onclick = () => { setPane(false); $('paneBtn').focus(); };
// "/" jumps to the search box
addEventListener('keydown', e => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || S.phase === 'empty') return;
  if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable], [role=listbox]')) return;
  e.preventDefault();
  setPane(true);
  if (!$('q').disabled) $('q').focus();
});

function setsOf(p) {
  const out = [];
  if (p.file.length) out.push({ src: 'file', words: p.file });
  if (p.ocr && p.ocr.words.length) out.push({ src: 'ocr', words: p.ocr.words });
  return out;
}
const SRC_LABEL = { ocr: 'read by OCR', file: 'already in the file' };

// ---------- Search ----------
const startsOf = new WeakMap();
function indexOf_(words) {
  let ix = startsOf.get(words);
  if (!ix) {
    const fw = words.map(w => fold(w.t)), starts = [];
    let pos = 0;
    for (const f of fw) { starts.push(pos); pos += f.length + 1; }
    ix = { J: fw.join(' '), starts };
    startsOf.set(words, ix);
  }
  return ix;
}
function wordAt(starts, pos) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= pos) lo = m; else hi = m - 1; }
  return lo;
}

function canSearch() { return S.phase !== 'running' && S.phase !== 'empty' && S.pages.some(p => p.file.length || (p.ocr && p.ocr.words.length)); }

function syncSearch() {
  const q = $('q'), ok = canSearch(), withText = S.pages.filter(p => p.file.length).length;
  q.disabled = !ok;
  q.placeholder = ok ? 'Search the text' : 'Run Make searchable first';
  $('searchHint').textContent = S.phase === 'empty' ? 'Open a PDF first.'
    : S.phase === 'running' ? 'Search opens when reading finishes.'
    : !ok ? 'Run Make searchable first. Search looks through the text Lumen reads, and there is none yet.'
    : S.phase === 'done' ? 'Searches the words Lumen read and any text already in the file. Each result says which.'
    : `Searching the ${pl(withText, 'page')} that already ${withText === 1 ? 'has' : 'have'} text. Run Make searchable to include the rest.`;
  if (!ok && S.q) { S.q = ''; q.value = ''; S.hits = []; renderSearch(); drawHitsAll(); }
}

function runSearch() {
  S.q = $('q').value;
  const Q = fold(S.q).trim().replace(/\s+/g, ' ');
  S.hits = []; S.hitI = -1; S.hitScrolled = false;
  if (Q.length >= 2) {
    for (const p of S.pages) for (const set of setsOf(p)) {
      const { J, starts } = indexOf_(set.words);
      for (let from = 0; ;) {
        const k = J.indexOf(Q, from);
        if (k < 0) break;
        S.hits.push({ p, src: set.src, words: set.words, a: wordAt(starts, k), b: wordAt(starts, k + Q.length - 1) });
        from = k + Q.length;
      }
    }
    if (S.hits.length) S.hitI = 0;
  }
  S.hitsByPage = new Map();
  S.hits.forEach((h, i) => { if (!S.hitsByPage.has(h.p)) S.hitsByPage.set(h.p, []); S.hitsByPage.get(h.p).push(i); });
  renderSearch(); drawHitsAll();
}

function renderSearch() {
  S.hov = -1;
  const list = $('hits'), Qraw = $('q').value.trim();
  list.replaceChildren();
  const bar = $('hitBar');
  const short = Qraw.length > 0 && fold(Qraw).trim().length < 2;
  bar.classList.toggle('hidden', !Qraw);
  bar.classList.toggle('flex', !!Qraw);
  const n = S.hits.length;
  $('hitCount').textContent = !Qraw ? '' : short ? 'Type at least 2 characters.' : n ? `${S.hitI + 1} of ${pl(n, 'result')}` : 'No results.';
  $('prevHit').disabled = $('nextHit').disabled = !n;
  S.hits.slice(0, MAX_HITS_SHOWN).forEach((h, i) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.dataset.i = i;
    b.className = 'hrow flex flex-col gap-0.5 text-xs'; b.style.setProperty('--i', i);
    if (i === S.hitI) b.setAttribute('aria-current', 'true');
    const top = document.createElement('span');
    top.className = 'text-muted-foreground';
    top.textContent = `Page ${h.p.n} · ${SRC_LABEL[h.src]}`;
    const snip = document.createElement('span');
    const lo = Math.max(0, h.a - 5), hi = Math.min(h.words.length - 1, h.b + 5), j = arr => arr.map(w => w.t).join(' ');
    const before = (lo > 0 ? '… ' : '') + j(h.words.slice(lo, h.a)), mid = j(h.words.slice(h.a, h.b + 1)), after = j(h.words.slice(h.b + 1, hi + 1)) + (hi < h.words.length - 1 ? ' …' : '');
    const m = document.createElement('mark'); m.className = 'q'; m.textContent = mid;
    snip.append(document.createTextNode(before ? before + ' ' : ''), m, document.createTextNode(after ? ' ' + after : ''));
    b.append(top, snip);
    li.append(b); list.append(li);
  });
  if (n > MAX_HITS_SHOWN) { const li = document.createElement('li'); li.className = 'px-1 text-xs text-muted-foreground'; li.textContent = `Showing the first ${MAX_HITS_SHOWN}. All ${n.toLocaleString()} are highlighted on the pages.`; list.append(li); }
}

// Highlight every hit on its page; the current one is stronger.
function drawHits(p) {
  if (!p.ov) return;
  p.ov.querySelectorAll('.hl').forEach(x => x.remove());
  const idx = S.hitsByPage && S.hitsByPage.get(p);
  if (!idx) return;
  const frag = document.createDocumentFragment();
  for (const i of idx.slice(0, 400)) {
    const h = S.hits[i];
    for (let k = h.a; k <= h.b; k++) {
      const d = document.createElement('div');
      d.className = 'hl' + (i === S.hitI ? ' cur' : '') + (i === S.hov ? ' hov' : ''); d.dataset.i = i;
      d.style.cssText = boxStyle(h.words[k], p);
      frag.append(d);
    }
  }
  p.ov.append(frag);
}
function drawHitsAll() { S.pages.forEach(drawHits); }

function goHit(i, scroll = true) {
  const n = S.hits.length;
  if (!n) return;
  S.hitI = (i + n) % n;
  const h = S.hits[S.hitI];
  $('hitCount').textContent = `${S.hitI + 1} of ${pl(n, 'result')}`;
  $('hits').querySelectorAll('button[aria-current]').forEach(b => b.removeAttribute('aria-current'));
  const b = $('hits').querySelector(`button[data-i="${S.hitI}"]`);
  if (b) { b.setAttribute('aria-current', 'true'); b.scrollIntoView({ block: 'nearest' }); }
  drawHitsAll();
  if (scroll) {
    S.hitScrolled = true;
    const w = h.words[h.a], sc = BASE * S.zoom, v = $('viewer');
    v.scrollTo({ top: Math.max(0, h.p.el.offsetTop + w.y * sc - v.clientHeight * 0.35), left: Math.max(0, h.p.el.offsetLeft + w.x * sc - v.clientWidth / 2), behavior: reduced() ? 'auto' : 'smooth' });
  }
}
const stepHit = d => { if (!S.hits.length) return; if (!S.hitScrolled) goHit(S.hitI, true); else goHit(S.hitI + d, true); };

$('q').addEventListener('input', runSearch);
$('q').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); stepHit(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape' && $('q').value) { e.preventDefault(); $('q').value = ''; runSearch(); }
});
$('nextHit').onclick = () => stepHit(1);
$('prevHit').onclick = () => stepHit(-1);
const lightHit = i => {
  S.hov = i;
  document.querySelectorAll('.hl.hov').forEach(x => x.classList.remove('hov'));
  if (i >= 0) document.querySelectorAll(`.hl[data-i="${i}"]`).forEach(x => x.classList.add('hov'));
};
const hitBtn = e => e.target.closest && e.target.closest('#hits button[data-i]');
$('hits').addEventListener('mouseover', e => { const b = hitBtn(e); if (b) lightHit(+b.dataset.i); });
$('hits').addEventListener('mouseout', e => { if (hitBtn(e)) lightHit(-1); });
$('hits').addEventListener('focusin', e => { const b = hitBtn(e); if (b) lightHit(+b.dataset.i); });
$('hits').addEventListener('focusout', e => { if (hitBtn(e)) lightHit(-1); });
$('hits').addEventListener('click', e => { const b = e.target.closest('button[data-i]'); if (b) goHit(+b.dataset.i, true); });

// ---------- The invisible text layer ----------
// Text goes in as render mode 3 (neither filled nor stroked), the same way Tesseract and OCRmyPDF write it. The font is a "glyphless"
// TrueType font: a valid font with no outlines, a Type0/Identity-H wrapper where every character code is its own Unicode value,
// and a ToUnicode map that says so. So any character Tesseract returns is stored as real text and found by search, whatever
// script it is in, and no font file has to be downloaded. Every glyph is half an em wide, which lets us size a word exactly.
const GL_W = 500;

function glyphlessTTF() {
  const u16 = v => [v >> 8 & 255, v & 255], u32 = v => [v >>> 24, v >> 16 & 255, v >> 8 & 255, v & 255];
  const pad4 = a => { while (a.length % 4) a.push(0); return a; };
  const ucs2 = s => [...s].flatMap(ch => u16(ch.charCodeAt(0)));
  const head = [...u32(0x00010000), ...u32(0x00010000), ...u32(0), ...u32(0x5F0F3CF5), ...u16(3), ...u16(1000),
    ...new Array(16).fill(0), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u16(8), ...u16(2), ...u16(0), ...u16(0)];
  const hhea = [...u32(0x00010000), ...u16(800), ...u16(65536 - 200), ...u16(0), ...u16(GL_W), ...u16(0), ...u16(0), ...u16(0),
    ...u16(1), ...u16(0), ...u16(0), ...new Array(8).fill(0), ...u16(0), ...u16(2)];
  const maxp = [...u32(0x00010000), ...u16(2), ...new Array(26).fill(0)];
  maxp[15] = 1;                                                         // maxZones = 1
  const hmtx = [...u16(GL_W), ...u16(0), ...u16(GL_W), ...u16(0)];
  const loca = [...u16(0), ...u16(0), ...u16(0)];
  const glyf = [0, 0, 0, 0];
  // cmap: format 4, one segment U+0020 -> glyph 1, plus the closing one
  const cmapSub = [...u16(4), ...u16(32), ...u16(0), ...u16(4), ...u16(4), ...u16(1), ...u16(0),
    ...u16(0x20), ...u16(0xFFFF), ...u16(0), ...u16(0x20), ...u16(0xFFFF), ...u16((1 - 0x20) & 0xFFFF), ...u16(1), ...u16(0), ...u16(0)];
  const cmap = [...u16(0), ...u16(1), ...u16(3), ...u16(1), ...u32(12), ...cmapSub];
  const names = [[1, 'Lumen Glyphless'], [2, 'Regular'], [4, 'Lumen Glyphless'], [6, 'LumenGlyphless']];
  const strs = names.map(([, s]) => ucs2(s));
  let off = 0;
  const recs = names.flatMap(([id], i) => { const r = [...u16(3), ...u16(1), ...u16(0x409), ...u16(id), ...u16(strs[i].length), ...u16(off)]; off += strs[i].length; return r; });
  const name = [...u16(0), ...u16(names.length), ...u16(6 + names.length * 12), ...recs, ...strs.flat()];
  const os2 = [...u16(3), ...u16(GL_W), ...u16(400), ...u16(5), ...u16(0), ...new Array(20).fill(0), ...u16(0), ...new Array(10).fill(0),
    ...u32(1), ...u32(0), ...u32(0), ...u32(0), ...[32, 32, 32, 32], ...u16(0x40), ...u16(0x20), ...u16(0x20), ...u16(800), ...u16(65536 - 200), ...u16(0), ...u16(800), ...u16(200),
    ...u32(1), ...u32(0), ...u16(0), ...u16(800), ...u16(0), ...u16(0), ...u16(0)];
  const post = [...u32(0x00030000), ...u32(0), ...u16(65536 - 100), ...u16(50), ...u32(0), ...new Array(16).fill(0)];
  const tables = { 'OS/2': os2, cmap, glyf, head, hhea, hmtx, loca, maxp, name, post };
  const tags = Object.keys(tables).sort();
  const sum = a => { let s = 0; for (let i = 0; i < a.length; i += 4) s = (s + (((a[i] << 24) | (a[i + 1] << 16) | (a[i + 2] << 8) | a[i + 3]) >>> 0)) >>> 0; return s; };
  let pos = 12 + tags.length * 16;
  const dir = [], body = [];
  for (const t of tags) {
    const data = pad4(tables[t].slice()), len = tables[t].length;
    dir.push(...[...t].map(c => c.charCodeAt(0)), ...u32(sum(data)), ...u32(pos), ...u32(len));
    body.push(...data); pos += data.length;
  }
  const pow = 2 ** Math.floor(Math.log2(tags.length));
  const out = [...u32(0x00010000), ...u16(tags.length), ...u16(pow * 16), ...u16(Math.log2(pow)), ...u16(tags.length * 16 - pow * 16), ...dir, ...body];
  const adj = (0xB1B0AFBA - sum(pad4(out.slice()))) >>> 0;
  const headAt = 12 + tags.length * 16 + tags.slice(0, tags.indexOf('head')).reduce((n, t) => n + pad4(tables[t].slice()).length, 0);
  out.splice(headAt + 8, 4, ...u32(adj));
  return Uint8Array.from(out);
}

const TO_UNICODE = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange
1 beginbfrange <0000> <FFFF> <0000> endbfrange
endcmap CMapName currentdict /CMap defineresource pop end end`;

function addGlyphlessFont(ctx) {
  const ttf = glyphlessTTF();
  const file = ctx.register(ctx.flateStream(ttf, { Length1: ttf.length }));
  const desc = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'LumenGlyphless', Flags: 4, FontBBox: [0, -200, GL_W, 800],
    ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 800, StemV: 80, FontFile2: file }));
  const toGid = ctx.register(ctx.flateStream(new Uint8Array(131072)));                       // every character code -> glyph 0
  const cid = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'LumenGlyphless',
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
    FontDescriptor: desc, DW: GL_W, CIDToGIDMap: toGid }));
  const toUni = ctx.register(ctx.flateStream(TO_UNICODE));
  return ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'LumenGlyphless', Encoding: 'Identity-H', DescendantFonts: [cid], ToUnicode: toUni }));
}

const num = v => (Math.round(v * 1000) / 1000).toString();
const hex = s => [...s].map(ch => ch.charCodeAt(0).toString(16).padStart(4, '0')).join('');

// Words as the reader should find them: one string, no control characters, nothing outside the BMP (the font's 16-bit codes).
const cleanWord = t => [...(t || '').normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, '')].filter(ch => ch.codePointAt(0) <= 0xFFFF).join('');

// Turn Tesseract's lines into text operators in page space, and into word boxes for the viewer. Image pixels (x right, y down, at
// `scale` px per point) are mapped to PDF user space by the pdf.js viewport, which already knows the page's rotation, crop box and media box.
function layerFor(data, vp, scale) {
  const P = (x, y) => vp.convertToPdfPoint(x, y);
  const ops = [], words = [];
  const st = { words: 0, chars: 0, conf: 0, seen: 0, dropped: 0 };
  (data.lines || []).forEach((ln, li) => {
    const ws = [];
    for (const w of ln.words || []) {
      const t = cleanWord(w.text);
      if (!t) continue;
      st.seen++; st.conf += w.confidence || 0;
      if ((w.confidence || 0) < MIN_CONF) { st.dropped++; continue; }
      ws.push({ w, t });
    }
    if (!ws.length) return;
    const lb = ln.baseline && ln.baseline.has_baseline ? ln.baseline : null;
    const dx = lb ? lb.x1 - lb.x0 : 0;
    let theta = lb && Math.abs(dx) > 150 ? Math.atan2(lb.y1 - lb.y0, dx) : 0;
    if (Math.abs(theta) < 0.01) theta = 0;                                   // under about half a degree is noise, not a skewed scan
    const cos = Math.cos(theta), sin = Math.sin(theta);
    ws.forEach(({ w, t }, i) => {
      const b = w.bbox, wpx = b.x1 - b.x0, hpx = b.y1 - b.y0;
      if (wpx <= 0 || hpx <= 0) return;
      if (hpx / scale < 3) { st.dropped++; return; }                        // under 3 pt tall is speck or noise, not a word
      let by;
      if (lb) by = theta ? lb.y0 + Math.tan(theta) * (b.x0 - lb.x0) : (lb.y0 + lb.y1) / 2;
      else by = b.y1 - hpx * 0.2;
      by = Math.min(Math.max(by, 1), vp.height - 1);                      // keep the text on the page: viewers drop text that sits outside it
      let fpx = w.font_size > 0 ? w.font_size : hpx;
      if (fpx > hpx * 2 || fpx < hpx * 0.4) fpx = hpx;
      const o = P(b.x0, by), a = P(b.x0 + cos, by + sin), u = P(b.x0 + sin, by - cos);
      const ax = a[0] - o[0], ay = a[1] - o[1], ux = u[0] - o[0], uy = u[1] - o[1], al = Math.hypot(ax, ay) || 1, ul = Math.hypot(ux, uy) || 1;
      const fs = fpx / scale, n = t.length;
      const tz = Math.min(4000, Math.max(5, 100 * (wpx / scale) / (n * GL_W / 1000 * fs)));
      ops.push([num(fs), num(tz), num(ax / al), num(ay / al), num(ux / ul), num(uy / ul), num(o[0]), num(o[1]), hex(t + (i < ws.length - 1 ? ' ' : ''))]);
      words.push({ t, c: Math.round(w.confidence || 0), x: b.x0 / scale, y: b.y0 / scale, w: wpx / scale, h: hpx / scale, ln: li, src: 'ocr' });
      st.words++; st.chars += n;
    });
  });
  return { ops, st, words };
}

function addLayer(out, page, fontRef, ops) {
  const ctx = out.context;
  const name = page.node.newFontDictionary('Lm', fontRef).decodeText();
  const body = ops.map(([fs, tz, a, b, c, d, e, f, h]) => `/${name} ${fs} Tf ${tz} Tz ${a} ${b} ${c} ${d} ${e} ${f} Tm <${h}> Tj`).join('\n');
  const stream = ctx.flateStream(`q BT 3 Tr\n${body}\nET Q`);
  page.node.addContentStream(ctx.register(stream));
}

// ---------- Running ----------
const cancelled = () => { const e = new Error('Cancelled'); e.cancelled = true; return e; };

function setBar(frac) {
  const pc = Math.round(Math.min(1, Math.max(0, frac)) * 100);
  $('bar').firstElementChild.style.width = pc + '%';
  $('bar').setAttribute('aria-valuenow', pc);
}

async function renderForOcr(pg) {
  const base = $('dpi').dataset.value / 72, v1 = pg.getViewport({ scale: 1 });
  const scale = Math.min(base, Math.sqrt(MAX_PX / (v1.width * v1.height)));
  const vp = pg.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await pg.render({ canvasContext: ctx, viewport: vp }).promise;
  return { c, vp, scale, reduced: scale < base * 0.999 };
}

function fmtLeft(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? 'under a minute left' : s < 3600 ? `about ${Math.round(s / 60)} min left` : `about ${(s / 3600).toFixed(1)} h left`;
}

async function runOcr() {
  const sel = S.plan.pages.slice();
  const run = S.run = { stop: false, worker: null, creating: null, reject: null, pageProgress: 0 };
  const stopP = new Promise((_, rej) => { run.reject = rej; });
  stopP.catch(() => {});
  const guard = p => Promise.race([p, stopP]);

  const lang = langCode();
  const out = await guard(PDFDocument.load(S.bytes, { updateMetadata: false, throwOnInvalidObject: false, password: S.password ?? '' }));
  const outPages = out.getPages();
  if (outPages.length !== S.pages.length) throw new Error(`pdf.js found ${S.pages.length} pages but pdf-lib found ${outPages.length}.`);
  const fontRef = addGlyphlessFont(out.context);

  $('runStatus').textContent = 'Loading the OCR engine…';
  setBar(0);
  const logger = m => {
    if (run.stop) return;
    if (m.status === 'recognizing text') run.pageProgress = m.progress;
    else if (/loading|initializ/.test(m.status) && !run.engineReady) $('runStatus').textContent = `Loading the OCR engine and ${lang.includes('+') ? 'language data' : langName(lang) + ' data'}…`;
  };
  run.creating = Tesseract.createWorker(lang, 1, { logger });
  run.worker = await guard(run.creating);
  const worker = run.worker;
  run.engineReady = true;

  const res = [];                                    // one entry per page read
  const t0 = performance.now();
  try {
    for (let i = 0; i < sel.length; i++) {
      if (run.stop) throw cancelled();
      const p = S.pages[sel[i] - 1];
      p.state = 'doing'; paintPage(p);
      const eta = i ? ` · ${fmtLeft((performance.now() - t0) / i * (sel.length - i))}` : '';
      $('runStatus').textContent = `Reading page ${p.n} (${i + 1} of ${sel.length})${eta}`;
      run.pageProgress = 0;
      const timer = setInterval(() => setBar((i + (run.pageProgress || 0)) / sel.length), 150);
      const r = { n: p.n, words: 0, chars: 0, conf: 0, seen: 0, dropped: 0, reduced: false, failed: false };
      try {
        const pg = await guard(S.doc.getPage(p.n));
        const rd = await guard(renderForOcr(pg));
        r.reduced = rd.reduced;
        const { data } = await guard(worker.recognize(rd.c));
        rd.c.width = rd.c.height = 0;
        pg.cleanup();
        const { ops, st, words } = layerFor(data, rd.vp, rd.scale);
        Object.assign(r, st);
        if (ops.length) addLayer(out, outPages[p.n - 1], fontRef, ops);
        setOcr(p, { words, conf: st.seen ? st.conf / st.seen : 0, seen: st.seen, dropped: st.dropped });
        if (words.length && S.phase === 'running' && !hasWordsOn) { setWords(true); hasWordsOn = true; }
      } catch (e) {
        if (e.cancelled || run.stop) throw cancelled();
        console.error(e); r.failed = true;
      } finally { clearInterval(timer); }
      p.state = r.failed ? 'fail' : r.words ? 'done' : 'none'; paintPage(p);
      res.push(r);
      setBar((i + 1) / sel.length);
      await tick();
    }
  } finally {
    worker.terminate().catch(() => {});
    run.worker = null;
  }
  if (run.stop) throw cancelled();
  return { out, res, lang };
}
let hasWordsOn = false;

$('cancelBtn').onclick = () => {
  const run = S.run;
  if (!run || run.stop) return;
  run.stop = true;
  $('runStatus').textContent = 'Cancelling…';
  if (run.worker) run.worker.terminate().catch(() => {});
  else if (run.creating) run.creating.then(w => w.terminate()).catch(() => {});
  run.reject(cancelled());
};

// Forget everything a run produced: words, boxes, search results, the saved file.
function newJob() {
  S.out = null;
  for (const p of S.pages) { if (p.ocr) setOcr(p, null); p.state = p.has ? 'has' : 'todo'; }
  S.hits = []; S.hitI = -1; S.hitsByPage = new Map(); S.q = ''; $('q').value = ''; renderSearch(); drawHitsAll();
  clearWord(); hideResult(); setWords(false); syncWordsBtn();
  if (S.phase === 'done') setPhase('ready');
}

async function runJob() {
  if (S.phase !== 'ready' || !S.plan || !S.plan.pages.length) return;
  showError(''); newJob(); hasWordsOn = false;
  S.note = '';
  setPhase('running');
  const t0 = performance.now();
  try {
    await tick();
    const { out, res, lang } = await runOcr();
    $('runStatus').textContent = 'Saving and checking the file…';
    setBar(1);
    const words = res.reduce((n, r) => n + r.words, 0);
    if (!words) {
      const failed = res.filter(r => r.failed).length;
      showError(failed === res.length ? 'Lumen could not read these pages. The OCR engine or a page failed, so nothing was saved. Try again, or choose 150 dpi.'
        : 'Lumen found no words on the pages it read, so nothing was saved. The pages may be blank, handwriting or too faint. Try 300 dpi, or check the language.');
      newJob();
      return;
    }
    const bytes = await out.save({ useObjectStreams: false, updateFieldAppearances: false });
    const chk = await check(bytes, res);
    const base = S.file.name.replace(/\.pdf$/i, '') || 'document';
    S.out = { bytes, name: `${base}-searchable.pdf` };
    S.took = performance.now() - t0;
    setPhase('done');
    download();
    showResult(res, chk, lang, bytes.length);
    syncWordsBtn(); syncSearch();
  } catch (e) {
    if (e.cancelled) S.note = 'Cancelled. Nothing was saved.';
    else {
      console.error(e);
      showError(/fetch|network|importScripts|Failed to load|load.*(engine|worker|core)/i.test(e.message || String(e))
        ? 'Could not load the OCR engine. It downloads once from a CDN, so it needs a connection. Check yours and try again.'
        : 'Could not make this file searchable. ' + (e.message || e));
    }
    newJob();
  } finally {
    S.run = null;
    if (S.phase === 'running') setPhase('ready');
    refreshPlan();
    $('mainBtn').focus();
  }
}

// ---------- Checking the saved file ----------
async function drawSmall(pg) {
  const vp = pg.getViewport({ scale: 0.6 });
  const c = document.createElement('canvas');
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await pg.render({ canvasContext: ctx, viewport: vp }).promise;
  return ctx.getImageData(0, 0, c.width, c.height).data;
}

// Box (page points, top-left origin) of one text item as the reader sees it.
function itemRect(it, vp) {
  const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
  const lx = Math.hypot(tx[0], tx[1]) || 1, h = Math.hypot(tx[2], tx[3]) || 1;
  const u = [tx[0] / lx, tx[1] / lx], up = [tx[2] / h, tx[3] / h];
  const pts = [[0, -0.2 * h], [it.width, -0.2 * h], [it.width, 0.88 * h], [0, 0.88 * h]].map(([x, y]) => [tx[4] + u[0] * x + up[0] * y, tx[5] + u[1] * x + up[1] * y]);
  const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]), x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

// The proof that search works on the saved file: take a real word from a page Lumen read, search the saved file's text layer for it,
// and check it is found on that page, at the same place as the word's box.
function pickProbe(res) {
  for (const r of res) {
    const p = S.pages[r.n - 1];
    if (!p.ocr) continue;
    const cands = p.ocr.words.filter(w => /^[\p{L}\p{N}]{5,}$/u.test(w.t));
    if (cands.length) return { p, w: cands.reduce((a, b) => (b.t.length > a.t.length ? b : a)) };
  }
  return null;
}

async function searchSaved(doc, res) {
  const probe = pickProbe(res);
  if (!probe) return null;
  const q = fold(probe.w.t), found = [];
  let placed = false;
  for (const r of res) {
    if (!r.words) continue;
    const pg = await doc.getPage(r.n), vp = pg.getViewport({ scale: 1 }), tc = await pg.getTextContent();
    for (const it of tc.items) {
      if (!fold(it.str).includes(q)) continue;
      if (!found.includes(r.n)) found.push(r.n);
      if (r.n === probe.p.n) {
        const b = itemRect(it, vp), cx = probe.w.x + probe.w.w / 2, cy = probe.w.y + probe.w.h / 2;
        if (cx >= b.x - 3 && cx <= b.x + b.w + 3 && cy >= b.y - 3 && cy <= b.y + b.h + 3) placed = true;
      }
    }
    pg.cleanup();
  }
  return { word: probe.w.t, page: probe.p.n, found, placed };
}

// Reopen the saved bytes. Every page we added words to must give text back, search must find a known word, and one page must look the same.
async function check(bytes, res) {
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  const c = { pages: doc.numPages, withText: 0, expected: 0, same: null, samePage: 0, saved: null };
  for (const r of res) {
    if (!r.words) continue;
    c.expected++;
    const pg = await doc.getPage(r.n);
    const tc = await pg.getTextContent();
    const text = tc.items.map(it => it.str).join('').replace(/\s+/g, '');
    r.found = text.length;
    if (text.length >= r.chars * 0.9) c.withText++;
    pg.cleanup();
  }
  try { c.saved = await searchSaved(doc, res); } catch (e) { console.error(e); }
  const first = res.find(r => r.words);
  if (first && c.pages === S.pages.length) {
    try {
      const [a, b] = await Promise.all([S.doc.getPage(first.n).then(drawSmall), doc.getPage(first.n).then(drawSmall)]);
      c.samePage = first.n;
      c.same = a.length === b.length && a.every((v, i) => v === b[i]);
    } catch (e) { console.error(e); }
  }
  doc.destroy();
  return c;
}

// ---------- Result ----------
function download() {
  if (!S.out) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([S.out.bytes], { type: 'application/pdf' }));
  a.download = S.out.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);   // after the file is on its way, so the ask never delays the download
}

function hideResult() { $('secResult').classList.add('hidden'); }

function showResult(res, chk, lang, size) {
  const rows = [];
  const row = (icon, t) => rows.push(`<li class="flex gap-2">${icon}<span>${t}</span></li>`);
  const read = res.filter(r => !r.failed), words = res.reduce((n, r) => n + r.words, 0);
  const seen = res.reduce((n, r) => n + r.seen, 0), conf = res.reduce((n, r) => n + r.conf, 0);
  const avg = seen ? Math.round(conf / seen) : 0;
  const dropped = res.reduce((n, r) => n + r.dropped, 0);
  const textOk = chk.withText === chk.expected;

  row(textOk ? SVG_OK : ICON_BAD, textOk ? `Text read back from ${chk.expected === 1 ? 'the page' : 'all ' + chk.expected + ' pages'} that got words, checked in the saved file`
    : `Text came back from only ${chk.withText} of the ${pl(chk.expected, 'page')} that got words. Check the file before you rely on it`);
  const sv = chk.saved;
  if (sv) {
    const good = sv.found.includes(sv.page) && sv.placed, also = sv.found.filter(n => n !== sv.page);
    const q = document.createElement('span'); q.textContent = sv.word;                   // file-derived: set as text, then escaped by the browser
    const safe = q.innerHTML;
    row(good ? SVG_OK : ICON_BAD, good ? `Searched the saved file for “${safe}”: found on page ${sv.page}, at the same place as its box${also.length ? `, and on ${also.length === 1 ? 'page' : 'pages'} ${spans(also)}` : ''}`
      : `Searched the saved file for “${safe}” and it was ${sv.found.length ? 'not found at the right place on page ' + sv.page : 'not found'}. Check the file`);
  }
  if (chk.same !== null) row(chk.same ? SVG_OK : ICON_BAD, chk.same ? `Page ${chk.samePage} looks the same before and after: both were drawn and compared pixel by pixel`
    : `Page ${chk.samePage} looks different after saving. Keep your original and check the file`);
  const low = res.filter(r => r.seen >= 5 && r.conf / r.seen < LOW_CONF).map(r => r.n);
  if (low.length) row(ICON_DOT, `${low.length === 1 ? 'Page' : 'Pages'} ${spans(low)} read with low confidence (under ${LOW_CONF}%). Check ${low.length === 1 ? 'it' : 'them'} against the image`);
  const blank = res.filter(r => !r.failed && !r.words).map(r => r.n);
  if (blank.length) row(ICON_DOT, `${blank.length === 1 ? 'Page' : 'Pages'} ${spans(blank)}: no words found, so ${blank.length === 1 ? 'it was' : 'they were'} left as ${blank.length === 1 ? 'an image' : 'images'}`);
  const failed = res.filter(r => r.failed).map(r => r.n);
  if (failed.length) row(ICON_BAD, `${failed.length === 1 ? 'Page' : 'Pages'} ${spans(failed)} could not be read and ${failed.length === 1 ? 'is' : 'are'} unchanged`);
  const small = res.filter(r => r.reduced).map(r => r.n);
  if (small.length) row(ICON_DOT, `${small.length === 1 ? 'Page' : 'Pages'} ${spans(small)} ${small.length === 1 ? 'is' : 'are'} very large, so ${small.length === 1 ? 'it was' : 'they were'} read at a lower resolution`);
  if (dropped) row(ICON_DOT, `${pl(dropped, 'word')} under ${MIN_CONF}% confidence or too small to be text ${dropped === 1 ? 'was' : 'were'} left out rather than guessed. ${dropped === 1 ? 'It is' : 'They are'} counted here and not drawn on the page`);
  if (S.password !== undefined) row(ICON_DOT, 'The saved copy has no password');

  const left = S.pages.length - read.length, ok = textOk && chk.same !== false && !failed.length && (!sv || (sv.found.includes(sv.page) && sv.placed));
  $('resTitle').innerHTML = big(ok ? SVG_OK : ICON_BAD) + (ok ? 'Searchable PDF downloaded' : 'Downloaded, but check it');
  $('resMeta').textContent = `${S.out.name} · ${fmtBytes(S.file.size)} → ${fmtBytes(size)}`;
  const stat = (label, value, extra = '', cls = '') => `<div><dt class="text-xs text-muted-foreground">${label}</dt><dd class="mt-0.5 text-lg font-semibold tabular-nums leading-tight ${cls}">${value}<span class="text-xs font-normal text-muted-foreground">${extra}</span></dd></div>`;
  $('resStats').innerHTML = stat('Pages read', read.length.toLocaleString(), ` of ${S.pages.length.toLocaleString()}`)
    + stat('Words added', words.toLocaleString(), '', 'read')
    + stat('Left as they were', left.toLocaleString())
    + stat('Average confidence', `${avg}%`);
  $('resChecks').innerHTML = rows.join('');
  $('secResult').classList.remove('hidden');
  $('side').scrollTop = 0;
}

