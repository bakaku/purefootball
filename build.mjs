// Joins src/*.js (in file-name order) and src/app.html into one Cloudflare Worker file: dist/worker.js
// Usage: node build.mjs        (needs Node.js 18+, no packages)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const root = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(root, 'src');
const parts = fs.readdirSync(src).filter(f => f.endsWith('.js')).sort()
  .map(f => fs.readFileSync(path.join(src, f), 'utf8'));
const html = fs.readFileSync(path.join(src, 'app.html'), 'utf8');
const out = parts.join('') + 'const APP_HTML = ' + JSON.stringify(html) + ';\n';
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'worker.js'), out);
console.log('dist/worker.js', out.length, 'chars');
