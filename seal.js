'use strict';
// Seal: fingerprint files with SHA-256 or SHA-512, write a certificate PDF, a manifest and a CSV, and verify files later.
// The hashing is our own incremental implementation (below), run in a Blob worker, so a file of any size is read in slices and never held whole.
// Small files are also hashed with the browser's Web Crypto and the two answers must agree. pdf-lib writes the certificate; pdf.js reads it back.

// ---------- Hashing ----------
// Self-contained on purpose: this function's source is also loaded into the worker.
function hashLib() {
  'use strict';
  const CHUNK = 4 * 1024 * 1024, XCHECK_MAX = 32 * 1024 * 1024;

  // The constants are derived from their definition (fractional parts of square and cube roots of the first primes), not typed in.
  const iroot = (n, k) => {
    const K = BigInt(k);
    let x = 1n << BigInt(Math.ceil(n.toString(2).length / k) + 1);
    for (;;) { const y = ((K - 1n) * x + n / x ** (K - 1n)) / K; if (y >= x) return x; x = y; }
  };
  const primes = [];
  for (let n = 2; primes.length < 80; n++) if (primes.every(p => n % p)) primes.push(n);
  const M32 = 0xffffffffn, M64 = (1n << 64n) - 1n;
  const K256 = Int32Array.from(primes.slice(0, 64), p => Number(iroot(BigInt(p) << 96n, 3) & M32) | 0);
  const H256 = Int32Array.from(primes.slice(0, 8), p => Number(iroot(BigInt(p) << 64n, 2) & M32) | 0);
  const K512 = primes.map(p => iroot(BigInt(p) << 192n, 3) & M64);
  const H512 = primes.slice(0, 8).map(p => iroot(BigInt(p) << 128n, 2) & M64);
  const K5h = Int32Array.from(K512, x => Number(x >> 32n) | 0), K5l = Int32Array.from(K512, x => Number(x & M32) | 0);

  class Base {
    constructor(B) { this.B = B; this.buf = new Uint8Array(B); this.n = 0; this.len = 0; }
    update(d) {
      const { B, buf } = this;
      this.len += d.length;
      let i = 0;
      if (this.n) {
        const take = Math.min(B - this.n, d.length);
        buf.set(d.subarray(0, take), this.n); this.n += take; i = take;
        if (this.n === B) { this.block(buf, 0); this.n = 0; }
      }
      for (; i + B <= d.length; i += B) this.block(d, i);
      if (i < d.length) { buf.set(d.subarray(i), 0); this.n = d.length - i; }
    }
    finish() {
      const { B, buf } = this, lb = B === 64 ? 8 : 16;
      buf[this.n++] = 0x80;
      if (this.n > B - lb) { buf.fill(0, this.n); this.block(buf, 0); this.n = 0; }
      buf.fill(0, this.n);
      const dv = new DataView(buf.buffer);
      dv.setUint32(B - 8, Math.floor(this.len / 536870912) >>> 0);        // bit length = len * 8, as two 32-bit halves
      dv.setUint32(B - 4, ((this.len % 536870912) * 8) >>> 0);
      this.block(buf, 0);
    }
  }

  class Sha256 extends Base {
    constructor() { super(64); this.s = Int32Array.from(H256); this.w = new Int32Array(64); }
    block(d, o) {
      const w = this.w, s = this.s;
      for (let i = 0; i < 16; i++, o += 4) w[i] = (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3];
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15], c = w[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((c >>> 17) | (c << 15)) ^ ((c >>> 19) | (c << 13)) ^ (c >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let A = s[0], B = s[1], C = s[2], D = s[3], E = s[4], F = s[5], G = s[6], H = s[7];
      for (let i = 0; i < 64; i++) {
        const S1 = ((E >>> 6) | (E << 26)) ^ ((E >>> 11) | (E << 21)) ^ ((E >>> 25) | (E << 7));
        const t1 = (H + S1 + ((E & F) ^ (~E & G)) + K256[i] + w[i]) | 0;
        const S0 = ((A >>> 2) | (A << 30)) ^ ((A >>> 13) | (A << 19)) ^ ((A >>> 22) | (A << 10));
        const t2 = (S0 + ((A & B) ^ (A & C) ^ (B & C))) | 0;
        H = G; G = F; F = E; E = (D + t1) | 0; D = C; C = B; B = A; A = (t1 + t2) | 0;
      }
      s[0] = (s[0] + A) | 0; s[1] = (s[1] + B) | 0; s[2] = (s[2] + C) | 0; s[3] = (s[3] + D) | 0;
      s[4] = (s[4] + E) | 0; s[5] = (s[5] + F) | 0; s[6] = (s[6] + G) | 0; s[7] = (s[7] + H) | 0;
    }
    hex() { this.finish(); return Array.from(this.s, x => (x >>> 0).toString(16).padStart(8, '0')).join(''); }
  }

  // 64-bit words are held as (high, low) pairs of 32-bit ints.
  class Sha512 extends Base {
    constructor() {
      super(128);
      this.s = new Int32Array(16);
      H512.forEach((x, i) => { this.s[2 * i] = Number(x >> 32n) | 0; this.s[2 * i + 1] = Number(x & M32) | 0; });
      this.wh = new Int32Array(80); this.wl = new Int32Array(80);
    }
    block(d, o) {
      const Wh = this.wh, Wl = this.wl, s = this.s;
      for (let i = 0; i < 16; i++, o += 8) {
        Wh[i] = (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3];
        Wl[i] = (d[o + 4] << 24) | (d[o + 5] << 16) | (d[o + 6] << 8) | d[o + 7];
      }
      for (let i = 16; i < 80; i++) {
        const xh = Wh[i - 15], xl = Wl[i - 15], yh = Wh[i - 2], yl = Wl[i - 2];
        const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
        const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
        const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
        const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
        const l = (Wl[i - 16] >>> 0) + (s0l >>> 0) + (Wl[i - 7] >>> 0) + (s1l >>> 0);
        Wl[i] = l | 0;
        Wh[i] = (Wh[i - 16] + s0h + Wh[i - 7] + s1h + Math.floor(l / 4294967296)) | 0;
      }
      let Ah = s[0], Al = s[1], Bh = s[2], Bl = s[3], Ch = s[4], Cl = s[5], Dh = s[6], Dl = s[7];
      let Eh = s[8], El = s[9], Fh = s[10], Fl = s[11], Gh = s[12], Gl = s[13], Hh = s[14], Hl = s[15];
      for (let t = 0; t < 80; t++) {
        const S1h = ((Eh >>> 14) | (El << 18)) ^ ((Eh >>> 18) | (El << 14)) ^ ((El >>> 9) | (Eh << 23));
        const S1l = ((El >>> 14) | (Eh << 18)) ^ ((El >>> 18) | (Eh << 14)) ^ ((Eh >>> 9) | (El << 23));
        const chh = (Eh & Fh) ^ (~Eh & Gh), chl = (El & Fl) ^ (~El & Gl);
        let l = (Hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K5l[t] >>> 0) + (Wl[t] >>> 0);
        const t1l = l | 0, t1h = (Hh + S1h + chh + K5h[t] + Wh[t] + Math.floor(l / 4294967296)) | 0;
        const S0h = ((Ah >>> 28) | (Al << 4)) ^ ((Al >>> 2) | (Ah << 30)) ^ ((Al >>> 7) | (Ah << 25));
        const S0l = ((Al >>> 28) | (Ah << 4)) ^ ((Ah >>> 2) | (Al << 30)) ^ ((Ah >>> 7) | (Al << 25));
        const mjh = (Ah & Bh) ^ (Ah & Ch) ^ (Bh & Ch), mjl = (Al & Bl) ^ (Al & Cl) ^ (Bl & Cl);
        l = (S0l >>> 0) + (mjl >>> 0);
        const t2l = l | 0, t2h = (S0h + mjh + Math.floor(l / 4294967296)) | 0;
        Hh = Gh; Hl = Gl; Gh = Fh; Gl = Fl; Fh = Eh; Fl = El;
        l = (Dl >>> 0) + (t1l >>> 0); El = l | 0; Eh = (Dh + t1h + Math.floor(l / 4294967296)) | 0;
        Dh = Ch; Dl = Cl; Ch = Bh; Cl = Bl; Bh = Ah; Bl = Al;
        l = (t1l >>> 0) + (t2l >>> 0); Al = l | 0; Ah = (t1h + t2h + Math.floor(l / 4294967296)) | 0;
      }
      const v = [Ah, Al, Bh, Bl, Ch, Cl, Dh, Dl, Eh, El, Fh, Fl, Gh, Gl, Hh, Hl];
      for (let i = 0; i < 16; i += 2) {
        const l = (s[i + 1] >>> 0) + (v[i + 1] >>> 0);
        s[i + 1] = l | 0; s[i] = (s[i] + v[i] + Math.floor(l / 4294967296)) | 0;
      }
    }
    hex() { this.finish(); return Array.from(this.s, x => (x >>> 0).toString(16).padStart(8, '0')).join(''); }
  }

  const make = algo => algo === 'sha512' ? new Sha512() : new Sha256();
  const hashBytes = (algo, bytes) => { const h = make(algo); h.update(bytes); return h.hex(); };

  // Hash a File or Blob. Files up to XCHECK_MAX are read whole and also hashed with Web Crypto (when the browser has it);
  // anything bigger is read in CHUNK slices. o.progress(bytesDone), o.isCancelled() and o.yield() are optional.
  async function hashBlob(file, algo, o = {}) {
    const h = make(algo), size = file.size;
    const changed = () => new Error('The file changed while it was being read, or could not be read in full.');
    let done = 0, xcheck = false;
    if (size <= XCHECK_MAX) {
      const buf = await file.arrayBuffer();
      if (buf.byteLength !== size) throw changed();
      for (let off = 0; off < size; off += CHUNK) {
        if (o.isCancelled && o.isCancelled()) throw Object.assign(new Error('Cancelled'), { cancelled: true });
        h.update(new Uint8Array(buf, off, Math.min(CHUNK, size - off)));
        done = Math.min(size, off + CHUNK);
        if (o.progress) o.progress(done);
        if (o.yield) await o.yield();
      }
      const hex = h.hex();
      const subtle = typeof crypto !== 'undefined' && crypto.subtle;
      if (subtle) {
        let ref = null;
        try { ref = Array.from(new Uint8Array(await subtle.digest(algo === 'sha512' ? 'SHA-512' : 'SHA-256', buf)), b => b.toString(16).padStart(2, '0')).join(''); } catch {}
        if (ref !== null) {
          if (ref !== hex) throw new Error('Internal check failed: Seal and the browser disagree on this hash. Do not rely on it.');
          xcheck = true;
        }
      }
      if (o.progress) o.progress(size);
      return { hex, xcheck };
    }
    for (let off = 0; off < size; off += CHUNK) {
      if (o.isCancelled && o.isCancelled()) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      const want = Math.min(CHUNK, size - off);
      const buf = await file.slice(off, off + want).arrayBuffer();
      if (buf.byteLength !== want) throw changed();
      h.update(new Uint8Array(buf));
      done += want;
      if (o.progress) o.progress(done);
      if (o.yield) await o.yield();
    }
    return { hex: h.hex(), xcheck };
  }
  return { Sha256, Sha512, hashBytes, hashBlob };
}

const LIB = hashLib();
const WORKER_SRC = `const lib = (${hashLib.toString()})();
onmessage = async e => {
  const { file, algo } = e.data;
  try {
    const r = await lib.hashBlob(file, algo, { progress: d => postMessage({ t: 'p', d }) });
    postMessage({ t: 'done', hex: r.hex, xcheck: r.xcheck });
  } catch (err) { postMessage({ t: 'err', name: err && err.name, msg: String((err && err.message) || err) }); }
};`;

const cancelledError = () => Object.assign(new Error('Cancelled'), { cancelled: true });

// One engine = one worker, one job at a time. cancel() ends the worker (a new one starts on the next job).
// If a worker cannot start, the same code runs on the main thread and yields between slices so the page stays responsive.
function makeEngine() {
  let worker = null, noWorker = false, pending = null, inlineToken = null;
  const spawn = () => new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' })));
  const inline = (file, algo, onProgress) => {
    const token = inlineToken = {};
    return LIB.hashBlob(file, algo, { progress: onProgress, isCancelled: () => inlineToken !== token, yield: () => new Promise(r => setTimeout(r)) });
  };
  return {
    hash(file, algo, onProgress) {
      return new Promise((resolve, reject) => {
        if (!noWorker && !worker) { try { worker = spawn(); } catch { noWorker = true; } }
        if (noWorker) { inline(file, algo, onProgress).then(resolve, reject); return; }
        const w = worker;
        let heard = false;
        pending = { reject };
        w.onmessage = e => {
          heard = true;
          const m = e.data;
          if (m.t === 'p') { onProgress(m.d); return; }
          pending = null;
          if (m.t === 'done') resolve(m);
          else reject(Object.assign(new Error(m.msg), { name: m.name || 'Error' }));
        };
        w.onerror = ev => {
          ev.preventDefault && ev.preventDefault();
          pending = null; w.terminate(); if (worker === w) worker = null;
          if (heard) reject(new Error('The hashing worker stopped unexpectedly. Try again.'));
          else { noWorker = true; inline(file, algo, onProgress).then(resolve, reject); }
        };
        w.postMessage({ file, algo });
      });
    },
    cancel() {
      inlineToken = null;
      if (worker) { worker.terminate(); worker = null; }
      if (pending) { pending.reject(cancelledError()); pending = null; }
    },
    forceInline() { noWorker = true; },
  };
}

// ---------- Basics ----------
const $ = id => document.getElementById(id);

$('themeBtn').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch {}
};

