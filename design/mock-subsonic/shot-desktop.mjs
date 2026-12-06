// Screenshot the desktop layout against the mock server, using the QA desktop bridge stub.
//   node shot-desktop.mjs <outDir> [width] [height]
import { chromium } from 'playwright-core';
import { readFileSync, mkdirSync } from 'node:fs';
const out = process.argv[2] || '/tmp/desk';
const width = Number(process.argv[3] || 1440);
const height = Number(process.argv[4] || 900);
mkdirSync(out, { recursive: true });
const qa = readFileSync(new URL('./qa.mjs', import.meta.url), 'utf8');
const start = qa.indexOf('await desktopContext.addInitScript(') + 'await desktopContext.addInitScript('.length;
const end = qa.indexOf('\n  });\n', start) + '\n  }'.length;
const stub = qa.slice(start, end);
const browser = await chromium.launch({
  executablePath: process.env.QA_CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
});
const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
await ctx.addInitScript({ content: `(${stub})();` });
const page = await ctx.newPage();
page.setDefaultTimeout(10000);
page.on('pageerror', (e) => console.log('pageerror', e.message));
const shot = async (name) => { await page.waitForTimeout(900); await page.screenshot({ path: `${out}/${name}.png` }); console.log('shot', name); };
await page.goto('http://localhost:5175', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'domcontentloaded' });
await page.fill('input[autocomplete="url"]', 'http://127.0.0.1:4599');
await page.fill('input[autocomplete="username"]', 'demo');
await page.fill('input[autocomplete="current-password"]', 'x');
await page.click('button[type="submit"]');
await page.locator('.home-hero').waitFor({ timeout: 15000 });
if (process.env.DOCKED) {
  await page.click('nav.desktop-sidebar .side-item:has-text("Settings")');
  await page.selectOption('#desktop-layout', 'docked');
  await page.click('nav.desktop-sidebar .side-item:has-text("Home")');
}
const nav = async (label) => { await page.click(`nav.desktop-sidebar .side-item:has-text("${label}")`); await page.waitForTimeout(500); };
const safe = async (name, fn) => { try { await fn(); await shot(name); } catch (e) { console.log('skip', name, e.message.split('\n')[0]); } };
await safe('01-home', async () => {});
await safe('02-library', async () => nav('Library'));
await safe('03-tracks-playing', async () => { await page.click('.segbtn:has-text("Tracks")'); await page.locator('.track-hit').first().click(); await page.waitForTimeout(1200); });
await safe('04-album', async () => { await page.click('.segbtn:has-text("Albums")'); await page.waitForTimeout(500); await page.locator('main.screen.active .album-card, main.screen.active .tile').last().click(); await page.waitForTimeout(800); });
await safe('05-artist', async () => { await page.locator('main.screen.active .np-link, main.screen.active a:has-text("")').first().waitFor({ timeout: 1 }).catch(() => {}); await nav('Library'); await page.click('.segbtn:has-text("Artists")'); await page.waitForTimeout(500); await page.locator('main.screen.active .tile, main.screen.active .artist-row').first().click(); });
await safe('06-search', async () => { await nav('Search'); await page.fill('input[type="search"]', 'a'); await page.waitForTimeout(800); });
await safe('07-activity', async () => nav('Activity'));
await safe('08-stats', async () => { await page.click('.seg[aria-label="Activity view"] .segbtn:has-text("Stats")'); });
await safe('09-settings', async () => { await page.click('button[aria-label="Settings"]'); });
await safe('10-downloads', async () => nav('Downloads'));
await safe('11-now-info', async () => { await page.click('.desktop-player .dp-open'); await page.locator('.now-panel').first().waitFor(); await page.click('.np-tab:has-text("Info")'); });
await safe('12-now-playback', async () => page.click('.np-tab:has-text("Playback")'));
await safe('13-now-queue', async () => page.click('.np-tab:has-text("Queue")'));
await safe('14-now-lyrics', async () => page.click('.np-tab:has-text("Lyrics")'));
await safe('15-collapsed', async () => { await page.click('button[aria-label="Close now playing"]'); await page.click('button[aria-label="Collapse sidebar"]'); await nav('Library'); });
await browser.close();
