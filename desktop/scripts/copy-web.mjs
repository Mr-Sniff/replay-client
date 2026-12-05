/**
 * Copies the built Svelte app (../app/dist) into desktop/web, which is what main.js serves through
 * the app:// scheme and what electron-builder packages.
 *
 * Run through `npm run build:web`, which builds the app first.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const src = path.resolve(desktopDir, '../app/dist');
const dest = path.join(desktopDir, 'web');

if (!existsSync(path.join(src, 'index.html'))) {
  process.stderr.write(
    `No web build found at ${src}.\n` +
      'Run "npm --prefix ../app run build" (or "npm run build:web" from desktop/) first.\n',
  );
  process.exit(1);
}

function countFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    count += statSync(full).isDirectory() ? countFiles(full) : 1;
  }
  return count;
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });

process.stdout.write(`Copied ${countFiles(dest)} files from ${src} to ${dest}\n`);
