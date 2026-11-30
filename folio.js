'use strict';
// Folio: merge PDFs into one bundle with Bates numbers, cover sheets, an index and bookmarks.
// pdf-lib builds the file; pdf.js reads page counts and thumbnails, and checks the result.

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);
const { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFHexString, PDFString } = PDFLib;

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

const MAX_FILES = 200;
const MAX_TOTAL = 600 * 1024 * 1024;
const MARGIN = 18;                          // distance of a stamp from the page edge, in points
const S = { items: [], busy: false, uid: 0, out: null, drag: -1, dropAt: -1, sizeTouched: false };

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pl = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const fmtBytes = n => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const tick = () => new Promise(r => setTimeout(r));

const ICON_OK = '<svg class="mt-0.5 shrink-0" style="color:hsl(var(--stamp))" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const ICON_BAD = '<svg class="mt-0.5 shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const ICON_UP = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
const ICON_DOWN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const ICON_X = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const ICON_GRIP = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>';

// ---------- Controls ----------
// The same components as Penned: switch (with a reveal), segmented choice with a sliding highlight, a position grid,
// a stepper, and a custom listbox. Each calls onOpt() when it changes; text boxes bubble `input` events to #opts.
const isOn = id => $(id).getAttribute('aria-checked') === 'true';
const onOpt = () => { updateMeta(); hideResult(); };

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

// One radio group whose options are buttons carrying `attr` (data-value or data-pos). `cols` > 0 makes arrows move on a grid.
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
    if (cols && Math.abs(d) === 1 && Math.floor(j / cols) !== Math.floor(i / cols)) j = i;   // stay on the row
    j = Math.min(btns.length - 1, Math.max(0, j));
    set(btns[j].dataset[attr]); btns[j].focus();
  });
  set(btns.find(b => b.getAttribute('aria-checked') === 'true').dataset[attr], false);
  return set;
}

// - and + move by `step`; Up and Down in the box too. Typed values are rounded and kept inside min..max when you leave the box.
function makeStepper(id, min, max, onChange) {
  const input = $(id), dec = $(id + 'Dec'), inc = $(id + 'Inc');
  let value = +input.value;
  const set = v => {
    const n = parseFloat(String(v).replace(',', '.'));
    value = Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : value)));
    input.value = value; dec.disabled = value <= min; inc.disabled = value >= max;
    onChange();
  };
  input.onchange = () => set(input.value);
  input.onfocus = () => input.select();
  input.onkeydown = e => {
    if (e.key === 'Enter') { set(input.value); input.select(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); set(+input.value + (e.key === 'ArrowUp' ? 1 : -1)); }
  };
  dec.onclick = () => set(+input.value - 1);
  inc.onclick = () => set(+input.value + 1);
  dec.disabled = value <= min; inc.disabled = value >= max;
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
  for (const t of ['wheel', 'touchmove']) addEventListener(t, e => { if (isOpen() && !list.contains(e.target)) close(false); }, { passive: true });   // the list is fixed, so it must not drift off its button
  return { select(v) { opts().forEach(o => { const on = o.dataset.value === v; o.setAttribute('aria-selected', on); o.lastElementChild.classList.toggle('invisible', !on); }); } };
}

for (const id of ['indexOn', 'coverOn', 'batesOn', 'legendOn', 'pnOn']) makeSwitch($(id), onOpt);
const setPageSize = makeChoice($('pageSize'), 'value', 0, () => { S.sizeTouched = true; onOpt(); });
makeChoice($('exStyle'), 'value', 0, onOpt);
for (const id of ['bPos', 'lPos', 'pPos']) makeChoice($(id), 'pos', 3, onOpt);
makeStepper('bStart', 0, 999999999999, onOpt);
makeStepper('bDigits', 1, 12, onOpt);
$('opts').addEventListener('input', onOpt);

const LEGENDS = ['CONFIDENTIAL', 'PRIVILEGED & CONFIDENTIAL', "CONFIDENTIAL - ATTORNEYS' EYES ONLY", 'SUBJECT TO PROTECTIVE ORDER', 'DRAFT'];
const legendList = makeListbox({ btn: $('legendPresetBtn'), list: $('legendPresetList'), items: LEGENDS.map(t => ({ value: t, label: t })),
  onPick: v => { $('legendText').value = v; syncLegend(); onOpt(); } });
