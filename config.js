// Brand settings. Change the font here; the page loads it and applies it everywhere.
window.APP_CONFIG = {
  brandFont: {
    family: 'Inter',                       // any Google Fonts family name
    weights: [400, 500, 600],
    fallback: ['system-ui', 'sans-serif'],
  },
};

(() => {
  const { family, weights, fallback } = APP_CONFIG.brandFont;
  const css = [`"${family}"`, ...fallback].join(', ');
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}:wght@${weights.join(';')}&display=swap`;
  document.head.appendChild(link);
  document.documentElement.style.setProperty('--font-brand', css);
})();
