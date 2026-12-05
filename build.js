'use strict';

// Tek dosya Windows exe üretir (Node SEA): npm run build -> dist/EmojiKopyalayici.exe
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const dist = path.join(__dirname, 'dist');
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist);

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'server.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  banner: { js: `globalThis.__HTML = ${JSON.stringify(html)};` },
  outfile: path.join(dist, 'bundle.js'),
});

fs.writeFileSync(
  path.join(dist, 'sea-config.json'),
  JSON.stringify({
    main: 'bundle.js',
    output: 'EmojiKopyalayici.exe',
    disableExperimentalSEAWarning: true,
    executable: process.execPath,
  })
);

execFileSync(process.execPath, ['--build-sea', 'sea-config.json'], { cwd: dist, stdio: 'inherit' });
fs.rmSync(path.join(dist, 'bundle.js'));
fs.rmSync(path.join(dist, 'sea-config.json'));
console.log('Hazır: dist/EmojiKopyalayici.exe');