function syncLegend() {
  const v = $('legendText').value.trim();
  $('legendPresetName').textContent = LEGENDS.includes(v) ? v : 'Custom';
  legendList.select(v);
}
$('legendText').addEventListener('input', syncLegend);
syncLegend();

function opts() {
  const int = (id, lo, hi, d) => { const v = Math.floor(+$(id).value); return Number.isFinite(v) && $(id).value !== '' ? Math.min(hi, Math.max(lo, v)) : d; };
  const legend = $('legendText').value.trim();
  return {
    title: $('bundleTitle').value.trim(),
    size: $('pageSize').dataset.value === 'letter' ? [612, 792] : [595.28, 841.89],
    index: isOn('indexOn'), cover: isOn('coverOn'),
    word: $('exWord').value.trim(), style: $('exStyle').dataset.value,
    bates: isOn('batesOn') ? { prefix: $('bPrefix').value, start: int('bStart', 0, 999999999999, 1), digits: int('bDigits', 1, 12, 6), suffix: $('bSuffix').value, pos: $('bPos').dataset.value } : null,
    legend: isOn('legendOn') && legend ? { text: legend, pos: $('lPos').dataset.value } : null,
    pn: isOn('pnOn') ? { pos: $('pPos').dataset.value } : null,
  };
}

const batesStr = (b, n) => b.prefix + String(n).padStart(b.digits, '0') + b.suffix;
const alpha = i => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };
const exLabel = (i, o) => o.word ? `${o.word} ${o.style === 'alpha' ? alpha(i) : i + 1}` : '';

// Index layout, shared by the plan (how many pages) and the drawing.
const IDX = { margin: 54, top: 145, row: 20, rangeW: 150 };
const rowsPerIndexPage = H => Math.floor((H - IDX.top - IDX.margin) / IDX.row) + 1;

// Where every file lands in the bundle. Index pages come first and are not Bates-numbered.
function plan() {
  const o = opts();
  const indexPages = o.index && S.items.length ? Math.ceil(S.items.length / rowsPerIndexPage(o.size[1])) : 0;
  let n = o.bates ? o.bates.start : 0, pg = indexPages + 1;
  const rows = S.items.map((it, i) => {
    const cover = o.cover ? 1 : 0, count = cover + it.pages;
    const r = { it, i, label: exLabel(i, o), cover, count, first: n, last: n + count - 1, pageFrom: pg, pageTo: pg + count - 1 };
    n += count; pg += count;
    return r;
  });
  return { o, rows, indexPages, total: pg - 1 };
}

const rangeText = (P, r) => P.o.bates ? `${batesStr(P.o.bates, r.first)} to ${batesStr(P.o.bates, r.last)}` : `bundle pages ${r.pageFrom} to ${r.pageTo}`;

// ---------- File list ----------
function renderList() {
  const has = S.items.length > 0;
  $('filesWrap').classList.toggle('hidden', !has);
  const ul = $('list');
  ul.textContent = '';
  S.items.forEach((it, i) => {
    const li = document.createElement('li');
    li.className = 'row flex items-center gap-2 rounded-lg border bg-background p-2';
    li.dataset.id = it.id;
    li.innerHTML = `<span data-handle draggable="true" class="inline-flex h-8 w-6 shrink-0 cursor-grab items-center justify-center text-muted-foreground active:cursor-grabbing" title="Drag to reorder" aria-hidden="true">${ICON_GRIP}</span>
      <div class="grid h-12 w-9 shrink-0 place-items-center overflow-hidden rounded border bg-muted text-[10px] text-muted-foreground">${it.thumb ? `<img src="${it.thumb}" alt="" class="h-full w-full object-cover">` : 'PDF'}</div>
      <div class="min-w-0 flex-1">
        <div class="flex items-baseline gap-2 text-xs text-muted-foreground"><span data-lab class="font-medium text-foreground"></span><span data-meta class="truncate"></span></div>
        <input type="text" data-title class="mt-1 h-8 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" maxlength="200" autocomplete="off" aria-label="Title of file ${i + 1}">
      </div>
      <button type="button" data-act="up" class="btn-icon" aria-label="Move up" title="Move up">${ICON_UP}</button>
      <button type="button" data-act="down" class="btn-icon" aria-label="Move down" title="Move down">${ICON_DOWN}</button>
      <button type="button" data-act="rm" class="btn-icon" aria-label="Remove" title="Remove">${ICON_X}</button>`;
    li.querySelector('[data-title]').value = it.title;
    li.querySelector('[data-act=up]').disabled = i === 0;
    li.querySelector('[data-act=down]').disabled = i === S.items.length - 1;
    ul.appendChild(li);
  });
  updateMeta();
}

