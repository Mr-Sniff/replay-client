'use strict';

/**
 * Replay Player desktop shell (Electron main process, CommonJS).
 *
 * Renders the same Svelte app as the web/Android builds. Everything privileged lives here:
 *   app://replay/  serves the built app from desktop/web with a real, persistent origin
 *                  (IndexedDB, localStorage, CORS and fetch behave like a normal website).
 *   media://library/<file>  streams downloaded audio and cached covers from userData/library,
 *                  with HTTP Range support for <audio> seeking.
 *
 * The renderer gets a small promise-based API through preload.js (window.replayDesktop); it never
 * sees Node, and every IPC input is validated here.
 */

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  ipcMain,
  protocol,
  net,
  shell,
  safeStorage,
  screen,
  session,
  globalShortcut,
} = require('electron');

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { allowFirewallPort, manualFirewallCommand, normalizeCidr } = require('./cast/firewall');

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */

app.setName('Replay Player');

const IS_DEV = !app.isPackaged;
const APP_URL = 'app://replay/';
const MEDIA_HOST = 'library';
const DEFAULT_DEV_URL = 'http://localhost:5175';
const MAX_CONCURRENT_DOWNLOADS = 2;
const MAX_KEY_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_POST_BYTES = 32 * 1024 * 1024;
const RECORD_COMPACT_RATIO = 0.2;

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const EXT_RE = /^[a-z0-9]{1,6}$/;
const SAFE_FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,200}$/;

const WEB_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

const MEDIA_MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  alac: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  wave: 'audio/wav',
  wma: 'audio/x-ms-wma',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};

const DEV_URL = normalizeDevUrl(process.env.REPLAY_DEV_URL);
const EXPLICIT_DEV_URL =
  typeof process.env.REPLAY_DEV_URL === 'string' && process.env.REPLAY_DEV_URL.trim() !== '';
const USE_DEV_SERVER = !app.isPackaged && (EXPLICIT_DEV_URL || !hasWebBuild());
const ALLOWED_ORIGINS = new Set([new URL(APP_URL).origin]);
if (USE_DEV_SERVER) ALLOWED_ORIGINS.add(safeOrigin(DEV_URL));

/* ------------------------------------------------------------------ */
/* Single instance + scheme registration                              */
/* ------------------------------------------------------------------ */

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: 'media',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);

  app.on('second-instance', () => showWindow());

  start().catch((error) => {
    console.error('[startup] failed:', error);
    app.quit();
  });
}

/* ------------------------------------------------------------------ */
/* Globals                                                            */
/* ------------------------------------------------------------------ */

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {Tray | null} */
let tray = null;
let isQuitting = false;
/** @type {import('./cast/service').CastService | null} */
let castService = null;

let userDataDir = '';
let libraryDir = '';
let storeDir = '';
let webRoot = '';
let windowStateFile = '';
let settingsFile = '';
let secretsFile = '';
let recordsFile = '';
let indexFile = '';

let closeToTray = false;
let windowSaveTimer = null;

/** Cast relay ports the user already allowed through the Linux firewall (persisted below). */
const allowedCastPorts = new Set();

let tmpCounter = 0;

/* Downloads (main process owns the files). */
/** @type {Map<string, DownloadEntry>} */
const downloadIndex = new Map();
/** @type {Map<string, DownloadJob>} */
const downloadJobs = new Map();
const downloadQueue = [];
let activeDownloads = 0;
let indexWriteChain = Promise.resolve();
const progressSentAt = new Map();

/* KV writes are serialised per key so two quick sets cannot interleave. */
const kvWriteChains = new Map();

/* Records store (plays.ndjson + in-memory index). */
/** @type {Map<string, Record<string, unknown>>} */
const records = new Map();
let recordLineCount = 0;
let recordStaleLines = 0;
let recordsWriteChain = Promise.resolve();

/* Secrets (lazy). */
let secretsDoc = null;

/* Platform info is computed once. */
let platformInfoCache = null;

/* In-app updater (Windows installer only, created lazily). */
let updaterInstance = null;

/* ------------------------------------------------------------------ */
/* Startup                                                            */
/* ------------------------------------------------------------------ */

async function start() {
  app.on('before-quit', () => {
    isQuitting = true;
    saveWindowState();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (castService) {
      castService.shutdown();
      castService = null;
    }
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  app.on('window-all-closed', () => {
    // With closeToTray the window is only hidden, so this fires on a real close/quit.
    if (process.platform !== 'darwin') app.quit();
  });

  // Enable Chromium's native media-key / MPRIS / SMTC integration in addition to globalShortcut.
  app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService');
  // Laptops with a discrete GPU (Optimus) otherwise run the app on the integrated one.
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('force_high_performance_gpu');
    // Windows occlusion tracking can report the window as hidden while it is on screen (overlays,
    // some school/IT tools), which stops requestAnimationFrame and freezes the dot background.
    app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  }

  await app.whenReady();

  userDataDir = app.getPath('userData');
  libraryDir = path.join(userDataDir, 'library');
  storeDir = path.join(userDataDir, 'store');
  webRoot = path.join(app.getAppPath(), 'web');
  windowStateFile = path.join(userDataDir, 'window.json');
  settingsFile = path.join(userDataDir, 'desktop-settings.json');
  secretsFile = path.join(userDataDir, 'secrets.json');
  recordsFile = path.join(storeDir, 'plays.ndjson');
  indexFile = path.join(libraryDir, 'index.json');

  await fsp.mkdir(libraryDir, { recursive: true });
  await fsp.mkdir(storeDir, { recursive: true });

  loadSettings();
  await initDownloadIndex();
  await initRecords();

  protocol.handle('app', serveAppRequest);
  protocol.handle('media', serveMediaRequest);

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    // Nothing in the player needs powerful web permissions. Clipboard writes stay allowed so
    // copy buttons keep working; everything else is denied.
    callback(permission === 'clipboard-sanitized-write' || permission === 'fullscreen');
  });

  registerIpc();
  createWindow();
  createTray();
  registerMediaKeys();

  app.on('activate', () => {
    if (!mainWindow) createWindow();
    else showWindow();
  });
}

function normalizeDevUrl(raw) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_DEV_URL;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_DEV_URL;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_DEV_URL;
  }
}

function hasWebBuild() {
  return fs.existsSync(path.join(__dirname, 'web', 'index.html'));
}

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return 'http://localhost:5175';
  }
}

/* ------------------------------------------------------------------ */
/* Window                                                             */
/* ------------------------------------------------------------------ */

