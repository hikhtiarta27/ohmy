pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const SCALE = 1.5;            // screen pixels per PDF point (at 100% zoom)
const PAD = 2;                // left padding of text inputs, in screen px
const LINE_GAP = 1.25;        // line height of multi-line boxes, relative to the font size

// Google Fonts, served as files by Fontsource. The same bytes are used on screen and embedded in the PDF.
const FONTS = [
  { id: 'helvetica', name: 'Helvetica (built-in)', group: 'Sans serif' },
  { id: 'inter', name: 'Inter', group: 'Sans serif' },
  { id: 'roboto', name: 'Roboto', group: 'Sans serif' },
  { id: 'open-sans', name: 'Open Sans', group: 'Sans serif' },
  { id: 'lato', name: 'Lato', group: 'Sans serif' },
  { id: 'source-sans-3', name: 'Source Sans 3', group: 'Sans serif', version: '5.3.1' },
  { id: 'noto-sans', name: 'Noto Sans', group: 'Sans serif' },
  { id: 'roboto-mono', name: 'Roboto Mono', group: 'Monospace' },
  { id: 'caveat', name: 'Caveat', group: 'Handwriting' },
  { id: 'patrick-hand', name: 'Patrick Hand', group: 'Handwriting' },
];
const fontUrl = f => `https://cdn.jsdelivr.net/npm/@fontsource/${f.id}@${f.version || '5.3.0'}/files/${f.id}-latin-400-normal.woff`;

let pdfBytes = null;
let outName = 'filled.pdf';
let pageList = [];            // { div, wrap, vp, index }
let fields = [];              // real PDF form fields: { name, type, el, height, buttonValue }
let overlays = [];            // fillable areas we draw ourselves, see addOverlay
let images = [];              // placed signatures: { pageIndex, vp, el, left, top, width, height, png }
let flatten = false;
let zoom = 1;
let mode = 'type';            // type | draw | sign | date
let pendingImage = null;      // { png, label } picked with the Image tool, placed on the next click
let signature = null;         // PNG data URL
const settings = { size: 11, font: null, color: '#000000', mark: 'check' };
const fontCache = {};

try { signature = localStorage.getItem('signature'); } catch {}

// ---------- Fonts ----------

// k: where the baseline sits in a line box. With line-height = L, the browser puts the baseline at
// lineTop + L/2 + k * fontSize, where k = (ascent + descent) / 2 / unitsPerEm (descent < 0).
async function loadFont(id) {
  if (fontCache[id]) return fontCache[id];
  const def = FONTS.find(f => f.id === id);
  let font;
  if (id === 'helvetica') {
    const doc = await PDFLib.PDFDocument.create();
    font = { id, css: 'Arial, Helvetica, sans-serif', k: 0.3465, bytes: null,
             measure: await doc.embedFont(PDFLib.StandardFonts.Helvetica) };
  } else {
    const bytes = new Uint8Array(await (await fetch(fontUrl(def))).arrayBuffer());
    const face = new FontFace(`pdfw-${id}`, bytes);
    document.fonts.add(await face.load());
    const meta = fontkit.create(bytes);
    const doc = await PDFLib.PDFDocument.create();
    doc.registerFontkit(fontkit);
    font = { id, css: `"pdfw-${id}", sans-serif`, k: (meta.ascent + meta.descent) / 2 / meta.unitsPerEm, bytes,
             measure: await doc.embedFont(bytes) };
  }
  return (fontCache[id] = font);
}

function textWidthPx(text, fontPt) {
  try { return settings.font.measure.widthOfTextAtSize(text, fontPt) * SCALE; }
  catch { return text.length * fontPt * 0.55 * SCALE; }   // unsupported characters: rough estimate
}

// Greedy word wrap with the PDF font's widths, like a textarea does it
function wrapLines(text, fontPt, widthPx) {
  const lines = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const next = line ? line + ' ' + word : word;
      if (textWidthPx(next, fontPt) <= widthPx) { line = next; continue; }
      if (line) lines.push(line);
      line = word;
      // A single word wider than the box breaks between characters
      while (textWidthPx(line, fontPt) > widthPx && line.length > 1) {
        let n = line.length - 1;
        while (n > 1 && textWidthPx(line.slice(0, n), fontPt) > widthPx) n--;
        lines.push(line.slice(0, n));
        line = line.slice(n);
      }
    }
    lines.push(line);
  }
  return lines;
}

async function setFont(id) {
  setStatus('Loading font…');
  try {
    settings.font = await loadFont(id);
  } catch {
    setStatus('Font failed to load');
    syncFontUI(settings.font?.id || 'helvetica');
    return;
  }
  document.documentElement.style.setProperty('--field-font', settings.font.css);
  relayoutAll();
  setStatus(statusText());
}

const SIZE_MIN = 6, SIZE_MAX = 24, SIZE_STEP = 0.5;
const fmtSize = n => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
const parseSize = s => parseFloat(String(s).replace(',', '.'));   // accepts "11,5" and "11.5"

function setSize(v) {
  const n = parseSize(v);
  const size = Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round((Number.isFinite(n) ? n : settings.size) * 10) / 10));
  settings.size = size;
  sizeInput.value = fmtSize(size);
  sizeRange.value = size;
  sizeSlider.style.setProperty('--p', (size - SIZE_MIN) / (SIZE_MAX - SIZE_MIN) * 100);
  sizeDec.disabled = size <= SIZE_MIN;
  sizeInc.disabled = size >= SIZE_MAX;
  fontPreview.style.fontSize = Math.min(size * SCALE, 28) + 'px';
  relayoutAll();
}

function relayoutAll() {
  overlays.forEach(layout);
  for (const f of fields) {
    if (f.type === 'text') f.el.style.fontSize = Math.min(f.height * 0.7, settings.size * SCALE) + 'px';
  }
  updateSizeHint();
}

// Only text on detected lines can spill: boxes, areas and cells already shrink to fit themselves.
// A line is "tight" when letters of the current size (about CAP of the font size above the baseline)
// reach the printed ink above it. Lines that are tight even at the smallest size are detection noise, so they are ignored.
const CAP = 0.75;
const maxSizeFor = t => Math.floor(((t.headroom - 1) / (CAP * SCALE)) * 2) / 2;
function updateSizeHint() {
  const lines = overlays.filter(t => t.kind === 'line' && maxSizeFor(t) >= SIZE_MIN);
  const bad = lines.filter(t => settings.size > maxSizeFor(t));
  for (const t of overlays) if (t.kind === 'line') t.el.classList.toggle('tight', bad.includes(t));
  sizeHint.classList.toggle('hidden', !bad.length);
  sizeHint.classList.toggle('flex', !!bad.length);
  if (!bad.length) return;
  const fit = Math.min(...bad.map(maxSizeFor));
  const n = bad.length;
  sizeHintText.textContent = `At size ${fmtSize(settings.size)}, ${n} ${n === 1 ? 'line is' : 'lines are'} too tight: the letters can touch the printed words above. ${n === 1 ? 'It is' : 'They are'} striped on the page.`;
  sizeFit.textContent = `Switch to size ${fmtSize(fit)}`;
  sizeFit.onclick = () => setSize(fit);
}

// ---------- Sidebar ----------

// Font picker: custom listbox. Focus moves into the list while open; Esc / Tab / pick closes it.
const CHECK_SVG = '<svg class="ml-2 shrink-0 invisible" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
for (const group of [...new Set(FONTS.map(f => f.group))]) {
  const g = document.createElement('div');
  g.setAttribute('role', 'group');
  g.setAttribute('aria-label', group);
  const h = document.createElement('div');
  h.className = 'px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground';
  h.setAttribute('aria-hidden', 'true');
  h.textContent = group;
  g.append(h);
  for (const f of FONTS.filter(f => f.group === group)) {
    const o = document.createElement('div');
    o.id = 'font-opt-' + f.id;
    o.dataset.id = f.id;
    o.setAttribute('role', 'option');
    o.setAttribute('aria-selected', 'false');
    o.className = 'flex cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 data-[active=true]:bg-accent data-[active=true]:text-accent-foreground';
    o.innerHTML = '<span class="truncate"></span>' + CHECK_SVG;
    o.firstElementChild.textContent = f.name;
    g.append(o);
  }
  fontList.append(g);
}
const fontOptions = () => [...fontList.querySelectorAll('[role=option]')];
const fontListOpen = () => !fontList.classList.contains('hidden');

