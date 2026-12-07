// Poster space audit: step through every line of real word lyrics (mock server started with
// MOCK_WORD_LYRICS) at phone and PC sizes, measure how much of the stage the words fill.
// node poster-space.mjs <outdir>
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
const out = process.argv[2] || '/tmp/poster-space';
mkdirSync(out, { recursive: true });
const APP = process.env.QA_APP || 'http://localhost:5175/';
const SERVER = process.env.QA_SERVER || 'http://127.0.0.1:4599';
const SIZES = [
  { name: 'phone', width: 393, height: 852 },
  { name: 'pc', width: 1366, height: 768 },
];
const browser = await chromium.launch({
  executablePath: process.env.QA_CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
  args: ['--autoplay-policy=no-user-gesture-required'],
});
// The desktop run uses the same window.replayDesktop stub as qa.mjs's desktop block.
const qaSource = readFileSync(new URL('./qa.mjs', import.meta.url), 'utf8');
const stubStart = qaSource.indexOf('await desktopContext.addInitScript(() => {') + 'await desktopContext.addInitScript(() => {'.length;
const stubEnd = qaSource.indexOf('\n  });\n  const desktopPage');
const desktopStub = `(() => {${qaSource.slice(stubStart, stubEnd)}\n})();
window.replayDesktop.replayRequest = async ({ server, token, method, path, body }) => {
  const r = await fetch(server + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};`;