// Labels, page counts and Bates ranges change whenever an option or the order does, so they are refreshed in place.
function updateMeta() {
  const P = plan();
  const rows = new Map(P.rows.map(r => [r.it.id, r]));
  for (const li of $('list').children) {
    const r = rows.get(+li.dataset.id);
    if (!r) continue;
    li.querySelector('[data-lab]').textContent = r.label || `#${r.i + 1}`;
    li.querySelector('[data-meta]').textContent = `${pl(r.it.pages, 'page')} · ${fmtBytes(r.it.bytes.length)} · ${rangeText(P, r)}`;
  }
  const n = S.items.length;
  $('filesHead').textContent = `${pl(n, 'file')} in bundle order`;
  $('bPreview').textContent = P.o.bates ? batesStr(P.o.bates, P.o.bates.start) : '';
  $('goBtn').disabled = S.busy || !n;
  $('goBtn').title = n ? '' : 'Add PDFs first';
  $('summary').textContent = n ? `${pl(P.total, 'page')}${P.o.bates ? `, ${batesStr(P.o.bates, P.o.bates.start)} to ${batesStr(P.o.bates, P.o.bates.start + P.total - P.indexPages - 1)}` : ''}` : '';
}


$('list').addEventListener('input', e => {
  const li = e.target.closest('li');
  const it = li && S.items.find(x => x.id === +li.dataset.id);
  if (it && e.target.matches('[data-title]')) it.title = e.target.value;
});

function move(from, to) {
  if (to < 0 || to >= S.items.length || from === to) return;
  S.items.splice(to, 0, S.items.splice(from, 1)[0]);
  renderList();
}

$('list').addEventListener('click', e => {
  const btn = e.target.closest('[data-act]');
  if (!btn || S.busy) return;
  const id = +btn.closest('li').dataset.id, i = S.items.findIndex(x => x.id === id), act = btn.dataset.act;
  if (act === 'rm') { S.items.splice(i, 1); renderList(); }
  else {
    move(i, act === 'up' ? i - 1 : i + 1);
    const row = $('list').querySelector(`[data-id="${id}"]`);
    (row.querySelector(`[data-act=${act}]:not(:disabled)`) || row.querySelector('[data-act]:not(:disabled)'))?.focus();
  }
  hideResult();
});

// Drag to reorder (the arrows do the same for keyboard and touch).
$('list').addEventListener('dragstart', e => {
  const h = e.target.closest('[data-handle]');
  if (!h) return;
  const li = h.closest('li');
  S.drag = [...$('list').children].indexOf(li);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', '');
  e.dataTransfer.setDragImage(li, 16, 16);
  requestAnimationFrame(() => li.classList.add('dragging'));
});
$('list').addEventListener('dragover', e => {
  if (S.drag < 0) return;
  e.preventDefault();
  const li = e.target.closest('li');
  if (!li) return;
  const rect = li.getBoundingClientRect(), after = e.clientY > rect.top + rect.height / 2;
  const idx = [...$('list').children].indexOf(li);
  S.dropAt = idx + (after ? 1 : 0);
  for (const c of $('list').children) c.classList.remove('drop-before', 'drop-after');
  li.classList.add(after ? 'drop-after' : 'drop-before');
});
$('list').addEventListener('drop', e => {
  if (S.drag < 0) return;
  e.preventDefault();
  let to = S.dropAt;
  if (to > S.drag) to--;
  const from = S.drag;
  S.drag = -1;
  move(from, to);
  hideResult();
});
$('list').addEventListener('dragend', () => {
  S.drag = -1;
  for (const c of $('list').children) c.classList.remove('dragging', 'drop-before', 'drop-after');
});

$('sortBtn').onclick = () => {
  S.items.sort((a, b) => a.file.name.localeCompare(b.file.name, undefined, { numeric: true, sensitivity: 'base' }));
  renderList(); hideResult();
};
$('clearBtn').onclick = () => { if (!S.busy) { S.items = []; renderList(); hideResult(); showError(''); } };