function createWindow() {
  const saved = loadWindowState();
  const options = {
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0b0b0e',
    show: false,
    title: 'Replay Player',
    autoHideMenuBar: true,
    icon: buildTrayIcon(128),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      // The app runs on a secure scheme (app://) while a Navidrome on the LAN/Tailscale is plain
      // http. Without this Chromium auto-upgrades http <audio>/<img> to https and they fail, so
      // nothing plays. The window only ever loads our own bundled app (navigation is locked).
      allowRunningInsecureContent: true,
      // A desktop player may start playback from media keys, the tray or session restore.
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false, // playback tracking, crossfade and sleep timers keep ticking
      spellcheck: false,
    },
  };

  if (saved && boundsAreVisible(saved)) {
    options.x = saved.x;
    options.y = saved.y;
    options.width = Math.max(900, saved.width);
    options.height = Math.max(600, saved.height);
  }

  mainWindow = new BrowserWindow(options);
  Menu.setApplicationMenu(null);
  mainWindow.setMenuBarVisibility(false);

  const wc = mainWindow.webContents;

  wc.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  // Keep the renderer on the app origin; http(s) links leave through the default browser.
  wc.on('will-navigate', (event, url) => {
    try {
      if (ALLOWED_ORIGINS.has(new URL(url).origin)) return;
    } catch {
      /* malformed URL: block */
    }
    event.preventDefault();
    if (isHttpUrl(url)) void shell.openExternal(url).catch(() => {});
  });

  wc.on('will-attach-webview', (event) => event.preventDefault());

  // No native menu bar; DevTools only in development.
  wc.on('before-input-event', (event, input) => {
    if (!IS_DEV || input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'f12' || (input.control && input.shift && key === 'i')) {
      event.preventDefault();
      wc.toggleDevTools();
    }
  });

  wc.on('page-title-updated', (event) => {
    // The shell owns the window title; the renderer can change it via setTitle().
    event.preventDefault();
  });

  wc.on('render-process-gone', (_event, details) => {
    console.error('[window] renderer gone:', details.reason, details.exitCode);
  });

  mainWindow.on('resize', scheduleWindowSave);
  mainWindow.on('move', scheduleWindowSave);
  mainWindow.on('maximize', saveWindowState);
  mainWindow.on('unmaximize', saveWindowState);
  mainWindow.on('show', rebuildTrayMenu);
  mainWindow.on('hide', rebuildTrayMenu);

  mainWindow.on('close', (event) => {
    saveWindowState();
    if (!isQuitting && closeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    if (saved && saved.maximized) mainWindow.maximize();
    mainWindow.show();
  });

  const target = USE_DEV_SERVER ? DEV_URL : APP_URL;
  mainWindow.loadURL(target).catch((error) => {
    console.error(`[window] could not load ${target}:`, error);
  });
}

function showWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function toggleWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
  else showWindow();
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(windowStateFile, 'utf8');
    const state = JSON.parse(raw);
    if (
      typeof state.x === 'number' &&
      typeof state.y === 'number' &&
      typeof state.width === 'number' &&
      typeof state.height === 'number'
    ) {
      return {
        x: Math.round(state.x),
        y: Math.round(state.y),
        width: Math.round(state.width),
        height: Math.round(state.height),
        maximized: Boolean(state.maximized),
      };
    }
  } catch {
    /* first run */
  }
  return null;
}

function boundsAreVisible(bounds) {
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    return (
      bounds.x < area.x + area.width &&
      bounds.x + bounds.width > area.x &&
      bounds.y < area.y + area.height &&
      bounds.y + bounds.height > area.y
    );
  });
}

function scheduleWindowSave() {
  if (windowSaveTimer) clearTimeout(windowSaveTimer);
  windowSaveTimer = setTimeout(() => {
    windowSaveTimer = null;
    saveWindowState();
  }, 500);
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    writeFileAtomicSync(
      windowStateFile,
      JSON.stringify({ ...bounds, maximized }),
    );
  } catch (error) {
    console.error('[window] could not save state:', error.message);
  }
}

/* ------------------------------------------------------------------ */
/* Tray + media keys                                                  */
/* ------------------------------------------------------------------ */

function buildTrayIcon(size) {
  // The mark is a lavender disc with a dark play triangle; drawn as a raw BGRA bitmap so the app
  // ships no binary tray asset and stays crisp at 16–128 px.
  const buffer = Buffer.alloc(size * size * 4);
  const samples = 3;
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.46;
  const accent = [0xa5, 0x9b, 0xff];
  const ink = [0x0b, 0x0b, 0x0e];
  const triangle = [
    [size * 0.38, size * 0.29],
    [size * 0.38, size * 0.71],
    [size * 0.74, size * 0.5],
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          if (Math.hypot(px - cx, py - cy) > radius) continue;
          const colour = pointInTriangle(px, py, triangle) ? ink : accent;
          red += colour[0];
          green += colour[1];
          blue += colour[2];
          hits++;
        }
      }
      const offset = (y * size + x) * 4;
      if (!hits) continue;
      buffer[offset] = Math.round(blue / hits);
      buffer[offset + 1] = Math.round(green / hits);
      buffer[offset + 2] = Math.round(red / hits);
      buffer[offset + 3] = Math.round((255 * hits) / (samples * samples));
    }
  }

  return nativeImage.createFromBitmap(buffer, { width: size, height: size });
}

