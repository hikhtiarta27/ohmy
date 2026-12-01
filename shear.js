'use strict';
// Shear: split a PDF by ranges, every N pages or bookmarks, or pick pages to keep or drop. pdf.js draws the page thumbnails and
// reads the bookmarks; pdf-lib copies the pages into new files. Everything shown comes from one plan(), so the list, the cut marks
// on the pages and the files that get built cannot disagree.

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);
const { PDFDocument, PDFName } = PDFLib;

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_PARTS = 500;
const S = { file: null, bytes: null, pdf: null, pw: undefined, pages: 0, marks: [], busy: false, sel: new Set(), last: -1, names: new Map(), shown: new Set(), out: null };

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pl = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const fmtBytes = n => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
const tick = () => new Promise(r => setTimeout(r));
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const svg = (d, w = 14, cls = '') => `<svg class="shrink-0 ${cls}" width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON_OK = svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 14, 'mt-0.5 cut-c'), ICON_BAD = svg('<path d="M18 6 6 18M6 6l12 12"/>', 14, 'mt-0.5'), ICON_DOT = svg('<path d="M7 12h10"/>', 14, 'mt-0.5 text-muted-foreground');
const I_DL = '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>';
const I_CUT = '<circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/>';

// ---------- Controls (the same as Folio's: segmented choice with a sliding highlight, and the - / + stepper) ----------
function makeChoice(group, onChange) {
  const btns = [...group.querySelectorAll('[role=radio]')];
  const set = (v, notify = true) => {
    btns.forEach((b, i) => { const on = b.dataset.value === v; b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; if (on) group.style.setProperty('--i', i); });
    group.dataset.value = v;
    if (notify) onChange(v);
  };
  group.addEventListener('click', e => { const b = e.target.closest('[role=radio]'); if (b && b.dataset.value !== group.dataset.value) set(b.dataset.value); });
  group.addEventListener('keydown', e => {
    const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const i = btns.findIndex(b => b.dataset.value === group.dataset.value), j = Math.min(btns.length - 1, Math.max(0, i + d));
    if (j !== i) set(btns[j].dataset.value);
    btns[j].focus();
  });
  set(btns.find(b => b.getAttribute('aria-checked') === 'true').dataset.value, false);
  return set;
}
function makeStepper(id, min, getMax, onChange) {
  const input = $(id), dec = $(id + 'Dec'), inc = $(id + 'Inc');
  let value = +input.value;
  const sync = () => { const max = getMax(); value = Math.min(max, Math.max(min, value)); input.value = value; dec.disabled = value <= min; inc.disabled = value >= max; };
  const set = v => {
    const n = parseFloat(String(v).replace(',', '.'));
    value = Math.round(Number.isFinite(n) ? n : value); sync(); onChange();
  };
  input.onchange = () => set(input.value);
  input.onfocus = () => input.select();
  input.onkeydown = e => {
    if (e.key === 'Enter') { set(input.value); input.select(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); set(+input.value + (e.key === 'ArrowUp' ? 1 : -1)); }
  };
  dec.onclick = () => set(value - 1);
  inc.onclick = () => set(value + 1);
  sync();
  return { sync, get: () => value, set: v => { value = v; sync(); } };
}

const mode = () => $('mode').dataset.value;
const setMode = makeChoice($('mode'), m => { showPanel(m); refresh(); hideResult(); });
makeChoice($('keep'), () => { refresh(); hideResult(); });
const every = makeStepper('nEvery', 1, () => Math.max(1, S.pages), () => { refresh(); hideResult(); });
$('rangeText').addEventListener('input', () => refresh());

function showPanel(m) {
  for (const k of ['ranges', 'every', 'marks', 'pick']) {
    const el = $('p-' + k), on = k === m;
    el.classList.toggle('hidden', !on);
    if (on && !reduced()) { el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop'); }
  }
  // Only Pick makes the page thumbnails clickable; roving tabindex keeps the grid to a single tab stop.
  const pick = m === 'pick';
  const items = [...$('thumbs').children].map(li => li.firstElementChild);
  items.forEach((t, i) => {
    if (pick) { t.setAttribute('role', 'checkbox'); t.tabIndex = i === 0 ? 0 : -1; t.setAttribute('aria-checked', S.sel.has(i)); }
    else { t.removeAttribute('role'); t.removeAttribute('tabindex'); t.removeAttribute('aria-checked'); }
  });
  $('legendText').textContent = pick ? 'Click pages to pick them. Shift-click picks a run.' : 'A dashed line marks where a new file starts';
}

// ---------- The plan ----------
// Ranges: "1-3, 4-7, 10", "5-" (to the end), "-3" (from the start). Returns 0-based page lists or an error in words.
function parseRanges(text, n) {
  const out = [];
  for (const raw of text.split(/[,;\n]+/)) {
    const t = raw.trim();
    if (!t) continue;
    let m, a, b;
    if ((m = /^(\d+)$/.exec(t))) a = b = +m[1];
    else if ((m = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(t))) { a = +m[1]; b = +m[2]; }
    else if ((m = /^(\d+)\s*[-–—]$/.exec(t))) { a = +m[1]; b = n; }
    else if ((m = /^[-–—]\s*(\d+)$/.exec(t))) { a = 1; b = +m[1]; }
    else return { error: `"${clip(t, 24)}" is not a page range. Use numbers like 3 or 4-7.` };
    if (a < 1 || b < 1) return { error: 'Pages start at 1.' };
    if (a > b) return { error: `"${t}" runs backwards. Write it as ${b}-${a}.` };
    if (b > n) return { error: `Page ${b} is past the end. This PDF has ${pl(n, 'page')}.` };
    out.push([a - 1, b - 1]);
  }
  return { ranges: out };
}

const compact = idxs => {                                         // [0,1,2,5,7,8] -> "1-3, 6, 8-9"
  const parts = [];
  for (let i = 0; i < idxs.length;) {
    let j = i;
    while (j + 1 < idxs.length && idxs[j + 1] === idxs[j] + 1) j++;
    parts.push(j > i ? `${idxs[i] + 1}-${idxs[j] + 1}` : `${idxs[i] + 1}`);
    i = j + 1;
  }
  return parts.join(', ');
};
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const base = () => (S.file ? S.file.name.replace(/\.pdf$/i, '') : 'document') || 'document';
const safeName = s => String(s).replace(/\s*:\s*/g, ' - ').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'file';

// Returns { parts: [{ key, idxs, label, name }], error, note }. Names the user has edited survive re-planning.
function plan() {
  const n = S.pages, m = mode(), parts = [];
  let error = '', note = '';
  const add = (idxs, def) => {
    let key = `${m}:${idxs.length}:${idxs[0]}-${idxs[idxs.length - 1]}`;
    for (let c = 0; parts.some(x => x.key === key); ) key = `${key.replace(/#\d+$/, '')}#${++c}`;      // the same range twice is two files with two names
    parts.push({ key, idxs, label: compact(idxs), def, name: S.names.get(key) ?? def });
  };
  if (m === 'ranges') {
    const t = $('rangeText').value.trim();
    if (!t) note = 'Type the page ranges to cut, like 1-3, 4-7, 10.';
    else {
      const r = parseRanges(t, n);
      if (r.error) error = r.error;
      else r.ranges.forEach(([a, b]) => add(range(a, b), a === b ? `${base()}-p${a + 1}` : `${base()}-p${a + 1}-${b + 1}`));
    }
  } else if (m === 'every') {
    const k = every.get();
    for (let a = 0; a < n; a += k) { const b = Math.min(n - 1, a + k - 1); add(range(a, b), a === b ? `${base()}-p${a + 1}` : `${base()}-p${a + 1}-${b + 1}`); }
  } else if (m === 'marks') {
    if (!S.marks.length) note = 'This PDF has no bookmarks. Use Ranges or Every N instead.';
    else {
      const starts = S.marks.map(x => x.page);
      if (starts[0] > 0) add(range(0, starts[0] - 1), '00 Before the first bookmark');
      S.marks.forEach((x, i) => add(range(x.page, (starts[i + 1] ?? n) - 1), `${String(i + 1).padStart(2, '0')} ${x.title}`));
    }
  } else {
    const keep = S.sel, drop = $('keep').dataset.value === 'drop';
    const idxs = range(0, n - 1).filter(i => drop ? !keep.has(i) : keep.has(i));
    if (!keep.size) note = drop ? 'Click the pages to remove.' : 'Click the pages to keep.';
    else if (!idxs.length) error = 'That removes every page. Leave at least one.';
    else add(idxs, `${base()}-${drop ? 'trimmed' : 'selected'}`);
  }
  if (parts.length > MAX_PARTS) { error = `That makes ${parts.length.toLocaleString()} files. Shear stops at ${MAX_PARTS}. Use a larger number.`; parts.length = 0; }
  // Make names unique inside one run: two pieces with the same name would overwrite each other in the zip.
  const seen = new Set();
  for (const p of parts) {
    let nm = safeName(p.name), k = 1;
    while (seen.has(nm.toLowerCase())) nm = `${safeName(p.name)}-${++k}`;
    seen.add(nm.toLowerCase()); p.file = nm + '.pdf';
  }
  return { parts, error, note, mode: m };
}

