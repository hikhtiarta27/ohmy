// Support dialog, shared by every tool. After a download finishes, call askSupport() once.
//   askSupport({ lead, word, tail, body }) -> resolves when the dialog closes. All fields optional.
// There is no button: the one italic word in the headline is the link. The link lives here only.
(() => {
  const URL_SUPPORT = 'https://teer.id/hasan_ikhtiarta';
  const DEFAULTS = {
    lead: 'Your file never left this tab.',          // line 1, plain
    word: 'treat',                                   // the link: Trakteer is a "treat" site
    before: 'Send a',                                // line 2 = before + word + after
    after: 'back.',
    body: 'No upload, no account, no ads, and one person paying for it. If this saved you a paid PDF editor, a treat keeps it free.',
  };

  // The wordmark serif, so the link word looks like the rest of the family. Falls back to Georgia italic.
  if (!document.querySelector('link[href*="Instrument+Serif"]')) {
    const f = document.createElement('link');
    f.rel = 'stylesheet';
    f.href = 'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@1&display=swap';
    document.head.appendChild(f);
  }

  const css = document.createElement('style');
  css.textContent = `
    #supportDialog { opacity: 0; transition: opacity .2s ease-out; }
    #supportDialog > div { transform: translateY(10px) scale(.97); transition: transform .25s ease-out; }
    #supportDialog.open { opacity: 1; }
    #supportDialog.open > div { transform: none; }
    #supportDialog.closing { transition-duration: .15s; transition-timing-function: ease-in; }

    /* The link word: serif italic, bigger than the line around it, with a hand-drawn underline that draws itself once. */
    #supportGo { font-family: 'Instrument Serif', Georgia, serif; font-style: italic; font-weight: 400;
                 font-size: 1.22em; line-height: 1; position: relative; display: inline-block; padding: 0 .06em;
                 border-radius: 4px; transition: transform .15s ease-out; }
    #supportGo svg { position: absolute; left: 0; bottom: -.16em; width: 100%; height: .3em; overflow: visible; }
    #supportGo path { stroke-dasharray: 1; stroke-dashoffset: 1; }
    #supportDialog.open #supportGo path { animation: sup-draw .55s .45s ease-out forwards; }
    #supportGo:hover { transform: translateY(-1px) rotate(-2deg); }
    #supportGo:active { transform: scale(.96); }
    #supportGo:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 4px; }
    @keyframes sup-draw { to { stroke-dashoffset: 0; } }

    /* The picture settles once when the dialog opens. */
    #supportDialog .sup-sheet { transform-origin: 50% 100%; transform: translateY(10px); opacity: 0; }
    #supportDialog.open .sup-sheet { animation: sup-rise .5s .15s ease-out forwards; }
    #supportDialog .sup-block { opacity: 0; }
    #supportDialog.open .sup-block { animation: sup-fade .3s .6s ease-out forwards; }
    @keyframes sup-rise { to { transform: none; opacity: 1; } }
    @keyframes sup-fade { to { opacity: 1; } }

    @media (prefers-reduced-motion: reduce) {
      #supportDialog > div { transform: none; transition: none; }
      #supportDialog .sup-sheet, #supportDialog .sup-block { opacity: 1; transform: none; animation: none !important; }
      #supportGo path { stroke-dashoffset: 0; animation: none !important; }
      #supportGo, #supportGo:hover { transform: none; transition: none; }
    }`;
  document.head.appendChild(css);

  // The picture: a browser window with the filled-in form still inside it (stayed in this tab), and a cup with a heart beside it (the treat).
  const art = `
    <svg viewBox="16 20 272 132" class="mx-auto block w-full max-w-[380px]" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M20 140h264" stroke-width="1.2" style="stroke:hsl(var(--muted-foreground));stroke-opacity:.35"/>
      <!-- the browser window, and the page inside it -->
      <g class="sup-sheet">
        <rect x="28" y="34" width="156" height="106" rx="8" style="fill:hsl(var(--background))"/>
        <path d="M28 56h156" style="stroke-opacity:.5"/>
        <rect x="52" y="40" width="104" height="10" rx="5" style="stroke:hsl(var(--muted-foreground));stroke-opacity:.5"/>
        <g transform="translate(38 45)" style="stroke:hsl(var(--muted-foreground))" stroke-width="1.4">
          <rect x="-3.5" y="-.5" width="7" height="5.5" rx="1"/><path d="M-2 -.5v-1.8a2 2 0 0 1 4 0v1.8"/>
        </g>
        <path d="M70 70h46l18 18v40H70z" style="fill:hsl(var(--muted))"/>
        <path d="M116 70v18h18" style="stroke-opacity:.6"/>
        <path d="M80 92h30M80 103h40M80 114h22" style="stroke:hsl(var(--muted-foreground));stroke-opacity:.5"/>
        <path d="M82 124c4-5 6-5 8-1s4 1 7-3 5-2 7 1" stroke-width="1.6"/>
        <g transform="translate(128 124)">
          <circle r="12" style="fill:hsl(var(--foreground));stroke:none"/>
          <path d="m-5 .5 3.8 3.8 7-8" style="stroke:hsl(var(--background))" stroke-width="2.2"/>
        </g>
      </g>
      <!-- the treat -->
      <g class="sup-block">
        <path d="M226 90c-5-6 5-10 0-17M240 90c-5-6 5-10 0-17M254 90c-5-6 5-10 0-17" style="stroke:hsl(var(--muted-foreground))"/>
        <path d="M262 112h7a9 9 0 0 1 0 18h-9" stroke-width="2"/>
        <path d="M216 100h50v16a24 24 0 0 1-24 24h-2a24 24 0 0 1-24-24z" style="fill:hsl(var(--foreground))"/>
        <path d="M241 124c-8-6-6-14 0-10 6-4 8 4 0 10z" style="fill:hsl(var(--background));stroke:none"/>
      </g>
    </svg>`;

  const root = document.createElement('div');
  root.id = 'supportDialog';
  root.className = 'fixed inset-0 z-[60] hidden items-center justify-center bg-black/80 p-4';
  root.innerHTML = `
    <div role="dialog" aria-modal="true" aria-labelledby="supportTitle" aria-describedby="supportBody" tabindex="-1"
         class="relative w-full max-w-lg overflow-hidden rounded-xl border bg-background text-foreground shadow-lg outline-none">
      <button id="supportClose" type="button" aria-label="Close"
              class="absolute right-3 top-3 z-10 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-[background-color,transform] duration-150 ease-out hover:bg-accent hover:text-foreground active:scale-[0.92] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
      </button>
      <div class="border-b bg-muted px-6 pb-3 pt-9 text-foreground">${art}</div>
      <div class="space-y-3 px-6 pb-7 pt-6 sm:px-9 sm:pb-9 sm:pt-8">
        <h2 id="supportTitle" class="text-balance text-[1.7rem] font-semibold leading-[1.2] tracking-tight sm:text-[2rem]">
          <span id="supportLead" class="block"></span>
          <span class="block"><span id="supportBefore"></span> <a id="supportGo" href="${URL_SUPPORT}" target="_blank" rel="noopener"><span id="supportWord"></span><svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><path pathLength="1" d="M1 6c9-5 14 3 24-1s14 3 24-1 14 3 24-1 14 2 25-1" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg></a> <span id="supportAfter"></span></span>
        </h2>
        <p id="supportBody" class="text-sm leading-relaxed text-muted-foreground"></p>
        <p class="text-xs text-muted-foreground/80">Opens in a new tab. Esc closes this.</p>
      </div>
    </div>`;
  document.body.appendChild(root);
  const $ = id => root.querySelector('#' + id);

  let open = false;

  window.askSupport = (o = {}) => new Promise(resolve => {
    if (open) return resolve();
    open = true;
    const t = { ...DEFAULTS, ...o };
    $('supportLead').textContent = t.lead;
    $('supportBefore').textContent = t.before;
    $('supportWord').textContent = t.word;
    $('supportAfter').textContent = t.after;
    $('supportBody').textContent = t.body;
    $('supportGo').setAttribute('aria-label', `${t.word}: opens the support page in a new tab`);

    const before = document.activeElement;
    // Everything else on the page stops taking focus while the dialog is open.
    const blocked = [...document.body.children].filter(el => el !== root && !el.inert);
    blocked.forEach(el => { el.inert = true; });
    const panel = root.firstElementChild;

    const close = () => {
      root.classList.add('closing');
      root.classList.remove('open');
      setTimeout(() => {
        root.classList.add('hidden');
        root.classList.remove('flex', 'closing');
        blocked.forEach(el => { el.inert = false; });
        root.onkeydown = root.onclick = null;
        $('supportClose').onclick = $('supportGo').onclick = null;
        open = false;
        if (before && before.focus) before.focus();
        resolve();
      }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150);
    };

    $('supportClose').onclick = close;
    $('supportGo').onclick = () => close();                 // the link opens in a new tab; this tab just closes the dialog
    root.onclick = e => { if (e.target === root) close(); };
    root.onkeydown = e => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      if (e.key === 'Tab') {                                // keep Tab inside the dialog
        const items = [$('supportGo'), $('supportClose')];
        const i = items.indexOf(document.activeElement);
        e.preventDefault();
        items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
      }
    };

    root.classList.remove('hidden');
    root.classList.add('flex');
    void root.offsetWidth;                                  // let the browser paint the start state
    root.classList.add('open');
    panel.focus();                                          // not on the link: Enter right after a download must not open it
  });
})();
