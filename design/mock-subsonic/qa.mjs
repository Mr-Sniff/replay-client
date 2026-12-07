#!/usr/bin/env node
/**
 * Click-through QA for the Replay Player web UI against design/mock-subsonic.
 *
 * Run the mock (server.mjs) and Vite (`npm run dev` in app/) first, then:
 *   node design/mock-subsonic/qa.mjs
 *
 * The script records failures instead of stopping, prints a summary, saves screenshots for failed
 * steps under /tmp/opencode/qa-shots and dumps the in-app diagnostics to /tmp/opencode/diagnostics.txt.
 *
 * A final block re-runs the app at 1366×800 with a stub `window.replayDesktop` bridge to check the
 * desktop shell (sidebar, player bar, Now playing panel, downloads, mediaSession).
 */

import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const APP = process.env.QA_APP || 'http://localhost:5175/';
const SERVER = process.env.QA_SERVER || 'http://127.0.0.1:4599';
const SHOTS = '/tmp/opencode/qa-shots';
mkdirSync(SHOTS, { recursive: true });

const results = [];
const consoleLines = [];

function note(ok, name, detail = '') {
  results.push({ ok, name, detail });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`${tag}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function check(name, fn) {
  try {
    await fn();
    note(true, name);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    note(false, name, message);
    try {
      await page.keyboard.press('Escape').catch(() => undefined);
      await settle(200);
      await page.screenshot({ path: `${SHOTS}/${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`, fullPage: true });
    } catch {
      // ignore screenshot errors
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertIncludes(haystack, needle, message) {
  if (!String(haystack).toLowerCase().includes(String(needle).toLowerCase())) {
    throw new Error(message || `expected "${needle}" in "${haystack}"`);
  }
}

const browser = await chromium.launch({
  executablePath: process.env.QA_CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
  headless: true,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage'],
});

const context = await browser.newContext({
  viewport: { width: 400, height: 860 },
  deviceScaleFactor: 1,
  hasTouch: true,
  isMobile: true,
  permissions: ['clipboard-read', 'clipboard-write'],
});
let page = await context.newPage();
page.setDefaultTimeout(8000);
page.on('console', (msg) => {
  const line = `[console.${msg.type()}] ${msg.text()}`;
  consoleLines.push(line);
  if (msg.type() === 'error') console.log(line);
});
page.on('pageerror', (error) => {
  consoleLines.push(`[pageerror] ${error.message}`);
  console.log(`[pageerror] ${error.message}`);
});
page.on('dialog', (dialog) => void dialog.accept());

const tab = (name) => `nav.tabbar .tab:has-text("${name}")`;
const segment = (name) => `.seg .segbtn:has-text("${name}")`;

const SETTINGS_SECTIONS = [
  'Account',
  'Playback',
  'Desktop',
  'Lyrics',
  'Downloads',
  'Replay & tracking',
  'App updates',
];

/** Back out of a Settings sub-page to the main menu (the dock comes back there). */
async function settingsBackToMenu() {
  await settle(300); // let the screen transition finish so only one screen is mounted
  if (await page.locator('.settings-menu').first().isVisible().catch(() => false)) return;
  await page.click('main.screen.active button[aria-label="Back"]');
  await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  await settle(250);
}

/** Open the main Settings page, then the named section row. */
async function openSettingsSection(name) {
  await settle(300); // let the screen transition finish so only one screen is mounted
  const menu = page.locator('.settings-menu').first();
  if (!(await menu.isVisible().catch(() => false))) {
    const title = ((await page
      .locator('main.screen.active .nav-title')
      .first()
      .textContent()
      .catch(() => '')) ?? '').trim();
    if (SETTINGS_SECTIONS.includes(title)) {
      await page.click('main.screen.active button[aria-label="Back"]');
      await settle(300);
    }
  }
  if (!(await menu.isVisible().catch(() => false))) {
    if (await page.locator('nav.desktop-sidebar').isVisible().catch(() => false)) {
      await page.click('nav.desktop-sidebar .side-item:has-text("Settings")');
    } else {
      // Leave any detail page until the tab bar is reachable, then use Home's gear.
      for (let i = 0; i < 4 && !(await page.locator('nav.tabbar').isVisible().catch(() => false)); i++) {
        await page.keyboard.press('Escape').catch(() => undefined);
        await page.click('main.screen.active button[aria-label="Back"]').catch(() => undefined);
        await settle(300);
      }
      await page.click(tab('Home'));
      await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
      await page.click('button[aria-label="Settings"]');
    }
    await menu.waitFor({ state: 'visible', timeout: 10000 });
  }
  await page.locator('.settings-menu button', { hasText: name }).first().click();
  await page.locator('main.screen.active .settings-card').first().waitFor({ state: 'visible', timeout: 10000 });
  await settle(250);
}
// The current title layer: during a track change the leaving title is still in the DOM first.
const npTitle = async () => {
  const current = page.locator('.np-meta-current .np-title');
  return (await current.count()) ? current.first().textContent() : page.locator('.np-title').first().textContent();
};
const miniTitle = async () =>
  ((await page.locator('.mini-title').last().textContent()) ?? '').trim();

async function settle(ms = 350) {
  await page.waitForTimeout(ms);
}

async function seekRatio(ratio) {
  const box = await page.locator('.seek').boundingBox();
  assert(box, 'seek bar not found');
  await page.mouse.click(box.x + box.width * ratio, box.y + box.height / 2);
  await settle(500);
}

async function dragSeek(fromRatio, toRatio) {
  const box = await page.locator('.seek').boundingBox();
  assert(box, 'seek bar not found');
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * fromRatio, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * toRatio, y, { steps: 8 });
  await page.mouse.up();
  await settle(500);
}

async function seekValue() {
  return Number(await page.locator('.seek').getAttribute('aria-valuenow'));
}

async function seekMax() {
  return Number(await page.locator('.seek').getAttribute('aria-valuemax'));
}

async function openSongMenu(index = 0, selector = '.track-hit') {
  await closeSheets();
  await longPress(page.locator(selector).nth(index));
}

async function closeSheets() {
  if ((await page.locator('.song-menu[role="menu"]').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.locator('.song-menu[role="menu"]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined);
  }
  for (let i = 0; i < 4; i++) {
    const open = page.locator('.sheet-wrap.open');
    if ((await open.count()) === 0) {
      if ((await page.locator('.sheet-wrap').count()) === 0) return;
      await settle(260);
      continue;
    }
    await open
      .first()
      .locator('.sheet-scrim')
      .click({ position: { x: 12, y: 12 } })
      .catch(() => page.keyboard.press('Escape'));
    await page
      .locator('.sheet-wrap')
      .first()
      .waitFor({ state: 'detached', timeout: 3000 })
      .catch(() => undefined);
    await settle(120);
  }
}

/** Hold a row for longer than the 450 ms long-press delay, then release. */
async function longPress(locator) {
  // Bring the row into the middle of the screen: a row half hidden under the dock would get the
  // press on the tab bar instead.
  await locator.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
  await settle(150);
  const box = await locator.boundingBox();
  assert(box, 'long-press row is not visible');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await settle(650);
  await page.mouse.up();
  await page.locator('.sheet-wrap.open .sheet-panel').first().waitFor({ state: 'visible' });
}

/** Swipe a row with the mouse; Playwright emits pointer events for it too. */
async function swipeRow(locator, direction) {
  await locator.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
  await settle(150);
  const box = await locator.boundingBox();
  assert(box, 'swipe row is not visible');
  const y = box.y + box.height / 2;
  const distance = Math.min(150, box.width * 0.55);
  const startX = direction === 'right' ? box.x + 16 : box.x + box.width - 16;
  const endX = direction === 'right' ? startX + distance : startX - distance;
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(endX, y, { steps: 14 });
  await page.mouse.up();
  await settle(600);
}

/** Swipe the mini player sideways: left = next track, right = previous track. */
async function swipeMini(direction) {
  const locator = page.locator('.mini-open');
  await locator.waitFor({ state: 'visible' });
  const box = await locator.boundingBox();
  assert(box, 'mini player is not visible');
  const y = box.y + box.height / 2;
  const distance = Math.min(170, box.width * 0.5);
  const startX = direction === 'left' ? box.x + box.width - 24 : box.x + 24;
  const endX = direction === 'left' ? startX - distance : startX + distance;
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(endX, y, { steps: 16 });
  await page.mouse.up();
  await settle(800);
}

/** Wait until the manage-playlists sheet has the list and its membership marks. */
async function waitForMarks() {
  await page.waitForFunction(
    () => {
      const panel = document.querySelector('.sheet-panel[aria-label="Manage playlists"]');
      if (!panel || !panel.querySelector('.menu-actions')) return false;
      return panel.querySelectorAll('.menu-actions .spinner').length === 0;
    },
    null,
    { timeout: 8000 },
  );
}

async function noToasts() {
  await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, {
    timeout: 8000,
  });
}

async function toastTexts() {
  return page.locator('.toast').allTextContents();
}

try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  /* ---------------- login ---------------- */
  await check('login screen renders', async () => {
    await page.locator('.login-form').waitFor({ state: 'visible', timeout: 10000 });
    assert(await page.locator('.login-title').textContent(), 'no login title');
  });

  await check('login against mock server', async () => {
    await page.fill('input[autocomplete="url"]', SERVER);
    await page.fill('input[autocomplete="username"]', 'demo');
    await page.fill('input[autocomplete="current-password"]', 'hunter2');
    await page.click('button[type="submit"]');
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 15000 });
  });

  await check('home shelves load with real covers', async () => {
    await page.locator('.tile').first().waitFor({ state: 'visible', timeout: 15000 });
    await settle(800);
    const stats = await page.evaluate(() => {
      const images = [...document.querySelectorAll('img')];
      return {
        total: images.length,
        loaded: images.filter((img) => img.complete && img.naturalWidth > 0).length,
        failed: images.filter((img) => img.complete && img.naturalWidth === 0).length,
      };
    });
    assert(stats.total > 0, 'no <img> covers on Home');
    assert(stats.failed === 0, `${stats.failed} cover images failed to load`);
    assert(stats.loaded > 0, 'no cover images loaded');
  });

  await check('every tab opens', async () => {
    for (const name of ['Search', 'Library', 'Activity', 'Home']) {
      await page.click(tab(name));
      await settle(300);
      assert(await page.locator('main.screen.active').isVisible(), `${name} tab has no screen`);
    }
  });

  await check('browser back pops a pushed page', async () => {
    await page.click(tab('Library'));
    await page.click(segment('Albums'));
    await page.locator('.gcard').first().waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('.gcard').first().click();
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
    await page.goBack();
    await settle(450);
    await page.locator('.album-title').waitFor({ state: 'detached', timeout: 5000 });
    await page.locator('.gcard').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  /* ---------------- library ---------------- */
  await page.click(tab('Library'));
  await settle(500);

  for (const [name, expected] of [
    ['Playlists', '.gcard'],
    ['Albums', '.gcard'],
    ['Artists', '.artist-row'],
    ['Tracks', '.track'],
  ]) {
    await check(`library segment ${name}`, async () => {
      await page.click(segment(name));
      await page.locator(expected).first().waitFor({ state: 'visible', timeout: 15000 });
      const count = await page.locator(expected).count();
      assert(count > 0, `${name} is empty`);
      const text = await page.locator('.lib-count').textContent();
      assertIncludes(text, name === 'Tracks' ? 'track' : name.toLowerCase().slice(0, -1), `count label: ${text}`);
    });

    await check(`library ${name} sort menu`, async () => {
      await page.click('.sort-chip');
      await page.locator('.sheet-panel').waitFor({ state: 'visible' });
      const total = await page.locator('.sort-opt').count();
      assert(total > 0, 'no sort options');
      for (let i = 0; i < total; i++) {
        if (i > 0) {
          await page.click('.sort-chip');
          await page.locator('.sheet-panel').waitFor({ state: 'visible' });
        }
        await page.locator('.sort-opt').nth(i).click();
        await settle(250);
        assert((await page.locator('.sheet-panel').count()) === 0, 'sort sheet stayed open');
      }
    });
  }

  await check('sorted track list plays the row that was tapped', async () => {
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible' });
    await page.click('.sort-chip');
    await page.locator('.sheet-panel').waitFor({ state: 'visible' });
    await page.click('.sort-opt:has-text("A–Z")');
    await settle(500);
    const label = await page.locator('.track-hit').first().getAttribute('aria-label');
    const expected = (label || '').replace(/^Play /, '').replace(/ by .*$/, '');
    await page.locator('.track-hit').first().click();
    await settle(1000);
    const now = await page.locator('.mini-title').textContent();
    assert(now === expected, `played "${now}" instead of "${expected}"`);
  });

  await check('open album from library', async () => {
    await page.click(segment('Albums'));
    await page.locator('.gcard').first().waitFor({ state: 'visible' });
    await page.locator('button.gcard[aria-label^="Low Tide by"]').click();
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
    const title = await page.locator('.album-title').textContent();
    assert(title && title.trim().length > 0, 'album title empty');
  });

  await check('album shows tracks and cover', async () => {
    await page.locator('.track-hit').first().waitFor({ state: 'visible' });
    const rows = await page.locator('.track-hit').count();
    assert(rows > 0, 'no album tracks');
    const header = await page.locator('.album-head').count();
    assert(header > 0, 'album header missing');
    const art = await page.evaluate(() => {
      const canvas = document.querySelector('.album-head canvas');
      return Boolean(canvas && canvas.width > 0 && canvas.height > 0);
    });
    assert(art, 'album header artwork canvas was not drawn');
  });

  await check('album play starts playback', async () => {
    await page.click('.album-actions .pill');
    await page.locator('.mini').waitFor({ state: 'visible', timeout: 10000 });
    await settle(1200);
    assert(await page.locator('.mini').isVisible(), 'mini player missing after play');
  });

  await check('mini player swipe left skips to the next track', async () => {
    const before = await miniTitle();
    assert(before.length > 0, 'mini player has no title before swipe');
    await swipeMini('left');
    const after = await miniTitle();
    assert(after.length > 0, 'mini player has no title after swipe');
    assert(after !== before, `swipe left did not change the track (${before} -> ${after})`);
  });

  await check('mini player swipe right goes back', async () => {
    const before = await miniTitle();
    await swipeMini('right');
    const after = await miniTitle();
    assert(after.length > 0, 'mini player has no title after the back swipe');
    assert(after !== before, `swipe right did not change the track (${before} -> ${after})`);
  });

  await check('album add to queue shows exactly one toast', async () => {
    await noToasts();
    await page.click('button[aria-label="Album actions"]');
    await page.click('.sheet-wrap.open .menu-actions button:has-text("Add to queue")');
    await settle(600);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `album queue showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'added to queue');
  });

  await check('mini player opens now playing', async () => {
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    const title = await npTitle();
    assert(title && title !== 'Silence.', `now playing empty: ${title}`);
  });

  await check('browser back closes now playing', async () => {
    await page.goBack();
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    assert(await page.locator('.mini').isVisible(), 'mini player disappeared after back');
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('now playing artist and album names open their pages', async () => {
    const links = page.locator('.np-meta-current .np-link');
    const artist = ((await links.nth(0).textContent()) ?? '').trim();
    await links.nth(0).click();
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    assertIncludes(await page.locator('main.screen.active').textContent(), artist);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    await settle(500);
    const album = ((await page.locator('.np-meta-current .np-link').nth(1).textContent()) ?? '').trim();
    await page.locator('.np-meta-current .np-link').nth(1).click();
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    assertIncludes(await page.locator('.album-title').textContent(), album);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    await settle(400);
  });

  /* ---------------- now playing ---------------- */
  await check('next advances to the next track', async () => {
    const before = await npTitle();
    await page.click('button[aria-label="Next track"]');
    await settle(900);
    const after = await npTitle();
    assert(after !== before, `next did not change track (${before} -> ${after})`);
  });

  await check('previous goes back', async () => {
    const before = await npTitle();
    await page.click('button[aria-label="Previous track"]');
    await settle(900);
    const after = await npTitle();
    assert(after !== before, `previous did not change track (${before} -> ${after})`);
  });

  await check('seek by tapping the dot bar', async () => {
    const max = await seekMax();
    assert(max > 5000, `bad duration ${max}`);
    await seekRatio(0.7);
    const value = await seekValue();
    assert(value > max * 0.5, `tap seek stayed at ${value}/${max}`);
  });

  await check('seek by dragging the dot bar', async () => {
    const max = await seekMax();
    await dragSeek(0.2, 0.8);
    const value = await seekValue();
    assert(value > max * 0.55, `drag seek stayed at ${value}/${max}`);
  });

  await check('seek keyboard arrows', async () => {
    const before = await seekValue();
    await page.locator('.seek').focus();
    await page.keyboard.press('ArrowLeft');
    await settle(400);
    const after = await seekValue();
    assert(after < before, `ArrowLeft did not seek (${before} -> ${after})`);
  });

  await check('shuffle toggles', async () => {
    const button = page.locator('button[aria-label="Shuffle"]');
    await button.click();
    await settle(300);
    assert((await button.getAttribute('aria-pressed')) === 'true', 'shuffle did not turn on');
    await button.click();
    await settle(300);
    assert((await button.getAttribute('aria-pressed')) === 'false', 'shuffle did not turn off');
  });

  await check('repeat cycles off → all → one', async () => {
    const button = page.locator('button[aria-label^="Repeat:"]');
    const start = await button.getAttribute('aria-label');
    await button.click();
    await settle(200);
    const all = await button.getAttribute('aria-label');
    await button.click();
    await settle(200);
    const one = await button.getAttribute('aria-label');
    await button.click();
    await settle(200);
    const off = await button.getAttribute('aria-label');
    assert(start === 'Repeat: off' && all === 'Repeat: all' && one === 'Repeat: one' && off === 'Repeat: off', `${start} / ${all} / ${one} / ${off}`);
  });

  await check('swipe up opens the details sheet', async () => {
    const handle = page.locator('.now-panel > .np-handle').first();
    const box = await handle.boundingBox();
    assert(box, 'no sheet handle');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 220, { steps: 12 });
    await page.mouse.up();
    await settle(500);
    assert(await page.locator('.now-panel.sheet-open').count(), 'sheet did not open');
    const activeTab = (await page.locator('.np-tab.on').textContent())?.trim();
    assert(activeTab === 'Queue', `sheet opened on "${activeTab}" instead of Queue`);
  });

  await check('info tab shows the open play record', async () => {
    await page.click('.np-tab:has-text("Info")');
    await page.locator('.fields').waitFor({ state: 'visible' });
    const text = await page.locator('.np-body').textContent();
    assertIncludes(text, 'Start reason');
    assertIncludes(text, 'Seeks');
  });

  await check('queue tab lists upcoming tracks', async () => {
    await page.click('.np-tab:has-text("Queue")');
    await page.locator('.np-body').waitFor({ state: 'visible' });
    const rows = await page.locator('.q-row').count();
    assert(rows > 0, 'queue is empty');
  });

  const upNext = () => page.locator('.q-row:not(.q-past):not(.q-current)');
  const dragRow = async (row, rows) => {
    const grip = row.locator('.q-grip');
    const box = await grip.boundingBox();
    const height = (await row.boundingBox()).height;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let d = 0; Math.abs(d) <= Math.abs(rows * height * 1.5); d += Math.sign(rows) * 8) {
      await page.mouse.move(x, y + d);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
    await settle(700);
  };

  await check('queue shows history, current and up next', async () => {
    assert((await page.locator('.q-row.q-current').count()) === 1, 'no single current row');
    assert((await page.locator('.q-row.q-current .q-grip').count()) === 0, 'current row has a drag handle');
    assert((await page.locator('button[aria-label="Move up"], button[aria-label="Move down"]').count()) === 0, 'arrow buttons still present');
  });

  await check('queue drag reorders down and back up', async () => {
    const rows = upNext();
    if ((await rows.count()) < 3) return;
    const before = await rows.nth(0).locator('.lname').textContent();
    await dragRow(rows.nth(0), 1);
    const after = await upNext().nth(0).locator('.lname').textContent();
    assert(before !== after, 'drag down did not reorder the queue');
    assert((await upNext().nth(1).locator('.lname').textContent()) === before, 'dragged row is not one place lower');
    await dragRow(upNext().nth(1), -1);
    assert((await upNext().nth(0).locator('.lname').textContent()) === before, 'drag up did not restore order');
  });

  await check('queue remove a track', async () => {
    const before = await upNext().count();
    if (before > 1) {
      await upNext().nth(before - 1).locator('button[aria-label^="Remove"]').click();
      await settle(600);
      assert((await upNext().count()) === before - 1, 'remove did not shrink the queue');
    }
  });

  await check('queue skipTo a later track', async () => {
    const main = upNext().first().locator('.q-main');
    const label = await main.getAttribute('aria-label');
    await main.click();
    await settle(900);
    const title = await npTitle();
    assert(label && label.includes(title), `skipTo did not switch to "${label}" (now ${title})`);
  });

  await check('queue keeps earlier songs above the current one', async () => {
    assert((await page.locator('.q-row.q-past').count()) > 0, 'no previously played rows after skipping ahead');
  });

  await check('queue drag across the current song (up next -> history)', async () => {
    if ((await upNext().count()) < 2) return;
    const name = await upNext().nth(0).locator('.lname').textContent();
    const pastBefore = await page.locator('.q-row.q-past').count();
    const current = await page.locator('.q-row.q-current .lname').textContent();
    // Drag the first up-next row until the finger is above the current song's middle.
    const grip = await upNext().nth(0).locator('.q-grip').boundingBox();
    const cur = await page.locator('.q-row.q-current').boundingBox();
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    const target = cur.y + cur.height * 0.2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let yy = y; yy >= target; yy -= 8) {
      await page.mouse.move(x, yy);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
    await settle(700);
    const past = page.locator('.q-row.q-past');
    assert((await past.count()) === pastBefore + 1, `history did not grow (${pastBefore} -> ${await past.count()})`);
    assert((await past.locator('.lname').allTextContents()).includes(name), 'moved song is not in the history');
    assert((await page.locator('.q-row.q-current .lname').textContent()) === current, 'current song changed');
  });

  await check('queue row long press opens the song menu', async () => {
    const rows = page.locator('.q-main');
    if ((await rows.count()) === 0) return;
    await longPress(rows.first());
    assert(await page.locator('.now-panel').isVisible(), 'long press closed now playing');
    await closeSheets();
  });

  await check('lyrics tap-to-seek', async () => {
    await page.click('.np-tab:has-text("Lyrics")');
    await settle(600);
    const lines = page.locator('.lyr');
    if ((await lines.count()) === 0) return; // current track may have no lyrics
    await lines.nth(2).click();
    await settle(600);
    const max = await seekMax();
    const value = await seekValue();
    assert(value < max * 0.5, `lyric seek left position at ${value}/${max}`);
  });

  await check('fullscreen lyrics: Poster is off for lyrics without word timing', async () => {
    await page.click('.np-tab:has-text("Lyrics")');
    await settle(400);
    const fullscreen = page.locator('button[aria-label="Full-screen lyrics"]');
    if ((await fullscreen.count()) === 0) return;
    await fullscreen.click();
    await page.locator('.lyr-full').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('.lyr-full-tap').click();
    await settle(200);
    const styleOption = (value) => page.locator(`.lyr-full-styles button[data-style="${value}"]`);
    assert(await styleOption('poster').isDisabled(), 'Poster option is enabled without word timing');
    assert(!(await styleOption('bold').isDisabled()), 'Bold is disabled on line-synced lyrics');
    assert((await page.locator('.lyr-full.poster').count()) === 0, 'poster rendered without word timing');
    // Bold works on line-synced lyrics and shows the whole line at once.
    await styleOption('bold').click();
    await page.locator('.lyr-full.bold').waitFor({ state: 'attached', timeout: 3000 });
    const boldLine = ((await page.locator('.lyr-bold-line').first().textContent()) ?? '').trim();
    assert(boldLine.length > 0, 'Bold did not show the whole line');
    await styleOption('classic').click();
    await settle(200);
    await page.keyboard.press('Escape');
    await settle(400);
    assert((await page.locator('.lyr-full').count()) === 0, 'full-screen lyrics did not close');
  });

  await check('playback tab shows the sleep timer with a live countdown', async () => {
    await page.click('.np-tab:has-text("Playback")');
    await page.locator('.pb').waitFor({ state: 'visible' });
    assert(
      ((await page.locator('.np-tab.on').textContent()) ?? '').trim() === 'Playback',
      'playback tab did not become active',
    );
    await page.click('.pb .chip:has-text("5 min")');
    await settle(500);
    const left = ((await page.locator('.sleep-count').textContent()) ?? '').trim();
    assert(/^\d+:\d{2}$/.test(left), `sleep countdown looks wrong: "${left}"`);
    assert(await page.locator('.np-sleep').isVisible(), 'collapsed sleep indicator is missing');
    await page.click('.pb-actions .chip:has-text("+5 min")');
    await settle(300);
    await page.click('.pb-actions .chip:has-text("Cancel")');
    await settle(400);
    assert((await page.locator('.sleep-count').count()) === 0, 'sleep countdown stayed after cancel');
    assert((await page.locator('.np-sleep').count()) === 0, 'collapsed sleep indicator stayed after cancel');
  });

  await check('playback speed 1.5x applies and marks the chip', async () => {
    await page.click('.pb .chip:has-text("1.5×")');
    await page.waitForFunction(
      () => document.querySelector('.pb')?.getAttribute('data-speed') === '1.50',
      null,
      { timeout: 5000 },
    );
    const speed = await page.locator('.pb').getAttribute('data-speed');
    assert(speed === '1.50', `playback state speed is ${speed}, expected 1.50`);
    const pressed = await page
      .locator('.pb .chip:has-text("1.5×")')
      .getAttribute('aria-pressed');
    assert(pressed === 'true', '1.5× chip is not active');
  });

  await check('crossfade slider turns gapless off', async () => {
    const slider = page.locator('#crossfade');
    await slider.evaluate((el) => {
      const input = el;
      input.value = '6';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(400);
    const row = page.locator('.pb .setting-row', { hasText: 'Crossfade' });
    assertIncludes(await row.locator('.setting-value').textContent(), '6 s');
    const gapless = await page
      .locator('button[aria-label="Gapless playback"]')
      .getAttribute('aria-checked');
    assert(gapless === 'false', 'gapless switch stayed on with crossfade set');
  });

  await check('playback speed and crossfade persist after reload', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.now-panel, .mini').first().waitFor({ state: 'visible', timeout: 15000 });
    if ((await page.locator('.now-panel').count()) === 0) {
      await page.click('.mini-open');
      await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    }
    const handle = page.locator('.now-panel > .np-handle').first();
    const box = await handle.boundingBox();
    assert(box, 'no sheet handle after reload');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 220, { steps: 12 });
    await page.mouse.up();
    await settle(500);
    await page.click('.np-tab:has-text("Playback")');
    await page.locator('.pb').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.querySelector('.pb')?.getAttribute('data-speed') === '1.50',
      null,
      { timeout: 5000 },
    );
    const speed = await page.locator('.pb').getAttribute('data-speed');
    assert(speed === '1.50', `speed after reload is ${speed}, expected 1.50`);
    const row = page.locator('.pb .setting-row', { hasText: 'Crossfade' });
    assertIncludes(await row.locator('.setting-value').textContent(), '6 s');
    // Put the rest of the suite back on default playback to keep its timing stable.
    await page.click('.pb .chip:has-text("1×")');
    await page
      .locator('#crossfade')
      .evaluate((el) => {
        const input = el;
        input.value = '0';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await settle(400);
  });

  await check('close now playing', async () => {
    await page.click('button[aria-label="Close now playing"]');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
  });

  await check('accent stays with the playing song on other album pages', async () => {
    const tint = () =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--tint-1').trim(),
      );
    const before = await tint();
    assert(before, 'no --tint-1 on the document');
    await page.click(tab('Library'));
    await page.click(segment('Albums'));
    await page.locator('.gcard').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('button.gcard[aria-label^="Night Drive by"]').click();
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
    await settle(900);
    const after = await tint();
    assert(after === before, `accent changed from ${before} to ${after} just by opening an album`);
  });

  /* ---------------- song menu (long press) ---------------- */
  await check('long press a track opens the menu without playing it', async () => {
    await closeSheets();
    const mini = page.locator('.mini-title');
    const before = (await mini.count()) ? ((await mini.textContent()) ?? '') : '';
    await longPress(page.locator('.track-hit').first());
    const after = (await mini.count()) ? ((await mini.textContent()) ?? '') : '';
    assert(before === after, `long press also started playback (${before} -> ${after})`);
    assert(await page.locator('.sheet-wrap.open .sheet-panel').isVisible(), 'no song menu after long press');
    await closeSheets();
  });

  await check('right click opens the song menu', async () => {
    await closeSheets();
    await page.locator('.track-hit').first().click({ button: 'right' });
    await page.locator('.sheet-wrap.open .sheet-panel').waitFor({ state: 'visible' });
    await closeSheets();
  });

  await check('keyboard opens the song menu on a focused row', async () => {
    await closeSheets();
    const row = page.locator('.track-hit').first();
    await row.focus();
    assert(
      (await row.getAttribute('aria-keyshortcuts')) === 'Shift+F10',
      'row lacks the Shift+F10 shortcut',
    );
    await page.keyboard.press('Shift+F10');
    await page.locator('.sheet-wrap.open .sheet-panel').waitFor({ state: 'visible' });
    await closeSheets();
  });

  await check('song menu: play next shows exactly one toast', async () => {
    await openSongMenu(0);
    await noToasts();
    await page.click('.menu-actions button:has-text("Play next")');
    await settle(600);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `play next showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Playing next');
  });

  await check('song menu: add to queue shows exactly one toast', async () => {
    await openSongMenu(1);
    await noToasts();
    await page.click('.menu-actions button:has-text("Add to queue")');
    await settle(600);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `add to queue showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Added to queue');
  });

  await check('song menu: star and unstar', async () => {
    await openSongMenu(0);
    const action = () => page.locator('.menu-actions button:text-is("Star"), .menu-actions button:text-is("Unstar")').first();
    const initial = (await action().textContent())?.trim();
    assert(initial === 'Star' || initial === 'Unstar', `star action missing: ${initial}`);
    await noToasts();
    await action().click();
    await settle(500);
    const starredToasts = await toastTexts();
    assert(starredToasts.length === 1, `star showed ${starredToasts.length} toasts: ${starredToasts.join(' | ')}`);
    await openSongMenu(0);
    const flipped = (await action().textContent())?.trim();
    assert(flipped !== initial, `star action did not flip (${initial} -> ${flipped})`);
    await noToasts();
    await action().click();
    await settle(500);
    const unstarredToasts = await toastTexts();
    assert(unstarredToasts.length === 1, `unstar showed ${unstarredToasts.length} toasts: ${unstarredToasts.join(' | ')}`);
  });

  await check('song menu: rate then clear', async () => {
    await openSongMenu(0);
    await noToasts();
    const already = await page.locator('.rating-star.on').count();
    const value = already >= 5 ? 4 : already + 1;
    await page.locator('.rating-star').nth(value - 1).click();
    await settle(500);
    const ratedToasts = await toastTexts();
    assert(ratedToasts.length === 1, `rating showed ${ratedToasts.length} toasts: ${ratedToasts.join(' | ')}`);
    await openSongMenu(0);
    assert(
      (await page.locator('.rating-star.on').count()) === value,
      'rating did not stick',
    );
    await noToasts();
    // Tapping the current rating clears it.
    await page.locator('.rating-star.on').last().click();
    await settle(500);
    const clearedToasts = await toastTexts();
    assert(clearedToasts.length === 1, `clearing the rating showed ${clearedToasts.length} toasts`);
    await openSongMenu(0);
    assert((await page.locator('.rating-star.on').count()) === 0, 'rating did not clear');
    await closeSheets();
  });

  await check('song menu: manage playlists sheet', async () => {
    await openSongMenu(0);
    await page.click('.menu-actions button:has-text("Playlists")');
    const sheet = page.locator('.sheet-panel[aria-label="Manage playlists"]');
    await sheet.waitFor({ state: 'visible' });
    await waitForMarks();
    const unmarked = sheet.locator('.menu-actions button.pl-row:not(.is-in)').first();
    assert((await unmarked.count()) > 0, 'no unmarked playlists in the manage sheet');
    const name = ((await unmarked.locator('.grow').textContent()) ?? '').trim();
    const row = sheet.locator('.menu-actions button.pl-row', { hasText: name }).first();
    await noToasts();
    await row.click();
    await settle(600);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `add to playlist showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Added to');
    assert(
      await row.evaluate((el) => el.classList.contains('is-in')),
      'playlist mark did not appear after adding',
    );
    await closeSheets();
  });

  await check('song menu: create a playlist', async () => {
    await openSongMenu(1);
    await page.click('.menu-actions button:has-text("Playlists")');
    const sheet = page.locator('.sheet-panel[aria-label="Manage playlists"]');
    await sheet.waitFor({ state: 'visible' });
    await waitForMarks();
    await sheet.locator('.inline-form input').fill('QA Mix');
    await noToasts();
    await sheet.locator('.inline-form button').click();
    await settle(700);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `create playlist showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Created');
    const created = sheet.locator('.menu-actions button.pl-row', { hasText: 'QA Mix' }).last();
    await created.waitFor({ state: 'visible' });
    assert(
      await created.evaluate((el) => el.classList.contains('is-in')),
      'created playlist was not marked as containing the song',
    );
    await closeSheets();
  });

  await check('swipe right on a track row queues it next', async () => {
    await closeSheets();
    await noToasts();
    const mini = page.locator('.mini-title');
    const before = (await mini.count()) ? ((await mini.textContent()) ?? '') : '';
    await swipeRow(page.locator('.track').first(), 'right');
    const toasts = await toastTexts();
    assert(toasts.length === 1, `swipe right showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Playing next');
    const after = (await mini.count()) ? ((await mini.textContent()) ?? '') : '';
    assert(before === after, `swipe right also played the song (${before} -> ${after})`);
  });

  await check('swipe left opens manage playlists and toggles membership', async () => {
    await closeSheets();
    await noToasts();
    await swipeRow(page.locator('.track').first(), 'left');
    const sheet = page.locator('.sheet-panel[aria-label="Manage playlists"]');
    await sheet.waitFor({ state: 'visible' });
    await waitForMarks();

    const unmarked = sheet.locator('.menu-actions button.pl-row:not(.is-in)').first();
    assert((await unmarked.count()) > 0, 'no unmarked playlist to add the swiped song to');
    const name = ((await unmarked.locator('.grow').textContent()) ?? '').trim();

    await noToasts();
    await unmarked.click();
    await settle(600);
    const added = sheet.locator('.menu-actions button.pl-row.is-in', { hasText: name }).first();
    assert((await added.count()) > 0, `playlist "${name}" was not marked after adding`);
    let toasts = await toastTexts();
    assert(toasts.length === 1, `swipe add showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Added to');

    await noToasts();
    await added.click();
    await settle(600);
    const removed = sheet.locator('.menu-actions button.pl-row', { hasText: name }).first();
    assert(
      !(await removed.evaluate((el) => el.classList.contains('is-in'))),
      `playlist "${name}" stayed marked after removing the song`,
    );
    toasts = await toastTexts();
    assert(toasts.length === 1, `swipe remove showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assertIncludes(toasts[0], 'Removed from');
    await closeSheets();
  });

  await check('song menu: download shows one web fallback toast', async () => {
    await openSongMenu(0);
    await noToasts();
    await page.click('.menu-actions button:has-text("Download")');
    await settle(600);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `download showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
    assert(toasts.some((text) => /download/i.test(text)), `no download toast: ${toasts.join(' | ')}`);
  });

  await check('song menu: go to album', async () => {
    await openSongMenu(0);
    await page.click('.menu-links button:has-text("Go to album")');
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('song menu: go to artist', async () => {
    await openSongMenu(0);
    const link = page.locator('.menu-links button:has-text("Go to artist")');
    if ((await link.count()) === 0) return;
    await link.click();
    await settle(400);
    await page.locator('.album-title').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  /* ---------------- artist and playlist ---------------- */
  await check('artist page play', async () => {
    await page.locator('.album-actions .pill').click();
    await settle(1200);
    const toasts = await page.locator('.toast').allTextContents();
    assert(!toasts.some((text) => /no tracks|could not|error/i.test(text)), `artist play error: ${toasts.join(' | ')}`);
    assert(await page.locator('.mini').isVisible(), 'artist play did not start');
  });

  await check('artist page lists your top songs after a play', async () => {
    await page.locator('.top-songs .track').first().waitFor({ state: 'visible', timeout: 10000 });
    const head = await page.locator('.sec-head').filter({ hasText: 'Your top songs' }).first().textContent();
    assertIncludes(head, 'Your top songs');
    const rows = await page.locator('.top-songs .track').count();
    assert(rows > 0 && rows <= 5, `top songs shows ${rows} rows, expected 1–5`);
  });

  await check('playlist page play', async () => {
    await page.click(tab('Library'));
    await page.click(segment('Playlists'));
    await page.locator('.gcard').first().waitFor({ state: 'visible' });
    await page.locator('button.gcard[aria-label]:not([aria-label$=", 0 tracks"])').first().click();
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.album-actions .pill').click();
    await settle(1000);
    assert(await page.locator('.mini').isVisible(), 'playlist play did not start');
  });

  await check('playlist add to queue shows exactly one toast', async () => {
    await noToasts();
    await page.click('button[aria-label="Playlist actions"]');
    await page.click('.sheet-wrap.open .menu-actions button:has-text("Add to queue")');
    await settle(600);
    const toasts = await toastTexts();
    assert(toasts.length === 1, `playlist queue showed ${toasts.length} toasts: ${toasts.join(' | ')}`);
  });

  await check('playlist row long press opens the song menu', async () => {
    await openSongMenu(0);
    assert(
      (await page.locator('.sheet-wrap.open .sheet-panel').count()) === 1,
      'no menu after long-pressing a playlist row',
    );
    await closeSheets();
  });

  await check('playlist rename', async () => {
    await page.click('button[aria-label="Playlist actions"]');
    await page.click('.sheet-wrap.open .menu-actions button:has-text("Rename")');
    await settle(300);
    const input = page.locator('.rename-row input');
    await input.fill('Renamed Live');
    await page.click('.rename-row button:has-text("Save")');
    await settle(700);
    assertIncludes(await page.locator('.album-title').textContent(), 'Renamed Live');
  });

  await check('playlist remove a song (swipe left, untick)', async () => {
    assert((await page.locator('button[aria-label^="Remove "]').count()) === 0, 'remove buttons still shown');
    const before = await page.locator('.track').count();
    if (before > 1) {
      const name = (await page.locator('.album-title').textContent()).trim();
      await swipeRow(page.locator('.track').first(), 'left');
      await waitForMarks();
      const sheet = page.locator('.sheet-panel[aria-label="Manage playlists"]');
      await sheet.locator('.menu-actions button.pl-row.is-in', { hasText: name }).first().click();
      await settle(900);
      await closeSheets();
      await settle(500);
      assert((await page.locator('.track').count()) === before - 1, 'playlist screen did not lose the song');
    }
  });

  await check('playlist delete', async () => {
    await page.click('button[aria-label="Playlist actions"]');
    await page.click('.sheet-wrap.open .menu-actions button:has-text("Delete playlist")');
    await settle(900);
    assert(await page.locator('.album-title').count() === 0, 'playlist page survived delete');
  });

  /* ---------------- search ---------------- */
  await page.click(tab('Search'));
  await check('search returns songs, albums and artists', async () => {
    await page.fill('.search-input', 'night');
    await settle(1200);
    await page.locator('.sres').first().waitFor({ state: 'visible', timeout: 10000 });
    const text = await page.locator('main.screen.active').textContent();
    assertIncludes(text, 'Night Drive');
    assertIncludes(text, 'Midnight Indicator');
  });

  await check('search empty result message', async () => {
    await page.fill('.search-input', 'zzzz-nothing-zzzz');
    await page.locator('.search-empty').waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('search clear', async () => {
    await page.click('.search-clear');
    assert((await page.locator('.search-input').inputValue()) === '', 'search input not cleared');
  });

  await check('search plays a song', async () => {
    await page.fill('.search-input', 'midnight');
    await page.locator('.sres').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.sres button, button.sres').first().click();
    await settle(1200);
    assert(await page.locator('.mini').isVisible(), 'search play did not start');
  });

  await check('search song long press opens the song menu', async () => {
    await closeSheets();
    const rows = page.locator('button.sres');
    assert((await rows.count()) > 0, 'no search result rows');
    await longPress(rows.first());
    const title = (await page.locator('.sheet-wrap.open .sort-title').first().textContent())?.trim();
    assert(title, 'song menu has no title');
    await closeSheets();
  });

  await check('search recent chips', async () => {
    await page.fill('.search-input', '');
    await settle(300);
    assert((await page.locator('.chip').count()) > 0, 'no recent searches');
    await page.locator('.chip').first().click();
    await settle(300);
    assert((await page.locator('.search-input').inputValue()).length > 0, 'recent chip did not fill search');
  });

  await check('search puts the matching artist in the Top result before songs', async () => {
    await page.fill('.search-input', 'helen');
    // Wait for this query's results: the previous search's Top result is still on screen at first.
    await page.locator('.topcard', { hasText: 'Artist' }).waitFor({ state: 'visible', timeout: 10000 });
    const text = await page.locator('.topcard').textContent();
    assertIncludes(text, 'Helen Sun');
    assertIncludes(await page.locator('.sec-head', { hasText: 'Top result' }).first().textContent(), 'Top result');
    const ordered = await page.evaluate(() => {
      const top = document.querySelector('.topcard');
      const songs = document.querySelector('.search-songs');
      if (!top || !songs) return false;
      return Boolean(top.compareDocumentPosition(songs) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert(ordered, 'Top result does not come before the Songs list');
    // The only matching artist is the Top result, so it isn't repeated in the Artists row.
    assert((await page.locator('.search-row.artists .artist-tile', { hasText: 'Helen Sun' }).count()) === 0, 'Top result repeated in Artists');
  });

  await check('search shows five songs until Show all expands them', async () => {
    const songs = page.locator('.search-songs .sres');
    const initial = await songs.count();
    assert(initial > 0 && initial <= 5, `songs list shows ${initial} rows before Show all`);
    const showAll = page.locator('.show-all');
    assert((await showAll.count()) > 0, 'no Show all button');
    assertIncludes(await showAll.textContent(), 'Show all');
    await showAll.click();
    await settle(400);
    assert((await songs.count()) > initial, 'Show all did not expand the songs list');
  });

  /* ---------------- activity ---------------- */
  await page.click(tab('Activity'));
  // Activity opens on Stats; the log checks below need the Log segment.
  await page.click('.seg[aria-label="Activity view"] .segbtn:has-text("Log")');
  await settle(250);
  await check('activity filters', async () => {
    await page.locator('.act-grid').waitFor({ state: 'visible', timeout: 10000 });
    for (const label of ['Skips', 'Streams', 'All']) {
      await page.click(`.chips .chip:has-text("${label}")`);
      await settle(300);
    }
  });

  await check('activity long press opens the song menu, tap still expands', async () => {
    const rows = page.locator('.rec .rec-main');
    if ((await rows.count()) === 0) return;
    await longPress(rows.first());
    assert((await page.locator('.sheet-wrap.open .sheet-panel').count()) === 1, 'no menu after activity long press');
    assert((await page.locator('.rec-body').count()) === 0, 'long press also expanded the record');
    await closeSheets();
    await rows.first().click();
    await page.locator('.rec-body').first().waitFor({ state: 'visible' });
    await rows.first().click();
    await settle(200);
  });

  await check('activity expands a play', async () => {
    const rows = page.locator('.rec .rec-main');
    if ((await rows.count()) === 0) return;
    await rows.first().click();
    await page.locator('.rec-body').first().waitFor({ state: 'visible' });
    const text = await page.locator('.rec-body').first().textContent();
    assertIncludes(text, 'Record');
  });

  await check('activity exports JSON', async () => {
    const download = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
    await page.click('button:has-text("Export JSON")');
    const event = await download;
    assert(event, 'export did not trigger a download');
  });

  await check('activity deletes a record', async () => {
    const rows = page.locator('.rec .rec-main');
    if ((await rows.count()) === 0) return;
    await rows.last().click();
    const del = page.locator('.rec-body .text-btn.danger').last();
    await del.waitFor({ state: 'visible' });
    const before = await page.locator('.rec').count();
    await del.click();
    await settle(700);
    assert((await page.locator('.rec').count()) < before, 'delete did not remove the record');
  });

  /* ---------------- settings ---------------- */
  await check('settings opens from the gear', async () => {
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
    await settle(400); // the previous screen may still be leaving
    assertIncludes(await page.locator('.settings-menu').first().locator('xpath=ancestor::main[1]').locator('.h1').first().textContent(), 'Tune it');
  });

  /* ---------------- Replay upload ---------------- */
  await check('replay receives a v2 record after a skip', async () => {
    await openSettingsSection('Replay & tracking');
    // Configure the Replay server and device token.
    await page.fill('#replay-server', SERVER);
    await page.locator('#replay-server').blur();
    await page.fill('#replay-token', 'test-token');
    await page.locator('#replay-token').blur();
    await settle(500);

    // Play a track, then skip to close its record.
    await settingsBackToMenu();
    await page.click('main.screen.active button[aria-label="Back"]');
    await settle(300);
    await page.click(tab('Library'));
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.track-hit').first().click();
    await settle(1200);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Next track"]');
    await settle(900);
    await page.click('button[aria-label="Close now playing"]');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });

    // Back in Settings, sync and wait until nothing is left waiting.
    await page.click(tab('Home'));
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
    await openSettingsSection('Replay & tracking');
    await page.waitForFunction(
      () => {
        const button = document.querySelector('button.replay-sync');
        return Boolean(button && !button.disabled);
      },
      null,
      { timeout: 10000 },
    );
    await page.click('button.replay-sync');
    await settle(1200);
    if (((await page.locator('.replay-waiting').textContent()) ?? '').trim() !== '0') {
      await page.click('button.replay-sync');
    }
    await page.waitForFunction(
      () => document.querySelector('.replay-waiting')?.textContent?.trim() === '0',
      null,
      { timeout: 15000 },
    );

    const response = await fetch(`${SERVER}/api/events`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert(response.ok, `mock event sink returned ${response.status}`);
    const body = await response.json();
    const records = (body.events || []).filter(
      (event) => event.v === 2 && event.end && event.track && event.track.title,
    );
    assert(records.length > 0, 'the mock received no closed v2 record');
    const record = records[records.length - 1];
    assert(record.deviceInfo?.id, 'record has no deviceInfo.id');
    assert(record.context?.type, 'record has no context.type');
    assert(record.context.type === 'library', `context.type is ${record.context.type}`);
    assert(typeof record.endPositionMs === 'number', 'record has no endPositionMs');
  });

  await check('replay wrong token shows an error and keeps records waiting', async () => {
    await page.fill('#replay-token', 'wrong-token');
    await page.locator('#replay-token').blur();
    await settle(400);

    // Make one more closed record while the token is wrong.
    await settingsBackToMenu();
    await page.click('main.screen.active button[aria-label="Back"]');
    await settle(300);
    await page.click(tab('Library'));
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.track-hit').nth(1).click();
    await settle(1200);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Next track"]');
    await settle(900);
    await page.click('button[aria-label="Close now playing"]');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });

    await page.click(tab('Home'));
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
    await openSettingsSection('Replay & tracking');
    await page.waitForFunction(
      () => {
        const button = document.querySelector('button.replay-sync');
        return Boolean(button && !button.disabled);
      },
      null,
      { timeout: 10000 },
    );
    await page.click('button.replay-sync');
    await page.locator('.replay-error').first().waitFor({ state: 'visible', timeout: 15000 });
    const waiting = Number(((await page.locator('.replay-waiting').textContent()) ?? '').trim());
    assert(waiting >= 1, `waiting records is ${waiting}, expected at least 1`);

    // Restore the right token and let the waiting record through.
    await page.fill('#replay-token', 'test-token');
    await page.locator('#replay-token').blur();
    await page.waitForFunction(
      () => {
        const button = document.querySelector('button.replay-sync');
        return Boolean(button && !button.disabled);
      },
      null,
      { timeout: 10000 },
    );
    await page.click('button.replay-sync');
    await settle(1200);
    if (((await page.locator('.replay-waiting').textContent()) ?? '').trim() !== '0') {
      await page.click('button.replay-sync');
    }
    await page.waitForFunction(
      () => document.querySelector('.replay-waiting')?.textContent?.trim() === '0',
      null,
      { timeout: 15000 },
    );
    await settingsBackToMenu();
  });

  /* ---------------- casting ---------------- */
  await check('cast button opens the Play on sheet', async () => {
    await page.click('button[aria-label="Back"]');
    await settle(300);
    await page.click(tab('Library'));
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.track-hit').first().click();
    await settle(900);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });

    await page.click('button[aria-label="Play on"]');
    const sheet = page.locator('.sheet-panel[aria-label="Play on"]');
    await sheet.waitFor({ state: 'visible', timeout: 10000 });
    assertIncludes(await sheet.textContent(), 'This phone');
    await sheet.locator('.cast-empty').waitFor({ state: 'visible', timeout: 10000 });
    assertIncludes(await sheet.locator('.cast-empty').textContent(), 'No cast devices');

    // Escape closes the sheet (and the now-playing overlay behind it).
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached', timeout: 5000 });
    await settle(700); // Now playing may be animating closed behind the sheet
    const closeNow = page.locator('button[aria-label="Close now playing"]');
    if (await closeNow.isVisible().catch(() => false)) {
      await closeNow.click();
      await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    }

    // Back to Settings for the checks that follow.
    await page.click(tab('Home'));
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  /* ---------------- handoff / remote control ---------------- */
  await check('word-synced lyrics from Replay show the badge and word highlight', async () => {
    // Replay is configured by now; the mock serves word timings for every song.
    await page.click('button[aria-label="Back"]');
    await page.click(tab('Library'));
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.track-hit').first().click();
    await settle(900);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('.np-handle').catch(() => {});
    await page.click('.np-tab:has-text("Lyrics")');
    await page.locator('.lyr-sync').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('.lyr-sync')?.textContent?.includes('Word sync'), null, { timeout: 10000 });
    await page.locator('.lyr').nth(1).click();
    await page.locator('.lyr.on .lyr-word').first().waitFor({ state: 'attached', timeout: 6000 });

    // Poster (word cloud) works on word-synced lyrics: words fill in and the tone flips per line.
    await page.click('button[aria-label="Full-screen lyrics"]');
    await page.locator('.lyr-full').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('.lyr-full-tap').click();
    await settle(200);
    const play = page.locator('.lyr-full-play');
    if ((await play.getAttribute('aria-label')) === 'Play') await play.click();
    await page.locator('.lyr-full-styles button[data-style="poster"]').click();
    await page.locator('.lyr-full.poster').waitFor({ state: 'attached', timeout: 3000 });
    await page.locator('.lyr-poster-word.sung').first().waitFor({ state: 'attached', timeout: 6000 });
    const posterState = () =>
      page.locator('.lyr-full').evaluate((el) => ({
        parity: el.getAttribute('data-poster-parity'),
        line: el.querySelector('[data-poster-line]')?.getAttribute('data-poster-line') ?? null,
      }));
    // The mock song is only 29 s long: jump back to an early line, then reopen Poster to time it.
    await page.keyboard.press('Escape');
    await settle(400);
    await page.locator('.lyr').nth(1).click();
    await page.click('button[aria-label="Full-screen lyrics"]');
    await page.locator('.lyr-full.poster').waitFor({ state: 'attached', timeout: 3000 });
    // Playback can still be settling (cold dev server): make sure it is playing before timing lines.
    if ((await play.getAttribute('aria-label')) === 'Play') await play.click({ force: true });
    await page.waitForFunction(() => document.querySelector('.lyr-full-play')?.getAttribute('aria-label') === 'Pause', null, { timeout: 5000 }).catch(() => undefined);
    const before = await posterState();
    await page
      .waitForFunction(
        (prev) => document.querySelector('.lyr-full [data-poster-line]')?.getAttribute('data-poster-line') !== prev,
        before.line,
        { timeout: 16000 },
      )
      .catch(async (error) => {
        const diag = await page.evaluate(() => ({
          line: document.querySelector('.lyr-full [data-poster-line]')?.getAttribute('data-poster-line'),
          play: document.querySelector('.lyr-full-play')?.getAttribute('aria-label'),
          ms: navigator.mediaSession?.playbackState, title: navigator.mediaSession?.metadata?.title, toast: document.querySelector('.toast')?.textContent,
          audio: [...document.querySelectorAll('audio')].map((a) => [a.currentTime, a.paused, a.duration, a.src.slice(-40)]),
        }));
        throw new Error(`${error.message.split('\n')[0]} ${JSON.stringify({ before, diag })}`);
      });
    const after = await posterState();
    assert(after.parity !== before.parity, `poster tone did not flip (${before.parity} -> ${after.parity})`);
    if (!(await page.locator('.lyr-full-ctl').evaluate((el) => el.classList.contains('show')))) {
      await page.locator('.lyr-full-tap').click();
      await settle(200);
    }
    await page.locator('.lyr-full-styles button[data-style="classic"]').click();
    await page.keyboard.press('Escape');
    await settle(400);
    await page.click('button[aria-label="Close now playing"]');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    // Back to Settings, where the next check starts.
    await page.click(tab('Home'));
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('request word sync from the song menu reaches Done in Settings', async () => {
    // Replay is configured and the previous check left us on Settings.
    await page.click('button[aria-label="Back"]');
    await page.click(tab('Library'));
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
    // "Raster" is the mock song without word sync; synced songs don't offer the request.
    const title = 'Raster';
    const row = page.locator('.track-hit', { hasText: title }).first();
    await row.scrollIntoViewIfNeeded();

    await longPress(page.locator('.track-hit').first());
    let panel0 = page.locator('.sheet-wrap.open .sheet-panel');
    await panel0.waitFor({ state: 'visible', timeout: 10000 });
    await settle(800);
    assert(
      (await panel0.locator('.menu-actions button:has-text("Request word sync")').count()) === 0,
      'word-synced song still offers Request word sync',
    );
    await page.keyboard.press('Escape');
    await panel0.waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined);

    await longPress(row);
    const panel = page.locator('.sheet-wrap.open .sheet-panel');
    await panel.waitFor({ state: 'visible', timeout: 10000 });
    await panel.locator('.menu-actions button:has-text("Request word sync")').waitFor({ state: 'visible', timeout: 5000 });
    await panel.locator('.menu-actions button:has-text("Request word sync")').click();
    await panel.waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined);

    // The request lives in Settings → Lyrics → Word sync, which refreshes every 5 s.
    await page.click(tab('Home'));
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Settings"]');
    await openSettingsSection('Lyrics');
    const card = page.locator('.word-sync-card');
    await card.waitFor({ state: 'visible', timeout: 10000 });
    await page
      .locator('.word-sync-card .word-sync-row', { hasText: title })
      .first()
      .waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForFunction(
      (songTitle) => {
        const rows = Array.from(document.querySelectorAll('.word-sync-card .word-sync-row'));
        const row = rows.find((el) => (el.textContent ?? '').includes(songTitle));
        return Boolean(row && /Done/.test(row.textContent ?? ''));
      },
      title,
      { timeout: 20000 },
    );
    // Stay on Settings: the next check starts here.
    await settingsBackToMenu();
  });

  await check('album menu requests word sync for the whole album', async () => {
    await page.click('button[aria-label="Back"]');
    await page.click(tab('Library'));
    await page.click(segment('Albums'));
    await page.locator('button.gcard[aria-label^="Halftone by"]').click();
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
    await noToasts();
    await page.click('button[aria-label="Album actions"]');
    await page.click('.sheet-wrap.open .menu-actions button:has-text("Request word sync")');
    await page.waitForFunction(
      () => [...document.querySelectorAll('.toast')].some((el) => /Word sync:/.test(el.textContent ?? '')),
      null,
      { timeout: 10000 },
    );
    // Halftone has two songs: Halftone (synced in the mock) and Raster (requested earlier).
    const text = (await toastTexts()).find((t) => t.includes('Word sync:')) ?? '';
    assertIncludes(text, 'already synced');
    await page.click(tab('Home'));
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('devices sheet lists another session', async () => {
    const track = (id, title, artist, album, albumId, durationMs) => ({
      id,
      title,
      artist,
      album,
      albumId,
      coverArt: albumId,
      durationMs,
      streamUrl: `${SERVER}/rest/stream?u=demo&t=qa&s=qa&v=1.16.1&c=replay-player&f=json&id=${id}`,
      coverUrl: `${SERVER}/rest/getCoverArt?u=demo&t=qa&s=qa&v=1.16.1&c=replay-player&f=json&id=${albumId}`,
    });
    const undertow = track('s-5', 'Undertow', 'Helen Sun', 'Low Tide', 'al-2', 24000);
    const paperRooms = track('s-6', 'Paper Rooms', 'The Quiet Hours', 'Paper Rooms', 'al-3', 33000);

    // Wait until this browser has published its own session (2 s debounce + request).
    const deadline = Date.now() + 15000;
    let selfReady = false;
    while (Date.now() < deadline) {
      const body = await (await fetch(`${SERVER}/__mock/sessions`)).json();
      if ((body.sessions || []).some((session) => session.deviceId === 'mock-self')) {
        selfReady = true;
        break;
      }
      await page.waitForTimeout(250);
    }
    assert(selfReady, 'this browser never published a session to the mock');

    // A fake computer playing Undertow, 8 s in.
    const injected = await fetch(`${SERVER}/__mock/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'fake-pc',
        deviceName: 'QA Desktop',
        kind: 'desktop',
        playing: true,
        positionMs: 8000,
        positionAt: Date.now(),
        shuffle: false,
        repeat: 'off',
        speed: 1,
        index: 0,
        current: undertow,
        queue: [undertow, paperRooms],
      }),
    });
    assert(injected.ok, `mock session injection returned ${injected.status}`);

    // Get some local playback going so the Now playing header is available.
    await page.click('button[aria-label="Back"]');
    await settle(300);
    await page.click(tab('Library'));
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.track-hit').first().click();
    await settle(900);
    await page.click('.mini-open');
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });

    await page.click('button[aria-label="Devices"]');
    const sheet = page.locator('.sheet-panel[aria-label="Devices"]');
    await sheet.waitFor({ state: 'visible', timeout: 10000 });
    const row = sheet.locator('.device-session', { hasText: 'QA Desktop' }).first();
    await row.waitFor({ state: 'visible', timeout: 10000 });
    assertIncludes(await row.textContent(), 'Undertow', 'Devices sheet does not show the fake track');
  });

  await check('continue here takes over the other session', async () => {
    const sheet = page.locator('.sheet-panel[aria-label="Devices"]');
    const row = sheet.locator('.device-session', { hasText: 'QA Desktop' }).first();
    await row.locator('button:has-text("Continue here")').click();
    // The takeover fetches the sessions first; in the browser that request can queue behind the
    // audio stream and the long-poll on the same mock host, so wait for the result, not a fixed time.
    await page.waitForFunction(
      () => [...document.querySelectorAll('.np-title, .mini-title')].some((el) => el.textContent?.includes('Undertow')),
      null,
      { timeout: 15000 },
    ).catch(() => {});
    await page.locator('.now-panel').waitFor({ state: 'visible', timeout: 10000 });
    const takenTitle = await npTitle();
    assertIncludes(takenTitle, 'Undertow', `takeover did not start the other session track (title: ${takenTitle})`);
    const position = await seekValue();
    assert(position >= 3000, `takeover position is ${position} ms, expected the remote position`);
  });

  await check('remote pause command pauses this device', async () => {
    const response = await fetch(`${SERVER}/api/sessions/mock-self/commands`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'pause' }),
    });
    assert(response.ok, `queueing the pause command returned ${response.status}`);
    await page.waitForFunction(
      () => document.querySelector('button.playbtn')?.getAttribute('aria-label') === 'Play',
      null,
      { timeout: 25000 },
    );

    // Back to Settings for the checks that follow.
    await page.click('button[aria-label="Close now playing"]');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    await page.click(tab('Home'));
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Settings"]');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  /* ---------------- stats ---------------- */
  await check('stats overview shows listening time and coverage', async () => {
    await page.click('button[aria-label="Back"]');
    await page.locator('nav.tabbar').waitFor({ state: 'visible', timeout: 10000 });
    await page.click(tab('Activity'));
    await page.click('.seg[aria-label="Activity view"] .segbtn:has-text("Stats")');
    await page.locator('.stats-panel').waitFor({ state: 'visible', timeout: 10000 });
    const listened = ((await page.locator('.st-kpi').nth(0).textContent()) ?? '').trim();
    assert(/\d/.test(listened), `overview has no listening time: "${listened}"`);
    const streams = ((await page.locator('.st-kpi').nth(1).textContent()) ?? '').trim();
    assert(/\d/.test(streams), `overview has no stream count: "${streams}"`);
    const coverage = ((await page.locator('.st-coverage').first().textContent()) ?? '').trim();
    assertIncludes(coverage, 'Based on');
    const link = page.locator('a.st-open').first();
    await link.waitFor({ state: 'visible', timeout: 5000 });
    assertIncludes(await link.getAttribute('href'), SERVER, 'Open in Replay does not point at the configured server');
  });

  await check('stats period switches and persists', async () => {
    const period = page.locator('.seg[aria-label="Stats period"]');
    await period.locator('.segbtn', { hasText: 'Month' }).click();
    await settle(300);
    const stored = await page.evaluate(() => localStorage.getItem('rp.statsPeriod.v1'));
    assert(stored === 'month', `period is "${stored}" in localStorage`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('nav.tabbar').waitFor({ state: 'visible', timeout: 15000 });
    if ((await page.locator('.stats-panel').count()) === 0) {
      await page.click(tab('Activity'));
      await page.click('.seg[aria-label="Activity view"] .segbtn:has-text("Stats")');
    }
    await page.locator('.stats-panel').waitFor({ state: 'visible', timeout: 10000 });
    const active = ((await page.locator('.seg[aria-label="Stats period"] .segbtn.on').textContent()) ?? '').trim();
    assertIncludes(active, 'Month');
  });

  await check('stats skip section shows the recorded skip', async () => {
    await page.locator('.st-group-chip', { hasText: 'Skips' }).click();
    await page.locator('.st-skips').waitFor({ state: 'visible', timeout: 10000 });
    const rate = ((await page.locator('.st-skip-rate').first().textContent()) ?? '').trim();
    assertIncludes(rate, '%');
    const total = Number(
      ((await page.locator('.st-skip-total').first().textContent()) ?? '').replace(/\D+/g, ''),
    );
    assert(total >= 1, `skip section counts ${total} skips, expected at least 1`);
    assert(
      (await page.locator('.st-skip-hist .st-hist-row').count()) === 4,
      'skip histogram does not have four buckets',
    );
    assert(
      (await page.locator('.st-skips .st-row').count()) >= 1,
      'no most-skipped song row',
    );
  });

  await check('stats group switches and persists', async () => {
    await page.locator('.st-group-chip', { hasText: 'Habits' }).click();
    await settle(250);
    const stored = await page.evaluate(() => localStorage.getItem('rp.statsGroup.v1'));
    assert(stored === 'habits', `group is "${stored}" in localStorage`);
    const active = ((await page.locator('.st-group-chip.on').textContent()) ?? '').trim();
    assertIncludes(active, 'Habits');
    assert(
      (await page.locator('.st-groups .h2', { hasText: 'Attention' }).count()) === 1,
      'Habits group did not render the attention card',
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('nav.tabbar').waitFor({ state: 'visible', timeout: 15000 });
    if ((await page.locator('.stats-panel').count()) === 0) {
      await page.click(tab('Activity'));
      await page.click('.seg[aria-label="Activity view"] .segbtn:has-text("Stats")');
    }
    await page.locator('.stats-panel').waitFor({ state: 'visible', timeout: 10000 });
    const restored = ((await page.locator('.st-group-chip.on').textContent()) ?? '').trim();
    assertIncludes(restored, 'Habits');
    await page.locator('.st-group-chip', { hasText: 'Overview' }).click();
  });

  // Back to Settings for the download-manager checks below.
  await page.click(tab('Home'));
  await page.click('button[aria-label="Settings"]');
  await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
  await openSettingsSection('Downloads');

  /* ---------------- download manager ---------------- */
  await check('download manager opens with a storage summary', async () => {
    await page.click('button[aria-label="Manage downloads"]');
    await page.locator('.dl-summary').waitFor({ state: 'visible', timeout: 10000 });
    await settle(350);
    const used = ((await page.locator('.dl-used').textContent()) ?? '').trim();
    assert(/\d/.test(used), `storage used is missing: "${used}"`);
    const count = ((await page.locator('.dl-count').textContent()) ?? '').trim();
    assertIncludes(count, 'song', `song count label: "${count}"`);
    await page.click('button[aria-label="Back"]');
    await page.locator('.settings-card').first().waitFor({ state: 'visible', timeout: 10000 });
    await settingsBackToMenu();
  });

  await check('downloading an album lists it with a size', async () => {
    await settle(350);
    await page.click('button[aria-label="Back"]');
    await settle(350);
    await page.click(tab('Home'));
    await settle(300);
    await page.click(tab('Library'));
    await settle(300);
    await page.click(segment('Albums'));
    await page.locator('button.gcard[aria-label^="Low Tide by"]').click();
    await page.locator('.album-title').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Album actions"]');
    await page.click('.sheet-wrap.open .menu-actions button:has-text("Download")');
    await settle(400);
    await page.click('button[aria-label="Back"]');
    await settle(350);
    await page.click(tab('Home'));
    await settle(300);
    await page.click('button[aria-label="Settings"]');
    await openSettingsSection('Downloads');
    await page.click('button[aria-label="Manage downloads"]');
    await page.locator('.dl-summary').waitFor({ state: 'visible', timeout: 10000 });
    await page.click(segment('Albums'));
    const group = page.locator('.dl-group', { hasText: 'Low Tide' }).first();
    await group.waitFor({ state: 'visible', timeout: 15000 });
    const text = ((await group.textContent()) ?? '').trim();
    assertIncludes(text, 'Low Tide');
    assert(/\d+(\.\d+)?\s*(B|kB|MB|GB)/i.test(text), `album group shows no size: "${text}"`);
    await page.click('button[aria-label="Back"]');
    await page.locator('.settings-card').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('removing a downloaded song removes it from the list', async () => {
    await page.click('button[aria-label="Manage downloads"]');
    await page.locator('.dl-summary').waitFor({ state: 'visible', timeout: 10000 });
    await page.click(segment('Songs'));
    await page.waitForFunction(
      () => /Idle/.test(document.querySelector('.dl-active .mini-note')?.textContent ?? ''),
      null,
      { timeout: 15000 },
    );
    const rows = page.locator('.dl-row');
    await rows.first().waitFor({ state: 'visible', timeout: 10000 });
    const before = await rows.count();
    assert(before > 0, 'no downloaded songs to remove');
    const title = ((await rows.first().locator('.track-title').textContent()) ?? '').trim();
    await page.click(`button[aria-label="Remove download ${title}"]`);
    await settle(700);
    assert((await rows.count()) === before - 1, 'removing a download did not shrink the song list');
    const text = ((await page.locator('.dl-summary').textContent()) ?? '').trim();
    assert(/\d/.test(text), 'storage summary lost its numbers after removal');
    await page.click('button[aria-label="Back"]');
    await page.locator('.settings-card').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('following a playlist lists it in the manager', async () => {
    await page.click('button[aria-label="Manage downloads"]');
    await page.locator('.dl-summary').waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button:has-text("Add playlist")');
    const sheet = page.locator('.sheet-panel[aria-label="Follow playlists"]');
    await sheet.waitFor({ state: 'visible', timeout: 10000 });
    await sheet.locator('button.pl-row', { hasText: 'Empty Shelf' }).first().click();
    await settle(700);
    const followed = page.locator('.dl-follow', { hasText: 'Empty Shelf' }).first();
    await followed.waitFor({ state: 'visible', timeout: 10000 });
    const text = ((await followed.textContent()) ?? '').trim();
    assertIncludes(text, 'Playlist');
    assertIncludes(text, 'song');
    // Picking keeps the sheet open so several playlists can be followed in a row, but the
    // picked row is checked and disabled; close the sheet for the next steps.
    const picked = sheet.locator('button.pl-row', { hasText: 'Empty Shelf' }).first();
    assert(await picked.isDisabled(), 'picked playlist row is not disabled');
    await page.keyboard.press('Escape');
    await settle(300);
  });

  await check('check now downloads songs added to a followed playlist', async () => {
    const authQuery = 'u=demo&t=qa&s=qa&v=1.16.1&c=replay-player&f=json';
    const update = await fetch(
      `${SERVER}/rest/updatePlaylist?${authQuery}&playlistId=pl-3&songIdToAdd=s-13`,
    );
    const body = await update.json();
    assert(body?.['subsonic-response']?.status === 'ok', 'mock updatePlaylist did not return ok');
    // The follow above starts its own check; "Check now" is disabled until that finishes.
    const checkNow = page.locator('button:has-text("Check now")');
    await page.waitForFunction(
      () => {
        const b = [...document.querySelectorAll('button')].find((el) => el.textContent?.includes('Check now'));
        return Boolean(b && !b.disabled);
      },
      null,
      { timeout: 15000 },
    );
    await checkNow.click();
    await settle(1200);
    await page.click(segment('Songs'));
    // Generous: in the browser the download shares the 6-connections-per-host limit with the
    // audio stream and the session long-poll on the same mock server.
    await page.locator('.dl-row', { hasText: 'Late Ferry' }).first().waitFor({
      state: 'visible',
      timeout: 40000,
    });
    await page.click('button[aria-label="Back"]');
    await page.locator('.settings-card').first().waitFor({ state: 'visible', timeout: 10000 });
    await settingsBackToMenu();
  });

  await check('settings toggles and selects', async () => {
    await openSettingsSection('Replay & tracking');
    const scrobble = page.locator('button[aria-label="Send Navidrome scrobbles"]');
    const before = await scrobble.getAttribute('aria-checked');
    await scrobble.click();
    await settle(250);
    assert((await scrobble.getAttribute('aria-checked')) !== before, 'scrobble switch did not change');
    await scrobble.click();

    await page.fill('#scrobble-percent', '42');
    await page.locator('#scrobble-percent').blur();
    await page.fill('#scrobble-max', '180');
    await page.locator('#scrobble-max').blur();

    await openSettingsSection('Downloads');
    const wifi = page.locator('button[aria-label="Download on Wi-Fi only"]');
    const wifiBefore = await wifi.getAttribute('aria-checked');
    await wifi.click();
    await settle(250);
    assert((await wifi.getAttribute('aria-checked')) !== wifiBefore, 'wifi switch did not change');
    await wifi.click();
    await page.selectOption('#storage-limit', String(1024 ** 3));

    await openSettingsSection('Playback');
    await page.selectOption('#rg', 'album');
    await settle(300);
    await page.selectOption('#wifi-format', 'mp3-192');
    await page.selectOption('#mobile-format', 'opus-96');
    await page.fill('#preamp', '-3');
    await page.locator('#preamp').blur();
    await settle(400);
  });

  await check('app updates card shows version and checks', async () => {
    // The web fallback never offers an update, but the card and the Check button must work.
    await openSettingsSection('App updates');
    const card = page.locator('.settings-card').filter({ hasText: 'App updates' }).first();
    await card.waitFor({ state: 'visible', timeout: 10000 });
    const version = ((await card.locator('.app-update-version').textContent()) ?? '').trim();
    assert(/\d+\.\d+/.test(version), `app updates card has no version: "${version}"`);
    await card.locator('.app-update-check').click();
    await settle(800);
    const status = ((await card.locator('.app-update-status').textContent()) ?? '').trim();
    assert(status.length > 0, 'app update check left no status text');
    assert(!/could not check|error/i.test(status), `app update check failed: ${status}`);
  });

  await check('device name saves', async () => {
    await openSettingsSection('Account');
    await page.fill('#device-name', 'QA phone');
    await page.locator('#device-name').blur();
    await settle(400);
    assert((await page.locator('.toast').allTextContents()).some((text) => /saved/i.test(text)), 'no save toast');
  });

  await check('pending scrobbles check', async () => {
    await openSettingsSection('Replay & tracking');
    await page.getByRole('button', { name: 'Check', exact: true }).click();
    await settle(400);
  });

  await check('diagnostics screen shows captured events', async () => {
    await settingsBackToMenu();
    await page.click('button[aria-label="Open diagnostics"]');
    await page.locator('.diag-list, .empty').first().waitFor({ state: 'visible', timeout: 10000 });
    await page.click('button[aria-label="Refresh diagnostics"]');
    await settle(600);
    const lines = await page.locator('.diag-line').allTextContents();
    assert(lines.length > 0, 'diagnostics log is empty after a rejected download');
    const text = lines.join('\n');
    assert(/web download|ReplayPlayer\.download rejected|cover failed|window\.error/.test(text), `no captured event in: ${text.slice(0, 400)}`);
  });

  await check('diagnostics copy all', async () => {
    await page.click('button:has-text("Copy all")');
    await settle(400);
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    assert(clip.length > 0, 'clipboard is empty');
  });

  await check('diagnostics battery breakdown', async () => {
    const battery = page.locator('section[aria-label="Battery"]');
    await battery.waitFor({ state: 'visible', timeout: 10000 });
    const text = (await battery.textContent()) ?? '';
    assert(/CPU/.test(text), 'Battery section has no CPU row');
    assert(/app running/i.test(text), 'Battery section has no running-time row');
    assert(/Likely cause/.test(text), 'Battery section has no likely-cause line');
  });

  await check('diagnostics copy battery report', async () => {
    await page.click('button:has-text("Copy report")');
    await settle(400);
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    assert(/Battery report/.test(clip), `battery report missing: ${clip.slice(0, 200)}`);
  });

  await check('diagnostics clear', async () => {
    await page.click('button:has-text("Clear")');
    await settle(500);
    const text = await page.locator('main.screen.active').textContent();
    assertIncludes(text, 'Nothing logged yet.');
  });

  await page.click('button[aria-label="Back"]');
  await settle(300);
  await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });

  await check('logout', async () => {
    await openSettingsSection('Account');
    await page.click('button:has-text("Log out")');
    await page.locator('.login-form').waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('login again restores the session', async () => {
    await page.fill('input[autocomplete="url"]', SERVER);
    await page.fill('input[autocomplete="username"]', 'demo');
    await page.fill('input[autocomplete="current-password"]', 'hunter2');
    await page.click('button[type="submit"]');
    await page.locator('.settings-card, .home-hero').first().waitFor({ state: 'visible', timeout: 15000 });
    // Logout keeps the route it was on (Settings → Account); getting back to Home must still work.
    await settingsBackToMenu();
    await page.click('button[aria-label="Back"]');
    await settle(400);
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.cont').waitFor({ state: 'visible', timeout: 10000 });
  });

  /* ---------------- diagnostics dump ---------------- */
  try {
    await page.click(tab('Home'));
    await page.click('button[aria-label="Settings"]');
    await page.click('button[aria-label="Open diagnostics"]');
    await page.click('button[aria-label="Refresh diagnostics"]');
    await settle(600);
    const lines = await page.locator('.diag-line').allTextContents();
    writeFileSync('/tmp/opencode/diagnostics.txt', lines.join('\n'));
  } catch (error) {
    console.log('could not dump diagnostics:', error instanceof Error ? error.message : error);
  }

  writeFileSync('/tmp/opencode/qa-console.txt', consoleLines.join('\n'));

  /* ---------------- desktop shell (stub bridge) ---------------- */
  const desktopContext = await browser.newContext({
    viewport: { width: 1366, height: 800 },
    deviceScaleFactor: 1,
    hasTouch: false,
  });
  await desktopContext.addInitScript(() => {
    const kv = new Map();
    const secrets = new Map();
    const records = [];
    const downloads = new Map();
    const downloadListeners = new Set();
    const emitDownload = (payload) => {
      for (const listener of downloadListeners) {
        try {
          listener(payload);
        } catch {
          /* ignore */
        }
      }
    };
    const castDeviceListeners = new Set();
    const castStatusListeners = new Set();
    const castDevice = { id: 'qa-dlna-1', name: 'QA Living Room', type: 'dlna', model: 'Mock Renderer' };
    let castActive = false;
    let castPlaying = false;
    let castIndex = 0;
    let castPositionMs = 0;
    let castDurationMs = 180000;
    let castVolume = 40;
    let castTracks = [];
    window.__qaCastControls = [];
    const castStatus = (extra = {}) => ({
      active: castActive,
      deviceName: castDevice.name,
      type: 'dlna',
      playing: castPlaying,
      positionMs: castPositionMs,
      durationMs: castDurationMs,
      index: castIndex,
      volume: castVolume,
      ...extra,
    });
    const emitCastStatus = (extra = {}) => {
      const payload = castStatus(extra);
      for (const listener of castStatusListeners) {
        try {
          listener(payload);
        } catch {
          /* ignore */
        }
      }
      return payload;
    };
    const emitCastDevices = (devices, scanning) => {
      for (const listener of castDeviceListeners) {
        try {
          listener({ devices, scanning });
        } catch {
          /* ignore */
        }
      }
    };
    window.replayDesktop = {
      isDesktop: true,
      platformInfo: async () => ({
        platform: 'linux',
        arch: 'x64',
        version: '1.0.0',
        osRelease: '6.8.0-qa',
        model: 'QA Desktop',
        kind: 'desktop',
      }),
      setTitle: async () => true,
      openExternal: async () => true,
      setCloseToTray: async () => true,
      download: async (options) => {
        const ext = options.ext || 'mp3';
        const entry = {
          id: options.id,
          path: `media://library/${options.id}.${ext}`,
          coverPath: options.coverUrl ? `media://library/${options.id}.cover.jpg` : null,
          size: 2048,
          addedAt: new Date().toISOString(),
          ext,
          meta: options.meta || {},
          status: 'done',
        };
        setTimeout(() => {
          emitDownload({ id: options.id, bytes: 1024, total: 2048, state: 'downloading' });
        }, 10);
        setTimeout(() => {
          downloads.set(options.id, entry);
          emitDownload({
            id: options.id,
            bytes: 2048,
            total: 2048,
            state: 'done',
            path: entry.path,
            coverPath: entry.coverPath ?? undefined,
            size: entry.size,
          });
        }, 40);
        return { id: options.id, state: 'queued' };
      },
      cancelDownload: async (id) => {
        emitDownload({ id, bytes: 0, total: 0, state: 'cancelled' });
        return true;
      },
      deleteDownloads: async (ids) => {
        for (const id of ids) {
          downloads.delete(id);
          emitDownload({ id, bytes: 0, total: 0, state: 'deleted' });
        }
        return { removed: ids.length };
      },
      listDownloads: async () => [...downloads.values()],
      downloadUsage: async () => ({
        usedBytes: [...downloads.values()].reduce((sum, entry) => sum + entry.size, 0),
        freeBytes: 100000000,
      }),
      onDownloadProgress: (callback) => {
        downloadListeners.add(callback);
        return () => downloadListeners.delete(callback);
      },
      kvGet: async (key) => (kv.has(key) ? kv.get(key) : null),
      kvSet: async (key, value) => {
        kv.set(key, value);
        return true;
      },
      kvDelete: async (key) => {
        kv.delete(key);
        return true;
      },
      appendRecord: async (record) => {
        const at = records.findIndex((entry) => entry.id === record.id);
        if (at >= 0) records[at] = record;
        else records.push(record);
        return record;
      },
      updateRecord: async (id, patch) => {
        const at = records.findIndex((entry) => entry.id === id);
        if (at < 0) return null;
        records[at] = { ...records[at], ...patch, id };
        return records[at];
      },
      listRecords: async (options = {}) => {
        const limit = options.limit ?? 200;
        return records
          .slice()
          .sort((a, b) => String(b.start).localeCompare(String(a.start)))
          .slice(0, limit);
      },
      markUploaded: async (ids) => {
        let updated = 0;
        for (const id of ids) {
          const at = records.findIndex((entry) => entry.id === id);
          if (at >= 0) {
            records[at] = { ...records[at], localSynced: true };
            delete records[at].localUploadError;
            updated++;
          }
        }
        return { updated };
      },
      secretSet: async (name, value) => {
        secrets.set(name, value);
        return { encrypted: false };
      },
      secretGet: async (name) => secrets.get(name) ?? null,
      secretsInfo: async () => ({ encrypted: false }),
      postEvents: async () => ({ status: 200, json: { accepted: 0, duplicates: 0, rejected: [] } }),
      healthz: async () => ({ status: 404, ok: false }),
      castDiscoverStart: async () => {
        setTimeout(() => emitCastDevices([castDevice], false), 30);
        return { devices: [castDevice], scanning: true };
      },
      castDiscoverStop: async () => true,
      castStart: async (options) => {
        castActive = true;
        castPlaying = true;
        castIndex = options.index || 0;
        castPositionMs = options.positionMs || 0;
        castTracks = options.items || [];
        castDurationMs = castTracks[castIndex]?.durationMs || 180000;
        window.__qaCastStart = options;
        setTimeout(() => emitCastStatus(), 20);
        return emitCastStatus();
      },
      castControl: async (options) => {
        window.__qaCastControls.push(options.action);
        switch (options.action) {
          case 'play':
            castPlaying = true;
            break;
          case 'pause':
            castPlaying = false;
            break;
          case 'seek':
            castPositionMs = Number(options.value) || 0;
            break;
          case 'next':
            if (castIndex + 1 < castTracks.length) castIndex += 1;
            castPositionMs = 0;
            break;
          case 'previous':
            castIndex = Math.max(0, castIndex - 1);
            castPositionMs = 0;
            break;
          case 'skipTo':
            castIndex = Math.max(0, Math.min(castTracks.length - 1, Number(options.value) || 0));
            castPositionMs = 0;
            break;
          case 'volume':
            castVolume = Number(options.value) || 0;
            break;
          case 'stop':
            castActive = false;
            castPlaying = false;
            break;
          default:
            break;
        }
        setTimeout(() => emitCastStatus(), 10);
        return castStatus();
      },
      onCastDevices: (callback) => {
        castDeviceListeners.add(callback);
        return () => castDeviceListeners.delete(callback);
      },
      onCastStatus: (callback) => {
        castStatusListeners.add(callback);
        return () => castStatusListeners.delete(callback);
      },
      onMediaKey: () => () => undefined,
      onTrayAction: () => () => undefined,
    };
  });
  const desktopPage = await desktopContext.newPage();
  desktopPage.setDefaultTimeout(8000);
  desktopPage.on('pageerror', (error) => console.log(`[desktop pageerror] ${error.message}`));
  desktopPage.on('dialog', (dialog) => void dialog.accept());
  page = desktopPage;

  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });

  await check('desktop shell: sidebar and player bar render', async () => {
    await page.locator('.login-form').waitFor({ state: 'visible', timeout: 10000 });
    await page.fill('input[autocomplete="url"]', SERVER);
    await page.fill('input[autocomplete="username"]', 'demo');
    await page.fill('input[autocomplete="current-password"]', 'hunter2');
    await page.click('button[type="submit"]');
    await page.locator('.home-hero').waitFor({ state: 'visible', timeout: 15000 });
    assert(await page.locator('.app-shell.desktop').isVisible(), 'desktop layout class missing');
    assert(await page.locator('nav.desktop-sidebar').isVisible(), 'sidebar missing');
    assert(await page.locator('.desktop-player').isVisible(), 'player bar missing');
  });

  await check('desktop layout: sidebar opens Library and plays a row', async () => {
    await page.click('nav.desktop-sidebar .side-item:has-text("Library")');
    await page.locator('main.screen.active').last().waitFor({ state: 'visible' });
    await settle(400);
    await page.click(segment('Tracks'));
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 15000 });
    const title = ((await page.locator('.track-hit .track-title').first().textContent()) ?? '').trim();
    await page.locator('.track-hit').first().click();
    await page.waitForFunction(
      () => {
        const text = document.querySelector('.desktop-player .dp-title')?.textContent ?? '';
        return text.trim().length > 0 && text.trim() !== 'Nothing playing';
      },
      null,
      { timeout: 10000 },
    );
    assert(
      (await page.locator('.desktop-player .dp-title').textContent()).includes(title),
      'player bar did not show the played track',
    );
  });

  await check('desktop layout: player bar play/pause works', async () => {
    const button = page.locator('.desktop-player .dp-play');
    await page.waitForFunction(
      () => document.querySelector('.desktop-player .dp-play')?.getAttribute('aria-label') === 'Pause',
      null,
      { timeout: 10000 },
    );
    await button.click();
    await page.waitForFunction(
      () => document.querySelector('.desktop-player .dp-play')?.getAttribute('aria-label') === 'Play',
      null,
      { timeout: 5000 },
    );
    await button.click();
    await page.waitForFunction(
      () => document.querySelector('.desktop-player .dp-play')?.getAttribute('aria-label') === 'Pause',
      null,
      { timeout: 5000 },
    );
  });

  await check('desktop layout: mediaSession metadata is set', async () => {
    const metadata = await page.evaluate(() => {
      const data = navigator.mediaSession?.metadata;
      return data ? { title: data.title, artist: data.artist, album: data.album } : null;
    });
    assert(metadata && metadata.title, 'mediaSession metadata has no title');
    assert(metadata.artist, 'mediaSession metadata has no artist');
  });

  await check('desktop layout: Now playing uses stacked right-side panels', async () => {
    await page.click('.desktop-player .dp-open');
    await page.locator('.now-panel').first().waitFor({ state: 'visible', timeout: 10000 });
    assert(
      (await page.locator('.now-panel .np-details, .now-panel .np-controls').count()) === 2,
      'expected two stacked panels',
    );
    assert(await page.locator('.np-details .np-tabs').isVisible(), 'details tabs are not visible');
    assert(await page.locator('.np-controls').isVisible(), 'controls panel is not visible');

    await settle(600); // let the open animation finish before measuring
    const details = await page.locator('.np-details').boundingBox();
    const controls = await page.locator('.np-controls').boundingBox();
    assert(details && controls, 'now playing panel has no box');
    assert(details.width >= 340 && details.width <= 420, `panel width is ${details.width}, expected ~380`);
    assert(controls.width >= 340 && controls.width <= 420, `controls width is ${controls.width}, expected ~380`);
    assert(details.x > 800 && controls.x > 800, 'panels are not on the right');
    assert(
      controls.y >= details.y + details.height - 1,
      `controls panel is not below the details panel (${controls.y} < ${details.y + details.height})`,
    );
    assert(await page.locator('.now-art').isVisible(), 'cover is not visible');

    const seek = page.locator('.np-controls .np-progress .seek');
    assert(await seek.isVisible(), 'seek bar is not visible in the controls panel');
    const seekBox = await seek.boundingBox();
    assert(seekBox && seekBox.width > 200, 'seek bar has no usable width');

    const play = page.locator('.np-controls .playbtn');
    await page.waitForFunction(
      () => document.querySelector('.np-controls .playbtn')?.getAttribute('aria-label') === 'Pause',
      null,
      { timeout: 10000 },
    );
    await play.click();
    await page.waitForFunction(
      () => document.querySelector('.np-controls .playbtn')?.getAttribute('aria-label') === 'Play',
      null,
      { timeout: 5000 },
    );
    await play.click();
    await page.waitForFunction(
      () => document.querySelector('.np-controls .playbtn')?.getAttribute('aria-label') === 'Pause',
      null,
      { timeout: 5000 },
    );

    const plate = page.locator('.now-plate');
    assert(await plate.isVisible(), 'accent plate is not visible');
    const plateBox = await plate.boundingBox();
    assert(plateBox, 'accent plate has no box');
    assert(plateBox.width >= 390 && plateBox.width <= 420, `plate width is ${plateBox.width}, expected ~404`);
    assert(
      plateBox.x + plateBox.width >= 1350,
      `plate does not reach the right edge (x=${plateBox.x}, right=${plateBox.x + plateBox.width})`,
    );

    assert(await page.locator('.np-controls .np-volume-range').isVisible(), 'volume control is not visible');
    await page.keyboard.press('Escape');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    assert(await page.locator('.desktop-player').isVisible(), 'player bar disappeared after closing Now playing');
  });

  await check('desktop layout: docked panel replaces the player bar', async () => {
    await page.click('nav.desktop-sidebar .side-item:has-text("Settings")');
    await page.locator('.settings-menu').first().waitFor({ state: 'visible', timeout: 10000 });
    await openSettingsSection('Desktop');
    await page.selectOption('#desktop-layout', 'docked');
    await settle(300);

    await page.locator('.docked-player').waitFor({ state: 'visible', timeout: 10000 });
    assert((await page.locator('.desktop-player').count()) === 0, 'player bar is still mounted');
    assert(await page.locator('.docked-player .np-controls').isVisible(), 'docked controls are not visible');
    assert(await page.locator('.docked-player .np-details').isVisible(), 'docked details are not visible');
    assert(
      ((await page.locator('.docked-player .np-tab.on').textContent()) ?? '').trim() === 'Queue',
      'docked panel did not open on Queue',
    );

    const play = page.locator('.docked-player .np-controls .playbtn');
    await page.waitForFunction(
      () =>
        document.querySelector('.docked-player .np-controls .playbtn')?.getAttribute('aria-label') ===
        'Pause',
      null,
      { timeout: 10000 },
    );
    await play.click();
    await page.waitForFunction(
      () =>
        document.querySelector('.docked-player .np-controls .playbtn')?.getAttribute('aria-label') ===
        'Play',
      null,
      { timeout: 5000 },
    );
    await play.click();
    await page.waitForFunction(
      () =>
        document.querySelector('.docked-player .np-controls .playbtn')?.getAttribute('aria-label') ===
        'Pause',
      null,
      { timeout: 5000 },
    );

    await page.click('.docked-player button[aria-label="Open Now playing"]');
    await page.locator('.now-panel').first().waitFor({ state: 'visible', timeout: 10000 });
    assert((await page.locator('.docked-player').count()) === 0, 'docked column stayed behind Now playing');
    await page.keyboard.press('Escape');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
    await page.locator('.docked-player').waitFor({ state: 'visible', timeout: 10000 });

    await page.selectOption('#desktop-layout', 'bar');
    await settle(300);
    await page.locator('.desktop-player').waitFor({ state: 'visible', timeout: 10000 });
    assert((await page.locator('.docked-player').count()) === 0, 'docked column stayed after switching back');

    // Back to the library so the checks that follow still have track rows to work with.
    await page.click('nav.desktop-sidebar .side-item:has-text("Library")');
    await page.locator('.track-hit').first().waitFor({ state: 'visible', timeout: 10000 });
  });

  await check('desktop layout: casting shows Playing on and routes play/pause', async () => {
    await page.click('.desktop-player button[aria-label="Play on"]');
    const deviceRow = page.locator('.cast-row', { hasText: 'QA Living Room' });
    await deviceRow.waitFor({ state: 'visible', timeout: 5000 });
    await deviceRow.click();
    await page.waitForFunction(
      () => window.__qaCastStart && window.__qaCastStart.items.length > 0,
      null,
      { timeout: 5000 },
    );
    await page.click('.desktop-player .dp-open');
    await page.locator('.np-cast').waitFor({ state: 'visible', timeout: 5000 });
    assertIncludes(await page.locator('.np-cast').textContent(), 'Playing on QA Living Room');
    await page.waitForFunction(
      () => document.querySelector('.np-controls .playbtn')?.getAttribute('aria-label') === 'Pause',
      null,
      { timeout: 5000 },
    );
    await page.locator('.np-controls .playbtn').click();
    await page.waitForFunction(
      () => document.querySelector('.np-controls .playbtn')?.getAttribute('aria-label') === 'Play',
      null,
      { timeout: 5000 },
    );
    const controls = await page.evaluate(() => window.__qaCastControls ?? []);
    assert(controls.includes('pause'), 'play/pause did not route to castControl');
    await page.keyboard.press('Escape');
    await page.locator('.now-wrap').waitFor({ state: 'detached', timeout: 5000 });
  });

  await check('desktop layout: right-click opens a context menu at the pointer', async () => {
    await closeSheets();
    const row = page.locator('.track-hit').first();
    await row.scrollIntoViewIfNeeded();
    const box = await row.boundingBox();
    assert(box, 'track row has no box');
    const x = Math.round(box.x + Math.min(140, box.width / 2));
    const y = Math.round(box.y + box.height / 2);
    await page.mouse.click(x, y, { button: 'right' });
    const menu = page.locator('.song-menu[role="menu"]');
    await menu.waitFor({ state: 'visible', timeout: 5000 });
    const menuBox = await menu.boundingBox();
    assert(menuBox, 'context menu has no box');
    const dx =
      x < menuBox.x ? menuBox.x - x : x > menuBox.x + menuBox.width ? x - (menuBox.x + menuBox.width) : 0;
    const dy =
      y < menuBox.y ? menuBox.y - y : y > menuBox.y + menuBox.height ? y - (menuBox.y + menuBox.height) : 0;
    assert(
      dx <= 40 && dy <= 40,
      `context menu sits ${Math.round(dx)}×${Math.round(dy)} px from the click`,
    );
    assert(
      (await menu.locator('[role="menuitem"]').count()) >= 5,
      'context menu has no menu items',
    );
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', timeout: 3000 });
  });

  await check('desktop layout: download through the bridge appears in Downloads', async () => {
    await closeSheets();
    const row = page.locator('.track-hit').first();
    const menu = page.locator('.song-menu[role="menu"]');
    await row.click({ button: 'right' });
    if (!(await menu.isVisible().catch(() => false))) {
      await settle(400); // a sheet may still have been closing; right-click again
      await row.click({ button: 'right' });
    }
    await menu.waitFor({ state: 'visible', timeout: 5000 });
    const download = menu.locator('button:text-is("Download")');
    if (await download.count()) await download.click();
    else await page.keyboard.press('Escape'); // already downloaded earlier in the run
    await menu.waitFor({ state: 'detached', timeout: 5000 });
    await settle(400);
    await page.click('nav.desktop-sidebar .side-item:has-text("Downloads")');
    await page.locator('.dl-summary').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForFunction(
      () => document.querySelectorAll('.dl-row').length > 0,
      null,
      { timeout: 10000 },
    );
    const title = ((await page.locator('.dl-row .track-title').first().textContent()) ?? '').trim();
    assert(title.length > 0, 'downloaded row has no title');
  });

  await check('desktop layout: "/" focuses search', async () => {
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active && active.blur) active.blur();
    });
    await page.keyboard.press('/');
    await page.waitForFunction(
      () => document.activeElement?.classList.contains('search-input'),
      null,
      { timeout: 5000 },
    );
  });

  writeFileSync('/tmp/opencode/qa-console.txt', consoleLines.join('\n'));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('Failures:');
  for (const f of failed) console.log(` - ${f.name}: ${f.detail}`);
  process.exitCode = 1;
}
