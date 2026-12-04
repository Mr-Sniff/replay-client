// Screenshot Now playing against the mock server: node shot-now.mjs <out.png>
import { chromium } from 'playwright-core';
const out = process.argv[2] || '/tmp/now.png';
const browser = await chromium.launch({
  executablePath: process.env.QA_CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
});
const page = await browser.newPage({ viewport: { width: 400, height: 860 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto('http://localhost:5175', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'domcontentloaded' });
await page.fill('input[autocomplete="url"]', 'http://127.0.0.1:4599');
await page.fill('input[autocomplete="username"]', 'demo');
await page.fill('input[autocomplete="current-password"]', 'x');
await page.click('button[type="submit"]');
await page.locator('.tile').first().waitFor({ timeout: 15000 });
await page.locator('.tile').first().click();
await page.locator('.album-actions .pill').first().click();
await page.locator('.mini-open').waitFor({ timeout: 10000 });
await page.click('.mini-open');
await page.locator('.now-panel').waitFor({ timeout: 10000 });
if (process.env.COVER_SIZE) await page.addStyleTag({ content: `.now-art{--now-cover:${process.env.COVER_SIZE}px}` });
if (process.env.HIDE_ART) await page.addStyleTag({ content: '.now-art{display:none!important}' });
await page.waitForTimeout(2500);
await page.screenshot({ path: out });
await browser.close();