function syncFontUI(id) {
  const f = FONTS.find(x => x.id === id) || FONTS[0];
  fontName.textContent = f.name;
  for (const o of fontOptions()) {
    const sel = o.dataset.id === f.id;
    o.setAttribute('aria-selected', sel);
    o.lastElementChild.classList.toggle('invisible', !sel);
  }
}
function setActiveOpt(o) {
  fontOptions().forEach(x => { x.dataset.active = x === o; });
  fontList.setAttribute('aria-activedescendant', o.id);
  o.scrollIntoView({ block: 'nearest' });
}
function openFontList() {
  const r = fontBtn.getBoundingClientRect();
  const below = innerHeight - r.bottom - 12, above = r.top - 12;
  const up = below < 180 && above > below;       // not enough room underneath: open upward
  Object.assign(fontList.style, {
    left: r.left + 'px', width: r.width + 'px', maxHeight: Math.min(288, up ? above : below) + 'px',
    top: up ? 'auto' : r.bottom + 4 + 'px', bottom: up ? innerHeight - r.top + 4 + 'px' : 'auto',
  });
  fontList.classList.remove('hidden');
  fontBtn.setAttribute('aria-expanded', 'true');
  fontBtn.lastElementChild.classList.add('rotate-180');
  setActiveOpt(fontOptions().find(o => o.dataset.id === settings.font?.id) || fontOptions()[0]);
  fontList.focus();
}
function closeFontList(refocus) {
  fontList.classList.add('hidden');
  fontBtn.setAttribute('aria-expanded', 'false');
  fontBtn.lastElementChild.classList.remove('rotate-180');
  if (refocus) fontBtn.focus();
}
function pickFont(id) {
  closeFontList(true);
  if (id === settings.font?.id) return;
  syncFontUI(id);                                // setFont puts the old name back if the font fails to load
  setFont(id);
}
fontBtn.onclick = () => (fontListOpen() ? closeFontList(false) : openFontList());
fontBtn.onkeydown = e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openFontList(); } };
fontList.onclick = e => { const o = e.target.closest('[role=option]'); if (o) pickFont(o.dataset.id); };
fontList.onmousemove = e => { const o = e.target.closest('[role=option]'); if (o && o.dataset.active !== 'true') setActiveOpt(o); };
fontList.onkeydown = e => {
  const opts = fontOptions();
  const i = opts.findIndex(o => o.dataset.active === 'true');
  switch (e.key) {
    case 'ArrowDown': setActiveOpt(opts[Math.min(i + 1, opts.length - 1)]); break;
    case 'ArrowUp': setActiveOpt(opts[Math.max(i - 1, 0)]); break;
    case 'Home': setActiveOpt(opts[0]); break;
    case 'End': setActiveOpt(opts[opts.length - 1]); break;
    case 'Enter': case ' ': pickFont(opts[i].dataset.id); break;
    case 'Escape': closeFontList(true); break;
    case 'Tab': closeFontList(false); return;
    default: return;
  }
  e.preventDefault();
  e.stopPropagation();                           // keep the page-level Esc (leave tool) from also firing
};
document.addEventListener('pointerdown', e => {
  if (fontListOpen() && !fontList.contains(e.target) && !fontBtn.contains(e.target)) closeFontList(false);
});
addEventListener('resize', () => closeFontList(false));
sidebarScroll.addEventListener('scroll', () => closeFontList(false));
syncFontUI('helvetica');

// Size: slider, text field and -/+ buttons all go through setSize
const stepSize = dir => setSize(settings.size + dir * SIZE_STEP);
sizeRange.oninput = () => setSize(sizeRange.value);
// While the finger is down the thumb follows it exactly; when the size changes any other way (-/+ buttons, keyboard) it eases to the new spot.
sizeRange.addEventListener('pointerdown', () => sizeSlider.classList.add('dragging'));
['pointerup', 'pointercancel'].forEach(t => addEventListener(t, () => sizeSlider.classList.remove('dragging')));
sizeInput.onchange = () => setSize(sizeInput.value);
sizeInput.onfocus = () => sizeInput.select();
sizeInput.onkeydown = e => {
  if (e.key === 'Enter') { setSize(sizeInput.value); sizeInput.select(); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); stepSize(e.key === 'ArrowUp' ? 1 : -1); }
};
sizeDec.onclick = () => stepSize(-1);
sizeInc.onclick = () => stepSize(1);

function makeSwitch(btn, onChange) {
  btn.onclick = () => {
    const on = btn.getAttribute('aria-checked') !== 'true';
    const state = on ? 'checked' : 'unchecked';
    btn.setAttribute('aria-checked', on);
    btn.dataset.state = state;
    btn.firstElementChild.dataset.state = state;
    onChange(on);
  };
}
makeSwitch(flattenSwitch, on => { flatten = on; });

// Password protect: the PDF is encrypted (AES-256) when downloaded. The password lives only in these two boxes,
// it is never part of Save / Load, and turning the switch off clears it.
let protect = false;
function showPwMsg(text) {
  pwMsg.textContent = text;
  pwMsg.classList.toggle('hidden', !text);
}
makeSwitch(protectSwitch, on => {
  protect = on;
  protectFields.dataset.open = on;
  protectFields.inert = !on;
  if (on) pwInput.focus({ preventScroll: true });
  else { pwInput.value = pwConfirm.value = ''; showPwMsg(''); }
});
// Shortcuts list: a button that opens and closes it with the same grow-and-fade as the password boxes.
shortcutsBtn.onclick = () => {
  const open = shortcuts.dataset.open !== 'true';
  shortcuts.dataset.open = shortcutsList.dataset.open = open;
  shortcutsList.inert = !open;
  shortcutsBtn.setAttribute('aria-expanded', open);
};
pwToggle.onclick = () => {
  const show = pwInput.type === 'password';
  pwInput.type = pwConfirm.type = show ? 'text' : 'password';
  pwToggle.setAttribute('aria-pressed', show);
  pwToggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  pwEye.classList.toggle('hidden', show);
  pwEyeOff.classList.toggle('hidden', !show);
};
pwInput.oninput = pwConfirm.oninput = () => showPwMsg('');
function passwordProblem() {
  if (!pwInput.value) return 'Type a password, or turn off Password protect.';
  if (pwInput.value !== pwConfirm.value) return "The two passwords don't match.";
  return '';
}
function setColor(v) {
  settings.color = v;
  colorInput.value = v;
  colorHex.value = v;
  document.documentElement.style.setProperty('--field-color', v);
  overlays.filter(t => t.kind === 'check').forEach(renderCheck);
}
colorInput.oninput = () => setColor(colorInput.value);
colorHex.oninput = () => {
  const v = colorHex.value.startsWith('#') ? colorHex.value : '#' + colorHex.value;
  if (/^#[0-9a-f]{6}$/i.test(v)) setColor(v.toLowerCase());
};
colorHex.onblur = () => { colorHex.value = settings.color; };

// ---------- Watermark ----------

// Drawn on every page, on top of the page art. The preview and the exported PDF use the same numbers (wmPlace), so what you see is where it lands.
// Rotation is in degrees, counter-clockwise: 45 rises to the right. The size is chosen to fit: the turned text takes at most 60% of the page width and height.
const wm = { on: false, text: 'DRAFT', color: '#808080', opacity: 25, rotation: 45, ax: 'center', ay: 'middle' };
const WM_CAP = 0.72;      // cap height of Helvetica Bold, in em
const WM_BASE = 0.3465;   // baseline sits this far (em) below the middle of the line box (same constant as the Helvetica entry in loadFont)
let wmFont = null;        // Helvetica Bold, for measuring: it is the font written into the PDF
PDFLib.PDFDocument.create().then(d => d.embedFont(PDFLib.StandardFonts.HelveticaBold)).then(f => { wmFont = f; renderWatermarks(); });

// Width of the text at 1pt, or null when Helvetica can't write one of the characters.
// Letter by letter on purpose: the PDF draws glyphs with no kerning (pairs like "TA" are not tucked together), so the preview doesn't either.
function wmWidthWith(font, text) {
  // This build of pdf-lib swaps a character the font can't write for "?" instead of failing, so check the font's own character list
  const known = font.getCharacterSet();
  const chars = [...text];
  if (chars.some(ch => !known.includes(ch.codePointAt(0)))) return null;
  return chars.reduce((sum, ch) => sum + font.widthOfTextAtSize(ch, 1), 0);
}
function wmWidth(text) { return wmWidthWith(wmFont, text); }

// Page is W x H points as shown (y points down). Returns the font size, the centre, and the baseline-left corner to start the text from.
function wmPlace(W, H, w1) {
  const th = wm.rotation * Math.PI / 180, sn = Math.sin(th), cs = Math.cos(th), c = Math.abs(cs), s = Math.abs(sn);
  const size = Math.min(160, Math.max(8, Math.min(0.6 * W / (w1 * c + WM_CAP * s), 0.6 * H / (w1 * s + WM_CAP * c))));
  const w = w1 * size, h = WM_CAP * size;
  const bw = w * c + h * s, bh = w * s + h * c, m = 0.05 * Math.min(W, H);
  const cx = wm.ax === 'left' ? m + bw / 2 : wm.ax === 'right' ? W - m - bw / 2 : W / 2;
  const cy = wm.ay === 'top' ? m + bh / 2 : wm.ay === 'bottom' ? H - m - bh / 2 : H / 2;
  const dx = -w / 2, dy = WM_BASE * size;
  return { size, cx, cy, ox: cx + dx * cs + dy * sn, oy: cy - dx * sn + dy * cs };
}

function applyWatermark(info) {
  let el = info.div.querySelector(':scope > .wm');
  const text = wm.text.trim(), w1 = wm.on && text && wmFont ? wmWidth(text) : null;
  if (!w1) {
    if (el && !el.classList.contains('out')) {
      el.classList.add('out');
      el.addEventListener('animationend', () => el.remove(), { once: true });
    }
    return;
  }
  if (!el) { el = document.createElement('div'); el.className = 'wm'; el.setAttribute('aria-hidden', 'true'); info.div.appendChild(el); }
  el.classList.remove('out');
  const p = wmPlace(info.vp.width / SCALE, info.vp.height / SCALE, w1);
  el.textContent = text;
  Object.assign(el.style, {
    left: p.cx * SCALE + 'px', top: p.cy * SCALE + 'px', fontSize: p.size * SCALE + 'px',
    color: wm.color, opacity: wm.opacity / 100, transform: `translate(-50%, -50%) rotate(${-wm.rotation}deg)`,
  });
}
const renderWatermarks = () => pageList.forEach(applyWatermark);

// A number with a - / + stepper, a typed box and a slider, all kept in step (same pattern as Text size).
// Buttons move by `step`; Up / Down in the box move by 1. Typed values are rounded to whole numbers and kept inside min..max.
// While the finger is down the slider thumb follows it exactly; for any other change it eases to the new spot.
function numberControl({ input, range, dec, inc, min, max, step, onChange }) {
  const slider = range.closest('.slider');
  let value = +input.value;
  function set(v, notify = true) {
    const n = parseFloat(String(v).replace(',', '.').replace('\u2212', '-'));   // also accepts a real minus sign
    value = Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : value)));
    input.value = range.value = value;
    slider.style.setProperty('--p', (value - min) / (max - min) * 100);
    dec.disabled = value <= min;
    inc.disabled = value >= max;
    if (notify) onChange(value);
  }
  range.addEventListener('input', () => set(range.value));
  range.addEventListener('pointerdown', () => slider.classList.add('dragging'));
  ['pointerup', 'pointercancel'].forEach(t => addEventListener(t, () => slider.classList.remove('dragging')));
  input.onchange = () => set(input.value);
  input.onfocus = () => input.select();
  input.onkeydown = e => {
    if (e.key === 'Enter') { set(input.value); input.select(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); set(value + (e.key === 'ArrowUp' ? 1 : -1)); }
  };
  dec.onclick = () => set(value - step);
  inc.onclick = () => set(value + step);
  set(value, false);
  return set;
}