// Which pages end up in no file, and which in more than one.
function coverage(parts) {
  const count = new Array(S.pages).fill(0);
  parts.forEach(p => p.idxs.forEach(i => count[i]++));
  return { none: count.flatMap((c, i) => c ? [] : [i]), many: count.flatMap((c, i) => c > 1 ? [i] : []), used: count.filter(Boolean).length };
}

// ---------- Rendering the plan ----------
let drawn = [];                                                    // keys of the rows on screen, so only new rows animate in
function refresh() {
  if (!S.pdf) return;
  every.sync();
  const P = plan(), m = mode();
  const n = P.parts.length, cov = coverage(P.parts);

  // The list of files, updated in place where a row already exists
  const ul = $('plan');
  const keys = P.parts.map(p => p.key);
  const same = keys.length === drawn.length && ul.children.length === keys.length && keys.every((k, i) => k === drawn[i]);
  if (!same) {
    const had = new Set(drawn);
    let fresh = 0;
    ul.innerHTML = P.parts.map((p, i) => `<li data-i="${i}" class="part-row${had.has(p.key) ? '' : ' enter'} flex items-center gap-2.5 rounded-lg border bg-background p-2.5" style="--n:${had.has(p.key) ? 0 : Math.min(fresh++, 12)}">
        <span class="no" aria-hidden="true">${m === 'pick' ? '' : i + 1}</span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1">
            <input type="text" data-name class="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2.5 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" maxlength="120" autocomplete="off" spellcheck="false" aria-label="File name for part ${i + 1}">
            <span class="shrink-0 text-xs text-muted-foreground">.pdf</span>
          </div>
          <p class="mt-1 text-xs text-muted-foreground"><span data-pg></span></p>
        </div>
      </li>`).join('');
    if (m === 'pick') ul.querySelectorAll('.no').forEach(el => el.remove());
    drawn = keys;
  }
  [...ul.children].forEach((li, i) => {
    const p = P.parts[i], inp = li.querySelector('[data-name]');
    if (document.activeElement !== inp) inp.value = p.name;
    li.querySelector('[data-pg]').textContent = `${p.idxs.length === 1 ? 'page' : 'pages'} ${clip(p.label, 60)} · ${pl(p.idxs.length, 'page')}`;
  });
  ul.classList.toggle('hidden', !n);

  $('planHead').textContent = n ? (n === 1 ? 'One file' : `${pl(n, 'file')}`) : 'Nothing to make yet';
  const bits = [];
  if (P.error) bits.push(P.error);
  else if (P.note) bits.push(P.note);
  else if (n && m !== 'pick') {
    if (cov.none.length) bits.push(`${cov.none.length === 1 ? 'Page' : 'Pages'} ${clip(compact(cov.none), 50)} ${cov.none.length === 1 ? 'is' : 'are'} in no file.`);
    if (cov.many.length) bits.push(`${cov.many.length === 1 ? 'Page' : 'Pages'} ${clip(compact(cov.many), 50)} ${cov.many.length === 1 ? 'is' : 'are'} in more than one file.`);
    if (!cov.none.length && !cov.many.length) bits.push(`All ${pl(S.pages, 'page')} are covered, each once.`);
  }
  $('planNote').textContent = bits.join(' ');
  $('loaded').inert = S.busy; $('thumbs').inert = S.busy;
  $('goBtn').disabled = S.busy || !n;
  $('goBtn').textContent = n > 1 ? `Split into ${n} files` : 'Split & download';
  $('goBtn').title = n ? '' : 'Choose how to cut first';
  $('summary').textContent = n > 1 ? 'Downloads as one .zip' : '';

  // Marks on the page grid: part number, cut line, dimmed pages
  const part = new Array(S.pages).fill(0), startsAt = new Set();
  const dense = P.parts.length > 1 && P.parts.every(p => p.idxs.length === 1);        // every page its own file: the badges say it, a cut line on every page would only be noise
  P.parts.forEach((p, i) => { if (m !== 'pick') p.idxs.forEach(x => { if (!part[x]) part[x] = i + 1; }); if (i > 0 && m !== 'pick' && !dense) startsAt.add(p.idxs[0]); });
  const inSet = new Set(m === 'pick' && n ? P.parts[0].idxs : []);
  [...$('thumbs').children].forEach((li, i) => {
    const t = li.firstElementChild;
    if (m === 'pick') {
      t.dataset.out = n ? String(!inSet.has(i)) : 'false'; delete t.dataset.part; t.dataset.cut = 'false';
      t.setAttribute('aria-checked', S.sel.has(i));
      t.querySelector('.thumb-part').textContent = '';
    } else {
      t.dataset.out = String(!part[i]); t.dataset.cut = String(startsAt.has(i));
      if (part[i]) { t.dataset.part = part[i]; t.querySelector('.thumb-part').textContent = part[i]; } else delete t.dataset.part;
      t.removeAttribute('aria-checked');
    }
  });
  $('marksInfo').textContent = S.marks.length
    ? `Found ${pl(S.marks.length, 'top-level bookmark')}. Each one starts a new file, named after it.${S.marks[0].page > 0 ? ' Pages before the first bookmark become a file of their own.' : ''}`
    : 'This PDF has no bookmarks, so there is nothing to cut at. Use Ranges or Every N.';
  if (m !== 'pick') $('legendText').textContent = dense ? 'Every page becomes its own file' : 'A dashed line marks where a new file starts';
  $('pagesHead').textContent = m === 'pick' ? `${pl(S.pages, 'page')} · ${S.sel.size} picked` : pl(S.pages, 'page');
}

