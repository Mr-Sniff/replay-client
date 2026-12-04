// Put screenshots side by side: node compose.mjs out.png a.png "Label A" b.png "Label B" [c.png "Label C" ...]
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [out, ...rest] = process.argv.slice(2);
const items = [];
for (let i = 0; i < rest.length; i += 2) items.push({ src: rest[i], label: rest[i + 1] ?? '' });
const img = (p) => 'data:image/png;base64,' + readFileSync(p).toString('base64');
const browser = await chromium.launch({
  executablePath: process.env.QA_CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
});
const width = items.length * 400 + (items.length - 1) * 40 + 40;
const page = await browser.newPage({ viewport: { width, height: 960 }, deviceScaleFactor: 2 });
const figs = items
  .map((it) => `<figure style="margin:0;text-align:center"><img src="${img(it.src)}" style="width:400px;border-radius:28px;display:block"><figcaption style="margin-top:14px">${it.label}</figcaption></figure>`)
  .join('');
await page.setContent(`<body style="margin:0;background:#1b1b1f;font:600 18px system-ui;color:#ddd;display:flex;gap:40px;padding:24px 20px;justify-content:center">${figs}</body>`);
await page.screenshot({ path: out, fullPage: true });
await browser.close();
