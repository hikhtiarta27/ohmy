pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const $ = id => document.getElementById(id);

const MAXD = 35215;          // largest possible colour distance (white vs black), same scale as pixelmatch
const MAXPX = 16e6;          // never draw a page bigger than this many pixels
const CELL = 16;             // px; changed pixels are grouped into boxes on this grid
const KEEP = 6;              // words of context kept around a text change
const RED = ((255 << 24) | (72 << 16) | (29 << 8) | 225) >>> 0;   // rgb(225,29,72), little-endian RGBA

const S = {
  doc: { A: null, B: null }, file: { A: null, B: null },
  dpi: 150, tol: 0, view: 'diff', zoom: 1, slide: 50,
  results: [], n: 0, cur: -1, run: 0, showTok: 0,
  onlyChanged: false, showText: true, navigated: false, done: false,
};
let cur = null;   // the page on screen: { i, pair, ia, ib, cm, regions, px }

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

// ---------- Small helpers ----------
const setStatus = t => { $('status').textContent = t || ''; };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fmtSize = b => b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1048576).toFixed(1)} MB`;
const fmtPct = p => p === 0 ? '0%' : p < 0.01 ? '<0.01%' : p < 1 ? `${p.toFixed(2)}%` : `${p.toFixed(1)}%`;
const raf = (() => { const q = new Map(); return (key, fn) => { if (q.has(key)) return; q.set(key, 1); requestAnimationFrame(() => { q.delete(key); fn(); }); }; })();

// ---------- Pixel maths ----------
// Colour distance in YIQ space (the pixelmatch formula), folded into 256 buckets on a square-root scale so the
// tolerance slider can re-count changes without redrawing any page. Bucket 0 means "identical".
function binOf(p, q) {
  const dr = (p & 255) - (q & 255), dg = ((p >> 8) & 255) - ((q >> 8) & 255), db = ((p >> 16) & 255) - ((q >> 16) & 255);
  const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
  const i = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
  const k = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
  const d = 0.5053 * y * y + 0.299 * i * i + 0.1957 * k * k;
  return d <= 0 ? 0 : 1 + Math.min(254, Math.floor(Math.sqrt(d / MAXD) * 254));
}
const cutoff = () => S.tol === 0 ? 1 : Math.ceil(S.tol / 100 * 254) + 1;   // first bucket that counts as changed

function findRegions(flags, cw, ch, W, H) {
  const seen = new Uint8Array(flags.length), out = [], stack = [];
  for (let s = 0; s < flags.length; s++) {
    if (!flags[s] || seen[s]) continue;
    seen[s] = 1; stack.push(s);
    let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    while (stack.length) {
      const c = stack.pop(), cx = c % cw, cy = (c / cw) | 0;
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx; if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {   // join cells up to 2 apart
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
        const n = ny * cw + nx;
        if (flags[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
      }
    }
    const x = Math.max(0, x0 * CELL - 4), y = Math.max(0, y0 * CELL - 4);
    out.push({ x, y, w: Math.min(W, (x1 + 1) * CELL + 4) - x, h: Math.min(H, (y1 + 1) * CELL + 4) - y });
  }
  return out;
}

// ---------- Text diff ----------
function wordDiff(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const ops = [];
  const push = (t, w) => { if (!w.length) return; const l = ops[ops.length - 1]; if (l && l.t === t) l.w.push(...w); else ops.push({ t, w: w.slice() }); };
  push('=', a.slice(0, s));
  const x = a.slice(s, ea), y = b.slice(s, eb), n = x.length, m = y.length;
  let approx = false;
  if (n * m > 4e6) {
    approx = true; push('-', x); push('+', y);
  } else {
    const W = m + 1, dp = new Uint16Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i * W + j] = x[i] === y[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) { push('=', [x[i]]); i++; j++; }
      else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) push('-', [x[i++]]);
      else push('+', [y[j++]]);
    }
    while (i < n) push('-', [x[i++]]);
    while (j < m) push('+', [y[j++]]);
  }
  push('=', a.slice(ea));
  return { ops, approx };
}
const words = t => t ? t.split(' ') : [];

// ---------- Opening files ----------
async function loadFile(k, file) {
  if (!file) return;
  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) { setStatus(`${file.name} is not a PDF.`); return; }
  setStatus(`Opening ${file.name}…`);
  let doc;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ data: bytes });
    task.onPassword = (cb, reason) => {
      const p = prompt(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'Wrong password. Try again:' : `${file.name} is password-protected. Password:`);
      if (p === null) task.destroy(); else cb(p);
    };
    doc = await task.promise;
  } catch {
    setStatus(`Could not open ${file.name}. Is it a valid, unlocked PDF?`);
    return;
  }
  if (S.doc[k]) S.doc[k].destroy();
  S.doc[k] = doc; S.file[k] = file;
  setStatus('');
  startCompare();
}

function updateSlots() {
  for (const k of ['A', 'B']) {
    const f = S.file[k], d = S.doc[k];
    $('name' + k).textContent = f ? f.name : k === 'A' ? 'Original' : 'Revised';
    $('meta' + k).textContent = f ? `${plural(d.numPages, 'page')} · ${fmtSize(f.size)}` : 'No file yet';
    $('pick' + k).textContent = f ? 'Replace' : 'Choose';
    $('drop' + k + 'Text').textContent = f ? `${f.name} · ${plural(d.numPages, 'page')}. Click to replace.` : 'Drop a PDF here, or click to choose';
  }
  $('swapBtn').disabled = !(S.doc.A && S.doc.B);
}

function swap() {
  [S.doc.A, S.doc.B] = [S.doc.B, S.doc.A];
  [S.file.A, S.file.B] = [S.file.B, S.file.A];
  startCompare();
}

// ---------- Rendering one page pair ----------
// Every word on the page with its box in canvas pixels, so a text change can be pointed at on the page.
async function pageTokens(p, scale) {
  if (!p) return [];
  const vp = p.getViewport({ scale }), tc = await p.getTextContent(), out = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const t = pdfjsLib.Util.transform(vp.transform, it.transform);
    const h = Math.hypot(t[2], t[3]) || 1, w = it.width * scale, n = it.str.length;
    for (const m of it.str.matchAll(/\S+/g)) {
      out.push({ s: m[0], x: t[4] + w * m.index / n, y: t[5] - h, w: w * m[0].length / n, h });
    }
  }
  return out;
}

async function loadPair(i) {
  const nA = S.doc.A.numPages, nB = S.doc.B.numPages;
  const [pa, pb] = await Promise.all([i < nA ? S.doc.A.getPage(i + 1) : null, i < nB ? S.doc.B.getPage(i + 1) : null]);
  const va = pa && pa.getViewport({ scale: 1 }), vb = pb && pb.getViewport({ scale: 1 });
  const wpt = Math.max(va ? va.width : 0, vb ? vb.width : 0), hpt = Math.max(va ? va.height : 0, vb ? vb.height : 0);
  const scale = Math.min(S.dpi / 72, Math.sqrt(MAXPX / (wpt * hpt)));
  const W = Math.max(1, Math.ceil(wpt * scale)), H = Math.max(1, Math.ceil(hpt * scale));
  const draw = async p => {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    if (p) await p.render({ canvasContext: ctx, viewport: p.getViewport({ scale }) }).promise;
    return c;
  };
  const [ca, cb, ta, tb] = await Promise.all([draw(pa), draw(pb), pageTokens(pa, scale), pageTokens(pb, scale)]);
  if (pa) pa.cleanup();
  if (pb) pb.cleanup();
  return {
    W, H, ca, cb, tok: { a: ta, b: tb },
    text: { a: ta.map(t => t.s).join(' '), b: tb.map(t => t.s).join(' ') },
    missing: !pa ? 'B' : !pb ? 'A' : null,    // the page exists in only one file
    sizeDiff: !!(va && vb && (Math.abs(va.width - vb.width) > 1 || Math.abs(va.height - vb.height) > 1)),
    szA: va && [Math.round(va.width), Math.round(va.height)], szB: vb && [Math.round(vb.width), Math.round(vb.height)],
  };
}
const imageOf = c => c.getContext('2d').getImageData(0, 0, c.width, c.height);
const freeCanvas = c => { if (c) { c.width = 0; c.height = 0; } };

async function comparePage(i) {
  const pair = await loadPair(i);
  const a = new Uint32Array(imageOf(pair.ca).data.buffer), b = new Uint32Array(imageOf(pair.cb).data.buffer);
  const hist = new Uint32Array(256);
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) hist[binOf(a[k], b[k])]++;
  let tAdd = 0, tDel = 0;
  if (pair.text.a !== pair.text.b) {
    for (const op of wordDiff(words(pair.text.a), words(pair.text.b)).ops) {
      if (op.t === '+') tAdd += op.w.length; else if (op.t === '-') tDel += op.w.length;
    }
  }
  freeCanvas(pair.ca); freeCanvas(pair.cb);
  return { W: pair.W, H: pair.H, hist, tAdd, tDel, missing: pair.missing, sizeDiff: pair.sizeDiff, szA: pair.szA, szB: pair.szB };
}

// What the list shows for one page, at the current tolerance.
function info(i) {
  const r = S.results[i];
  if (!r) return null;
  let px = 0;
  for (let b = cutoff(); b < 256; b++) px += r.hist[b];
  const textChanged = r.tAdd + r.tDel > 0;
  return { px, pct: px / (r.W * r.H) * 100, textChanged, missing: r.missing, sizeDiff: r.sizeDiff,
           changed: px > 0 || textChanged || !!r.missing || r.sizeDiff };
}

// ---------- Compare run ----------
async function startCompare() {
  const run = ++S.run;
  S.showTok++;
  S.results = []; S.cur = -1; S.done = false; S.navigated = false;
  if (cur) { freeCanvas(cur.pair.ca); freeCanvas(cur.pair.cb); freeCanvas(cur.cm); cur = null; }
  $('stage').replaceChildren();
  updateSlots();
  const both = S.doc.A && S.doc.B;
  $('sidebar').dataset.ready = both ? 'true' : 'false';
  $('drop').classList.toggle('hidden', !!both);
  $('stage').classList.toggle('hidden', !both);
  $('toolbar').classList.toggle('hidden', !both);
  $('toolbar').classList.toggle('flex', !!both);
  $('changes').classList.add('hidden'); $('changes').classList.remove('flex');
  if (!both) {
    S.n = 0;
    $('summary').textContent = S.doc.A || S.doc.B ? `Add the ${S.doc.A ? 'revised (B)' : 'original (A)'} PDF` : 'Add two PDFs to compare';
    $('progressWrap').classList.add('hidden');
    renderList(); updateNav();
    return;
  }
  S.n = Math.max(S.doc.A.numPages, S.doc.B.numPages);
  renderList();
  $('progressWrap').classList.remove('hidden');
  $('progress').style.width = '0%';
  await showPage(0);
  for (let i = 0; i < S.n; i++) {
    if (run !== S.run) return;
    let r;
    try { r = await comparePage(i); } catch (e) { console.error(e); setStatus(`Page ${i + 1} could not be drawn.`); r = null; }
    if (run !== S.run) return;
    if (r) S.results[i] = r;
    $('progress').style.width = `${(i + 1) / S.n * 100}%`;
    setStatus(`Comparing page ${i + 1} of ${S.n}…`);
    raf('list', renderList);
    if (i === 0) updateNav();
  }
  S.done = true;
  $('progressWrap').classList.add('hidden');
  renderList(); updateNav();
  const first = S.results.findIndex((r, i) => r && info(i).changed);
  if (first > 0 && !S.navigated && !(info(S.cur) || {}).changed) {
    setStatus(`Done. Jumped to page ${first + 1}, the first change.`);
    showPage(first);
  } else setStatus('Done.');
}

// ---------- Sidebar list ----------
const ICON_OK = '<svg class="shrink-0 text-muted-foreground" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const ICON_CHG = '<span class="mx-[3px] h-2 w-2 shrink-0 rounded-full bg-chg" aria-hidden="true"></span>';

function describe(f) {
  if (f.missing) return `Only in ${f.missing}`;
  const parts = [];
  if (f.px > 0) parts.push(`${fmtPct(f.pct)} changed`);
  else if (f.textChanged) parts.push('Text differs');
  if (f.px > 0 && f.textChanged) parts.push('text changed');
  if (f.sizeDiff) parts.push('size differs');
  return parts.join(' · ') || 'No change';
}

function renderList() {
  const ul = $('pageList');
  ul.replaceChildren();
  let changed = 0, done = 0;
  const rows = [];
  for (let i = 0; i < S.n; i++) {
    const f = info(i);
    if (f) { done++; if (f.changed) changed++; }
    if (S.onlyChanged && !(f && f.changed)) continue;
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.page = i;
    if (i === S.cur) b.setAttribute('aria-current', 'page');
    b.className = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[current=page]:bg-accent';
    // Only numbers and fixed words go in here; file names never do.
    b.innerHTML = `${!f ? '<span class="mx-[3px] h-2 w-2 shrink-0 rounded-full bg-border" aria-hidden="true"></span>' : f.changed ? ICON_CHG : ICON_OK}`
      + `<span class="w-14 shrink-0 font-medium tabular-nums">Page ${i + 1}</span>`
      + `<span class="min-w-0 flex-1 truncate text-xs ${f && f.changed ? 'text-foreground' : 'text-muted-foreground'}">${f ? describe(f) : 'Waiting…'}</span>`;
    li.appendChild(b); ul.appendChild(li);
    rows.push(i);
  }
  const empty = $('listEmpty');
  empty.classList.toggle('hidden', rows.length > 0 || !S.n);
  empty.textContent = S.onlyChanged ? (S.done ? 'No changed pages at this tolerance.' : 'Looking for changes…') : '';

  if (!S.n) { return; }
  const nA = S.doc.A.numPages, nB = S.doc.B.numPages;
  const extra = nA !== nB ? ` A has ${plural(nA, 'page')}, B has ${nB}.` : '';
  $('summary').textContent = !S.done ? `Comparing… ${done} of ${S.n} pages`
    : changed ? `${changed} of ${plural(S.n, 'page')} differ.${extra}` : `No differences in ${plural(S.n, 'page')}.${extra}`;
}

$('pageList').addEventListener('click', e => {
  const b = e.target.closest('button[data-page]');
  if (b) { S.navigated = true; showPage(+b.dataset.page); }
});
$('onlyChanged').onchange = e => { S.onlyChanged = e.target.checked; renderList(); };

// ---------- Showing one page ----------
async function showPage(i) {
  if (i < 0 || i >= S.n) return;
  const tok = ++S.showTok, run = S.run;
  S.cur = i;
  renderList(); updateNav();
  $('stage').style.opacity = cur ? '.5' : '1';
  let pair;
  try { pair = await loadPair(i); } catch (e) { console.error(e); setStatus(`Page ${i + 1} could not be drawn.`); $('stage').style.opacity = '1'; return; }
  if (tok !== S.showTok || run !== S.run) { freeCanvas(pair.ca); freeCanvas(pair.cb); return; }
  if (cur) { freeCanvas(cur.pair.ca); freeCanvas(cur.pair.cb); freeCanvas(cur.cm); }
  const cm = document.createElement('canvas');
  cm.width = pair.W; cm.height = pair.H;
  cur = { i, pair, ia: imageOf(pair.ca), ib: imageOf(pair.cb), cm, regions: [], px: 0 };
  paintMask();
  buildChanges();
  $('stage').style.opacity = '1';
  renderChanges();      // before layout: showing the pane changes how wide the page can be
  layout();
  for (const f of $('stage').children) f.classList.add('in');   // content fades in, like Penned
  updateNav();
}

// Draw the changed pixels (at the current tolerance) and find the boxes around them.
function paintMask() {
  if (!cur) return;
  const { W, H } = cur.pair;
  const a = new Uint32Array(cur.ia.data.buffer), b = new Uint32Array(cur.ib.data.buffer);
  const ctx = cur.cm.getContext('2d');
  const md = ctx.createImageData(W, H), m = new Uint32Array(md.data.buffer);
  const cw = Math.ceil(W / CELL), ch = Math.ceil(H / CELL), flags = new Uint8Array(cw * ch);
  const cut = cutoff();
  let px = 0;
  for (let y = 0; y < H; y++) {
    const row = y * W, crow = ((y / CELL) | 0) * cw;
    for (let x = 0; x < W; x++) {
      const p = a[row + x], q = b[row + x];
      if (p !== q && binOf(p, q) >= cut) { m[row + x] = RED; px++; flags[crow + ((x / CELL) | 0)] = 1; }
    }
  }
  ctx.putImageData(md, 0, 0);
  cur.px = px;
  cur.regions = findRegions(flags, cw, ch, W, H);
}

// ---------- Stage layout ----------
function layout() {
  if (!cur) return;
  const { W, H, ca, cb } = cur.pair, cm = cur.cm;
  const stage = $('stage');
  const avail = Math.max(240, $('viewer').clientWidth - 32);
  const w = Math.round((S.view === 'side' ? (avail - 16) / 2 : avail) * S.zoom), h = Math.round(w * H / W);
  const fig = cls => { const f = document.createElement('div'); f.className = 'pg ' + (cls || ''); f.style.width = w + 'px'; f.style.height = h + 'px'; return f; };
  const boxes = f => {
    for (const r of cur.regions.slice(0, 400)) {
      const d = document.createElement('div');
      d.className = 'rg';
      d.style.cssText = `left:${r.x / W * 100}%;top:${r.y / H * 100}%;width:${r.w / W * 100}%;height:${r.h / H * 100}%`;
      f.appendChild(d);
    }
  };
  const hls = (f, side) => {    // invisible hit areas, one per row in the pane; lit up by hover or click
    cur.changes.slice(0, 300).forEach((c, k) => {
      const r = side === 'A' ? (c.boxA || c.boxB) : (c.boxB || c.boxA), pad = 3;
      const d = document.createElement('div');
      d.className = 'hl'; d.dataset.k = k;
      d.style.cssText = `left:${(r.x - pad) / W * 100}%;top:${(r.y - pad) / H * 100}%;width:${(r.w + 2 * pad) / W * 100}%;height:${(r.h + 2 * pad) / H * 100}%`;
      d.addEventListener('mouseenter', () => { hov = k; paintActive(); const row = $('chgList').querySelector(`.crow[data-k="${k}"]`); if (row) row.scrollIntoView({ block: 'nearest' }); });
      d.addEventListener('mouseleave', () => { hov = -1; paintActive(); });
      d.addEventListener('click', () => { sel = k; paintActive(); const row = $('chgList').querySelector(`.crow[data-k="${k}"]`); if (row) row.scrollIntoView({ block: 'nearest' }); });
      f.appendChild(d);
    });
  };
  const tag = (t, right) => { const s = document.createElement('span'); s.className = 'tag' + (right ? ' r' : ''); s.textContent = t; return s; };
  cb.style.opacity = ''; cb.style.clipPath = '';
  stage.replaceChildren();

  if (S.view === 'diff') {
    const f = fig();
    cb.style.opacity = '.4';
    f.append(cb, cm); boxes(f); hls(f, 'B');
    stage.appendChild(f);
  } else if (S.view === 'side') {
    const fa = fig(), fb = fig();
    fa.append(ca, tag('A')); boxes(fa); hls(fa, 'A');
    fb.append(cb, cm, tag('B')); boxes(fb); hls(fb, 'B');
    stage.append(fa, fb);
  } else {
    const f = fig('sl');
    const hd = document.createElement('div');
    hd.className = 'slide-handle'; hd.tabIndex = 0; hd.setAttribute('role', 'slider');
    hd.setAttribute('aria-label', 'Compare A and B'); hd.setAttribute('aria-valuemin', 0); hd.setAttribute('aria-valuemax', 100);
    const apply = () => { cb.style.clipPath = `inset(0 0 0 ${S.slide}%)`; hd.style.left = S.slide + '%'; hd.setAttribute('aria-valuenow', Math.round(S.slide)); };
    const move = e => { const r = f.getBoundingClientRect(); S.slide = Math.min(100, Math.max(0, (e.clientX - r.left) / r.width * 100)); apply(); };
    f.addEventListener('pointerdown', e => { f.setPointerCapture(e.pointerId); move(e); f.onpointermove = move; });
    f.addEventListener('pointerup', () => { f.onpointermove = null; });
    hd.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      S.slide = Math.min(100, Math.max(0, S.slide + (e.key === 'ArrowLeft' ? -2 : 2))); apply();
    });
    f.append(ca, cb, tag('A'), tag('B', true)); hls(f, 'B'); f.appendChild(hd);
    apply();
    stage.appendChild(f);
  }
  $('zoomReset').textContent = `${Math.round(S.zoom * 100)}%`;
  paintActive();
}

// ---------- Changes pane (before -> after) ----------
let hov = -1, sel = -1;   // row or box under the pointer, and the one clicked

// Split changed words into pieces that sit together on the page (one line, one field), so a filled-in form
// becomes one row per field instead of one long block.
const brk = (p, t) => { const h = Math.max(p.h, t.h); return Math.abs(t.y - p.y) > 0.6 * h || t.x - (p.x + p.w) > 2.5 * h || t.x < p.x; };
function clusterOf(idx, toks) {
  const out = []; let c = null, p = null;
  for (const i of idx) {
    const t = toks[i];
    if (!c || brk(p, t)) { c = { idx: [], x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9, h: 0 }; out.push(c); }
    c.idx.push(i); p = t;
    c.x0 = Math.min(c.x0, t.x); c.y0 = Math.min(c.y0, t.y); c.x1 = Math.max(c.x1, t.x + t.w); c.y1 = Math.max(c.y1, t.y + t.h); c.h = Math.max(c.h, t.h);
  }
  for (const c of out) { c.s = c.idx.map(i => toks[i].s).join(' '); c.box = { x: c.x0, y: c.y0, w: c.x1 - c.x0, h: c.y1 - c.y0 }; }
  return out;
}
const touches = (p, q) => { const m = 0.8 * Math.max(p.h, q.h); return p.x0 - m < q.x1 && q.x0 - m < p.x1 && p.y0 - m < q.y1 && q.y0 - m < p.y1; };
const ctxOf = (toks, changed, i) => { const w = []; for (let k = i - 1; k >= 0 && w.length < 3 && !changed[k]; k--) w.unshift(toks[k].s); return w.join(' '); };

function textChanges(pair) {
  const ta = pair.tok.a, tb = pair.tok.b;
  const { ops, approx } = wordDiff(ta.map(t => t.s), tb.map(t => t.s));
  const chA = new Uint8Array(ta.length), chB = new Uint8Array(tb.length), groups = [];
  let ia = 0, ib = 0, g = null;
  for (const op of ops) {
    if (op.t === '=') { g = null; ia += op.w.length; ib += op.w.length; continue; }
    if (!g) { g = { a: [], b: [] }; groups.push(g); }
    for (let k = 0; k < op.w.length; k++) {
      if (op.t === '-') { chA[ia] = 1; g.a.push(ia++); } else { chB[ib] = 1; g.b.push(ib++); }
    }
  }
  const out = [];
  for (const gr of groups) {
    const ca = clusterOf(gr.a, ta), cb = clusterOf(gr.b, tb), used = new Set();
    for (const c of cb) {                      // pair each new piece with an old piece in the same spot
      const j = ca.findIndex((x, k) => !used.has(k) && touches(x, c));
      if (j >= 0) used.add(j);
      const o = ca[j];
      out.push({ kind: o ? 'changed' : 'added', before: o ? o.s : '', after: c.s, boxA: o ? o.box : null, boxB: c.box, ctx: ctxOf(tb, chB, c.idx[0]) });
    }
    ca.forEach((x, k) => {
      if (!used.has(k)) out.push({ kind: 'removed', before: x.s, after: '', boxA: x.box, boxB: null, ctx: ctxOf(ta, chA, x.idx[0]) });
    });
  }
  const at = c => c.boxB || c.boxA;
  out.sort((p, q) => Math.round(at(p).y / 8) - Math.round(at(q).y / 8) || at(p).x - at(q).x);   // reading order
  return { list: out, approx };
}

function buildChanges() {
  hov = sel = -1;
  const { a, b } = cur.pair.text;
  if (a !== b) {
    cur.textRes = cur.textRes || textChanges(cur.pair);
    cur.changes = cur.textRes.list;
    cur.note = cur.textRes.approx ? 'Long page: changes are shown in large blocks.' : '';
  } else {
    cur.changes = cur.regions.slice(0, 200).map((r, k) => ({ kind: 'visual', n: k + 1, boxA: r, boxB: r }));
    cur.note = a ? 'The words are the same in both files. These changes are visual.'
      : 'No text on this page (a scan or an image?), so changes are shown as pictures.';
  }
}

function cropOf(src, r) {
  const sc = Math.min(1, 130 / r.w, 90 / r.h), c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(r.w * sc)); c.height = Math.max(1, Math.round(r.h * sc));
  c.getContext('2d').drawImage(src, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
  return c;
}
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ARROW = () => { const a = el('span', 'text-muted-foreground'); a.setAttribute('aria-hidden', 'true'); a.textContent = '→'; return a; };

function renderChanges() {
  const pane = $('changes'), ul = $('chgList');
  const show = !!cur && S.showText;
  pane.classList.toggle('hidden', !show); pane.classList.toggle('flex', show);
  if (!show) return;
  const list = cur.changes;
  $('chgCount').textContent = list.length ? plural(list.length, 'change') : 'No changes';
  $('chgNote').textContent = cur.note || '';
  $('chgNote').classList.toggle('hidden', !cur.note);
  ul.replaceChildren();
  ul.scrollTop = 0;
  if (!list.length) { ul.appendChild(el('li', 'p-3 text-sm text-muted-foreground', 'Nothing differs on this page at this tolerance.')); return; }
  list.slice(0, 300).forEach((c, k) => {
    const li = el('li'), b = el('button', 'crow');
    b.type = 'button'; b.dataset.k = k; b.style.setProperty('--i', k);
    if (c.kind === 'visual') {
      b.appendChild(el('p', 'mb-1.5 text-xs font-medium text-muted-foreground', `Visual change ${c.n}`));
      const row = el('div', 'flex items-center gap-2');
      if (k < 40) row.append(cropOf(cur.pair.ca, c.boxA), ARROW(), cropOf(cur.pair.cb, c.boxB));
      else row.appendChild(el('p', 'text-xs text-muted-foreground', 'Click to see where.'));
      b.appendChild(row);
    } else {
      if (c.ctx) b.appendChild(el('p', 'mb-0.5 truncate text-xs text-muted-foreground', `…${c.ctx}`));
      const row = el('p', 'flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm');
      const sr = el('span', 'sr-only', c.kind === 'added' ? 'Added: ' : c.kind === 'removed' ? 'Removed: ' : 'Changed from ');
      row.append(sr, el('span', c.before ? 'bf' : 'none', c.before || '(empty)'), ARROW(), el('span', c.after ? 'af' : 'none', c.after || '(removed)'));
      b.appendChild(row);
    }
    b.addEventListener('mouseenter', () => { hov = k; paintActive(); });
    b.addEventListener('mouseleave', () => { hov = -1; paintActive(); });
    b.addEventListener('focus', () => { hov = k; paintActive(); });
    b.addEventListener('blur', () => { hov = -1; paintActive(); });
    b.addEventListener('click', () => {
      sel = sel === k ? -1 : k; paintActive();
      const hl = [...$('stage').querySelectorAll(`.hl[data-k="${k}"]`)].pop();
      if (sel === k && hl) revealInViewer(hl);
    });
    li.appendChild(b); ul.appendChild(li);
  });
  if (list.length > 300) ul.appendChild(el('li', 'p-3 text-xs text-muted-foreground', `Showing the first 300 of ${list.length}.`));
  paintActive();
}

function revealInViewer(e) {
  const v = $('viewer'), vr = v.getBoundingClientRect(), r = e.getBoundingClientRect();
  v.scrollTo({
    top: v.scrollTop + r.top - vr.top - (vr.height - r.height) / 2,
    left: v.scrollLeft + r.left - vr.left - (vr.width - r.width) / 2,
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
  });
}

function paintActive() {
  const on = hov >= 0 ? hov : sel;
  for (const e of $('stage').querySelectorAll('.hl')) e.dataset.on = String(+e.dataset.k === on);
  for (const e of $('chgList').querySelectorAll('.crow')) { const k = +e.dataset.k; e.dataset.on = String(k === on); e.dataset.sel = String(k === sel); }
}

// ---------- Navigation ----------
function changedAfter(from, dir) {
  for (let i = from + dir; i >= 0 && i < S.n; i += dir) { const f = info(i); if (f && f.changed) return i; }
  return -1;
}
function updateNav() {
  $('pageInd').textContent = S.n && S.cur >= 0 ? `${S.cur + 1} / ${S.n}` : '–';
  $('prevChg').disabled = S.cur < 0 || changedAfter(S.cur, -1) < 0;
  $('nextChg').disabled = S.cur < 0 || changedAfter(S.cur, 1) < 0;
}
const go = i => { if (i >= 0 && i < S.n) { S.navigated = true; showPage(i); } };
$('prevChg').onclick = () => go(changedAfter(S.cur, -1));
$('nextChg').onclick = () => go(changedAfter(S.cur, 1));

document.addEventListener('keydown', e => {
  if (!cur || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('input, textarea, select, [role=slider]')) return;
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const dir = e.key === 'ArrowLeft' ? -1 : 1;
  e.preventDefault();
  go(e.shiftKey ? changedAfter(S.cur, dir) : S.cur + dir);
});

// ---------- Controls ----------
$('viewGroup').addEventListener('click', e => {
  const b = e.target.closest('[data-view]');
  if (!b) return;
  S.view = b.dataset.view;
  for (const x of $('viewGroup').children) x.setAttribute('aria-checked', String(x === b));
  layout();
});
$('dpiGroup').addEventListener('click', e => {
  const b = e.target.closest('[data-dpi]');
  if (!b || +b.dataset.dpi === S.dpi) return;
  S.dpi = +b.dataset.dpi;
  for (const x of $('dpiGroup').children) x.setAttribute('aria-checked', String(x === b));
  if (S.doc.A && S.doc.B) startCompare();
});
$('tol').addEventListener('input', e => {
  S.tol = +e.target.value;
  $('tolVal').textContent = S.tol === 0 ? '0% · exact' : `${S.tol}%`;
  raf('tol', () => { renderList(); updateNav(); if (cur) { paintMask(); buildChanges(); renderChanges(); layout(); } });
});
$('textBtn').onclick = () => {
  S.showText = !S.showText;
  $('textBtn').setAttribute('aria-pressed', String(S.showText));
  renderChanges(); layout();
};
const setZoom = z => { S.zoom = Math.min(4, Math.max(0.4, z)); layout(); };
$('zoomIn').onclick = () => setZoom(S.zoom * 1.25);
$('zoomOut').onclick = () => setZoom(S.zoom / 1.25);
$('zoomReset').onclick = () => setZoom(1);
addEventListener('resize', () => raf('layout', layout));
$('swapBtn').onclick = swap;

$('pngBtn').onclick = () => {
  if (!cur) return;
  const { W, H, cb } = cur.pair;
  const o = document.createElement('canvas');
  o.width = W; o.height = H;
  const x = o.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  x.globalAlpha = 0.4; x.drawImage(cb, 0, 0); x.globalAlpha = 1;
  x.drawImage(cur.cm, 0, 0);
  x.strokeStyle = '#e11d48'; x.lineWidth = Math.max(2, W / 600);
  for (const r of cur.regions) x.strokeRect(r.x, r.y, r.w, r.h);
  const name = `vigil-page-${cur.i + 1}.png`;
  o.toBlob(blob => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
};

// ---------- File pickers and drag and drop ----------
for (const k of ['A', 'B']) {
  $('file' + k).onchange = e => { loadFile(k, e.target.files[0]); e.target.value = ''; };
  $('pick' + k).onclick = () => $('file' + k).click();
  for (const el of [$('slot' + k), $('drop' + k)]) {
    el.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); el.dataset.over = 'true'; });
    el.addEventListener('dragleave', () => { el.dataset.over = 'false'; });
    el.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation(); el.dataset.over = 'false';
      loadFile(k, e.dataTransfer.files[0]);
    });
  }
}
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => {          // dropped anywhere else: fill the empty slot(s)
  e.preventDefault();
  const fs = [...e.dataTransfer.files].filter(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (!fs.length) return;
  if (fs.length >= 2) { loadFile('A', fs[0]).then(() => loadFile('B', fs[1])); return; }
  loadFile(!S.file.A ? 'A' : 'B', fs[0]);
});

updateSlots();