// ---------- Adding files ----------
function showError(msg) { $('err').textContent = msg; $('err').classList.toggle('hidden', !msg); }

async function thumbOf(doc) {
  const page = await doc.getPage(1);
  const vp0 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: 72 / vp0.width });
  const c = document.createElement('canvas');
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return { url: c.toDataURL('image/jpeg', 0.7), w: vp0.width };
}

async function probe(bytes, name) {
  let password;
  const task = pdfjsLib.getDocument({ data: bytes.slice() });
  task.onPassword = (cb, reason) => {
    const p = prompt(`${reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'Wrong password. Try again' : 'Password needed'} for ${name}:`);
    if (p === null) task.destroy(); else { password = p; cb(p); }
  };
  const doc = await task.promise;
  let thumb = '', width = 0;
  try { ({ url: thumb, w: width } = await thumbOf(doc)); } catch {}
  const pages = doc.numPages;
  doc.destroy();
  return { pages, password, thumb, width };
}

async function addFiles(list) {
  if (S.busy) return;
  const all = [...list];
  const files = all.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  const problems = [];
  if (all.length > files.length) problems.push(`${pl(all.length - files.length, 'file')} skipped because ${all.length - files.length === 1 ? 'it is' : 'they are'} not PDF.`);
  S.busy = true; updateMeta();
  $('drop').disabled = true;
  try {
    for (const f of files) {
      if (S.items.length >= MAX_FILES) { problems.push(`Stopped at ${MAX_FILES} files.`); break; }
      if (S.items.reduce((n, x) => n + x.bytes.length, 0) + f.size > MAX_TOTAL) { problems.push(`Stopped before ${f.name}: the bundle would pass ${fmtBytes(MAX_TOTAL)}, which is more than a browser tab can hold.`); break; }
      $('drop').querySelector('span').textContent = `Reading ${f.name}…`;
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const info = await probe(bytes, f.name);
        if (!S.items.length && !S.sizeTouched && info.width) setPageSize(Math.abs(info.width - 612) < 12 ? 'letter' : 'a4', false);
        S.items.push({ id: ++S.uid, file: f, bytes, title: f.name.replace(/\.pdf$/i, ''), pages: info.pages, password: info.password, thumb: info.thumb });
        renderList();
      } catch (e) {
        console.error(e);
        problems.push(`${f.name}: could not be read as a PDF.`);
      }
    }
  } finally {
    S.busy = false; $('drop').disabled = false;
    $('drop').querySelector('span').textContent = 'Drop PDFs here, or click to choose';
    updateMeta();
  }
  showError(problems.join(' '));
  hideResult();
}

$('drop').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const f = [...e.target.files]; e.target.value = ''; addFiles(f); };
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); $('drop').classList.add('over'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); $('drop').classList.remove('over'); addFiles([...e.dataTransfer.files]); });

// ---------- Building ----------
// Standard fonts cover Western European text only; anything else is shown as "?" rather than failing the build.
function safe(font, text) {
  const cs = new Set(font.getCharacterSet());
  return [...text.replace(/\s+/g, ' ')].map(ch => cs.has(ch.codePointAt(0)) ? ch : '?').join('');
}

function fit(font, size, text, maxW) {
  if (font.widthOfTextAtSize(text, size) <= maxW) return text;
  while (text.length > 1 && font.widthOfTextAtSize(text + '...', size) > maxW) text = text.slice(0, -1);
  return text + '...';
}

function wrap(font, size, text, maxW, maxLines) {
  const lines = [];
  let line = '';
  for (let w of text.split(' ')) {
    while (font.widthOfTextAtSize(w, size) > maxW) {           // one very long word: cut it
      let k = w.length - 1;
      while (k > 1 && font.widthOfTextAtSize(w.slice(0, k), size) > maxW) k--;
      if (line) { lines.push(line); line = ''; }
      lines.push(w.slice(0, k)); w = w.slice(k);
    }
    const next = line ? line + ' ' + w : w;
    if (font.widthOfTextAtSize(next, size) <= maxW) line = next;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = fit(font, size, lines[maxLines - 1] + ' ...', maxW); }
  return lines;
}