makeSwitch(wmSwitch, on => {
  wm.on = on;
  wmFields.dataset.open = on;
  wmFields.inert = !on;
  renderWatermarks();
});

function wmTextProblem() {
  const t = wm.text.trim();
  return t && wmFont && wmWidth(t) === null ? "This font can't write some of these characters. Use letters, numbers and basic punctuation." : '';
}
function showWmMsg() {
  const text = wmTextProblem();
  wmMsg.textContent = text;
  wmMsg.classList.toggle('hidden', !text);
}
wmText.oninput = () => { wm.text = wmText.value; showWmMsg(); renderWatermarks(); };

function setWmColor(v) {
  wm.color = v;
  wmColor.value = v;
  wmHex.value = v;
  renderWatermarks();
}
wmColor.oninput = () => setWmColor(wmColor.value);
wmHex.oninput = () => {
  const v = wmHex.value.startsWith('#') ? wmHex.value : '#' + wmHex.value;
  if (/^#[0-9a-f]{6}$/i.test(v)) setWmColor(v.toLowerCase());
};
wmHex.onblur = () => { wmHex.value = wm.color; };

const setWmOpacity = numberControl({ input: wmOpacityInput, range: wmOpacityRange, dec: wmOpacityDec, inc: wmOpacityInc, min: 1, max: 100, step: 5,
  onChange: v => { wm.opacity = v; renderWatermarks(); } });
const setWmRotation = numberControl({ input: wmRotationInput, range: wmRotationRange, dec: wmRotationDec, inc: wmRotationInc, min: -180, max: 180, step: 5,
  onChange: v => { wm.rotation = v; renderWatermarks(); } });

// Position: a 3 x 3 grid, one radio group (arrow keys move between cells)
const WM_X = ['left', 'center', 'right'], WM_Y = ['top', 'middle', 'bottom'];
const wmCells = [...wmGrid.querySelectorAll('[role=radio]')];
function setWmPos(ax, ay) {
  wm.ax = ax; wm.ay = ay;
  wmCells.forEach(b => {
    const on = b.dataset.ax === ax && b.dataset.ay === ay;
    b.setAttribute('aria-checked', on);
    b.tabIndex = on ? 0 : -1;
  });
  renderWatermarks();
}
wmGrid.addEventListener('click', e => { const b = e.target.closest('[role=radio]'); if (b) setWmPos(b.dataset.ax, b.dataset.ay); });
wmGrid.addEventListener('keydown', e => {
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!d) return;
  e.preventDefault();
  const x = Math.min(2, Math.max(0, WM_X.indexOf(wm.ax) + d[0])), y = Math.min(2, Math.max(0, WM_Y.indexOf(wm.ay) + d[1]));
  setWmPos(WM_X[x], WM_Y[y]);
  wmCells[y * 3 + x].focus();
});

// Put a saved watermark back into the boxes and onto the pages
function setWatermark(s) {
  const want = !!s.on;
  Object.assign(wm, s, { on: wm.on });
  wmText.value = wm.text; showWmMsg();
  setWmColor(wm.color);
  setWmOpacity(wm.opacity, false);
  setWmRotation(wm.rotation, false);
  setWmPos(wm.ax, wm.ay);
  if (want !== wm.on) wmSwitch.click();
}

markGroup.addEventListener('click', e => {
  const btn = e.target.closest('[data-mark]');
  if (!btn) return;
  settings.mark = btn.dataset.mark;
  markGroup.querySelectorAll('[data-mark]').forEach(b => b.setAttribute('aria-checked', b === btn));
  overlays.filter(t => t.kind === 'check').forEach(renderCheck);
});

// Hide or show the settings panel. The choice is remembered; the page gets the room when it is hidden.
function setSidebar(open) {
  sidebar.dataset.open = open;
  sidebarBtn.setAttribute('aria-expanded', open);
  const label = open ? 'Hide settings' : 'Show settings';
  sidebarBtn.setAttribute('aria-label', label);
  sidebarBtn.title = label;
  if (!open) closeFontList(false);
  try { localStorage.setItem('sidebar', open ? 'open' : 'closed'); } catch {}
}
sidebarBtn.onclick = () => setSidebar(sidebar.dataset.open !== 'true');
try { if (localStorage.getItem('sidebar') === 'closed') setSidebar(false); } catch {}

themeBtn.onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

// ---------- Opening files ----------

openBtn.onclick = () => fileInput.click();
fileInput.onchange = () => { const file = fileInput.files[0]; fileInput.value = ''; requestOpen(file); };   // clear it so the same file can be picked again

// Count enter/leave pairs: moving over the drop zone's icon or text fires leave/enter on children,
// and a plain toggle would make the drag state blink
let dragDepth = 0;
const setDrag = on => { empty.dataset.drag = on; };
const isFileDrag = e => [...e.dataTransfer.types].includes('Files');
main.addEventListener('dragenter', e => { if (isFileDrag(e)) { dragDepth++; setDrag(true); } });
main.addEventListener('dragleave', e => { if (isFileDrag(e) && --dragDepth <= 0) { dragDepth = 0; setDrag(false); } });
main.addEventListener('dragover', e => e.preventDefault());
main.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  setDrag(false);
  const file = [...e.dataTransfer.files].find(f => f.type === 'application/pdf');
  if (file) requestOpen(file);
});

function setStatus(text) {
  statusBadge.textContent = text;
  statusBadge.classList.toggle('hidden', !text);
  statusBadge.classList.toggle('inline-flex', !!text);
}

function statusText() {
  if (!pdfBytes) return '';
  const n = fields.length + overlays.filter(t => t.kind !== 'free').length;
  return n ? `${n} fillable areas` : 'No fields found · click to type';
}

function setDownloadEnabled(on) {
  downloadBtn.disabled = !on;
  saveBtn.disabled = !on;
  downloadTip.hidden = on;
  saveTip.hidden = on;
}

const fontReady = setFont('helvetica');

// Every way of opening a PDF (button, drop zone, drag and drop) comes through here.
// If the open file has edits that were neither saved nor downloaded, ask before replacing it.
async function requestOpen(file) {
  if (!file) return;
  if (pdfBytes && isDirty()) {
    const go = await askConfirm({
      title: 'Open another PDF?',
      desc: `"${fileName.textContent}" has changes you haven't saved or downloaded. Opening another PDF will discard them.`,
      ok: 'Discard and open', cancel: 'Keep editing',
    });
    if (!go) return;
  }
  await openFile(file);
}

// Small yes / no dialog. Esc and Cancel answer no, and focus starts on Cancel.
function askConfirm({ title, desc, ok, cancel }) {
  return new Promise(resolve => {
    confirmTitle.textContent = title;
    confirmDesc.textContent = desc;
    confirmOk.textContent = ok;
    confirmCancel.textContent = cancel;
    const done = answer => {
      confirmDialog.classList.add('hidden');
      confirmDialog.classList.remove('flex');
      app.inert = false;
      confirmOk.onclick = confirmCancel.onclick = confirmDialog.onkeydown = null;
      resolve(answer);
    };
    confirmOk.onclick = () => done(true);
    confirmCancel.onclick = () => done(false);
    confirmDialog.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    confirmDialog.classList.remove('hidden');
    confirmDialog.classList.add('flex');
    app.inert = true;                                       // keyboard focus stays in the dialog
    confirmCancel.focus();
  });
}