function pointInTriangle(px, py, points) {
  const [a, b, c] = points;
  const d1 = (px - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (py - b[1]);
  const d2 = (px - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (py - c[1]);
  const d3 = (px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1]);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

function createTray() {
  try {
    tray = new Tray(buildTrayIcon(32));
  } catch (error) {
    // Headless sessions / missing StatusNotifier support: the app still works without a tray.
    console.warn('[tray] unavailable:', error.message);
    return;
  }
  tray.setToolTip('Replay Player');
  rebuildTrayMenu();
  tray.on('click', () => toggleWindow());
  tray.on('double-click', () => showWindow());
}

function rebuildTrayMenu() {
  if (!tray) return;
  const visible = Boolean(mainWindow && mainWindow.isVisible());
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Play / Pause', click: () => sendToRenderer('tray-action', 'play-pause') },
      { label: 'Next', click: () => sendToRenderer('tray-action', 'next') },
      { label: 'Previous', click: () => sendToRenderer('tray-action', 'previous') },
      { type: 'separator' },
      { label: visible ? 'Hide' : 'Show', click: () => toggleWindow() },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function registerMediaKeys() {
  // Chromium's mediaSession already gives Windows SMTC / Linux MPRIS; these global shortcuts are
  // a best-effort extra layer. If another app owns a key, registration returns false and we skip.
  const keys = [
    ['MediaPlayPause', 'playpause'],
    ['MediaNextTrack', 'next'],
    ['MediaPreviousTrack', 'previous'],
    ['MediaStop', 'stop'],
  ];
  for (const [accelerator, action] of keys) {
    try {
      const ok = globalShortcut.register(accelerator, () => sendToRenderer('media-key', action));
      if (!ok) console.warn(`[media-keys] ${accelerator} is already owned by another app`);
    } catch (error) {
      console.warn(`[media-keys] ${accelerator} unavailable:`, error.message);
    }
  }
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

/* ------------------------------------------------------------------ */
/* app:// and media:// protocols                                      */
/* ------------------------------------------------------------------ */

async function serveAppRequest(request) {
  const url = safeUrl(request.url);
  if (!url || url.hostname !== 'replay') return new Response('Not found', { status: 404 });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }

  const indexHtml = path.join(webRoot, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    return new Response(MISSING_BUILD_PAGE, {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;

  let relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  let filePath = path.resolve(webRoot, relative);
  if (filePath !== webRoot && !filePath.startsWith(webRoot + path.sep)) {
    return new Response('Forbidden', { status: 403 });
  }

  let stat = await fsp.stat(filePath).catch(() => null);
  if (stat && stat.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    stat = await fsp.stat(filePath).catch(() => null);
  }

  // SPA fallback: paths without an extension are routes, not assets.
  if (!stat) {
    if (!path.extname(relative)) {
      filePath = indexHtml;
      stat = await fsp.stat(filePath).catch(() => null);
    }
    if (!stat) return new Response('Not found', { status: 404 });
  }

  if (!stat.isFile()) return new Response('Not found', { status: 404 });

  const data = await fsp.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const isHashedAsset = relative.startsWith('assets/') || relative.startsWith('assets\\');
  const headers = {
    'Content-Type': WEB_MIME[ext] || 'application/octet-stream',
    'Content-Length': String(data.length),
    'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };

  return new Response(request.method === 'HEAD' ? null : data, {
    status: 200,
    headers,
  });
}

async function serveMediaRequest(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }

  const url = safeUrl(request.url);
  if (!url || url.hostname !== MEDIA_HOST) return new Response('Not found', { status: 404 });

  let name;
  try {
    name = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  if (!SAFE_FILE_RE.test(name) || name.includes('..')) {
    return new Response('Bad request', { status: 400 });
  }

  const filePath = path.join(libraryDir, name);
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile()) return new Response('Not found', { status: 404 });

  const total = stat.size;
  const ext = path.extname(name).slice(1).toLowerCase();
  const baseHeaders = {
    'Content-Type': MEDIA_MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
  };

  const rangeHeader = request.headers.get('range');
  if (rangeHeader && !rangeHeader.includes(',')) {
    const parsed = parseRange(rangeHeader, total);
    if (!parsed) {
      return new Response('Range not satisfiable', {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
      });
    }
    const { start, end } = parsed;
    const length = end - start + 1;
    const headers = {
      ...baseHeaders,
      'Content-Length': String(length),
      'Content-Range': `bytes ${start}-${end}/${total}`,
    };
    if (request.method === 'HEAD') return new Response(null, { status: 206, headers });
    return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), {
      status: 206,
      headers,
    });
  }

  const headers = { ...baseHeaders, 'Content-Length': String(total) };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(Readable.toWeb(fs.createReadStream(filePath)), { status: 200, headers });
}

function parseRange(header, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || start >= total || end < start) return null;
  return { start, end };
}

function safeUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const MISSING_BUILD_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Replay Player</title></head>
<body style="font:15px system-ui;background:#0b0b0e;color:#f5f5f7;padding:48px;line-height:1.6">
<h1 style="font-size:22px">The web build is missing</h1>
<p>desktop/web/index.html was not found, so there is nothing to show.</p>
<p>From <code>desktop/</code> run:</p>
<pre style="background:#141418;padding:16px;border-radius:12px">npm run build:web</pre>
<p>For development, start the Vite server in <code>app/</code> on port 5175 and run <code>npm run dev</code>.</p>
</body></html>`;

/* ------------------------------------------------------------------ */
/* Downloads                                                          */
/* ------------------------------------------------------------------ */

/**
 * @typedef {{ id: string, file: string, ext: string, size: number, addedAt: string,
 *             meta: Record<string, unknown>, cover: string | null }} DownloadEntry
 * @typedef {{ id: string, url: string, ext: string, coverUrl: string, meta: Record<string, unknown>,
 *             addedAt: string, bytes: number, total: number, status: string,
 *             cancelled: boolean, deleted: boolean, error?: string,
 *             controller: AbortController | null }} DownloadJob
 */

async function initDownloadIndex() {
  try {
    const raw = await fsp.readFile(indexFile, 'utf8');
    const doc = JSON.parse(raw);
    const tracks = Array.isArray(doc && doc.tracks) ? doc.tracks : [];
    for (const entry of tracks) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.id || '');
      if (!ID_RE.test(id) || !SAFE_FILE_RE.test(String(entry.file || ''))) continue;
      if (entry.file.includes('..')) continue;
      downloadIndex.set(id, {
        id,
        file: entry.file,
        ext: EXT_RE.test(String(entry.ext || '')) ? String(entry.ext) : 'bin',
        size: Number(entry.size) || 0,
        addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : new Date().toISOString(),
        meta: entry.meta && typeof entry.meta === 'object' ? entry.meta : {},
        cover: SAFE_FILE_RE.test(String(entry.cover || '')) ? String(entry.cover) : null,
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[downloads] could not read index:', error.message);
  }
}

function saveDownloadIndex() {
  const snapshot = JSON.stringify({ version: 1, tracks: [...downloadIndex.values()] }, null, 2);
  indexWriteChain = indexWriteChain
    .then(() => atomicWrite(indexFile, snapshot))
    .catch((error) => console.error('[downloads] could not write index:', error.message));
  return indexWriteChain;
}

function mediaUrl(file) {
  return `media://${MEDIA_HOST}/${encodeURIComponent(file)}`;
}

function publicMediaPath(file) {
  return file ? mediaUrl(file) : null;
}

/**
 * Queue a track download. Returns immediately; progress arrives through the
 * 'download-progress' event ({ id, bytes, total, state }).
 */
async function startDownload(options) {
  if (!options || typeof options !== 'object') throw new Error('download options missing');

  const id = asId(options.id);
  const url = asHttpUrl(options.url);
  const meta = options.meta == null ? {} : asJsonObject(options.meta, MAX_RECORD_BYTES, 'meta');

  let ext = String(options.ext || '')
    .toLowerCase()
    .replace(/^\./, '');
  if (!EXT_RE.test(ext)) {
    const fromUrl = /\.([a-z0-9]{1,6})$/i.exec(new URL(url).pathname);
    ext = fromUrl ? fromUrl[1].toLowerCase() : 'bin';
  }
  if (!EXT_RE.test(ext)) ext = 'bin';

  const coverUrl = options.coverUrl ? asHttpUrl(options.coverUrl) : '';

  if (downloadIndex.has(id)) {
    const entry = downloadIndex.get(id);
    try {
      const stat = await fsp.stat(path.join(libraryDir, entry.file));
      if (stat.isFile()) return { id, state: 'done' };
    } catch {
      /* index entry without a file: drop it and download again */
    }
    downloadIndex.delete(id);
    await saveDownloadIndex();
  }
  if (downloadJobs.has(id)) {
    return { id, state: downloadJobs.get(id).status };
  }

  /** @type {DownloadJob} */
  const job = {
    id,
    url,
    ext,
    coverUrl,
    meta,
    addedAt: new Date().toISOString(),
    bytes: 0,
    total: 0,
    status: 'queued',
    cancelled: false,
    deleted: false,
    controller: null,
  };
  downloadJobs.set(id, job);
  downloadQueue.push(job);
  sendToRenderer('download-progress', { id, bytes: 0, total: 0, state: 'queued' });
  pumpDownloadQueue();
  return { id, state: 'queued' };
}

function pumpDownloadQueue() {
  while (activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
    const job = downloadQueue.shift();
    if (!job) return;
    if (job.cancelled || job.deleted) {
      finishDownload(job, 'cancelled');
      continue;
    }
    activeDownloads++;
    void runDownload(job).finally(() => {
      activeDownloads--;
      pumpDownloadQueue();
    });
  }
}

async function runDownload(job) {
  job.status = 'downloading';
  emitDownloadProgress(job, true);

  const tmp = path.join(libraryDir, `.tmp-${job.id}-${process.pid}`);
  const finalName = `${job.id}.${job.ext}`;
  const finalPath = path.join(libraryDir, finalName);
  let handle = null;

  try {
    job.controller = new AbortController();
    const response = await net.fetch(job.url, {
      signal: job.controller.signal,
      redirect: 'follow',
    });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }

    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > 0) job.total = length;

    handle = await fsp.open(tmp, 'w', 0o644);
    for await (const chunk of Readable.fromWeb(response.body)) {
      if (job.cancelled || job.deleted) break;
      await handle.write(chunk);
      job.bytes += chunk.length;
      emitDownloadProgress(job);
    }
    await handle.close();
    handle = null;

    if (job.cancelled || job.deleted) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      finishDownload(job, 'cancelled');
      return;
    }

    // Replace any older copy of the same track (extension may have changed). The old file is
    // removed only after the new one is safely in place, so a failed rename keeps the old copy.
    const previous = downloadIndex.get(job.id);
    await fsp.rename(tmp, finalPath);
    if (previous && previous.file !== finalName) {
      await fsp.rm(path.join(libraryDir, previous.file), { force: true }).catch(() => {});
    }

    if (job.cancelled || job.deleted) {
      await fsp.rm(finalPath, { force: true }).catch(() => {});
      finishDownload(job, 'cancelled');
      return;
    }

    let cover = null;
    if (job.coverUrl) {
      cover = await downloadCover(job).catch((error) => {
        console.warn(`[downloads] cover for ${job.id} failed:`, error.message);
        return null;
      });
    }
    if (previous && previous.cover && previous.cover !== cover) {
      await fsp.rm(path.join(libraryDir, previous.cover), { force: true }).catch(() => {});
    }

    const entry = {
      id: job.id,
      file: finalName,
      ext: job.ext,
      size: job.bytes,
      addedAt: job.addedAt,
      meta: job.meta,
      cover,
    };
    downloadIndex.set(job.id, entry);
    await saveDownloadIndex();

    if (job.cancelled || job.deleted) {
      downloadIndex.delete(job.id);
      await fsp.rm(finalPath, { force: true }).catch(() => {});
      if (cover) await fsp.rm(path.join(libraryDir, cover), { force: true }).catch(() => {});
      await saveDownloadIndex();
      finishDownload(job, 'cancelled');
      return;
    }

    finishDownload(job, 'done', {
      path: publicMediaPath(entry.file),
      coverPath: publicMediaPath(entry.cover),
      size: entry.size,
    });
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (job.deleted) {
      downloadJobs.delete(job.id);
      progressSentAt.delete(job.id);
      return;
    }
    if (job.cancelled || (error && error.name === 'AbortError')) {
      finishDownload(job, 'cancelled');
      return;
    }
    job.error = error instanceof Error ? error.message : String(error);
    console.error(`[downloads] ${job.id} failed:`, job.error);
    finishDownload(job, 'error');
  }
}