function drawCover(page, r, P, F) {
  const [W, H] = P.o.size, mid = W / 2;
  const center = (t, size, font, y, color = rgb(0, 0, 0)) => page.drawText(t, { x: mid - font.widthOfTextAtSize(t, size) / 2, y, size, font, color });
  let y = H * 0.58;
  const title = safe(F.reg, r.it.title) || 'Untitled';
  if (r.label) {
    center(safe(F.bold, r.label), 44, F.bold, y);
    y -= 26;
    page.drawLine({ start: { x: mid - 40, y: y + 8 }, end: { x: mid + 40, y: y + 8 }, thickness: 1, color: rgb(0.6, 0.6, 0.6) });
    y -= 20;
    for (const ln of wrap(F.reg, 20, title, W - 160, 5)) { center(ln, 20, F.reg, y); y -= 26; }
  } else {
    for (const ln of wrap(F.bold, 28, title, W - 160, 5)) { center(ln, 28, F.bold, y); y -= 34; }
  }
  const meta = `${pl(r.it.pages, 'page')}${P.o.bates ? ` · ${batesStr(P.o.bates, r.first + 1)} to ${batesStr(P.o.bates, r.last)}` : ''}`;
  center(safe(F.reg, meta), 11, F.reg, H * 0.2, rgb(0.4, 0.4, 0.4));
}

function drawIndex(out, P, F) {
  const [W, H] = P.o.size, per = rowsPerIndexPage(H), pages = out.getPages().slice(0, P.indexPages);
  const colR = W - IDX.margin, rangeX = colR - IDX.rangeW - 40, docW = rangeX - IDX.margin - 12;
  const grey = rgb(0.4, 0.4, 0.4);
  pages.forEach((page, pi) => {
    page.drawText(safe(F.bold, fit(F.bold, 20, P.o.title || 'Index', W - IDX.margin * 2)), { x: IDX.margin, y: H - 70, size: 20, font: F.bold });
    if (P.o.title) page.drawText('Index', { x: IDX.margin, y: H - 90, size: 11, font: F.reg, color: grey });
    const yh = H - IDX.top + 22;
    page.drawText('Document', { x: IDX.margin, y: yh, size: 9, font: F.bold, color: grey });
    page.drawText(P.o.bates ? 'Bates range' : 'Bundle pages', { x: rangeX, y: yh, size: 9, font: F.bold, color: grey });
    const pgs = 'Pages';
    page.drawText(pgs, { x: colR - F.bold.widthOfTextAtSize(pgs, 9), y: yh, size: 9, font: F.bold, color: grey });
    page.drawLine({ start: { x: IDX.margin, y: yh - 6 }, end: { x: colR, y: yh - 6 }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
    P.rows.slice(pi * per, pi * per + per).forEach((r, k) => {
      const y = H - IDX.top - k * IDX.row;
      const name = safe(F.reg, (r.label ? r.label + '  ' : '') + r.it.title);
      page.drawText(fit(F.reg, 10, name, docW), { x: IDX.margin, y, size: 10, font: F.reg });
      page.drawText(P.o.bates ? `${batesStr(P.o.bates, r.first)} - ${batesStr(P.o.bates, r.last)}` : `${r.pageFrom} - ${r.pageTo}`, { x: rangeX, y, size: 9, font: F.reg });
      const n = String(r.it.pages);
      page.drawText(n, { x: colR - F.reg.widthOfTextAtSize(n, 10), y, size: 10, font: F.reg });
    });
  });
}

// Clickable index lines. Needs the final page objects, so it runs after assembly.
function linkIndex(out, P) {
  const ctx = out.context, [W, H] = P.o.size, per = rowsPerIndexPage(H), pages = out.getPages();
  P.rows.forEach((r, i) => {
    const page = pages[Math.floor(i / per)], y = H - IDX.top - (i % per) * IDX.row;
    const target = pages[r.pageFrom - 1];
    const link = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [IDX.margin, y - 5, W - IDX.margin, y + 13], Border: [0, 0, 0], Dest: [target.ref, PDFName.of('Fit')] });
    page.node.addAnnot(ctx.register(link));
  });
}