$('plan').addEventListener('input', e => {
  const inp = e.target.closest('[data-name]');
  if (!inp) return;
  const i = +inp.closest('li').dataset.i, p = plan().parts[i];
  if (p) { S.names.set(p.key, inp.value); if (!inp.value) S.names.delete(p.key); }
  hideResult();
});
$('rangeText').addEventListener('input', hideResult);

// ---------- Thumbnails ----------
let thumbJob = 0, io = null;
function buildThumbs() {
  const ul = $('thumbs'), job = ++thumbJob;
  io?.disconnect();
  ul.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < S.pages; i++) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="thumb ${i < 24 && !reduced() ? 'enter' : ''}" data-i="${i}" style="--n:${Math.min(i, 14)}">
      <span class="thumb-cut" aria-hidden="true">${svg(I_CUT, 14)}</span>
      <span class="thumb-page"><canvas aria-hidden="true"></canvas></span>
      <span class="thumb-ring" aria-hidden="true"></span>
      <span class="thumb-mark" aria-hidden="true">${svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 12)}</span>
      <span class="thumb-part" aria-hidden="true"></span>
      <span class="thumb-no">${i + 1}</span>
    </div>`;
    frag.appendChild(li);
  }
  ul.appendChild(frag);
  // Draw a page only when it is near the screen, one at a time, so a 500-page file does not freeze the tab.
  const queue = [];
  let running = false;
  const pump = async () => {
    if (running) return;
    running = true;
    while (queue.length && job === thumbJob) {
      const t = queue.shift(), i = +t.dataset.i;
      try {
        const page = await S.pdf.getPage(i + 1);
        const vp0 = page.getViewport({ scale: 1 }), dpr = Math.min(2, devicePixelRatio || 1);
        const vp = page.getViewport({ scale: (124 * dpr) / vp0.width });
        const c = t.querySelector('canvas');
        c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
        t.querySelector('.thumb-page').style.aspectRatio = `${vp0.width} / ${vp0.height}`;
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp, background: 'white' }).promise;
        c.classList.add('ready');
        page.cleanup();
      } catch (e) { /* a page that will not draw stays blank; it is still cut correctly */ }
    }
    running = false;
  };
  io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); queue.push(e.target); }
    pump();
  }, { rootMargin: '400px 0px' });
  ul.querySelectorAll('.thumb').forEach(t => io.observe(t));
  showPanel(mode());
}

// Pick mode: click toggles, shift-click picks a run, arrows move between pages (one tab stop for the whole grid).
$('thumbs').addEventListener('click', e => {
  const t = e.target.closest('.thumb');
  if (!t || mode() !== 'pick') return;
  const i = +t.dataset.i;
  if (e.shiftKey && S.last >= 0) {
    const [a, b] = [Math.min(S.last, i), Math.max(S.last, i)], on = S.sel.has(S.last);
    for (let x = a; x <= b; x++) on ? S.sel.add(x) : S.sel.delete(x);
  } else if (S.sel.has(i)) S.sel.delete(i); else S.sel.add(i);
  S.last = i;
  roving(i);
  refresh(); hideResult();
});
function roving(i) { [...$('thumbs').children].forEach((li, k) => { li.firstElementChild.tabIndex = k === i ? 0 : -1; }); }
$('thumbs').addEventListener('keydown', e => {
  const t = e.target.closest('.thumb');
  if (!t || mode() !== 'pick') return;
  const i = +t.dataset.i, items = [...$('thumbs').children].map(li => li.firstElementChild);
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); t.click(); return; }
  const cols = items.filter(x => Math.abs(x.offsetTop - items[0].offsetTop) < 4).length || 1;
  const j = { ArrowLeft: i - 1, ArrowRight: i + 1, ArrowUp: i - cols, ArrowDown: i + cols, Home: 0, End: items.length - 1 }[e.key];
  if (j === undefined) return;
  e.preventDefault();
  const to = Math.min(items.length - 1, Math.max(0, j));
  roving(to); items[to].focus();
});
const setSel = f => { S.sel = new Set(range(0, S.pages - 1).filter(f)); S.last = -1; refresh(); hideResult(); };
$('selAll').onclick = () => setSel(() => true);
$('selNone').onclick = () => setSel(() => false);
$('selInv').onclick = () => setSel(i => !S.sel.has(i));
$('selOdd').onclick = () => setSel(i => i % 2 === 0);        // page 1, 3, 5 ...
$('selEven').onclick = () => setSel(i => i % 2 === 1);

// ---------- Opening ----------
function showError(msg) { $('err').textContent = msg; $('err').classList.toggle('hidden', !msg); }

async function topBookmarks(pdf) {
  let ol;
  try { ol = await pdf.getOutline(); } catch { return []; }
  if (!ol) return [];
  const found = [];
  for (const it of ol) {
    try {
      let dest = it.dest;
      if (typeof dest === 'string') dest = await pdf.getDestination(dest);
      if (!Array.isArray(dest)) continue;
      const page = typeof dest[0] === 'object' ? await pdf.getPageIndex(dest[0]) : dest[0];
      if (Number.isInteger(page) && page >= 0 && page < pdf.numPages) found.push({ title: (it.title || '').replace(/\s+/g, ' ').trim() || 'Untitled', page });
    } catch {}
  }
  found.sort((a, b) => a.page - b.page);
  return found.filter((x, i) => i === 0 || x.page !== found[i - 1].page);         // two bookmarks on one page make one file
}

async function openPdf(bytes) {
  let pw;
  const task = pdfjsLib.getDocument({ data: bytes.slice() });
  task.onPassword = (update, reason) => {
    const p = prompt(reason === 2 ? 'Wrong password. Try again:' : 'This PDF is password-protected. Password:');
    if (p === null) { task.destroy(); return; }
    pw = p; update(p);
  };
  const pdf = await task.promise;
  return { pdf, pw };
}

async function openFile(file) {
  if (S.busy) return;
  showError('');
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return showError('That is not a PDF.');
  if (file.size > MAX_BYTES) return showError('That file is over 100 MB. Shear holds the whole file in memory, so it stays under that.');
  S.busy = true; $('dropTitle').textContent = 'Reading…';
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { pdf, pw } = await openPdf(bytes);
    const marks = await topBookmarks(pdf);
    S.pdf?.destroy();
    Object.assign(S, { file, bytes, pdf, pw, pages: pdf.numPages, marks, sel: new Set(), last: -1, names: new Map(), out: null });
    drawn = []; $('plan').innerHTML = '';
    $('fileName').textContent = file.name;
    $('fileMeta').textContent = `${fmtBytes(file.size)} · ${pl(pdf.numPages, 'page')}${marks.length ? ` · ${pl(marks.length, 'bookmark')}` : ''}`;
    $('rangeText').value = '';
    every.set(Math.min(5, pdf.numPages));
    setMode('ranges', false); showPanel('ranges');
    $('mode').querySelector('[data-value=marks]').title = marks.length ? '' : 'This PDF has no bookmarks';
    $('drop').classList.add('hidden'); $('about').classList.add('hidden');
    $('loaded').classList.remove('hidden'); $('pagesWrap').classList.remove('hidden');
    hideResult();
    buildThumbs();
    refresh();
    if (!reduced()) { $('loaded').classList.remove('pop'); void $('loaded').offsetWidth; $('loaded').classList.add('pop'); }
  } catch (e) {
    if (/password|destroy/i.test(String(e && (e.name + e.message)))) showError('A password is needed to open this file.');
    else { console.error(e); showError('Could not read this file. Is it a valid PDF?'); }
  } finally {
    S.busy = false; $('dropTitle').textContent = 'Drop a PDF here, or click to choose';
    if (S.pdf) refresh();
  }
}

function reset() {
  S.pdf?.destroy(); thumbJob++;
  Object.assign(S, { file: null, bytes: null, pdf: null, pw: undefined, pages: 0, marks: [], sel: new Set(), out: null });
  $('thumbs').innerHTML = ''; $('plan').innerHTML = ''; drawn = [];
  $('loaded').classList.add('hidden'); $('pagesWrap').classList.add('hidden'); $('result').classList.add('hidden');
  $('drop').classList.remove('hidden'); $('about').classList.remove('hidden');
  showError('');
}

$('drop').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('otherBtn').onclick = reset;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); $('drop').classList.add('over'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); $('drop').classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) openFile(f); });

// ---------- Building ----------
// Links that jump to another page of the original would pull that page (and the whole file) along when copied, so they are dropped.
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

function progress(frac, text) {
  $('progWrap').classList.remove('hidden');
  $('progWrap').querySelector('.prog').style.setProperty('--p', frac);
  $('progText').textContent = text;
}

const textLen = async (doc, n) => (await (await doc.getPage(n)).getTextContent()).items.reduce((s, it) => s + it.str.replace(/\s+/g, '').length, 0);

async function build(P) {
  progress(.03, 'Opening the original…');
  await tick();
  const src = await PDFDocument.load(S.bytes, { password: S.pw, updateMetadata: false, throwOnInvalidObject: false });
  if (src.getPageCount() !== S.pages) throw new Error('The page count changed while opening the file.');
  dropInternalLinks(src);
  const files = [];
  for (let i = 0; i < P.parts.length; i++) {
    const p = P.parts[i];
    progress(.05 + .8 * (i / P.parts.length), P.parts.length > 1 ? `Making file ${i + 1} of ${P.parts.length}…` : 'Making the file…');
    const out = await PDFDocument.create({ updateMetadata: false });
    for (const pg of await out.copyPages(src, p.idxs)) out.addPage(pg);
    out.setTitle(p.file.replace(/\.pdf$/i, '')); out.setProducer('Shear'); out.setCreator('Shear');
    files.push({ name: p.file, idxs: p.idxs, label: p.label, bytes: await out.save({ updateFieldAppearances: false }) });
    await tick();
  }
  return files;
}

// Open every file again: page counts must match the plan, and the first page of the first and last file must hold the same text as the original.
async function check(files, P) {
  const rows = [];
  progress(.88, 'Checking every file…');
  let wrong = 0;
  for (const f of files) {
    try { if ((await PDFDocument.load(f.bytes, { updateMetadata: false })).getPageCount() !== f.idxs.length) wrong++; } catch { wrong++; }
  }
  rows.push(wrong ? [ICON_BAD, `${pl(wrong, 'file')} did not match the planned page count`] : [ICON_OK, files.length === 1 ? `Re-opened: ${pl(files[0].idxs.length, 'page')}, as planned` : `All ${files.length} files re-opened: each has the page count in the plan`]);
  try {
    const ends = files.length > 1 ? [files[0], files[files.length - 1]] : [files[0]];
    let same = true, text = 0;
    for (const f of ends) {
      const doc = await pdfjsLib.getDocument({ data: f.bytes.slice() }).promise;
      const a = await textLen(doc, 1), b = await textLen(S.pdf, f.idxs[0] + 1);
      doc.destroy(); text += b;
      if (a !== b) same = false;
    }
    rows.push(!text ? [ICON_DOT, 'The pages have no text layer, so there was no text to compare (a scan, perhaps)'] : same ? [ICON_OK, `First page of ${files.length > 1 ? 'the first and last file holds' : 'the file holds'} the same text as in the original`] : [ICON_BAD, 'The text on a first page differs from the original']);
  } catch { rows.push([ICON_DOT, 'The text comparison could not run']); }
  if (P.mode !== 'pick') {
    const cov = coverage(P.parts);
    rows.push(!cov.none.length && !cov.many.length ? [ICON_OK, `Every page of the original is in exactly one file (${pl(S.pages, 'page')})`] : [ICON_DOT, [cov.none.length && `${pl(cov.none.length, 'page')} in no file (${clip(compact(cov.none), 40)})`, cov.many.length && `${pl(cov.many.length, 'page')} in more than one (${clip(compact(cov.many), 40)})`].filter(Boolean).join('; ') + ', as you chose']);
  }
  return { rows, bad: rows.some(r => r[0] === ICON_BAD) };
}

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);                // after the file is on its way, so the ask never delays the download
}
const outBlob = () => {
  const f = S.out.files;
  return f.length === 1 ? { blob: new Blob([f[0].bytes], { type: 'application/pdf' }), name: f[0].name }
    : { blob: new Blob([fflate.zipSync(Object.fromEntries(f.map(x => [x.name, x.bytes])), { level: 0 })], { type: 'application/zip' }), name: safeName(base()) + '-split.zip' };
};
const download = () => { const { blob, name } = outBlob(); save(blob, name); };

$('goBtn').onclick = async () => {
  if (S.busy || !S.pdf) return;
  const P = plan();
  if (!P.parts.length) return;
  S.busy = true; refresh(); showError('');
  $('goBtn').textContent = 'Working…';
  try {
    const files = await build(P);
    const res = await check(files, P);
    progress(1, 'Done');
    S.out = { files, res };
    showResult(P);
    download();
  } catch (e) {
    console.error(e);
    showError('Splitting failed: ' + (e.message || e));
  } finally {
    S.busy = false; $('progWrap').classList.add('hidden'); refresh();
  }
};

function showResult(P) {
  const { files, res } = S.out, total = files.reduce((s, f) => s + f.bytes.length, 0);
  $('resTitle').innerHTML = (res.bad ? ICON_BAD.replace('mt-0.5 ', '') : svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 18, 'cut-c' + (reduced() ? '' : ' tick'))) +
    (res.bad ? 'Downloaded, but a check failed' : files.length === 1 ? 'File downloaded' : `${files.length} files downloaded`);
  $('resMeta').textContent = files.length === 1 ? `${files[0].name} · ${fmtBytes(files[0].bytes.length)}` : `${safeName(base())}-split.zip · ${pl(files.length, 'PDF')} · ${fmtBytes(total)} · original ${fmtBytes(S.file.size)}`;
  $('resChecks').innerHTML = res.rows.map(([i, t]) => `<li class="flex gap-2">${i}<span>${esc(t)}</span></li>`).join('');
  $('resFiles').classList.toggle('hidden', files.length < 2);
  $('resFilesLabel').textContent = `Each file, one by one`;
  $('resList').innerHTML = files.map((f, k) => `<li class="flex items-center justify-between gap-3 text-sm"><span class="min-w-0"><span class="block truncate">${esc(f.name)}</span><span class="block text-xs text-muted-foreground">${esc(pl(f.idxs.length, 'page'))} · ${esc(fmtBytes(f.bytes.length))}</span></span>
      <button type="button" data-one="${k}" class="btn-icon" aria-label="Download ${esc(f.name)}" title="Download">${svg(I_DL, 16)}</button></li>`).join('');
  $('dlBtn').textContent = files.length === 1 ? 'Download again' : 'Download all again (.zip)';
  const r = $('result');
  r.classList.remove('hidden');
  if (!reduced()) { r.classList.remove('pop'); void r.offsetWidth; r.classList.add('pop'); }
  r.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
}
function hideResult() { if (!$('result').classList.contains('hidden')) $('result').classList.add('hidden'); }
$('dlBtn').onclick = () => S.out && download();
$('againBtn').onclick = () => { hideResult(); $('mode').querySelector('[aria-checked=true]').focus(); };
$('resList').addEventListener('click', e => {
  const b = e.target.closest('[data-one]');
  const f = b && S.out?.files[+b.dataset.one];
  if (f) save(new Blob([f.bytes], { type: 'application/pdf' }), f.name);
});
