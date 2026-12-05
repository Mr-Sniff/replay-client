/**
 * Launches Electron against the Vite dev server.
 *
 * The app lives in ../app and is started separately (`npm run dev`), which by default listens on
 * 5173. This script expects 5175 (as documented in the task) but honours REPLAY_DEV_URL.
 * It waits for the server for up to 30 s so both terminals can be started in any order.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import process from 'node:process';

const require = createRequire(import.meta.url);
const electronPath = require('electron');

const devUrl = process.env.REPLAY_DEV_URL || 'http://localhost:5175';
const deadline = Date.now() + 30_000;

process.stdout.write(`Waiting for the Vite dev server at ${devUrl} ...\n`);

let reachable = false;
while (Date.now() < deadline) {
  try {
    await fetch(devUrl, { signal: AbortSignal.timeout(1500) });
    // Any HTTP answer means the dev server is listening (even a 500 with a compile error).
    reachable = true;
    break;
  } catch {
    /* not up yet */
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
}

if (!reachable) {
  process.stderr.write(
    `\nCould not reach ${devUrl}.\n` +
      'Start the web app first, on the port this script expects:\n\n' +
      '  cd app && npm run dev -- --port 5175 --strictPort\n\n' +
      'or point this script at another URL with REPLAY_DEV_URL=... npm run dev\n',
  );
  process.exit(1);
}

const child = spawn(electronPath, ['.'], {
  stdio: 'inherit',
  env: { ...process.env, REPLAY_DEV_URL: devUrl },
});

child.on('exit', (code, signal) => {
  if (signal) {
    // Forward SIGINT/SIGTERM so the parent shell sees the same exit.
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