// One stamp on one page. (vx, vy) is the label's lower-left corner as the reader sees the page; the
// page's own rotation is undone here so the stamp is upright on screen. Crop box offsets are respected.
function stampAt(page, vx, vy, bw, bh, text, font, size, pad) {
  const { x: cx, y: cy, width: w, height: h } = page.getCropBox();
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const map = (x, y) => rot === 90 ? [cx + w - y, cy + x] : rot === 180 ? [cx + w - x, cy + h - y] : rot === 270 ? [cx + y, cy + h - x] : [cx + x, cy + y];
  const [rx, ry] = map(vx, vy), [tx, ty] = map(vx + pad, vy + pad + size * 0.2);
  page.drawRectangle({ x: rx, y: ry, width: bw, height: bh, rotate: degrees(rot), color: rgb(1, 1, 1), opacity: 0.88 });
  page.drawText(text, { x: tx, y: ty, size, font, color: rgb(0, 0, 0), rotate: degrees(rot) });
}

function stampPage(page, list) {
  const { width: w, height: h } = page.getCropBox();
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const [VW, VH] = rot % 180 ? [h, w] : [w, h];
  const used = {};
  for (const s of list) {
    let size = s.size;
    const pad = 3;
    while (s.font.widthOfTextAtSize(s.text, size) + pad * 2 > VW - MARGIN * 2 && size > 5) size -= 0.5;
    const bw = s.font.widthOfTextAtSize(s.text, size) + pad * 2, bh = size + pad * 2;
    const slot = used[s.pos] = (used[s.pos] ?? -1) + 1;
    const stack = slot * (bh + 2);
    const vx = s.pos[1] === 'l' ? MARGIN : s.pos[1] === 'c' ? (VW - bw) / 2 : VW - MARGIN - bw;
    const vy = s.pos[0] === 'b' ? MARGIN + stack : VH - MARGIN - bh - stack;
    stampAt(page, vx, vy, bw, bh, s.text, s.font, size, pad);
  }
}