async function openFile(file) {
  if (!file) return;
  await openBytes(new Uint8Array(await file.arrayBuffer()), file.name);
}

// `saved` (optional) is a record from the Save button: settings, areas, values and signatures to put back
async function openBytes(bytes, name, saved) {
  outName = name.replace(/\.pdf$/i, '') + '-filled.pdf';
  fileName.textContent = name;
  fileInfo.dataset.ready = 'true';
  openBtn.classList.remove('hidden');
  openBtn.classList.add('inline-flex');
  pendingImage = null;
  empty.classList.add('hidden');
  for (const el of [pages, toolsBar]) { el.classList.remove('hidden'); el.classList.add('flex'); }
  pages.innerHTML = '';
  setMode('type');
  const ph = placeholder(595 * SCALE, 842 * SCALE);   // A4 until the real page size is known
  pages.appendChild(ph.el);
  hist.list = [];                                        // the previous file's undo list must not apply to this one
  hist.i = -1;
  syncHistoryButtons();
  pdfBytes = bytes;
  await fontReady;
  if (saved) await applySavedSettings(saved.settings);   // before render: layout needs the saved font and size
  await render(ph, saved);
  if (saved) restoreValues(saved);
  histReset();                                           // what is on screen now is the starting point for Undo
}

// Page-shaped shimmer shown where the next page will appear
function placeholder(w, h) {
  const el = document.createElement('div');
  el.className = 'flex flex-col items-center gap-3';
  el.innerHTML = `<div class="shimmer rounded-sm shadow-md ring-1 ring-black/5"></div>
                  <p class="text-sm text-muted-foreground">Reading PDF…</p>`;
  const page = el.firstElementChild, label = el.lastElementChild;
  const size = (w, h) => { page.style.width = w * zoom + 'px'; page.style.height = h * zoom + 'px'; };
  size(w, h);
  return { el, size, label };
}

async function render(ph, saved) {
  pageList = [];
  fields = [];
  overlays = [];
  updateSizeHint();
  images = [];
  setDownloadEnabled(false);
  setStatus('Reading PDF…');
  // pdf.js takes ownership of the buffer it gets, so hand it a copy
  const doc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
  // At least 2 image px per screen px: thin box lines in scans vanish at lower resolution
  const ratio = Math.max(2, window.devicePixelRatio || 1);

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: SCALE });
    ph.size(vp.width, vp.height);
    ph.label.textContent = `Reading page ${i} of ${doc.numPages}`;
    setStatus(`Reading page ${i} of ${doc.numPages}`);

    // Built off-screen, then faded in where the placeholder is
    const wrap = document.createElement('div');
    wrap.className = 'page-wrap';
    const div = document.createElement('div');
    div.className = 'page loading rounded-sm shadow-md ring-1 ring-black/5';
    div.style.width = vp.width + 'px';
    div.style.height = vp.height + 'px';
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width * ratio);
    canvas.height = Math.round(vp.height * ratio);
    canvas.style.width = vp.width + 'px';
    canvas.style.height = vp.height + 'px';
    div.appendChild(canvas);
    wrap.appendChild(div);
    const info = { div, wrap, vp, index: i - 1 };
    pageList.push(info);
    applyZoom(info);

    // Default annotation mode leaves form widgets out of the canvas; our HTML inputs replace them
    await page.render({
      canvasContext: canvas.getContext('2d'),
      viewport: vp,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
    }).promise;

    const widgets = (await page.getAnnotations()).filter(a => a.subtype === 'Widget' && a.fieldName && !a.readOnly);
    widgets.forEach(a => addField(div, vp, a));
    // Restoring: put back exactly the areas that were saved (detected, drawn and typed-anywhere).
    // Otherwise, on a flat or scanned page, find dotted lines and boxes in the image.
    if (saved) restoreOverlays(div, vp, i - 1, saved.overlays);
    else if (!widgets.length) addDetected(div, vp, i - 1, canvas, ratio);

    wirePage(info, canvas);
    pages.insertBefore(wrap, ph.el);
    div.getBoundingClientRect();   // commit the hidden state so the fade runs
    div.classList.remove('loading');
    applyWatermark(info);
  }

  ph.el.remove();
  sidebar.dataset.ready = 'true';
  setDownloadEnabled(true);
  setStatus(statusText());
  pages.querySelector('.field, .overlay')?.focus();
}

// ---------- Zoom ----------

function applyZoom(p) {
  p.wrap.style.width = p.vp.width * zoom + 'px';
  p.wrap.style.height = p.vp.height * zoom + 'px';
  p.div.style.transform = `scale(${zoom})`;
}

function setZoom(z) {
  zoom = Math.round(Math.min(2, Math.max(0.5, z)) * 10) / 10;
  zoomReset.textContent = Math.round(zoom * 100) + '%';
  pageList.forEach(applyZoom);
}
zoomIn.onclick = () => setZoom(zoom + 0.1);
zoomOut.onclick = () => setZoom(zoom - 0.1);
zoomReset.onclick = () => setZoom(1);

// Pointer position in page layout px (undoes the zoom)
function pagePoint(div, e) {
  const r = div.getBoundingClientRect();
  return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
}

// ---------- Tools ----------

const HINTS = {
  draw: 'Drag on the page to add a field · Esc to finish',
  sign: 'Click where the signature goes · Esc to cancel',
  image: 'Click where the image goes · Esc to cancel',
  date: "Click where today's date goes · Esc to cancel",
};

function setMode(m) {
  mode = m;
  main.dataset.mode = m;
  toolsBar.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === m));
  toolHint.textContent = HINTS[m] || '';
  toolHint.classList.toggle('hidden', !HINTS[m]);
}

toolsBar.addEventListener('click', e => {
  const tool = e.target.closest('[data-tool]')?.dataset.tool;
  if (!tool) return;
  if (tool === 'sign') return openSignature();
  if (tool === 'image') return imageInput.click();
  setMode(mode === tool ? 'type' : tool);
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!sigDialog.classList.contains('hidden')) closeSignature();
  else if (mode !== 'type') setMode('type');
});