const results = [];
for (const size of SIZES) {
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.addInitScript(() => {
    const Orig = window.Audio;
    window.__audios = [];
    window.Audio = function (...a) { const el = new Orig(...a); window.__audios.push(el); return el; };
    window.Audio.prototype = Orig.prototype;
  });
  const settle = (ms) => page.waitForTimeout(ms);
  const desktop = size.width > 900;
  if (desktop) await page.addInitScript({ content: desktopStub });
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.fill('input[autocomplete="url"]', SERVER);
  await page.fill('input[autocomplete="username"]', 'demo');
  await page.fill('input[autocomplete="current-password"]', 'x');
  await page.click('button[type="submit"]');
  await page.locator('.tile').first().waitFor({ timeout: 15000 });
  // Replay server + token
  if (desktop) await page.click('nav.desktop-sidebar .side-item:has-text("Settings")');
  else await page.click('button[aria-label="Settings"]');
  await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  await settle(400);
  await page.locator('.settings-menu button', { hasText: 'Replay & tracking' }).first().click();
  await page.locator('#replay-server').waitFor({ timeout: 10000 });
  await page.fill('#replay-server', SERVER);
  await page.locator('#replay-server').blur();
  await page.fill('#replay-token', 'test-token');
  await page.locator('#replay-token').blur();
  await settle(600);
  if (desktop) {
    await page.click('nav.desktop-sidebar .side-item:has-text("Library")');
  } else {
    for (let i = 0; i < 4 && !(await page.locator('nav.tabbar').isVisible().catch(() => false)); i++) {
      await page.click('main.screen.active button[aria-label="Back"]').catch(() => undefined);
      await settle(400);
    }
    await page.click('nav.tabbar .tab:has-text("Library")');
  }
  await page.click('.seg .segbtn:has-text("Tracks")');
  await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });

  const songs = JSON.parse(readFileSync(process.env.MOCK_WORD_LYRICS, 'utf8')).map((d) => ({ ...d, title: `${d.title}`.slice(0, 40) }));
  if (process.env.LIMIT) songs.length = Number(process.env.LIMIT);
  const MAXLINES = Number(process.env.MAXLINES || 1e9);
  for (const song of songs) {
    if (await page.locator('.lyr-full').count()) { await page.keyboard.press('Escape'); await settle(400); }
    if (await page.locator('button[aria-label="Close now playing"]').isVisible().catch(() => false)) {
      await page.click('button[aria-label="Close now playing"]');
      await settle(600);
    }
    await page.locator('.track-hit', { hasText: song.title }).first().click();
    await settle(1200);
    if (desktop) {
      await page.click('.desktop-player .dp-open');
      await page.locator('.now-panel').first().waitFor({ state: 'visible', timeout: 10000 });
    } else {
      await page.click('.mini-open');
      await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
      await page.click('.np-handle').catch(() => {});
    }
    await settle(400);
    await page.click('.np-tab:has-text("Lyrics")').catch(() => {});
    try {
      await page.waitForFunction(() => document.querySelector('.lyr-sync')?.textContent?.includes('Word sync'), null, { timeout: 15000 });
    } catch (e) {
      await page.screenshot({ path: `${out}/fail.png` });
      console.log('sync badge:', await page.locator('.lyr-sync').first().textContent().catch(() => 'none'));
      throw e;
    }
    await page.click('button[aria-label="Full-screen lyrics"]');
    await page.locator('.lyr-full').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('.lyr-full-tap').click();
    await settle(200);
    await page.locator('.lyr-full-styles button[data-style="poster"]').click();
    await page.locator('.lyr-full.poster').waitFor({ state: 'attached', timeout: 3000 });
    await page.evaluate(async () => {
      const { ReplayPlayer } = await import('/src/lib/native/player.ts');
      await ReplayPlayer.pause();
    });
    {
      for (let i = 0; i < Math.min(MAXLINES, song.lines.length); i += 1) {
        const line = song.lines[i];
        const words = line.words || [];
        if (!words.length) continue;
        const lastAt = Math.max(...words.map((w) => w.start));
        const next = song.lines[i + 1]?.start ?? lastAt + 3000;
        let t = Math.min(next - 60, Math.max(lastAt + 500, line.start + 50));
        if (process.env.MODE === 'overlap') {
          // Only lines that start while the previous line is still sung: look mid-overlap.
          const prevWords = (song.lines[i - 1]?.words || []).filter((w) => w.end !== undefined);
          const prevEnd = prevWords.length ? Math.max(...prevWords.map((w) => w.end)) : -1;
          const first = words[0].start;
          if (prevEnd - first < 300) continue;
          t = Math.round((first + Math.min(prevEnd, first + 1500)) / 2) + 150;
        }
        await page.evaluate(async (ms) => {
          const { ReplayPlayer } = await import('/src/lib/native/player.ts');
          await ReplayPlayer.seekTo({ positionMs: ms });
        }, t);
        await settle(650);
        const m = await page.evaluate(() => {
          const stage = document.querySelector('.lyr-poster');
          const cluster = document.querySelector('.lyr-poster-cluster');
          if (!stage || !cluster) return null;
          const s = stage.getBoundingClientRect();
          let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity, minF = Infinity, maxF = 0;
          const spans = [...cluster.querySelectorAll('.lyr-poster-word')];
          const boxes = [];
          for (const el of spans) {
            const q = el.getBoundingClientRect();
            boxes.push({ x: Math.round((q.left + q.right) / 2), y: Math.round((q.top + q.bottom) / 2), w: Math.round(q.width), h: Math.round(q.height),
              f: parseFloat(getComputedStyle(el).fontSize), rot: /rotate/.test(el.getAttribute('style') || '') });
            l = Math.min(l, q.left); r = Math.max(r, q.right); t = Math.min(t, q.top); b = Math.max(b, q.bottom);
            const f = parseFloat(getComputedStyle(el).fontSize);
            minF = Math.min(minF, f); maxF = Math.max(maxF, f);
          }
          return {
            boxes,
            line: stage.getAttribute('data-poster-line'),
            text: spans.map((e) => e.textContent).join(' '),
            n: spans.length,
            fillW: (r - l) / s.width, fillH: (b - t) / s.height,
            area: ((r - l) * (b - t)) / (s.width * s.height),
            minF, maxF, stageW: s.width, stageH: s.height,
          };
        });
        if (!m) continue;
        const rec = { song: song.title, size: size.name, i, ...m };
        results.push(rec);
        if (process.env.SHOTS === 'all' || m.area < 0.3 || i % 10 === 0) await page.screenshot({ path: `${out}/${size.name}-${song.title.replace(/\W+/g, '_')}-${i}.png` });
      }
    }
  }
  await page.close();
}
writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 1));
await browser.close();
