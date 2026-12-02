// Compiles Tailwind per page -> tw-<page>.css (replaces the runtime CDN script).
// Run after changing any class in an .html/.js file:  node build-css.mjs
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'tw-'));
for (const f of readdirSync('.').filter(f => f.endsWith('.html'))) {
  const name = f.slice(0, -5);
  const html = readFileSync(f, 'utf8');
  const comp = (html.match(/<style type="text\/tailwindcss">([\s\S]*?)<\/style>/) || [, ''])[1];
  const input = join(tmp, name + '.css');
  writeFileSync(input, `@tailwind base;\n@tailwind components;\n@tailwind utilities;\n${comp}`);
  execFileSync('npx', ['--yes', '-p', 'tailwindcss@3.4.16', 'tailwindcss', '-c', 'tailwind.config.js',
    '--content', `${f},./*.js`, '-i', input, '-o', `tw-${name}.css`, '--minify'], { stdio: 'inherit' });
}
rmSync(tmp, { recursive: true });