async function downloadCover(job) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  const tmp = path.join(libraryDir, `.tmp-cover-${job.id}-${process.pid}`);
  let handle = null;
  try {
    const response = await net.fetch(job.coverUrl, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

    const contentType = String(response.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    let ext = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/avif': 'avif',
    }[contentType];
    if (!ext) {
      const fromUrl = /\.([a-z0-9]{1,5})$/i.exec(new URL(job.coverUrl).pathname);
      const candidate = fromUrl ? fromUrl[1].toLowerCase().replace('jpeg', 'jpg') : '';
      ext = /^(jpg|png|webp|gif|avif)$/.test(candidate) ? candidate : 'jpg';
    }

    handle = await fsp.open(tmp, 'w', 0o644);
    let bytes = 0;
    for await (const chunk of Readable.fromWeb(response.body)) {
      bytes += chunk.length;
      if (bytes > 25 * 1024 * 1024) throw new Error('cover too large');
      await handle.write(chunk);
    }
    await handle.close();
    handle = null;

    const file = `${job.id}.cover.${ext}`;
    await fsp.rename(tmp, path.join(libraryDir, file));
    return file;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function finishDownload(job, state, extra) {
  job.status = state;
  sendToRenderer('download-progress', {
    id: job.id,
    bytes: Math.round(job.bytes),
    total: Math.round(job.total),
    state,
    ...(job.error ? { error: job.error } : {}),
    ...(extra || {}),
  });
  downloadJobs.delete(job.id);
  progressSentAt.delete(job.id);
}

function emitDownloadProgress(job, force) {
  const now = Date.now();
  const last = progressSentAt.get(job.id) || 0;
  if (!force && now - last < 150) return;
  progressSentAt.set(job.id, now);
  sendToRenderer('download-progress', {
    id: job.id,
    bytes: Math.round(job.bytes),
    total: Math.round(job.total),
    state: job.status,
  });
}

function cancelDownload(rawId) {
  const id = asId(rawId);
  const job = downloadJobs.get(id);
  if (!job) return false;
  job.cancelled = true;
  if (job.controller) {
    try {
      job.controller.abort();
    } catch {
      /* already aborted */
    }
  } else {
    // Still queued: no fetch to abort, so drop it and report immediately.
    const queuedAt = downloadQueue.indexOf(job);
    if (queuedAt >= 0) downloadQueue.splice(queuedAt, 1);
    finishDownload(job, 'cancelled');
  }
  return true;
}

async function deleteDownloads(rawIds) {
  const ids = (Array.isArray(rawIds) ? rawIds : [rawIds]).map(asId);
  if (ids.length > 500) throw new Error('too many ids');

  let removed = 0;
  for (const id of ids) {
    const job = downloadJobs.get(id);
    if (job) {
      job.deleted = true;
      job.cancelled = true;
      if (job.controller) {
        try {
          job.controller.abort();
        } catch {
          /* already aborted */
        }
      } else {
        // Still queued: drop it now so a re-download can start immediately.
        const queuedAt = downloadQueue.indexOf(job);
        if (queuedAt >= 0) downloadQueue.splice(queuedAt, 1);
        downloadJobs.delete(id);
        progressSentAt.delete(id);
      }
    }

    const entry = downloadIndex.get(id);
    if (entry) {
      downloadIndex.delete(id);
      await fsp.rm(path.join(libraryDir, entry.file), { force: true }).catch(() => {});
      if (entry.cover) {
        await fsp.rm(path.join(libraryDir, entry.cover), { force: true }).catch(() => {});
      }
      removed++;
    }
    sendToRenderer('download-progress', { id, bytes: 0, total: 0, state: 'deleted' });
  }

  if (removed) await saveDownloadIndex();
  return { removed };
}

async function listDownloads() {
  const output = [];
  for (const entry of downloadIndex.values()) {
    try {
      const stat = await fsp.stat(path.join(libraryDir, entry.file));
      if (!stat.isFile()) continue;
      entry.size = stat.size;
    } catch {
      continue; // file removed outside the app: leave it out of the list
    }
    output.push({
      id: entry.id,
      path: publicMediaPath(entry.file),
      coverPath: publicMediaPath(entry.cover),
      size: entry.size,
      addedAt: entry.addedAt,
      ext: entry.ext,
      meta: entry.meta,
      status: 'done',
    });
  }
  output.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
  return output;
}

async function downloadUsage() {
  let usedBytes = 0;
  for (const entry of downloadIndex.values()) {
    // Include cached covers so the renderer's storage limit reflects the real footprint.
    for (const file of [entry.file, entry.cover]) {
      if (!file) continue;
      try {
        const stat = await fsp.stat(path.join(libraryDir, file));
        if (stat.isFile()) usedBytes += stat.size;
      } catch {
        /* file removed outside the app */
      }
    }
  }
  let freeBytes = null;
  try {
    const stat = await fsp.statfs(libraryDir);
    freeBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    /* statfs unsupported: leave null */
  }
  return { usedBytes, freeBytes };
}

/* ------------------------------------------------------------------ */
/* KV store (userData/store/<key>.json)                               */
/* ------------------------------------------------------------------ */

function kvFile(key) {
  return path.join(storeDir, `${key}.json`);
}

function queueKvWrite(key, work) {
  const previous = kvWriteChains.get(key) || Promise.resolve();
  const next = previous.then(work, work);
  kvWriteChains.set(key, next.catch(() => {}));
  return next;
}

async function kvGet(rawKey) {
  const key = asKey(rawKey);
  try {
    const raw = await fsp.readFile(kvFile(key), 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    console.error(`[store] could not read ${key}:`, error.message);
    return null;
  }
}

async function kvSet(rawKey, value) {
  const key = asKey(rawKey);
  const json = stringifyJson(value, MAX_KEY_BYTES, `store value for ${key}`);
  return queueKvWrite(key, async () => {
    await atomicWrite(kvFile(key), json);
    return true;
  });
}

async function kvDelete(rawKey) {
  const key = asKey(rawKey);
  return queueKvWrite(key, async () => {
    await fsp.rm(kvFile(key), { force: true });
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Play records (userData/store/plays.ndjson)                         */
/* ------------------------------------------------------------------ */

async function initRecords() {
  let raw = '';
  try {
    raw = await fsp.readFile(recordsFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[records] could not read:', error.message);
    return;
  }

  const lines = raw.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    recordLineCount++;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      recordStaleLines++; // corrupt line: count it as stale so compaction drops it
      continue;
    }
    if (!record || typeof record !== 'object' || !ID_RE.test(String(record.id || ''))) {
      recordStaleLines++;
      continue;
    }
    if (records.has(record.id)) recordStaleLines++;
    records.set(record.id, record);
  }
}

function queueRecordsWrite(work) {
  const next = recordsWriteChain.then(work, work);
  recordsWriteChain = next.catch(() => {});
  return next;
}

async function appendRecordLine(record) {
  const line = `${JSON.stringify(record)}\n`;
  await fsp.appendFile(recordsFile, line, { mode: 0o600 });
  recordLineCount++;
  return line;
}

async function appendRecord(rawRecord) {
  const record = asJsonObject(rawRecord, MAX_RECORD_BYTES, 'record');
  const id = asId(record.id);
  record.id = id;

  return queueRecordsWrite(async () => {
    if (records.has(id)) recordStaleLines++;
    await appendRecordLine(record);
    records.set(id, record);
    await maybeCompactRecords();
    return record;
  });
}

async function updateRecord(rawId, rawPatch) {
  const id = asId(rawId);
  const patch = asJsonObject(rawPatch, MAX_RECORD_BYTES, 'record patch');
  delete patch.id;
  delete patch.__proto__;

  return queueRecordsWrite(async () => {
    const existing = records.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, id };
    await appendRecordLine(updated);
    recordStaleLines++;
    records.set(id, updated);
    await maybeCompactRecords();
    return updated;
  });
}

async function listRecords(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const limit = clampInt(opts.limit, 200, 1, 2000);
  const sorted = [...records.values()].sort(compareRecordsDesc);

  let sliceStart = 0;
  const before = opts.before;
  if (before !== undefined && before !== null) {
    if (typeof before === 'number' && Number.isFinite(before)) {
      sliceStart = sorted.findIndex((record) => recordTime(record) < before);
      if (sliceStart < 0) sliceStart = sorted.length;
    } else if (typeof before === 'string') {
      const asTime = Date.parse(before);
      if (Number.isFinite(asTime)) {
        sliceStart = sorted.findIndex((record) => recordTime(record) < asTime);
        if (sliceStart < 0) sliceStart = sorted.length;
      } else {
        const index = sorted.findIndex((record) => record.id === before);
        sliceStart = index >= 0 ? index + 1 : 0;
      }
    }
  }

  return sorted.slice(sliceStart, sliceStart + limit);
}

async function markUploaded(rawIds) {
  const ids = (Array.isArray(rawIds) ? rawIds : [rawIds]).map(asId);
  if (ids.length > 1000) throw new Error('too many ids');

  return queueRecordsWrite(async () => {
    let updated = 0;
    const lines = [];
    for (const id of ids) {
      const existing = records.get(id);
      if (!existing) continue;
      if (existing.localSynced === true && !existing.localUploadError) continue;
      const next = { ...existing, localSynced: true };
      delete next.localUploadError;
      records.set(id, next);
      lines.push(JSON.stringify(next));
      updated++;
    }
    if (lines.length) {
      await fsp.appendFile(recordsFile, `${lines.join('\n')}\n`, { mode: 0o600 });
      recordLineCount += lines.length;
      recordStaleLines += lines.length;
      await maybeCompactRecords();
    }
    return { updated };
  });
}

async function maybeCompactRecords() {
  if (recordLineCount < 200) return;
  if (recordStaleLines / recordLineCount < RECORD_COMPACT_RATIO) return;
  await compactRecords();
}

async function compactRecords() {
  const lines = [...records.values()].map((record) => JSON.stringify(record));
  await atomicWrite(recordsFile, lines.length ? `${lines.join('\n')}\n` : '');
  recordLineCount = lines.length;
  recordStaleLines = 0;
}

function compareRecordsDesc(a, b) {
  const diff = recordTime(b) - recordTime(a);
  if (diff !== 0) return diff;
  return String(b.id).localeCompare(String(a.id));
}

function recordTime(record) {
  const raw = record.start || record.end || record.addedAt || record.savedAt;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? time : 0;
}

/* ------------------------------------------------------------------ */
/* Secrets (safeStorage, plain 0600 fallback)                         */
/* ------------------------------------------------------------------ */

function loadSecrets() {
  if (secretsDoc) return secretsDoc;
  try {
    const raw = fs.readFileSync(secretsFile, 'utf8');
    const doc = JSON.parse(raw);
    secretsDoc = {
      version: 1,
      secrets: doc && typeof doc.secrets === 'object' && doc.secrets ? doc.secrets : {},
    };
  } catch {
    secretsDoc = { version: 1, secrets: {} };
  }
  return secretsDoc;
}

async function saveSecrets() {
  const doc = loadSecrets();
  await atomicWrite(secretsFile, JSON.stringify(doc, null, 2), 0o600);
  try {
    await fsp.chmod(secretsFile, 0o600);
  } catch {
    // Windows ignores POSIX modes; safeStorage still protects the contents there.
  }
}

async function secretSet(rawName, rawValue) {
  const name = asKey(rawName);
  if (typeof rawValue !== 'string') throw new Error('secret value must be a string');
  if (rawValue.length > 64 * 1024) throw new Error('secret too large');

  const doc = loadSecrets();
  let encrypted = safeStorage.isEncryptionAvailable();
  if (encrypted) {
    try {
      doc.secrets[name] = {
        enc: true,
        data: safeStorage.encryptString(rawValue).toString('base64'),
      };
    } catch (error) {
      // e.g. a locked keyring: keep the value usable with the 0600 fallback.
      console.warn('[secrets] encryption failed, storing plain:', error.message);
      encrypted = false;
      doc.secrets[name] = { enc: false, value: rawValue };
    }
  } else {
    doc.secrets[name] = { enc: false, value: rawValue };
  }
  await saveSecrets();
  return { encrypted };
}

async function secretGet(rawName) {
  const name = asKey(rawName);
  const doc = loadSecrets();
  const entry = doc.secrets[name];
  if (!entry || typeof entry !== 'object') return null;

  if (entry.enc) {
    if (!safeStorage.isEncryptionAvailable()) {
      console.warn('[secrets] encrypted secret present but no keyring is available');
      return null;
    }
    try {
      return safeStorage.decryptString(Buffer.from(String(entry.data || ''), 'base64'));
    } catch (error) {
      console.error('[secrets] could not decrypt:', error.message);
      return null;
    }
  }
  return typeof entry.value === 'string' ? entry.value : null;
}

function secretsInfo() {
  return { encrypted: safeStorage.isEncryptionAvailable() };
}

/* ------------------------------------------------------------------ */
/* Replay upload (net.fetch in main avoids CORS)                      */
/* ------------------------------------------------------------------ */

async function postEvents(options) {
  if (!options || typeof options !== 'object') throw new Error('postEvents options missing');
  const server = asHttpUrl(options.server).replace(/\/+$/, '');
  const token = String(options.token || '').trim();
  if (!token || token.length > 4096) throw new Error('invalid token');

  let body;
  if (typeof options.body === 'string') {
    if (Buffer.byteLength(options.body) > MAX_POST_BYTES) throw new Error('body too large');
    body = options.body;
  } else {
    body = stringifyJson(options.body, MAX_POST_BYTES, 'upload body');
  }

  const response = await net.fetch(`${server}/api/events`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body,
    signal: AbortSignal.timeout(60_000),
  });

  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null; // non-JSON error page: status is still useful
    }
  }
  return { status: response.status, json };
}

/** Generic Replay API call for sessions/commands; the main process owns the HTTP, so no CORS. */
async function replayRequest(options) {
  if (!options || typeof options !== 'object') throw new Error('replayRequest options missing');
  const server = asHttpUrl(options.server).replace(/\/+$/, '');
  const token = String(options.token || '').trim();
  if (!token || token.length > 4096) throw new Error('invalid token');
  const method = String(options.method || 'GET').toUpperCase();
  if (!['GET', 'PUT', 'POST', 'DELETE'].includes(method)) throw new Error('invalid method');
  const path = String(options.path || '');
  if (!path.startsWith('/api/') || path.includes('//')) throw new Error('invalid path');

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  let body;
  if (method !== 'GET' && method !== 'DELETE' && options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = stringifyJson(options.body, MAX_POST_BYTES, 'request body');
  }

  const response = await net.fetch(`${server}${path}`, {
    method,
    headers,
    body,
    // The command long-poll is held for 25 s; leave room for a slow network.
    signal: AbortSignal.timeout(45_000),
  });

  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json };
}