function wirePage(p, canvas) {
  const { div, vp, index } = p;
  div.addEventListener('click', e => {
    if (e.target !== canvas) return;
    const pt = pagePoint(div, e);
    if (mode === 'type') addFreeText(div, vp, index, pt);
    else if (mode === 'date') { addFreeText(div, vp, index, pt, new Date().toLocaleDateString()); setMode('type'); }
    else if (mode === 'sign' && signature) { addImage(div, vp, index, signature, { pt }); setMode('type'); }
    else if (mode === 'image' && pendingImage) {
      addImage(div, vp, index, pendingImage.png, { pt, label: pendingImage.label, fitPt: 200 });
      pendingImage = null;
      setMode('type');
    }
  });

  // Add field: drag a rectangle
  div.addEventListener('pointerdown', e => {
    if (mode !== 'draw' || e.target !== canvas || e.button !== 0) return;
    e.preventDefault();
    const start = pagePoint(div, e);
    const draft = document.createElement('div');
    draft.className = 'draft';
    div.appendChild(draft);
    let rect = null;
    const move = ev => {
      const p = pagePoint(div, ev);
      rect = { left: Math.min(start.x, p.x), top: Math.min(start.y, p.y),
               width: Math.abs(p.x - start.x), height: Math.abs(p.y - start.y) };
      Object.assign(draft.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      draft.remove();
      if (rect && rect.width > 6 && rect.height > 6) addCustomField(div, vp, index, rect);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

// A drawn rectangle becomes a checkbox (small square), a multi-line box (tall) or a one-line box
function addCustomField(div, vp, pageIndex, r) {
  const wPt = r.width / SCALE, hPt = r.height / SCALE;
  let kind = 'box';
  if (wPt < 30 && hPt < 30 && wPt / hPt > 0.6 && wPt / hPt < 1.6) kind = 'check';
  else if (hPt >= settings.size * LINE_GAP * 2.5) kind = 'area';
  const t = addOverlay(div, vp, pageIndex, { kind, ...r, align: 'left' });
  if (kind !== 'check') t.el.focus();
  setStatus(statusText());
  commit();
}

// ---------- Real PDF form fields ----------

function addField(div, vp, a) {
  const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
  const left = Math.min(x1, x2), top = Math.min(y1, y2);
  const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
  let el, type;

  if (a.fieldType === 'Tx') {
    el = document.createElement(a.multiLine ? 'textarea' : 'input');
    el.value = a.fieldValue || '';
    if (a.maxLen) el.maxLength = a.maxLen;
    type = 'text';
  } else if (a.fieldType === 'Btn' && (a.checkBox || a.radioButton)) {
    el = document.createElement('input');
    el.type = a.checkBox ? 'checkbox' : 'radio';
    if (a.radioButton) el.name = 'radio_' + a.fieldName;
    el.checked = a.checkBox ? !!a.fieldValue && a.fieldValue !== 'Off' : a.fieldValue === a.buttonValue;
    type = el.type;
  } else if (a.fieldType === 'Ch') {
    el = document.createElement('select');
    el.add(new Option('', ''));
    for (const o of a.options || []) el.add(new Option(o.displayValue, o.exportValue));
    el.value = (Array.isArray(a.fieldValue) ? a.fieldValue[0] : a.fieldValue) || '';
    type = 'choice';
  } else {
    return; // push buttons, signatures: not handled
  }

  el.className = 'field';
  el.title = a.fieldName;
  Object.assign(el.style, {
    left: left + 'px', top: top + 'px', width: w + 'px', height: h + 'px',
    fontSize: Math.min(h * 0.7, settings.size * SCALE) + 'px',
  });
  div.appendChild(el);
  fields.push({ name: a.fieldName, type, el, height: h, buttonValue: a.buttonValue });
}

// ---------- Detected areas on flat / scanned pages ----------

// Screen px of blank space between a detected line's baseline and the first printed ink above it
// (a label, a box border, the line above), looking only at the line's own width. Infinity if nothing is within 60 pt.
function headroomAbove(dark, W, l, ratio) {
  const x1 = Math.max(0, Math.round(l.x1)), x2 = Math.min(W - 1, Math.round(l.x2));
  const need = Math.max(2, (x2 - x1) * 0.02);                 // a few specks are not ink
  const baseline = l.y - SCALE * ratio;
  const top = l.y - Math.round(60 * SCALE * ratio);
  for (let y = Math.round(l.y - 3 * ratio); y > top && y >= 0; y--) {   // start above the dots themselves
    let n = 0;
    for (let x = x1, row = y * W; x <= x2; x++) if (dark[row + x] && ++n >= need) return Math.max(0, (baseline - y) / ratio);
  }
  return Infinity;
}

function addDetected(div, vp, pageIndex, canvas, ratio) {
  const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const { lines, cells, order, dark } = detectFields(img.data, canvas.width, canvas.height, SCALE * ratio);
  const specs = [];

  for (const l of lines) {
    // Text sits on the dotted line: baseline just above the dots.
    // headroom = free height above it before printed ink, so we can warn when the text size is too tall.
    specs.push({ kind: 'line', left: l.x1 / ratio, width: (l.x2 - l.x1) / ratio, baseline: l.y / ratio - SCALE, align: 'left',
                 headroom: headroomAbove(dark, canvas.width, l, ratio) });
  }

  const boxes = cells.map(c => ({
    left: c.x1 / ratio, top: c.y1 / ratio, width: (c.x2 + 1 - c.x1) / ratio, height: (c.y2 + 1 - c.y1) / ratio,
  }));
  // Square boxes that touch a neighbor form a row for one character each (ID numbers);
  // a square on its own is a checkbox
  const touches = (a, b) => a !== b && Math.abs(a.top - b.top) < a.height * 0.3 &&
    Math.min(Math.abs(b.left - (a.left + a.width)), Math.abs(a.left - (b.left + b.width))) < a.height * 0.4;
  for (const b of boxes) {
    const square = b.width <= b.height * 1.4;
    if (square) {
      const inRow = boxes.some(o => o.width <= o.height * 1.4 && touches(b, o));
      specs.push({ kind: inRow ? 'cell' : 'check', ...b, align: 'center' });
    } else if (b.width <= b.height * 3) {
      // Short wide cell (yes / no columns in a checklist): a centered mark
      specs.push({ kind: 'mark', ...b, align: 'center' });
    } else if (b.height / SCALE >= 41) {
      // Tall box (address, notes): several lines of text
      specs.push({ kind: 'area', ...b, align: 'left' });
    } else {
      // Long box or table cell: a line of text from the left
      specs.push({ kind: 'box', ...b, align: 'left' });
    }
  }

  // Reading order (row by row, or column by column on multi-column layouts) drives Tab and auto-advance
  const box = s => s.kind === 'line'
    ? { x1: s.left, y1: s.baseline - 14 * SCALE, x2: s.left + s.width, y2: s.baseline + 2 * SCALE }
    : { x1: s.left, y1: s.top, x2: s.left + s.width, y2: s.top + s.height };
  const ordered = order(specs.map(s => {
    const b = box(s);
    return { x1: b.x1 * ratio, y1: b.y1 * ratio, x2: b.x2 * ratio, y2: b.y2 * ratio, s };
  })).map(o => o.s);

  const items = ordered.map(s => addOverlay(div, vp, pageIndex, s));
  const combs = items.filter(t => t.kind === 'cell');
  combs.forEach((t, i) => wireCell(t, combs[i - 1], combs[i + 1], combs.slice(i + 1)));
}

// ---------- Overlays ----------

// An overlay is one fillable area on the page:
//   line  – text on a dotted / solid line; follows the text size
//   box   – one line of text inside a box      area – several lines inside a tall box
//   cell  – one character in a row of boxes    mark – a short centered entry in a small cell
//   check – a checkbox, ticked by click        free – text placed anywhere by clicking
function addOverlay(div, vp, pageIndex, s) {
  const el = s.kind === 'check' ? document.createElement('button')
           : document.createElement(s.kind === 'area' ? 'textarea' : 'input');
  el.className = 'overlay ' + s.kind;
  const item = { pageIndex, vp, el, ...s };
  if (s.kind === 'check') {
    el.type = 'button';
    el.setAttribute('aria-label', 'Checkbox');
    item.checked = false;
    el.addEventListener('click', () => { item.checked = !item.checked; renderCheck(item); });
  } else {
    el.autocomplete = 'off';
    el.spellcheck = false;
    el.addEventListener('input', () => fitText(item));
  }
  el.addEventListener('focus', () => showControls(item));
  div.appendChild(el);
  overlays.push(item);
  layout(item);
  if (s.kind === 'line') updateSizeHint();
  return item;
}

function layout(t) {
  const size = settings.size;
  if (t.kind === 'line' || t.kind === 'free') {
    t.baseFontPt = size;
    t.height = size * SCALE * 1.45;
    t.top = t.kind === 'line'
      ? t.baseline - t.height / 2 - settings.font.k * size * SCALE
      : t.centerY - t.height / 2;
  } else if (t.kind === 'area') {
    t.baseFontPt = size;
  } else {
    // Text in a box is capped by the box height; single characters read better a little larger
    t.baseFontPt = Math.min(t.height * 0.6 / SCALE, t.kind === 'cell' ? size * 1.25 : size);
  }
  Object.assign(t.el.style, { left: t.left + 'px', top: t.top + 'px', height: t.height + 'px' });
  if (t.kind === 'check') {
    t.el.style.width = t.width + 'px';
    renderCheck(t);
  } else {
    if (t.kind !== 'area') t.el.style.lineHeight = t.height + 'px';
    fitText(t);
  }
  if (active === t) placeControls();
}

// Shrink text so it never spills past the end of its line or box (measured with the PDF font).
// Free text grows its box instead. Multi-line boxes shrink until every line fits the height.
function fitText(t) {
  let pt = t.baseFontPt;
  const room = t.width - PAD * 2;
  if (t.kind === 'free') {
    t.width = Math.max(40, textWidthPx(t.el.value, pt) + PAD * 2 + 8);
  } else if (t.kind === 'area') {
    while (pt > 6 && wrapLines(t.el.value, pt, room).length * pt * LINE_GAP * SCALE > t.height) pt -= 0.5;
    t.el.style.lineHeight = pt * LINE_GAP * SCALE + 'px';
  } else if (t.kind !== 'cell') {
    while (pt > 6 && textWidthPx(t.el.value, pt) > room) pt -= 0.5;
  }
  t.fontPt = pt;
  t.el.style.width = t.width + 'px';
  t.el.style.fontSize = pt * SCALE + 'px';
  if (active === t) placeControls();
}

// Tick mark geometry in box units (0..1), shared by the screen and the PDF
const MARKS = {
  check: [[[0.22, 0.54], [0.42, 0.74], [0.8, 0.3]]],
  cross: [[[0.24, 0.24], [0.76, 0.76]], [[0.76, 0.24], [0.24, 0.76]]],
};
const markStroke = t => Math.max(1.2, Math.min(t.width, t.height) * 0.1);

function renderCheck(t) {
  t.el.setAttribute('aria-pressed', t.checked);
  if (!t.checked) { t.el.innerHTML = ''; return; }
  const paths = MARKS[settings.mark].map(pts =>
    `<polyline points="${pts.map(([x, y]) => `${x * t.width},${y * t.height}`).join(' ')}"/>`).join('');
  t.el.innerHTML = `<svg width="${t.width}" height="${t.height}" fill="none" stroke="${settings.color}" stroke-width="${markStroke(t)}"
    stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

// One character per box. Typing moves forward, Backspace on an empty box moves back,
// pasting spreads the characters over the following boxes.
function wireCell(t, prev, next, rest) {
  const el = t.el;
  el.addEventListener('focus', () => el.select());
  el.addEventListener('input', () => {
    const chars = [...el.value.replace(/\s/g, '')];
    el.value = chars[0] || '';
    let last = t;
    chars.slice(1).forEach((ch, i) => { if (rest[i]) { rest[i].el.value = ch; last = rest[i]; } });
    if (!chars.length) return;
    const after = last === t ? next : rest[rest.indexOf(last) + 1];
    (after || last).el.focus();
  });
  el.addEventListener('keydown', e => {
    if (e.key === 'Backspace' && !el.value && prev) { e.preventDefault(); prev.el.value = ''; prev.el.focus(); }
    else if (e.key === 'ArrowLeft' && prev) { e.preventDefault(); prev.el.focus(); }
    else if (e.key === 'ArrowRight' && next) { e.preventDefault(); next.el.focus(); }
  });
}

function addFreeText(div, vp, pageIndex, pt, value = '', focus = true) {
  const item = addOverlay(div, vp, pageIndex, { kind: 'free', left: pt.x, centerY: pt.y, width: 40, align: 'left' });
  const el = item.el;
  el.value = value;
  fitText(item);
  el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === 'Escape') el.blur(); });
  el.addEventListener('blur', () => {
    if (el.value.trim()) return;
    if (active === item) hideControls();
    removeItem(item);
  });
  if (focus) el.focus();
}

// ---------- Delete / resize handles ----------

// One pair of handles follows the focused overlay or signature: × deletes it, the corner square resizes it.
let active = null;
const delBtn = document.createElement('button');
delBtn.className = 'ctl-del';
delBtn.type = 'button';
delBtn.tabIndex = -1;          // not a Tab stop between fields
delBtn.title = 'Delete';
delBtn.setAttribute('aria-label', 'Delete');
delBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const sizeHandle = document.createElement('div');
sizeHandle.className = 'ctl-size';
sizeHandle.title = 'Drag to resize';

// Handles appear only when an item is clicked, not when Tab or page load focuses it
let pointerFocus = false;
document.addEventListener('pointerdown', () => { pointerFocus = true; }, true);
document.addEventListener('keydown', () => { pointerFocus = false; }, true);

function showControls(item) {
  if (!pointerFocus) return;
  active = item;
  const div = item.el.parentNode;
  div.appendChild(delBtn);
  if (item.kind === 'free') sizeHandle.remove(); else div.appendChild(sizeHandle);
  placeControls();
}

function placeControls() {
  if (!active) return;
  const right = active.left + active.width, bottom = active.top + active.height;
  Object.assign(delBtn.style, { left: right - 9 + 'px', top: active.top - 9 + 'px' });
  Object.assign(sizeHandle.style, { left: right - 5 + 'px', top: bottom - 5 + 'px' });
}

function hideControls() {
  active = null;
  delBtn.remove();
  sizeHandle.remove();
}

// Clicking a handle must not blur the field it belongs to
for (const h of [delBtn, sizeHandle]) h.addEventListener('pointerdown', e => e.preventDefault());

document.addEventListener('focusin', e => {
  if (active && e.target !== active.el) hideControls();
});
pages.addEventListener('pointerdown', e => {
  if (active && e.target !== active.el && e.target !== delBtn && e.target !== sizeHandle &&
      !delBtn.contains(e.target) && !active.el.contains(e.target)) hideControls();
});

delBtn.addEventListener('click', () => {
  const item = active;
  hideControls();
  removeItem(item);
  setStatus(statusText());
});

function removeItem(item) {
  item.el.remove();
  overlays = overlays.filter(t => t !== item);
  images = images.filter(t => t !== item);
  commit();
}

sizeHandle.addEventListener('pointerdown', e => {
  const item = active;
  const div = item.el.parentNode;
  const ratio = item.height / item.width;
  const move = ev => {
    const p = pagePoint(div, ev);
    const width = Math.max(12, p.x - item.left);
    if (item.kind === 'sig') {
      Object.assign(item, { width, height: width * ratio });
      placeImage(item);
    } else {
      item.width = width;
      if (item.kind !== 'line') item.height = Math.max(10, p.y - item.top);
      layout(item);
    }
    placeControls();
  };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); commit(); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});

// ---------- Signature ----------

const sigCtx = sigCanvas.getContext('2d');
let sigDirty = false;

function openSignature() {
  sigDialog.classList.remove('hidden');
  sigDialog.classList.add('flex');
  const r = sigCanvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  sigCanvas.width = r.width * dpr;
  sigCanvas.height = r.height * dpr;
  sigCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  setSigDirty(false);
  // Start from the saved signature, so "Place signature" is one click away
  if (signature) {
    const img = new Image();
    img.onload = () => { drawFitted(img); setSigDirty(true); };
    img.src = signature;
  }
  sigUse.focus();
}

function closeSignature() {
  sigDialog.classList.add('hidden');
  sigDialog.classList.remove('flex');
}

function setSigDirty(on) {
  sigDirty = on;
  sigEmpty.classList.toggle('hidden', on);
  sigUse.disabled = !on;
}

function clearSig() {
  sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  setSigDirty(false);
}

function drawFitted(img) {
  clearSig();
  const r = sigCanvas.getBoundingClientRect();
  const s = Math.min((r.width - 24) / img.width, (r.height - 24) / img.height, 1);
  const w = img.width * s, h = img.height * s;
  sigCtx.drawImage(img, (r.width - w) / 2, (r.height - h) / 2, w, h);
}

sigCanvas.addEventListener('pointerdown', e => {
  sigCanvas.setPointerCapture(e.pointerId);
  const r = sigCanvas.getBoundingClientRect();
  sigCtx.lineWidth = 2.5;
  sigCtx.lineCap = sigCtx.lineJoin = 'round';
  sigCtx.strokeStyle = '#111827';
  sigCtx.beginPath();
  sigCtx.moveTo(e.clientX - r.left, e.clientY - r.top);
  const move = ev => {
    sigCtx.lineTo(ev.clientX - r.left, ev.clientY - r.top);
    sigCtx.stroke();
    if (!sigDirty) setSigDirty(true);
  };
  const up = () => { sigCanvas.removeEventListener('pointermove', move); sigCanvas.removeEventListener('pointerup', up); };
  sigCanvas.addEventListener('pointermove', move);
  sigCanvas.addEventListener('pointerup', up);
});

sigClear.onclick = clearSig;
sigCancel.onclick = closeSignature;
sigDialog.addEventListener('pointerdown', e => { if (e.target === sigDialog) closeSignature(); });
sigUpload.onclick = () => sigFile.click();
sigFile.onchange = () => {
  const file = sigFile.files[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => { drawFitted(img); setSigDirty(true); URL.revokeObjectURL(img.src); };
  img.src = URL.createObjectURL(file);
  sigFile.value = '';
};

sigUse.onclick = () => {
  signature = trimmedSignature();
  try { localStorage.setItem('signature', signature); } catch {}
  closeSignature();
  setMode('sign');
};

// Crop the drawing to its ink, with a small margin
function trimmedSignature() {
  const { width: W, height: H } = sigCanvas;
  const data = sigCtx.getImageData(0, 0, W, H).data;
  let x1 = W, y1 = H, x2 = 0, y2 = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * 4 + 3] > 10) {
        if (x < x1) x1 = x; if (x > x2) x2 = x;
        if (y < y1) y1 = y; if (y > y2) y2 = y;
      }
    }
  }
  if (x2 < x1) return sigCanvas.toDataURL('image/png');
  const m = 6;
  x1 = Math.max(0, x1 - m); y1 = Math.max(0, y1 - m);
  x2 = Math.min(W - 1, x2 + m); y2 = Math.min(H - 1, y2 + m);
  const out = document.createElement('canvas');
  out.width = x2 - x1 + 1;
  out.height = y2 - y1 + 1;
  out.getContext('2d').drawImage(sigCanvas, x1, y1, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

// A placed signature: drag to move, corner handle to resize (keeps its proportions)
// A placed picture: a signature or an inserted image. Drag to move, corner handle to resize (keeps its proportions).
// png: PNG or JPEG data URL. opts: { pt } click position, { box } saved geometry when restoring,
// { label } accessible name, { fitPt } the size it is first fitted into, in PDF points.
function addImage(div, vp, pageIndex, png, { pt, box, label = 'Signature', fitPt = 120 } = {}) {
  const el = document.createElement('div');
  el.className = 'sig';
  el.tabIndex = 0;
  el.setAttribute('aria-label', label);
  const img = document.createElement('img');
  img.alt = '';
  el.appendChild(img);
  const item = { kind: 'sig', pageIndex, vp, el, png, label, left: 0, top: 0, width: 0, height: 0 };
  if (box) { Object.assign(item, box); placeImage(item); }   // restoring: size is known, no need to wait for the load
  img.onload = () => {
    if (box) return;
    const k = Math.min(fitPt * SCALE / img.naturalWidth, fitPt * SCALE / img.naturalHeight);   // fit inside fitPt x fitPt
    item.width = img.naturalWidth * k;
    item.height = img.naturalHeight * k;
    item.left = pt.x - item.width / 2;
    item.top = pt.y - item.height / 2;
    placeImage(item);
    el.focus();
    commit();
  };
  img.src = png;
  el.addEventListener('focus', () => showControls(item));
  el.addEventListener('keydown', e => { if (e.key === 'Delete' || e.key === 'Backspace') { hideControls(); removeItem(item); } });
  el.addEventListener('pointerdown', e => {
    e.preventDefault();
    el.focus();
    const start = pagePoint(div, e), from = { left: item.left, top: item.top };
    const move = ev => {
      const p = pagePoint(div, ev);
      item.left = from.left + p.x - start.x;
      item.top = from.top + p.y - start.y;
      placeImage(item);
      placeControls();
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); commit(); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  div.appendChild(el);
  images.push(item);
  return item;
}

function placeImage(t) {
  Object.assign(t.el.style, { left: t.left + 'px', top: t.top + 'px', width: t.width + 'px', height: t.height + 'px' });
}

// ---------- Download ----------

downloadBtn.onclick = async () => {
  if (protect) {
    const problem = passwordProblem();
    if (problem) {
      showPwMsg(problem);
      flashStatus(problem);
      (pwInput.value ? pwConfirm : pwInput).focus();
      return;
    }
  }
  if (wm.on && wmTextProblem()) {
    showWmMsg();
    flashStatus("The watermark has characters this font can't write", 4000);
    wmText.focus();
    return;
  }
  const doc = await PDFLib.PDFDocument.load(pdfBytes);
  const form = doc.getForm();
  const [cr, cg, cb] = [1, 3, 5].map(i => parseInt(settings.color.slice(i, i + 2), 16) / 255);
  let font;
  if (settings.font.bytes) {
    doc.registerFontkit(fontkit);
    font = await doc.embedFont(settings.font.bytes, { subset: true });
  } else {
    font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  }

  for (const f of fields) {
    try {
      if (f.type === 'text') {
        const tf = form.getTextField(f.name);
        tf.setText(f.el.value);
        tf.setFontSize(settings.size);
        const da = (tf.acroField.getDefaultAppearance() || '').replace(/[\d.\-]+\s+[\d.\-]+\s+[\d.\-]+\s+rg|[\d.\-]+\s+g\b/g, '').trim();
        tf.acroField.setDefaultAppearance(`${da} ${cr} ${cg} ${cb} rg`);
      }
      else if (f.type === 'checkbox') f.el.checked ? form.getCheckBox(f.name).check() : form.getCheckBox(f.name).uncheck();
      else if (f.type === 'radio' && f.el.checked) form.getRadioGroup(f.name).select(f.buttonValue);
      else if (f.type === 'choice' && f.el.value) form.getField(f.name).select(f.el.value);
    } catch (err) {
      console.warn('Skipped field', f.name, err.message);
    }
  }
  if (fields.length && settings.font.bytes) form.updateFieldAppearances(font);

  const pdfPages = doc.getPages();
  const color = PDFLib.rgb(cr, cg, cb);
  const toPdf = (t, x, y) => { const [px, py] = t.vp.convertToPdfPoint(x, y); return { x: px, y: py }; };
  const baseline = (t, lineTop, lineH) => lineTop + lineH / 2 + settings.font.k * t.fontPt * SCALE;

  for (const t of overlays) {
    const page = pdfPages[t.pageIndex];
    if (t.kind === 'check') {
      if (!t.checked) continue;
      for (const pts of MARKS[settings.mark]) {
        for (let i = 0; i + 1 < pts.length; i++) {
          page.drawLine({
            start: toPdf(t, t.left + pts[i][0] * t.width, t.top + pts[i][1] * t.height),
            end: toPdf(t, t.left + pts[i + 1][0] * t.width, t.top + pts[i + 1][1] * t.height),
            thickness: markStroke(t) / SCALE, color, lineCap: PDFLib.LineCapStyle.Round,
          });
        }
      }
      continue;
    }
    const text = t.kind === 'area' ? t.el.value.replace(/\s+$/, '') : t.el.value.trim();
    if (!text) continue;
    try {
      if (t.kind === 'area') {
        const lineH = t.fontPt * LINE_GAP * SCALE;
        wrapLines(text, t.fontPt, t.width - PAD * 2).forEach((line, i) => {
          if (line) page.drawText(line, { ...toPdf(t, t.left + PAD, baseline(t, t.top + i * lineH, lineH)), size: t.fontPt, font, color });
        });
        continue;
      }
      const w = font.widthOfTextAtSize(text, t.fontPt) * SCALE;
      const x = t.align === 'center' ? t.left + (t.width - w) / 2 : t.left + PAD;
      page.drawText(text, { ...toPdf(t, x, baseline(t, t.top, t.height)), size: t.fontPt, font, color });
    } catch (err) {
      alert(`Could not write "${text}": ${err.message}\n(Try a different font for these characters.)`);
      return;
    }
  }

  const embedded = {};
  for (const t of images) {
    embedded[t.png] ||= t.png.startsWith('data:image/jpeg') ? await doc.embedJpg(t.png) : await doc.embedPng(t.png);
    pdfPages[t.pageIndex].drawImage(embedded[t.png], {
      ...toPdf(t, t.left, t.top + t.height), width: t.width / SCALE, height: t.height / SCALE,
    });
  }

  // Watermark goes last so it sits on top of everything else
  const wmLabel = wm.text.trim();
  if (wm.on && wmLabel) {
    const wfont = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
    const w1 = wmWidthWith(wfont, wmLabel);
    const [r, g, b] = [1, 3, 5].map(i => parseInt(wm.color.slice(i, i + 2), 16) / 255);
    for (const info of pageList) {
      const p = wmPlace(info.vp.width / SCALE, info.vp.height / SCALE, w1);
      const [x, y] = info.vp.convertToPdfPoint(p.ox * SCALE, p.oy * SCALE);
      pdfPages[info.index].drawText(wmLabel, {
        x, y, size: p.size, font: wfont, color: PDFLib.rgb(r, g, b), opacity: wm.opacity / 100,
        rotate: PDFLib.degrees(wm.rotation + info.vp.rotation),   // a page turned by /Rotate needs the same turn added
      });
    }
  }

  if (flatten) form.flatten();
  if (protect) {
    // One password opens the file. Nothing else is restricted: printing, copying and editing stay allowed.
    try {
      doc.encrypt({
        userPassword: pwInput.value, ownerPassword: pwInput.value,
        permissions: { printing: 'highResolution', modifying: true, copying: true, annotating: true,
                       fillingForms: true, contentAccessibility: true, documentAssembly: true },
      });
    } catch (err) {
      console.warn('Encrypt failed', err);
      flashStatus("Couldn't password-protect the PDF, so nothing was downloaded", 4000);   // never hand out an unprotected file by mistake
      return;
    }
  }
  const out = await doc.save();
  const url = URL.createObjectURL(new Blob([out], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = outName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  markClean();
  // After the file is already on its way, so the ask never gets in front of the download.
  setTimeout(() => window.askSupport?.(), 700);
};

// ---------- Saved work (one file, kept in this browser) ----------

// IndexedDB, not localStorage: a PDF is binary and often several MB. localStorage holds ~5 MB of text,
// so the file would need base64 (+33%) and would fail on the first large scan. IndexedDB stores the bytes as they are.
const SAVED = { db: 'pdf-writer', store: 'saved', key: 'current' };

function savedRun(mode, op) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SAVED.db, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(SAVED.store);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(SAVED.store, mode);
      const req = op(tx.objectStore(SAVED.store));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
const savedGet = () => savedRun('readonly', s => s.get(SAVED.key));
const savedPut = rec => savedRun('readwrite', s => s.put(rec, SAVED.key));   // same key: replaces the previous file
const savedClear = () => savedRun('readwrite', s => s.delete(SAVED.key));

// What the user has put on the pages (not the page itself, not the settings). Used by Save and by Undo / Redo.
function captureContent() {
  return {
    fields: fields.map(f => ({ name: f.name, type: f.type, value: f.el.value, checked: f.el.checked })),
    // Empty typed-anywhere boxes are removed on blur, so they are not worth keeping
    overlays: overlays.filter(t => t.kind !== 'free' || t.el.value.trim()).map(t => ({
      kind: t.kind, pageIndex: t.pageIndex, align: t.align,
      left: t.left, top: t.top, width: t.width, height: t.height, baseline: t.baseline, centerY: t.centerY, headroom: t.headroom,
      value: t.kind === 'check' ? '' : t.el.value, checked: !!t.checked,
    })),
    images: images.filter(t => t.width).map(t => ({
      pageIndex: t.pageIndex, png: t.png, label: t.label, box: { left: t.left, top: t.top, width: t.width, height: t.height },
    })),
  };
}

function collectSaved() {
  return {
    name: fileName.textContent,
    savedAt: Date.now(),
    pdf: pdfBytes,
    settings: { fontId: settings.font.id, size: settings.size, color: settings.color, mark: settings.mark, flatten, watermark: { ...wm } },
    ...captureContent(),
  };
}

async function applySavedSettings(s) {
  setColor(s.color);
  setSize(s.size);
  settings.mark = s.mark;
  markGroup.querySelectorAll('[data-mark]').forEach(b => b.setAttribute('aria-checked', b.dataset.mark === s.mark));
  if (flatten !== !!s.flatten) flattenSwitch.click();
  if (s.watermark) setWatermark(s.watermark);
  if (s.fontId !== settings.font?.id) { syncFontUI(s.fontId); await setFont(s.fontId); }
}

function restoreOverlays(div, vp, pageIndex, saved) {
  const items = [];
  for (const s of saved) {
    if (s.pageIndex !== pageIndex) continue;
    if (s.kind === 'free') { addFreeText(div, vp, pageIndex, { x: s.left, y: s.centerY }, s.value, false); continue; }
    const { value, checked, pageIndex: _p, ...spec } = s;
    const t = addOverlay(div, vp, pageIndex, spec);
    if (s.kind === 'check') { t.checked = checked; renderCheck(t); }
    else { t.el.value = value; fitText(t); }
    items.push(t);
  }
  const combs = items.filter(t => t.kind === 'cell');
  combs.forEach((t, i) => wireCell(t, combs[i - 1], combs[i + 1], combs.slice(i + 1)));
}

// Real PDF form fields are rebuilt from the file, so match them by position and name
function putFieldValues(list) {
  list.forEach((v, i) => {
    const f = fields[i];
    if (!f || f.name !== v.name || f.type !== v.type) return;
    if (f.type === 'checkbox' || f.type === 'radio') f.el.checked = v.checked; else f.el.value = v.value;
  });
}
function putImages(list) {
  for (const s of list) {
    const p = pageList[s.pageIndex];
    if (p) addImage(p.div, p.vp, s.pageIndex, s.png, { box: s.box, label: s.label });
  }
}
function restoreValues(saved) {
  putFieldValues(saved.fields);
  putImages(saved.images);
}

// Status message that puts the normal status back after a moment
let statusTimer;
function flashStatus(text, ms = 2200) {
  setStatus(text);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => setStatus(statusText()), ms);
}

let saveTimer;
function flashSaved(ok) {
  saveLabel.textContent = ok ? 'Saved' : 'Not saved';
  flashStatus(ok ? 'Saved in this browser' : 'Could not save (browser storage is blocked or full)');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveLabel.textContent = 'Save'; }, 2200);
}

saveBtn.onclick = async () => {
  try { await savedPut(collectSaved()); markClean(); flashSaved(true); }
  catch (err) { console.warn('Save failed', err); flashSaved(false); }
};

// On landing: offer to load the saved file, or delete it
(async () => {
  let rec;
  try { rec = await savedGet(); } catch { return; }        // storage unavailable: behave as if nothing is saved
  if (!rec?.pdf) return;
  resumeName.textContent = rec.name;
  resumeMeta.textContent = 'Saved ' + new Date(rec.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const close = () => { resumeDialog.classList.add('hidden'); resumeDialog.classList.remove('flex'); app.inert = false; };
  resumeLoad.onclick = async () => { close(); await openBytes(rec.pdf, rec.name, rec); };
  resumeDiscard.onclick = async () => { close(); try { await savedClear(); } catch (err) { console.warn('Delete failed', err); } };
  for (const ev of ['dragover', 'drop']) resumeDialog.addEventListener(ev, e => e.preventDefault());   // a dropped PDF would open in the tab
  resumeDialog.classList.remove('hidden');
  resumeDialog.classList.add('flex');
  app.inert = true;                                         // keyboard focus stays in the dialog
  resumeLoad.focus();
})();

// ---------- Insert image ----------

// PNG and JPEG are used as they are. WebP, GIF (first frame) and SVG are drawn onto a canvas and kept as PNG,
// because a PDF can only embed PNG and JPEG. Big pictures are scaled down so the file and the saved copy stay small.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/gif'];
const IMAGE_MAX_PX = 1600;

async function imageToDataUrl(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();                                        // rejects when the file is not a readable image
    const vector = file.type === 'image/svg+xml';
    const w = img.naturalWidth || 300, h = img.naturalHeight || 300;   // an SVG without a size has none
    const k = vector ? IMAGE_MAX_PX / Math.max(w, h) : Math.min(1, IMAGE_MAX_PX / Math.max(w, h));   // vectors are drawn large so they stay sharp
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return file.type === 'image/jpeg' ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}

imageInput.onchange = async () => {
  const file = imageInput.files[0];
  imageInput.value = '';
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return flashStatus('Use a PNG, JPG, WebP, SVG or GIF image');
  try {
    pendingImage = { png: await imageToDataUrl(file), label: file.name };
    setMode('image');
  } catch (err) {
    console.warn('Image failed', err);
    flashStatus("Couldn't read that image");
  }
};

// ---------- Undo / redo ----------

// Every change to the pages (typing, ticks, adding / moving / resizing / deleting things) ends in commit(), which stores
// a snapshot of captureContent(). Undo and Redo walk that list and put a snapshot back. Settings (font, size, colour)
// are not part of it. Typing is grouped: a snapshot is taken when the user pauses or leaves the box.
const HIST_MAX = 100;
const hist = { list: [], i: -1 };
let applying = false, commitTimer = 0;
const pngIds = new Map();                                     // snapshots compare pictures by id, not by their (huge) data
const pngId = p => { if (!pngIds.has(p)) pngIds.set(p, pngIds.size + 1); return pngIds.get(p); };
const contentKey = c => JSON.stringify(c, (k, v) => (k === 'png' ? pngId(v) : v));

// Key of the content as it was last saved, downloaded or loaded. Different from now = unsaved edits.
let cleanKey = '';
const markClean = () => { cleanKey = contentKey(captureContent()); };
const isDirty = () => hist.list.length > 0 && contentKey(captureContent()) !== cleanKey;

function histReset() {
  clearTimeout(commitTimer);
  commitTimer = 0;
  pngIds.clear();
  const c = captureContent();
  hist.list = [{ c, key: contentKey(c) }];
  hist.i = 0;
  cleanKey = hist.list[0].key;
  syncHistoryButtons();
}

function commit() {
  if (applying || !hist.list.length) return;
  clearTimeout(commitTimer);
  commitTimer = 0;
  const c = captureContent(), key = contentKey(c);
  if (key === hist.list[hist.i].key) return;                  // nothing changed
  hist.list.length = hist.i + 1;                              // a new change drops the redo branch
  hist.list.push({ c, key });
  if (hist.list.length > HIST_MAX) hist.list.shift();
  hist.i = hist.list.length - 1;
  syncHistoryButtons();
}
const commitSoon = () => { clearTimeout(commitTimer); commitTimer = setTimeout(commit, 600); };

function applyContent(c) {
  applying = true;
  try {
    const focusedAt = overlays.findIndex(t => t.el === document.activeElement);
    hideControls();
    for (const t of [...overlays, ...images]) t.el.remove();
    overlays = [];
    images = [];
    putFieldValues(c.fields);
    for (const p of pageList) restoreOverlays(p.div, p.vp, p.index, c.overlays);
    putImages(c.images);
    updateSizeHint();
    setStatus(statusText());
    if (focusedAt >= 0) overlays[focusedAt]?.el.focus({ preventScroll: true });
  } finally {
    applying = false;
  }
}

function stepHistory(dir) {
  if (!pdfBytes) return;
  commit();                                                   // fold in typing that is still waiting for its pause
  const next = hist.i + dir;
  if (next < 0 || next >= hist.list.length) return;
  hist.i = next;
  applyContent(hist.list[next].c);
  syncHistoryButtons();
}
const undo = () => stepHistory(-1);
const redo = () => stepHistory(1);

function syncHistoryButtons() {
  undoBtn.disabled = hist.i <= 0;
  redoBtn.disabled = hist.i >= hist.list.length - 1;
}

undoBtn.onclick = undo;
redoBtn.onclick = redo;

// Anything typed or ticked on a page ends up here (events bubble up from the fields)
pages.addEventListener('input', commitSoon);
pages.addEventListener('change', () => commit());
pages.addEventListener('focusout', () => { if (commitTimer) commit(); });
pages.addEventListener('click', e => { if (e.target.closest('.overlay.check')) commit(); });
// The browser's Edit menu and touch gestures ask the field to undo itself; do it for the whole page instead
pages.addEventListener('beforeinput', e => {
  if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); }
  else if (e.inputType === 'historyRedo') { e.preventDefault(); redo(); }
});

// Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo. The size and colour boxes in the sidebar and the dialogs keep their own undo.
document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  const isUndo = k === 'z' && !e.shiftKey;
  const isRedo = (k === 'z' && e.shiftKey) || (k === 'y' && e.ctrlKey && !e.metaKey);
  if (!isUndo && !isRedo) return;
  if (e.target.closest?.('#sidebar input[type=text], #sigDialog, #resumeDialog')) return;
  e.preventDefault();
  isUndo ? undo() : redo();
});

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? '⌘' : 'Ctrl';
undoBtn.title = `Undo (${mod}+Z)`;
redoBtn.title = isMac ? 'Redo (⌘+Shift+Z)' : 'Redo (Ctrl+Shift+Z or Ctrl+Y)';
document.querySelectorAll('[data-keys]').forEach(el => {
  el.textContent = el.dataset.keys === 'undo' ? `${mod} Z` : `${mod} ⇧ Z`;
});