const MAX_FILES = 100;
const ALGO = { sha256: 'SHA-256', sha512: 'SHA-512' };
const HEXLEN = { sha256: 64, sha512: 128 };
const algoOf = hex => hex.length === 64 ? 'sha256' : 'sha512';
const manifestName = a => `seal-manifest-${a}.txt`;

const pl = (n, w) => `${n.toLocaleString('en-US')} ${n === 1 ? w : /[^aeiou]y$/.test(w) ? w.slice(0, -1) + 'ies' : w + 's'}`;
const exact = n => `${n.toLocaleString('en-US')} ${n === 1 ? 'byte' : 'bytes'}`;
const fmtBytes = n => n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
const sizeText = n => n < 1024 ? exact(n) : `${exact(n)} (${fmtBytes(n)})`;
const p2 = n => String(n).padStart(2, '0');
const utc = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
function local(ms) {
  const d = new Date(ms), off = -d.getTimezoneOffset(), a = Math.abs(off);
  let tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch {}
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} (UTC${off < 0 ? '-' : '+'}${p2(Math.floor(a / 60))}:${p2(a % 60)}${tz ? ', ' + tz : ''})`;
}
const nfc = s => s.normalize('NFC');

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const ICONS = {
  ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  minus: '<path d="M7 12h10"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  alert: '<path d="M12 8v5M12 17h.01"/><circle cx="12" cy="12" r="9"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  xs: '<path d="M18 6 6 18M6 6l12 12"/>',
};
function icon(name, size = 14, cls = '', sw = 2.5) {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="shrink-0 ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  return t.content.firstChild;
}
function show(el, on) { el.classList.toggle('hidden', !on); }
function note(el, msg) { el.textContent = msg; show(el, !!msg); }

// ---------- Controls (same components as Penned and Folio) ----------
function makeSwitch(btn, onChange) {
  const set = on => {
    const st = on ? 'checked' : 'unchecked';
    btn.setAttribute('aria-checked', on); btn.dataset.state = st; btn.firstElementChild.dataset.state = st;
  };
  btn.onclick = () => { set(btn.getAttribute('aria-checked') !== 'true'); onChange(); };
  set(btn.getAttribute('aria-checked') === 'true');
}

function makeChoice(group, onChange) {
  const btns = [...group.querySelectorAll('[role=radio]')];
  const set = (v, notify = true) => {
    btns.forEach((b, i) => {
      const on = b.dataset.value === v;
      b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1;
      if (on) group.style.setProperty('--i', i);
    });
    group.dataset.value = v;
    if (notify) onChange(v);
  };
  group.addEventListener('click', e => { const b = e.target.closest('[role=radio]'); if (b) set(b.dataset.value); });
  group.addEventListener('keydown', e => {
    const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const i = btns.findIndex(b => b.dataset.value === group.dataset.value);
    const j = Math.min(btns.length - 1, Math.max(0, i + d));
    set(btns[j].dataset.value); btns[j].focus();
  });
  set(btns.find(b => b.getAttribute('aria-checked') === 'true').dataset.value, false);
  return set;
}

// ---------- Shared helpers ----------
function friendly(err) {
  if (err && /^(NotFoundError|NotReadableError|SecurityError)$/.test(err.name)) return 'Could not read this file. It may have been moved or changed, or it may be a folder.';
  return (err && err.message) || 'Could not read this file.';
}

// Copy with the async clipboard, falling back to a hidden textarea. Returns true when it worked.
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = h('textarea'); ta.value = text; ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  setTimeout(() => window.askSupport?.(), 700);   // after the file is on its way, so the ask never delays the download
}

// A hash in groups of eight, four to a line. Text nodes only.
function hashEl(hex) {
  const p = h('p', 'hash');
  p.setAttribute('translate', 'no');
  for (let i = 0; i < hex.length; i += 8) p.append(h('span', '', hex.slice(i, i + 8)));
  return p;
}

// One file's hashing queue. next() says what to hash now ({ item, algo }) or null; it must skip items in error.
function makeQueue(next, render) {
  const eng = makeEngine();
  const q = {
    eng, paused: false, busy: false, cur: null,
    async pump() {
      if (q.busy) return;
      q.busy = true;
      try {
        while (!q.paused) {
          const job = next();
          if (!job) break;
          const { item, algo } = job;
          q.cur = job; item.state = 'hashing'; item.done = 0; render();
          try {
            const r = await eng.hash(item.file, algo, d => { item.done = d; paintProgress(item); });
            item.h[algo] = { hex: r.hex, at: Date.now(), xcheck: !!r.xcheck };
            item.state = 'queued';
          } catch (e) {
            if (e && e.cancelled) { if (item.state === 'hashing') item.state = 'queued'; }
            else { item.state = 'error'; item.err = friendly(e); }
          }
          q.cur = null;
          render();
        }
      } finally { q.busy = false; q.cur = null; render(); }
    },
    cancel() { q.paused = true; eng.cancel(); },
    resume() { q.paused = false; q.pump(); },
    abortCurrent() { eng.cancel(); },
  };
  return q;
}
function paintProgress(it) {
  if (!it.bar) return;
  const f = it.file.size ? Math.min(1, it.done / it.file.size) : 1;
  it.bar.style.width = Math.round(f * 100) + '%';
  if (it.pct) it.pct.textContent = Math.round(f * 100) + '%';
}
function newItem(file, uid) { return { id: uid, file, state: 'queued', done: 0, h: {}, err: '' }; }
const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

// Files from a drop. Folders cannot be read, so they are counted and skipped.
function dropFiles(e) {
  const dt = e.dataTransfer, files = [];
  let folders = 0;
  if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) {
    for (const it of dt.items) {
      if (it.kind !== 'file') continue;
      const ent = it.webkitGetAsEntry();
      if (ent && ent.isDirectory) { folders++; continue; }
      const f = it.getAsFile(); if (f) files.push(f);
    }
  } else files.push(...dt.files);
  return { files, folders };
}

function hashProgressEl(it) {
  const wrap = h('div', 'space-y-1');
  const top = h('div', 'flex items-center justify-between gap-2 text-xs text-muted-foreground');
  top.append(h('span', '', it.state === 'hashing' ? 'Hashing' : 'Waiting to be hashed'));
  it.pct = h('span', 'tabular-nums', it.state === 'hashing' ? '0%' : '');
  top.append(it.pct);
  wrap.append(top);
  if (it.state === 'hashing') {
    const bar = h('div', 'bar h-1.5 overflow-hidden rounded-full bg-muted');
    bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', 'Hashing ' + it.file.name);
    it.bar = h('i'); it.bar.style.width = '0'; bar.append(it.bar); wrap.append(bar);
    paintProgress(it);
  }
  return wrap;
}

// ---------- Manifest reading and writing ----------
// sha256sum format: "<hash>  <name>", or "<hash> *<name>" for binary mode. A line starting with a backslash has \\ and \n escapes in the name.
const needsEscape = n => /[\\\n\r]/.test(n);
const escName = n => n.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
const manifestLine = (hex, name) => (needsEscape(name) ? '\\' : '') + hex + '  ' + (needsEscape(name) ? escName(name) : name);

function parseManifest(text) {
  const entries = [], skipped = [];
  text = text.replace(/^﻿/, '');
  text.split(/\r\n|\n|\r/).forEach((raw, i) => {
    const line = raw;
    if (!raw.trim() || /^\s*#/.test(raw)) return;
    let m = /^(\\)?([0-9a-fA-F]{64}|[0-9a-fA-F]{128})(?![0-9a-fA-F])/.exec(line);
    if (m) {
      let rest = line.slice(m[0].length), name;
      if (rest.startsWith('  ') || rest.startsWith(' *')) name = rest.slice(2);
      else if (/^[ \t]+/.test(rest)) name = rest.replace(/^[ \t]+\*?/, '');
      else name = '';
      if (m[1]) name = name.replace(/\\(\\|n|r)/g, (_, c) => c === 'n' ? '\n' : c === 'r' ? '\r' : '\\');
      if (name) { entries.push({ hex: m[2].toLowerCase(), algo: algoOf(m[2]), name, line: i + 1 }); return; }
    } else if ((m = /^\s*SHA-?(256|512)\s*\((.+)\)\s*=\s*([0-9a-fA-F]+)\s*$/i.exec(raw))) {          // BSD style: SHA256 (name) = hash
      const algo = 'sha' + m[1];
      if (m[3].length === HEXLEN[algo]) { entries.push({ hex: m[3].toLowerCase(), algo, name: m[2], line: i + 1 }); return; }
    }
    skipped.push(i + 1);
  });
  return { entries, skipped };
}

// A single pasted hash: case, spaces and line breaks are ignored, and an "SHA-256:" label is allowed.
function parseSingle(text) {
  let t = text.trim().replace(/^sha-?(256|512)\s*[:=]?\s*/i, '');
  const had = /\s/.test(t);
  t = t.replace(/\s+/g, '');
  const bad = /[^0-9a-fA-F]/.exec(t);
  if (bad) return { error: `That is not a hash: "${bad[0]}" is not a hex digit (0 to 9, a to f).${t.length > 130 ? '' : ' If you pasted a manifest, each line needs the hash, two spaces, then the file name.'}` };
  if (t.length !== 64 && t.length !== 128) return { error: t.length < 64 ? `So far ${t.length} of 64 hex characters. A SHA-256 hash has 64; a SHA-512 hash has 128.` : `Found ${t.length} hex characters. A SHA-256 hash has 64 and a SHA-512 hash has 128.` };
  return { hex: t.toLowerCase(), algo: algoOf(t), had };
}

// ============================================================
// Seal mode
// ============================================================
const S = { items: [], uid: 0, algo: 'sha256', size: 'a4', q: null, busyOut: false };
S.q = makeQueue(() => {
  for (const it of S.items) if (it.state !== 'error' && !it.h[S.algo]) return { item: it, algo: S.algo };
  return null;
}, () => renderSeal());

makeSwitch($('modOn'), () => {});
makeChoice($('algo'), v => { S.algo = v; hideSealResult(); S.q.paused = false; renderSeal(); S.q.pump(); });
makeChoice($('pageSize'), () => hideSealResult());
for (const id of ['fCase', 'fBy', 'fSource']) $(id).addEventListener('input', hideSealResult);

function addSeal(files, folders = 0) {
  const notes = [];
  if (folders) notes.push(`${pl(folders, 'folder')} skipped. Seal reads files, not folders: drop the files inside instead.`);
  let dup = 0, over = 0;
  files.forEach((f, i) => {
    if (S.items.length >= MAX_FILES) { over++; return; }
    if (S.items.some(x => sameFile(x.file, f))) { dup++; return; }
    S.items.push(newItem(f, ++S.uid));
  });
  if (over) notes.push(`Stopped at ${MAX_FILES} files. ${pl(over, 'file')} not added.`);
  if (dup) notes.push(`${pl(dup, 'file')} already in the list, so not added again.`);
  note($('errSeal'), notes.join(' '));
  hideSealResult();
  S.q.paused = false;
  renderSeal();
  S.q.pump();
}

const sealPending = () => S.items.filter(i => i.state !== 'error' && !i.h[S.algo]);
const sealReady = () => S.items.length > 0 && S.items.every(i => i.h[S.algo]);

function renderSeal() {
  const items = S.items, n = items.length, algo = S.algo;
  show($('sealWrap'), n > 0);
  const pend = sealPending(), errs = items.filter(i => i.state === 'error').length;
  const hashed = items.filter(i => i.h[algo]).length;
  const total = items.reduce((a, i) => a + i.file.size, 0);
  let head;
  if (!n) head = '';
  else if (pend.length) head = S.q.paused ? `Paused: ${hashed} of ${n} hashed` : `Hashing ${Math.min(hashed + 1, n)} of ${n}`;
  else head = `${pl(n, 'file')}, ${fmtBytes(total)}, ${ALGO[algo]}`;
  $('sealHead').textContent = head;
  const cb = $('sealCancel');
  show(cb, pend.length > 0);
  cb.textContent = S.q.paused ? 'Resume hashing' : 'Cancel';

  const names = new Map();
  for (const it of items) { const k = nfc(it.file.name); names.set(k, (names.get(k) || 0) + 1); }
  const ul = $('sealList');
  ul.textContent = '';
  for (const it of items) { it.bar = it.pct = null; ul.append(sealRow(it, names.get(nfc(it.file.name)) > 1)); }

  const ready = sealReady();
  for (const id of ['dlCert', 'dlManifest', 'dlCsv']) { $(id).disabled = !ready || S.busyOut; $(id).title = ready ? '' : n ? 'Wait for hashing to finish' : 'Add files first'; }
  let sum = '';
  if (ready) sum = `${pl(n, 'file')} ready. The certificate, manifest and table are made on this device when you click.`;
  else if (n && errs) sum = '';
  else if (!n) sum = 'Add files to get a fingerprint for each one.';
  $('sealSummary').textContent = sum;
  note($('sealBlock'), errs ? `${pl(errs, 'file')} could not be read. Remove ${errs === 1 ? 'it' : 'them'} or try again; a certificate that left a file out would be misleading, so nothing can be made until ${errs === 1 ? 'it is' : 'they are'} sorted.` : '');
}

function sealRow(it, dup) {
  const f = it.file, rec = it.h[S.algo];
  const li = h('li', 'space-y-2 rounded-lg border p-3');
  const top = h('div', 'flex items-start gap-2');
  const info = h('div', 'min-w-0 flex-1');
  const nm = h('p', 'truncate text-sm font-medium', f.name); nm.title = f.name;
  const meta = h('div', 'text-xs leading-relaxed text-muted-foreground');
  meta.append(h('p', '', sizeText(f.size) + (f.size === 0 ? ' (empty file)' : '')));
  const mod = h('p', '', f.lastModified ? `Last modified ${utc(f.lastModified).slice(0, 16)} UTC (as reported by your computer)` : 'Last modified time not reported by your computer');
  mod.title = 'Your computer reports this time and anyone can change it, so it is not proof of anything.';
  meta.append(mod);
  info.append(nm, meta);
  const rm = h('button', 'btn-icon'); rm.type = 'button'; rm.append(icon('xs', 16, '', 2)); rm.setAttribute('aria-label', 'Remove ' + f.name); rm.title = 'Remove';
  rm.onclick = () => {
    const i = S.items.indexOf(it);
    if (S.q.cur && S.q.cur.item === it) S.q.abortCurrent();
    S.items.splice(i, 1); hideSealResult(); renderSeal(); S.q.pump();
  };
  top.append(info, rm);
  li.append(top);

  if (rec) {
    const head = h('div', 'flex items-center justify-between gap-2');
    head.append(h('span', 'text-xs font-medium text-muted-foreground', ALGO[S.algo]));
    const btn = h('button', 'btn btn-outline h-8 shrink-0 px-2.5 text-xs'); btn.type = 'button';
    btn.append(icon('copy', 14, '', 2), h('span', '', 'Copy hash'));
    btn.setAttribute('aria-label', `Copy the ${ALGO[S.algo]} hash of ${f.name}`);
    btn.onclick = async () => {
      const ok = await copyText(rec.hex), lbl = btn.lastChild;
      lbl.textContent = ok ? 'Copied' : 'Copy failed';
      if (!ok) note($('errSeal'), 'Copying was blocked by the browser. Select the hash by hand and copy it.');
      setTimeout(() => { lbl.textContent = 'Copy hash'; }, 1800);
    };
    head.append(btn);
    li.append(head, hashEl(rec.hex));
  } else if (it.state === 'error') {
    const e = h('div', 'flex flex-wrap items-center gap-2 text-sm');
    const msg = h('p', 'flex min-w-0 flex-1 items-start gap-2'); msg.append(icon('alert', 14, 'mt-0.5', 2), h('span', '', it.err));
    const retry = h('button', 'btn btn-outline h-8 px-2.5 text-xs', 'Try again'); retry.type = 'button';
    retry.onclick = () => { it.state = 'queued'; it.err = ''; S.q.paused = false; renderSeal(); S.q.pump(); };
    e.append(msg, retry); li.append(e);
  } else li.append(hashProgressEl(it));
  if (dup) {
    const d = h('p', 'flex items-start gap-2 text-xs leading-relaxed text-muted-foreground');
    d.append(icon('alert', 14, 'mt-px', 2), h('span', '', 'Another file in this list has the same name, so a manifest cannot tell the two apart by name.'));
    li.append(d);
  }
  return li;
}

$('dropSeal').onclick = () => $('fileSeal').click();
$('fileSeal').onchange = e => { const f = [...e.target.files]; e.target.value = ''; addSeal(f); };
$('sealCancel').onclick = () => { if (S.q.paused) S.q.resume(); else S.q.cancel(); };
$('sealClear').onclick = () => { S.q.abortCurrent(); S.items = []; note($('errSeal'), ''); hideSealResult(); renderSeal(); };

// ----- Outputs -----
const certMeta = () => ({ ref: $('fCase').value.trim(), by: $('fBy').value.trim(), source: $('fSource').value.trim() });
const sealRecs = () => S.items.map(it => ({ name: it.file.name, size: it.file.size, modified: it.file.lastModified, algo: S.algo, hex: it.h[S.algo].hex, at: it.h[S.algo].at, xcheck: it.h[S.algo].xcheck }));
const manifestText = recs => recs.map(r => manifestLine(r.hex, r.name) + '\n').join('');

function csvCell(v) {
  v = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;                  // stop spreadsheets from running a file name as a formula
  return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function csvText(recs) {
  const head = ['Name', 'Size (bytes)', 'Modified (as reported, UTC)', 'Algorithm', 'Hash'];
  const rows = recs.map(r => [r.name, r.size, r.modified ? new Date(r.modified).toISOString() : '', ALGO[r.algo], r.hex]);
  return '﻿' + [head, ...rows].map(l => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function hideSealResult() { show($('sealResult'), false); }
function showSealResult({ title, ok = true, meta, checks }) {
  const t = $('sealResTitle');
  t.textContent = '';
  t.append(icon(ok ? 'ok' : 'x', 18, ok ? 'seal' : ''), title);
  $('sealResMeta').textContent = meta;
  const ul = $('sealResChecks');
  ul.textContent = '';
  for (const c of checks) {
    const li = h('li', 'flex gap-2');
    li.append(icon(c.ok === false ? 'x' : c.ok === null ? 'minus' : 'ok', 14, 'mt-0.5 ' + (c.ok === true ? 'seal' : ''), 2.5));
    const s = h('span', 'min-w-0 break-words');
    for (const part of [].concat(c.text)) s.append(part);
    li.append(s); ul.append(li);
  }
  show($('sealResult'), true);
  $('sealResult').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

async function withBusy(fn) {
  if (S.busyOut || !sealReady()) return;
  S.busyOut = true; renderSeal();
  try { await fn(sealRecs()); }
  catch (e) { console.error(e); showSealResult({ title: 'Could not make the file', ok: false, meta: '', checks: [{ ok: false, text: String(e.message || e) }] }); }
  finally { S.busyOut = false; renderSeal(); }
}

$('dlManifest').onclick = () => withBusy(async recs => {
  const text = manifestText(recs), name = manifestName(S.algo);
  const back = parseManifest(text);
  const same = back.entries.length === recs.length && back.entries.every((e, i) => e.name === recs[i].name && e.hex === recs[i].hex);
  saveBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), name);
  const cmd = `${S.algo === 'sha512' ? 'shasum -a 512' : 'shasum -a 256'} -c ${name}`;
  showSealResult({
    title: 'Manifest downloaded', ok: same, meta: `${name} · ${pl(recs.length, 'line')}`,
    checks: [
      { ok: same, text: same ? `Read back: ${pl(recs.length, 'line')} with the same names and hashes as the list.` : 'The manifest did not read back the same as the list. Do not use it.' },
      { ok: null, text: ['To check the files later, put them in one folder with the manifest and run ', h('code', '', cmd), '. On Linux, use ', h('code', '', `${S.algo}sum -c ${name}`), '.'] },
    ],
  });
});

$('dlCsv').onclick = () => withBusy(async recs => {
  saveBlob(new Blob([csvText(recs)], { type: 'text/csv;charset=utf-8' }), 'seal-hashes.csv');
  showSealResult({
    title: 'Table downloaded', meta: `seal-hashes.csv · ${pl(recs.length, 'row')}`,
    checks: [{ ok: true, text: 'Name, size, modified time, algorithm and hash for each file.' }, { ok: null, text: 'Names that start with = + - or @ get a leading apostrophe so a spreadsheet does not run them as a formula.' }],
  });
});

$('dlCert').onclick = () => withBusy(async recs => {
  if (!window.PDFLib) throw new Error('The PDF library did not load, so the certificate cannot be made. Check your connection and reload. The manifest and table still work.');
  const created = Date.now();
  const out = await buildCertificate(recs, certMeta(), { size: S.size === 'letter' ? [612, 792] : [595.28, 841.89], showMod: $('modOn').getAttribute('aria-checked') === 'true', created, manifest: manifestText(recs), algo: S.algo });
  saveBlob(new Blob([out.bytes], { type: 'application/pdf' }), 'seal-certificate.pdf');
  const rb = await readBack(out.bytes, recs, out.manifestHex);
  const allOk = rb.ran ? rb.missing.length === 0 && rb.pages === out.pages && rb.manifestOk : null;
  showSealResult({
    title: allOk === false ? 'Certificate downloaded, but check it' : 'Certificate downloaded', ok: allOk !== false,
    meta: `seal-certificate.pdf · ${pl(out.pages, 'page')} · ${fmtBytes(out.bytes.length)}`,
    checks: [
      rb.ran
        ? { ok: rb.missing.length === 0, text: rb.missing.length === 0 ? `All ${recs.length.toLocaleString('en-US')} full ${recs.length === 1 ? 'hash' : 'hashes'} read back from the text of the PDF, unbroken.` : `${pl(rb.missing.length, 'hash')} could not be read back from the PDF: ${rb.missing.slice(0, 3).join(', ')}${rb.missing.length > 3 ? ', and more' : ''}.` }
        : { ok: null, text: 'The read-back check was skipped because the PDF reader did not load. Open the certificate and compare the hashes by eye.' },
      { ok: null, text: ['Created ', h('span', 'mono', utc(created)), ' by the device clock. This is not a trusted timestamp.'] },
      { ok: null, text: `The certificate carries the ${ALGO[S.algo]} hash of the manifest, so one value covers the whole list. Download the manifest too and keep both with the files.` },
    ],
  });
});

// ----- Certificate PDF -----
function safe(font, text) {
  const cs = new Set(font.getCharacterSet());
  return [...String(text).replace(/\s+/g, ' ')].map(ch => cs.has(ch.codePointAt(0)) ? ch : '?').join('');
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
    while (font.widthOfTextAtSize(w, size) > maxW) {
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
const chunks = (s, n) => { const a = []; for (let i = 0; i < s.length; i += n) a.push(s.slice(i, i + n)); return a.length ? a : ['']; };

async function buildCertificate(recs, meta, o) {
  const { PDFDocument, StandardFonts, rgb } = PDFLib;
  const out = await PDFDocument.create({ updateMetadata: false });
  const F = {
    reg: await out.embedFont(StandardFonts.Helvetica), bold: await out.embedFont(StandardFonts.HelveticaBold),
    mono: await out.embedFont(StandardFonts.Courier), serif: await out.embedFont(StandardFonts.TimesRomanItalic),
  };
  const [W, H] = o.size, M = 48, CW = W - 2 * M, FOOT = 44;
  const ink = rgb(0.09, 0.09, 0.1), grey = rgb(0.38, 0.38, 0.42), rule = rgb(0.78, 0.78, 0.8), wax = rgb(0.6, 0.2, 0.08);
  const algoName = ALGO[o.algo], hexLen = HEXLEN[o.algo], mName = manifestName(o.algo);
  const mHex = LIB.hashBytes(o.algo, new TextEncoder().encode(o.manifest));
  const pages = [];
  let page, y;
  const draw = (t, x, yy, size, font, color = ink) => page.drawText(t, { x, y: yy, size, font, color });
  const hr = (yy, color = rule) => page.drawLine({ start: { x: M, y: yy }, end: { x: W - M, y: yy }, thickness: 0.6, color });
  const newPage = first => {
    page = out.addPage(o.size); pages.push(page);
    draw('Seal', M, H - M - 8, 17, F.serif, grey);
    if (first) { draw('Integrity certificate', M, H - M - 40, 22, F.bold); hr(H - M - 52); y = H - M - 52; }
    else { draw('Integrity certificate, continued', M + 42, H - M - 8, 11, F.bold); hr(H - M - 20); y = H - M - 20; }
  };
  newPage(true);

  // Fields
  const LW = 150;
  const field = (label, value, font = F.reg, size = 9.5, color = ink, maxLines = 8) => {
    const lines = wrap(font, size, safe(font, value), CW - LW, maxLines);
    y -= 14;
    draw(label, M, y, 8.5, F.reg, grey);
    lines.forEach((ln, i) => { if (i) y -= 12; draw(ln, M + LW, y, size, font, color); });
  };
  const given = (label, v) => v ? field(label, v) : field(label, 'Not given', F.reg, 9.5, grey);
  given('Case or matter reference', meta.ref);
  given('Prepared by', meta.by);
  given('Source of the files', meta.source);
  y -= 4;
  field('Certificate created (UTC)', utc(o.created));
  field('Certificate created (local)', local(o.created));
  field('Time source', 'The clock of the device used. It is not a trusted timestamp.', F.reg, 9.5, grey);
  field('Files listed', String(recs.length));
  field('Algorithm', algoName);
  field(`Manifest ${mName}`, 'Hash of the manifest file, which lists every file below:', F.reg, 8.5, grey);
  chunks(mHex, 64).forEach(ln => { y -= 11; draw(ln, M + LW, y, 8.5, F.mono, wax); });
  y -= 12; hr(y); y -= 4;

  // Statement
  const stmt = [
    ['What this certificate shows', `Each file listed below had the ${algoName} fingerprint shown when it was read on the device used to make this certificate, at the time given. A file with the same fingerprint has the same content, byte for byte.`],
    ['What it does not show', 'It does not show who made a file, or that a file was unaltered before it was sealed. The time comes from the device clock and is not independently verified. This certificate is not signed, notarised or timestamped by a third party. File names and modified times are as reported by the file system and are not part of the fingerprint.'],
  ];
  for (const [hd, body] of stmt) {
    y -= 14; draw(hd, M, y, 9, F.bold);
    for (const ln of wrap(F.reg, 8.5, safe(F.reg, body), CW, 8)) { y -= 11.5; draw(ln, M, y, 8.5, F.reg, grey); }
  }
  y -= 10; hr(y);
  y -= 18; draw('Files', M, y, 12, F.bold);
  y -= 6;

  // Entries
  const msize = Math.min(7, Math.floor(CW / (0.6 * (hexLen + 2)) * 10) / 10);
  const mchars = Math.floor(CW / (0.6 * msize));
  recs.forEach((r, i) => {
    const nameSafe = safe(F.bold, r.name), altered = nameSafe !== r.name.replace(/\s+/g, ' ');
    const nameLines = wrap(F.bold, 9.5, nameSafe, CW - 22, 2);
    const parts = [`Size ${exact(r.size)}`, algoName, `Hashed ${utc(r.at)}`];
    if (o.showMod) parts.push(r.modified ? `Modified ${utc(r.modified)} (as reported)` : 'Modified time not reported');
    const metaLines = wrap(F.reg, 8, safe(F.reg, parts.join(' | ')), CW - 22, 3);
    const hashLines = chunks(r.hex, 64);
    const mname = safe(F.mono, r.name);                      // when little room is left after the hash, the name starts on its own line
    const machine = mchars - hexLen - 2 < 20 ? [r.hex + '  ', ...chunks(mname, mchars)] : chunks(r.hex + '  ' + mname, mchars);
    const noteLine = altered ? 'Some characters in this name cannot be printed here and show as "?". The manifest has the exact name.' : '';
    const hgt = 10 + nameLines.length * 12 + metaLines.length * 10.5 + 3 + hashLines.length * 11.5 + 4 + machine.length * (msize + 2) + (noteLine ? 9 : 0) + 9;
    if (y - hgt < M + FOOT) newPage(false), y -= 6;
    y -= 10;
    draw(`${i + 1}.`, M, y - 1.5, 9.5, F.bold, grey);
    nameLines.forEach((ln, k) => { if (k) y -= 12; draw(ln, M + 22, y - 1.5, 9.5, F.bold); });
    metaLines.forEach(ln => { y -= 10.5; draw(ln, M + 22, y, 8, F.reg, grey); });
    y -= 3;
    hashLines.forEach(ln => { y -= 11.5; draw(ln, M + 22, y, 9, F.mono, wax); });
    y -= 4;
    machine.forEach(ln => { y -= msize + 2; draw(ln, M, y, msize, F.mono, grey); });
    if (noteLine) { y -= 9; draw(noteLine, M, y, 7, F.reg, grey); }
    y -= 9; hr(y);
  });

  pages.forEach((p, k) => {
    page = p;
    hr(M + FOOT - 16);
    draw(`Seal integrity certificate   Page ${k + 1} of ${pages.length}`, M, M + FOOT - 28, 7.5, F.reg, grey);
    const right = `Created ${utc(o.created)} by the device clock`;
    draw(right, W - M - F.reg.widthOfTextAtSize(right, 7.5), M + FOOT - 28, 7.5, F.reg, grey);
  });
  out.setTitle('Seal integrity certificate'); out.setProducer('Seal'); out.setCreator('Seal');
  out.setCreationDate(new Date(o.created)); out.setModificationDate(new Date(o.created));
  const bytes = await out.save({ updateFieldAppearances: false });
  return { bytes, pages: pages.length, manifestHex: mHex };
}

// Open the saved certificate with pdf.js and look for every full hash in its text, whitespace ignored.
async function readBack(bytes, recs, manifestHex) {
  if (!window.pdfjsLib) return { ran: false };
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) text += (await (await doc.getPage(i)).getTextContent()).items.map(t => t.str).join(' ') + ' ';
    const pages = doc.numPages;
    doc.destroy();
    const flat = text.replace(/\s+/g, '');
    return { ran: true, pages, missing: recs.filter(r => !flat.includes(r.hex)).map(r => r.name), manifestOk: flat.includes(manifestHex) };
  } catch (e) { console.error(e); return { ran: false }; }
}

// ============================================================
// Verify mode
// ============================================================
const V = { items: [], uid: 0, text: '', P: { kind: 'none' }, q: null };
const LONG = 200;

function parseExpected(text) {
  if (!text.trim()) return { kind: 'none' };
  const m = parseManifest(text);
  if (m.entries.length) {
    const algos = new Set(m.entries.map(e => e.algo));
    const byName = new Map(), byHash = new Map();
    for (const e of m.entries) {
      for (const k of new Set([nfc(e.name), nfc(e.name.replace(/^(\.\/)+/, '').split(/[\\/]/).pop())])) { if (!byName.has(k)) byName.set(k, []); byName.get(k).push(e); }
      const hk = e.algo + ':' + e.hex; if (!byHash.has(hk)) byHash.set(hk, []); byHash.get(hk).push(e);
    }
    return { kind: 'manifest', entries: m.entries, skipped: m.skipped, algos, byName, byHash };
  }
  const s = parseSingle(text);
  if (s.error) return { kind: 'error', msg: s.error };
  return { kind: 'single', hex: s.hex, algo: s.algo, had: s.had };
}

function neededAlgos(P, it) {
  if (P.kind === 'single') return [P.algo];
  if (P.kind === 'manifest') { const E = P.byName.get(nfc(it.file.name)); return E ? [...new Set(E.map(e => e.algo))] : [...P.algos]; }
  return [];
}
V.q = makeQueue(() => {
  if (V.P.kind !== 'single' && V.P.kind !== 'manifest') return null;
  for (const it of V.items) {
    if (it.state === 'error') continue;
    for (const a of neededAlgos(V.P, it)) if (!it.h[a]) return { item: it, algo: a };
  }
  return null;
}, () => renderVerify());

function addVerify(files, folders = 0) {
  const notes = [];
  if (folders) notes.push(`${pl(folders, 'folder')} skipped. Seal reads files, not folders: drop the files inside instead.`);
  let dup = 0, over = 0;
  for (const f of files) {
    if (V.items.length >= MAX_FILES) { over++; continue; }
    if (V.items.some(x => sameFile(x.file, f))) { dup++; continue; }
    V.items.push(newItem(f, ++V.uid));
  }
  if (over) notes.push(`Stopped at ${MAX_FILES} files. ${pl(over, 'file')} not added.`);
  if (dup) notes.push(`${pl(dup, 'file')} already in the list, so not added again.`);
  note($('errVerify'), notes.join(' '));
  V.q.paused = false;
  renderVerify();
  V.q.pump();
}

function setExpected(text) {
  V.text = text; V.P = parseExpected(text);
  const st = $('expStatus'), P = V.P;
  st.textContent = '';
  let msg = '', bad = false;
  if (P.kind === 'single') msg = `Read as one ${ALGO[P.algo]} hash (${HEXLEN[P.algo]} characters).${P.had ? ' Spaces and line breaks were ignored.' : ''}`;
  else if (P.kind === 'manifest') {
    const al = [...P.algos].map(a => ALGO[a]).join(' and ');
    msg = `Read as a manifest of ${pl(P.entries.length, 'entry')} (${al}).${P.skipped.length ? ` ${pl(P.skipped.length, 'line')} not understood and skipped (line ${P.skipped.slice(0, 5).join(', ')}${P.skipped.length > 5 ? ', ...' : ''}).` : ''}`;
  } else if (P.kind === 'error') { msg = P.msg; bad = true; }
  if (msg) { st.append(icon(bad ? 'alert' : 'ok', 14, 'mt-px', 2), h('span', '', msg)); }
  st.classList.toggle('hidden', !msg); st.classList.toggle('flex', !!msg);
  renderVerify();
  V.q.pump();
}

// One row per file, then one per manifest entry that no dropped file covered.
function verifyRows() {
  const P = V.P, rows = [], covered = new Set();
  const pendStatus = it => it.state === 'hashing' ? 'hashing' : V.q.paused ? 'paused' : 'queued';
  for (const it of V.items) {
    const r = { it, name: it.file.name, size: it.file.size };
    rows.push(r);
    if (it.state === 'error') { r.status = 'error'; r.msg = it.err; continue; }
    if (P.kind === 'none' || P.kind === 'error') { r.status = 'wait'; continue; }
    if (P.kind === 'single') {
      const rec = it.h[P.algo];
      if (!rec) { r.status = pendStatus(it); continue; }
      r.status = rec.hex === P.hex ? 'match' : 'mismatch';
      continue;
    }
    const E = P.byName.get(nfc(it.file.name));
    if (E) {
      E.forEach(e => covered.add(e));
      if (E.some(e => !it.h[e.algo])) { r.status = pendStatus(it); continue; }
      const hit = E.find(e => it.h[e.algo].hex === e.hex);
      r.status = hit ? 'match' : 'mismatch'; r.byName = true;
      if (!hit && E.length > 1) r.note = `The manifest lists this name ${E.length} times, and none of the entries match.`;
    } else {
      if ([...P.algos].some(a => !it.h[a])) { r.status = pendStatus(it); continue; }
      let hit = null;
      for (const a of P.algos) { const k = P.byHash.get(a + ':' + it.h[a].hex); if (k) { hit = k; break; } }
      if (hit) { hit.forEach(e => covered.add(e)); r.status = 'match'; r.renamed = hit[0].name; }
      else r.status = 'unlisted';
    }
  }
  if (P.kind === 'manifest') for (const e of P.entries) if (!covered.has(e)) rows.push({ status: 'nofile', name: e.name });
  return rows;
}

const LABEL = { match: 'Match', mismatch: 'Does not match', unlisted: 'Not in manifest', nofile: 'No file dropped', error: 'Could not read', wait: 'Waiting for the expected hash', queued: 'Waiting to be hashed', paused: 'Paused', hashing: 'Hashing' };
const isPending = s => s === 'queued' || s === 'hashing' || s === 'paused';
// One plain sentence per result. No hashes are shown in Verify mode.
function sentence(r) {
  const many = V.P.kind === 'manifest';
  switch (r.status) {
    case 'match': return r.renamed ? `Identical to the file the manifest lists as "${r.renamed}", but this file has a different name.` : many ? 'Identical to the file the manifest lists under this name.' : 'Identical to the file this hash was taken from.';
    case 'mismatch': return many ? 'Not the same file: the contents differ from what the manifest lists under this name.' : 'Not the same file: the contents differ from what the hash describes.';
    case 'unlisted': return 'Not in the manifest: no entry has this name, and the contents match none of its entries.';
    case 'nofile': return 'Listed in the manifest, but no dropped file has this name or the same contents.';
    default: return '';
  }
}

function chip(status) {
  const c = h('span', 'chip ' + (status === 'match' ? 'chip-ok' : status === 'mismatch' ? 'chip-bad' : 'chip-neutral'));
  c.append(icon(status === 'match' ? 'ok' : status === 'mismatch' ? 'x' : status === 'error' || status === 'unlisted' ? 'alert' : status === 'nofile' ? 'minus' : 'clock', 14, '', 2.5), LABEL[status]);
  return c;
}

function verifyCard(r) {
  const li = h('li', 'space-y-2 rounded-lg border p-3' + (r.status === 'mismatch' ? ' card-bad' : ''));
  const top = h('div', 'flex flex-wrap items-center gap-x-3 gap-y-1.5');
  top.append(chip(r.status));
  const nm = h('p', 'min-w-0 flex-1 truncate text-sm font-medium', r.name); nm.title = r.name;
  top.append(nm);
  if (r.it) {
    const rm = h('button', 'btn-icon'); rm.type = 'button'; rm.append(icon('xs', 16, '', 2)); rm.setAttribute('aria-label', 'Remove ' + r.name); rm.title = 'Remove';
    rm.onclick = () => { if (V.q.cur && V.q.cur.item === r.it) V.q.abortCurrent(); V.items.splice(V.items.indexOf(r.it), 1); renderVerify(); V.q.pump(); };
    top.append(rm);
  }
  li.append(top);
  if (r.it) li.append(h('p', 'text-xs text-muted-foreground', sizeText(r.size) + (r.size === 0 ? ' (empty file)' : '')));
  if (sentence(r)) li.append(h('p', 'text-sm leading-relaxed' + (r.status === 'mismatch' ? ' font-medium' : ''), sentence(r)));
  if (r.status === 'error') {
    const e = h('div', 'flex flex-wrap items-center gap-2 text-sm');
    e.append(h('p', 'min-w-0 flex-1 text-sm', r.msg));
    const retry = h('button', 'btn btn-outline h-8 px-2.5 text-xs', 'Try again'); retry.type = 'button';
    retry.onclick = () => { r.it.state = 'queued'; r.it.err = ''; V.q.paused = false; renderVerify(); V.q.pump(); };
    e.append(retry); li.append(e);
  } else if (r.status === 'hashing' || r.status === 'queued') {
    r.it.bar = r.it.pct = null; li.append(hashProgressEl(r.it));
  } else if (r.status === 'paused') {
    li.append(h('p', 'text-xs text-muted-foreground', 'Hashing was cancelled. Use Resume hashing above to continue.'));
  } else if (r.status === 'wait') {
    li.append(h('p', 'text-xs leading-relaxed text-muted-foreground', 'Paste the expected hash or load a manifest above. Seal hashes this file as soon as it knows which algorithm to use.'));
  }
  if (r.note) li.append(h('p', 'text-xs leading-relaxed text-muted-foreground', r.note));
  return li;
}

function verifySummary(rows) {
  const c = {};
  for (const r of rows) c[r.status] = (c[r.status] || 0) + 1;
  const pend = (c.queued || 0) + (c.hashing || 0) + (c.paused || 0);
  return { c, pend };
}

function renderVerify() {
  const P = V.P, rows = verifyRows(), { c, pend } = verifySummary(rows), n = V.items.length;
  const fileRows = rows.filter(r => r.it);
  let head = '';
  if (pend) head = V.q.paused ? 'Paused' : `Hashing ${Math.min(fileRows.filter(r => !isPending(r.status)).length + 1, fileRows.length)} of ${fileRows.length}`;
  else if (P.kind === 'single' && n) head = n === 1 ? (c.match ? 'The file matches.' : c.mismatch ? 'The file does not match.' : 'Result') : `${c.match || 0} of ${pl(n, 'file')} ${c.match === 1 ? 'matches' : 'match'} the hash`;
  else if (P.kind === 'manifest') {
    const parts = [];
    if (c.match) parts.push(`${c.match} ${c.match === 1 ? 'matches' : 'match'}`);
    if (c.mismatch) parts.push(`${c.mismatch} ${c.mismatch === 1 ? 'does' : 'do'} not match`);
    if (c.unlisted) parts.push(`${c.unlisted} not in the manifest`);
    if (c.nofile) parts.push(`${c.nofile} manifest ${c.nofile === 1 ? 'entry has' : 'entries have'} no file`);
    if (c.error) parts.push(`${c.error} unreadable`);
    head = n && !c.mismatch && !c.unlisted && !c.nofile && !c.error && c.match === n ? `All ${pl(n, 'file')} match the manifest.` : parts.join(', ');
  } else if (n) head = pl(n, 'file');
  $('vHead').textContent = head;
  show($('vCancel'), pend > 0);
  $('vCancel').textContent = V.q.paused ? 'Resume hashing' : 'Cancel';
  show($('vClear'), n > 0);

  let empty = '';
  if (!rows.length) empty = P.kind === 'single' || P.kind === 'manifest' ? 'The expected hash is read. Now drop the file to check.' : 'Nothing to check yet. Drop the file you received, then paste the hash you were given or load a manifest.';
  note($('vEmpty'), empty);
  const ul = $('vList');
  ul.textContent = '';
  const shown = rows.slice(0, fileRows.length + LONG);
  for (const r of shown) ul.append(verifyCard(r));
  const hidden = rows.length - shown.length;
  note($('vMore'), hidden > 0 ? `${hidden.toLocaleString('en-US')} more manifest ${hidden === 1 ? 'entry has' : 'entries have'} no file. They are counted above and in the report, but not listed here.` : '');

  const done = rows.length > 0 && !pend && (P.kind === 'single' || P.kind === 'manifest');
  $('vReport').classList.toggle('hidden', !done); $('vReport').classList.toggle('flex', done);
}

function reportText() {
  const rows = verifyRows(), P = V.P, now = Date.now(), { c } = verifySummary(rows);
  const L = ['Seal verification report', `Checked: ${utc(now)} (device clock, not a trusted timestamp)`,
    P.kind === 'manifest' ? `Compared with: a manifest of ${pl(P.entries.length, 'entry')}` : `Compared with: one ${ALGO[P.algo]} hash`, ''];
  const summary = [];
  for (const k of ['match', 'mismatch', 'unlisted', 'nofile', 'error']) if (c[k]) summary.push(`${c[k]} ${LABEL[k].toLowerCase()}`);
  L.push(`Summary: ${summary.join(', ') || 'nothing checked'}`, '');
  for (const r of rows) {
    L.push(`[${LABEL[r.status].toUpperCase()}] ${r.name}`);
    if (r.it) L.push(`  Size: ${exact(r.size)}`);
    if (sentence(r)) L.push(`  ${sentence(r)}`);
    if (r.status === 'error') L.push(`  ${r.msg}`);
    if (r.note) L.push(`  Note: ${r.note}`);
    L.push('');
  }
  L.push('Files were compared by their SHA-256 or SHA-512 fingerprints, worked out on this device. This report does not show who made a file or when it was created.');
  return L.join('\n') + '\n';
}

$('dropVerify').onclick = () => $('fileVerify').click();
$('fileVerify').onchange = e => { const f = [...e.target.files]; e.target.value = ''; addVerify(f); };
$('expected').addEventListener('input', () => { clearTimeout(V.t); V.t = setTimeout(() => setExpected($('expected').value), 150); });
$('clearExpected').onclick = () => { $('expected').value = ''; setExpected(''); $('expected').focus(); };
$('vClear').onclick = () => { V.q.abortCurrent(); V.items = []; note($('errVerify'), ''); renderVerify(); };
$('vCancel').onclick = () => { if (V.q.paused) V.q.resume(); else V.q.cancel(); };
$('loadManifest').onclick = () => $('fileManifest').click();
$('fileManifest').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) loadManifest(f); };
$('vCopy').onclick = async () => {
  const ok = await copyText(reportText());
  $('vCopyMsg').textContent = ok ? 'Report copied.' : 'Copying was blocked by the browser. Use Download instead.';
  setTimeout(() => { $('vCopyMsg').textContent = ''; }, 3000);
};
$('vDownload').onclick = () => saveBlob(new Blob([reportText()], { type: 'text/plain;charset=utf-8' }), 'seal-verification-report.txt');

const MANIFEST_MAX = 5 * 1024 * 1024;
async function loadManifest(f) {
  if (f.size > MANIFEST_MAX) { note($('errVerify'), `${f.name} is ${fmtBytes(f.size)}, which is too big to be a manifest (the limit is ${fmtBytes(MANIFEST_MAX)}). To check it as a file instead, drop it on the file area.`); return; }
  try {
    const t = await f.text();
    $('expected').value = t; note($('errVerify'), '');
    setExpected(t);
  } catch (e) { note($('errVerify'), `Could not read ${f.name}: ${friendly(e)}`); }
}

// ============================================================
// Page: mode switch and drag and drop
// ============================================================
let mode = 'seal';
makeChoice($('mode'), v => { mode = v; show($('panelSeal'), v === 'seal'); show($('panelVerify'), v === 'verify'); });

const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
const zone = () => $(mode === 'seal' ? 'dropSeal' : 'dropVerify');
const overExpected = e => mode === 'verify' && e.target.closest && e.target.closest('#expected');
function clearOver() { document.querySelectorAll('.over').forEach(x => x.classList.remove('over')); }
addEventListener('dragover', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); clearOver();
  (overExpected(e) ? $('expected') : zone()).classList.add('over');
});
addEventListener('dragleave', e => { if (!e.relatedTarget) clearOver(); });
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); clearOver();
  const onBox = overExpected(e), { files, folders } = dropFiles(e);
  if (onBox) { if (files[0]) loadManifest(files[0]); return; }
  (mode === 'seal' ? addSeal : addVerify)(files, folders);
});

renderSeal();
renderVerify();