async function replayHealthz(rawServer) {
  let server;
  try {
    server = asHttpUrl(rawServer).replace(/\/+$/, '');
  } catch {
    return { status: 0, ok: false, error: 'invalid server URL' };
  }
  try {
    const response = await net.fetch(`${server}/healthz`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    // A 404 means an older Replay: POST anyway (EVENTS.md).
    return { status: response.status, ok: response.ok };
  } catch (error) {
    return { status: 0, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* ------------------------------------------------------------------ */
/* In-app updates (Windows installer)                                 */
/* ------------------------------------------------------------------ */

/** electron-updater only on packaged Windows builds; null everywhere else. */
function getAutoUpdater() {
  if (process.platform !== 'win32' || !app.isPackaged) return null;
  if (updaterInstance) return updaterInstance;

  // Required lazily so Linux and development builds never load the updater.
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  // The Replay site answers multi-range requests with the whole file, so skip blockmap diffs.
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.on('download-progress', (progress) => {
    const percent = Number(progress && progress.percent);
    sendToRenderer('update:progress', {
      percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0,
    });
  });
  autoUpdater.on('update-downloaded', () => sendToRenderer('update:downloaded'));
  // AppUpdater emits 'error' while checking/downloading; without a listener that would throw.
  autoUpdater.on('error', (error) => {
    console.error('[updates]', error instanceof Error ? error.message : String(error));
  });

  updaterInstance = autoUpdater;
  return updaterInstance;
}

/** Compare dotted versions such as "0.94.0"; prerelease suffixes are ignored. */
function isNewerVersion(latest, current) {
  const parse = (value) =>
    String(value)
      .replace(/^v/i, '')
      .split('.')
      .map((part) => {
        const n = parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

async function updateCheck(rawBaseUrl) {
  const currentVersion = app.getVersion();
  try {
    const updater = getAutoUpdater();
    if (!updater) return { supported: false };

    const base = asHttpUrl(rawBaseUrl).replace(/\/+$/, '');
    updater.setFeedURL({ provider: 'generic', url: `${base}/app/windows/` });
    const result = await updater.checkForUpdates();
    const info = result && result.updateInfo;
    const available = Boolean(info && isNewerVersion(info.version, currentVersion));
    const firstFile = info && Array.isArray(info.files) ? info.files[0] : null;
    const size = firstFile ? Number(firstFile.size) : 0;
    return {
      supported: true,
      currentVersion,
      available,
      ...(info ? { version: info.version } : {}),
      ...(Number.isFinite(size) && size > 0 ? { size } : {}),
    };
  } catch (error) {
    return {
      supported: process.platform === 'win32' && app.isPackaged,
      currentVersion,
      available: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function updateDownload() {
  try {
    const updater = getAutoUpdater();
    if (!updater) return { supported: false };
    await updater.downloadUpdate();
    return { supported: true };
  } catch (error) {
    return {
      supported: process.platform === 'win32' && app.isPackaged,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function updateInstall() {
  try {
    const updater = getAutoUpdater();
    if (!updater) return { supported: false };
    updater.quitAndInstall(true, true);
    return { supported: true };
  } catch (error) {
    return {
      supported: process.platform === 'win32' && app.isPackaged,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/* ------------------------------------------------------------------ */
/* IPC                                                                */
/* ------------------------------------------------------------------ */

function registerIpc() {
  /** Wrap every handler with a sender check so only our window can call it. */
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!mainWindow || event.sender !== mainWindow.webContents) {
        throw new Error('unexpected IPC sender');
      }
      return await fn(...args);
    });
  };

  handle('desktop:platform-info', () => platformInfo());
  handle('desktop:set-title', (title) => {
    if (typeof title !== 'string') throw new Error('title must be a string');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(title.replace(/[\r\n]+/g, ' ').slice(0, 200));
    }
    return true;
  });
  handle('desktop:set-close-to-tray', (enabled) => {
    closeToTray = Boolean(enabled);
    saveSettings();
    return closeToTray;
  });
  handle('desktop:open-external', async (url) => {
    await shell.openExternal(asHttpUrl(url));
    return true;
  });

  handle('update:check', (baseUrl) => updateCheck(baseUrl));
  handle('update:download', () => updateDownload());
  handle('update:install', () => updateInstall());

  handle('download:start', (options) => startDownload(options));
  handle('download:cancel', (id) => cancelDownload(id));
  handle('download:delete', (ids) => deleteDownloads(ids));
  handle('download:list', () => listDownloads());
  handle('download:usage', () => downloadUsage());

  handle('store:kv-get', (key) => kvGet(key));
  handle('store:kv-set', (key, value) => kvSet(key, value));
  handle('store:kv-delete', (key) => kvDelete(key));

  handle('records:append', (record) => appendRecord(record));
  handle('records:update', (id, patch) => updateRecord(id, patch));
  handle('records:list', (options) => listRecords(options));
  handle('records:mark-uploaded', (ids) => markUploaded(ids));

  handle('secrets:set', (name, value) => secretSet(name, value));
  handle('secrets:get', (name) => secretGet(name));
  handle('secrets:info', () => secretsInfo());

  handle('replay:post-events', (options) => postEvents(options));
  handle('replay:request', (options) => replayRequest(options));
  handle('replay:healthz', (server) => replayHealthz(server));

  handle('cast:discover-start', () => getCastService().discoverStart());
  handle('cast:discover-stop', () => getCastService().discoverStop());
  handle('cast:start', (options) => getCastService().start(asCastStartOptions(options)));
  handle('cast:control', (options) => getCastService().control(asCastControlOptions(options)));
  handle('cast:allow-firewall', (options) => allowCastFirewall(options));
}

/** Lazily create the cast service once the app (and the download index) is ready. */
function getCastService() {
  if (!castService) {
    const { CastService } = require('./cast/service');
    castService = new CastService({
      send: sendToRenderer,
      libraryDir: () => libraryDir,
      getDownload: (id) => downloadIndex.get(id),
      isFirewallPortAllowed: (port) => allowedCastPorts.has(port),
      log: (...args) => console.log('[cast]', ...args),
    });
  }
  return castService;
}

/* ------------------------------------------------------------------ */
/* Platform info                                                      */
/* ------------------------------------------------------------------ */

function platformInfo() {
  if (!platformInfoCache) {
    platformInfoCache = {
      platform: process.platform,
      arch: process.arch,
      version: app.getVersion(),
      osRelease: os.release(),
      model: detectModel(),
      kind: process.platform === 'linux' ? detectLinuxKind() : 'desktop',
    };
  }
  return platformInfoCache;
}

function detectLinuxKind() {
  try {
    const entries = fs.readdirSync('/sys/class/power_supply');
    return entries.some((name) => /^BAT/i.test(name)) ? 'laptop' : 'desktop';
  } catch {
    return 'desktop';
  }
}

function detectModel() {
  if (process.platform === 'linux') {
    const vendor = cleanDmi(readTrimmed('/sys/devices/virtual/dmi/id/sys_vendor'));
    const product = cleanDmi(readTrimmed('/sys/devices/virtual/dmi/id/product_name'));
    if (product) {
      if (!vendor || product.toLowerCase().includes(vendor.toLowerCase())) return product;
      return `${vendor} ${product}`;
    }
    const deviceTree = readTrimmed('/proc/device-tree/model').replace(/\0/g, '').trim();
    if (deviceTree) return deviceTree;
  }
  const cpu = String(os.cpus()[0] && os.cpus()[0].model ? os.cpus()[0].model : '')
    .replace(/\s+@\s+[0-9.]+.*$/, '')
    .replace(/\((R|TM|tm|r)\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cpu || `${os.type()} ${process.arch}`;
}

function readTrimmed(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function cleanDmi(value) {
  if (!value) return '';
  if (/to be filled|default string|system product name|not specified|o\.e\.m/i.test(value)) return '';
  return value.replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ */
/* Settings (closeToTray)                                             */
/* ------------------------------------------------------------------ */

function loadSettings() {
  try {
    const raw = fs.readFileSync(settingsFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.closeToTray === 'boolean') closeToTray = parsed.closeToTray;
    if (parsed && Array.isArray(parsed.allowedCastPorts)) {
      for (const value of parsed.allowedCastPorts) {
        const port = Number(value);
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) allowedCastPorts.add(port);
      }
    }
  } catch {
    /* first run */
  }
}

function saveSettings() {
  try {
    writeFileAtomicSync(
      settingsFile,
      JSON.stringify({
        closeToTray,
        allowedCastPorts: [...allowedCastPorts].sort((a, b) => a - b),
      }),
    );
  } catch (error) {
    console.error('[settings] could not save:', error.message);
  }
}

/* ------------------------------------------------------------------ */
/* Validation + file helpers                                          */
/* ------------------------------------------------------------------ */

const CAST_ACTIONS = new Set([
  'play',
  'pause',
  'seek',
  'next',
  'previous',
  'skipTo',
  'repeat',
  'stop',
  'volume',
]);

function asText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.slice(0, maxLength);
}

/** One queue item handed to the cast service; URLs are only ever http(s). */
function asCastItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('cast item must be an object');
  }
  const id = asId(raw.id);
  const streamUrl = asHttpUrl(raw.streamUrl);
  const transcodeUrl = raw.transcodeUrl ? asHttpUrl(raw.transcodeUrl) : undefined;
  const coverUrl = raw.coverUrl ? asHttpUrl(raw.coverUrl) : undefined;
  const contentType =
    typeof raw.contentType === 'string' &&
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(raw.contentType)
      ? raw.contentType.slice(0, 100)
      : '';
  const suffix =
    typeof raw.suffix === 'string' && /^[a-z0-9]{1,8}$/i.test(raw.suffix)
      ? raw.suffix.toLowerCase()
      : undefined;
  return {
    id,
    title: asText(raw.title, 500),
    artist: asText(raw.artist, 500),
    album: asText(raw.album, 500),
    durationMs: clampInt(raw.durationMs, 0, 0, 24 * 60 * 60 * 1000),
    streamUrl,
    ...(transcodeUrl ? { transcodeUrl } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(contentType ? { contentType } : {}),
    ...(suffix ? { suffix } : {}),
  };
}

function asCastStartOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('cast options missing');
  }
  const deviceId = asText(raw.deviceId, 512);
  if (!deviceId) throw new Error('cast device id missing');
  if (!Array.isArray(raw.items) || raw.items.length === 0) throw new Error('cast queue is empty');
  if (raw.items.length > 1000) throw new Error('cast queue is too long');
  const items = raw.items.map(asCastItem);
  const index = clampInt(raw.index, 0, 0, items.length - 1);
  const positionMs = clampInt(raw.positionMs, 0, 0, 24 * 60 * 60 * 1000);
  const repeat = raw.repeat === 'all' || raw.repeat === 'one' ? raw.repeat : 'off';
  const relayPort = clampInt(raw.relayPort, 0, 0, 65535);
  return { deviceId, items, index, positionMs, repeat, relayPort };
}

function asCastControlOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('cast control missing');
  }
  const action = String(raw.action || '');
  if (!CAST_ACTIONS.has(action)) throw new Error('invalid cast action');
  if (action === 'repeat') {
    const repeat = raw.value === 'all' || raw.value === 'one' ? raw.value : 'off';
    return { action, repeat };
  }
  if (action === 'seek' || action === 'volume' || action === 'skipTo') {
    const value = Number(raw.value);
    if (!Number.isFinite(value)) throw new Error('cast value must be a number');
    const max = action === 'seek' ? 24 * 60 * 60 * 1000 : action === 'volume' ? 100 : 999;
    return { action, value: clampInt(value, 0, 0, max) };
  }
  return { action };
}

/**
 * Allow the cast relay port through the Linux firewall with pkexec. On success the port is
 * remembered in desktop-settings.json so the next cast does not ask again. The error text carries
 * the equivalent terminal command for when pkexec is cancelled or fails.
 */
async function allowCastFirewall(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Firewall options missing.' };
  }
  const tool = raw.tool === 'ufw' || raw.tool === 'firewalld' ? raw.tool : '';
  if (!tool) return { ok: false, error: 'Unknown firewall.' };
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: 'Invalid cast relay port.' };
  }
  const subnet = normalizeCidr(raw.subnet);
  if (!subnet) return { ok: false, error: 'Invalid network.' };

  const result = await allowFirewallPort({ tool, port, subnet });
  if (!result.ok) {
    const command = manualFirewallCommand(tool, port, subnet);
    return {
      ok: false,
      error: `${result.error || 'Could not update the firewall.'} Run this in a terminal: ${command}`,
    };
  }
  allowedCastPorts.add(port);
  saveSettings();
  return { ok: true };
}

function asId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new Error('invalid id');
  return value;
}

function asKey(value) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) throw new Error('invalid key');
  return value;
}

function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function asHttpUrl(value) {
  if (!isHttpUrl(value)) throw new Error('only http(s) URLs are allowed');
  return new URL(value).toString();
}

/** JSON round-trip: guarantees the value is plain JSON and not a class instance/function. */
function stringifyJson(value, maxBytes, what) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new Error(`${what} is not JSON-serialisable`);
  }
  if (typeof json !== 'string') throw new Error(`${what} is not JSON-serialisable`);
  if (Buffer.byteLength(json) > maxBytes) throw new Error(`${what} is too large`);
  return json;
}

function asJsonObject(value, maxBytes, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${what} must be an object`);
  }
  const json = stringifyJson(value, maxBytes, what);
  const parsed = JSON.parse(json);
  delete parsed.__proto__;
  delete parsed.constructor;
  delete parsed.prototype;
  return parsed;
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

async function atomicWrite(file, data, mode = 0o600) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${tmpCounter++}.tmp`;
  let handle = null;
  try {
    handle = await fsp.open(tmp, 'w', mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(tmp, file);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

function writeFileAtomicSync(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${tmpCounter++}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}