function addOutline(out, entries) {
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

function progress(frac) {
  $('bar').classList.remove('hidden');
  $('bar').firstElementChild.style.width = Math.round(frac * 100) + '%';
}

async function build() {
  const P = plan(), o = P.o;
  const out = await PDFDocument.create({ updateMetadata: false });
  if (o.title) out.setTitle(o.title);
  const F = { reg: await out.embedFont(StandardFonts.Helvetica), bold: await out.embedFont(StandardFonts.HelveticaBold) };

  for (let i = 0; i < P.indexPages; i++) out.addPage(o.size);
  for (const r of P.rows) {
    progress(0.05 + 0.8 * (r.i / P.rows.length));
    $('summary').textContent = `Adding ${r.it.file.name}…`;
    try {
      if (r.cover) drawCover(out.addPage(o.size), r, P, F);
      const src = await PDFDocument.load(r.it.bytes, { updateMetadata: false, throwOnInvalidObject: false, password: r.it.password });
      const copied = await out.copyPages(src, src.getPageIndices());
      if (copied.length !== r.it.pages) throw new Error(`expected ${r.it.pages} pages, found ${copied.length}`);
      copied.forEach(p => out.addPage(p));
    } catch (e) {
      throw new Error(`${r.it.file.name}: ${e.message || e}`);
    }
    await tick();
  }

  $('summary').textContent = 'Stamping…';
  progress(0.88);
  if (P.indexPages) { drawIndex(out, P, F); linkIndex(out, P); }
  const pages = out.getPages();
  pages.forEach((page, k) => {
    const list = [];
    if (o.bates && k >= P.indexPages) list.push({ pos: o.bates.pos, text: batesStr(o.bates, o.bates.start + k - P.indexPages), font: F.bold, size: 10 });
    if (o.legend) list.push({ pos: o.legend.pos, text: safe(F.bold, o.legend.text), font: F.bold, size: 10 });
    if (o.pn) list.push({ pos: o.pn.pos, text: `Page ${k + 1} of ${P.total}`, font: F.reg, size: 9 });
    if (list.length) stampPage(page, list);
  });

  const marks = [];
  if (P.indexPages) marks.push({ title: 'Index', page: pages[0] });
  for (const r of P.rows) marks.push({ title: (r.label ? r.label + ': ' : '') + (r.it.title || 'Untitled'), page: pages[r.pageFrom - 1] });
  addOutline(out, marks);

  progress(0.95);
  const bytes = await out.save({ updateFieldAppearances: false });
  return { P, bytes, bookmarks: marks.length };
}

// Reopen the saved file and read the numbers back off the pages.
async function check(bytes, P) {
  const res = { pages: 0, first: null, last: null };
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  res.pages = doc.numPages;
  if (P.o.bates && doc.numPages === P.total) {
    const read = async (n, want) => {
      const tc = await (await doc.getPage(n)).getTextContent();
      return tc.items.map(i => i.str).join(' ').replace(/\s+/g, '').includes(want.replace(/\s+/g, ''));
    };
    res.first = await read(P.indexPages + 1, batesStr(P.o.bates, P.o.bates.start));
    res.last = await read(P.total, batesStr(P.o.bates, P.o.bates.start + P.total - P.indexPages - 1));
  }
  doc.destroy();
  return res;
}

const slug = s => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

function csvCell(v) {
  v = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;                  // stop spreadsheets from running a title as a formula
  return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

function buildCsv(P) {
  const head = ['Exhibit', 'Title', 'File name', 'Pages', 'First page (Bates)', 'Last page (Bates)', 'First bundle page', 'Last bundle page'];
  const lines = P.rows.map(r => [r.label, r.it.title, r.it.file.name, r.it.pages,
    P.o.bates ? batesStr(P.o.bates, r.first + r.cover) : '', P.o.bates ? batesStr(P.o.bates, r.last) : '', r.pageFrom + r.cover, r.pageTo]);
  return '﻿' + [head, ...lines].map(l => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

$('goBtn').onclick = async () => {
  if (S.busy || !S.items.length) return;
  S.busy = true; updateMeta(); showError(''); hideResult();
  $('goBtn').disabled = true;
  const t0 = performance.now();
  try {
    await tick();
    const { P, bytes, bookmarks } = await build();
    const chk = await check(bytes, P);
    const base = slug(P.o.title) || 'bundle';
    S.out = { bytes, name: `${base}.pdf`, csv: buildCsv(P), csvName: `${base}-index.csv` };
    progress(1);
    saveBlob(new Blob([bytes], { type: 'application/pdf' }), S.out.name);
    showResult(P, chk, bookmarks, bytes.length);
  } catch (e) {
    console.error(e);
    showError('Could not build the bundle. ' + (e.message || e));
  } finally {
    S.busy = false;
    setTimeout(() => $('bar').classList.add('hidden'), 400);
    updateMeta();
  }
};

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);   // after the file is on its way, so the ask never delays the download
}

function hideResult() { $('result').classList.add('hidden'); S.out = null; }

function showResult(P, chk, bookmarks, size) {
  const o = P.o, rows = [];
  const row = (ok, t) => rows.push(`<li class="flex gap-2">${ok ? ICON_OK : ICON_BAD}<span>${t}</span></li>`);
  row(chk.pages === P.total, chk.pages === P.total ? `${pl(P.total, 'page')} from ${pl(P.rows.length, 'file')}, as planned` : `Expected ${P.total} pages but the file has ${chk.pages}`);
  if (o.bates) {
    const a = batesStr(o.bates, o.bates.start), b = batesStr(o.bates, o.bates.start + P.total - P.indexPages - 1);
    row(chk.first && chk.last, chk.first && chk.last ? `<span class="stamp">${esc(a)}</span> and <span class="stamp">${esc(b)}</span> read back from the first and last numbered pages` : `Could not read ${esc(a)} or ${esc(b)} back from the pages`);
  }
  if (P.indexPages) row(true, `Index of ${pl(P.rows.length, 'line')} on ${pl(P.indexPages, 'page')}, each linking to its file`);
  if (o.cover) row(true, `${pl(P.rows.length, 'cover sheet')}, numbered with the rest`);
  row(true, `${pl(bookmarks, 'bookmark')}`);
  const ok = chk.pages === P.total && (!o.bates || (chk.first && chk.last));
  $('resTitle').innerHTML = (ok ? ICON_OK : ICON_BAD).replace('mt-0.5 ', '').replace('width="14" height="14"', 'width="18" height="18"') + (ok ? 'Bundle downloaded' : 'Bundle downloaded, but check it');
  $('resMeta').textContent = `${S.out.name} · ${fmtBytes(size)}`;
  $('resChecks').innerHTML = rows.join('');
  $('result').classList.remove('hidden');
  $('result').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

$('dlPdf').onclick = () => S.out && saveBlob(new Blob([S.out.bytes], { type: 'application/pdf' }), S.out.name);
$('dlCsv').onclick = () => S.out && saveBlob(new Blob([S.out.csv], { type: 'text/csv;charset=utf-8' }), S.out.csvName);

updateMeta();
