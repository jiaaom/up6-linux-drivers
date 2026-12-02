// T6 front-panel Electron shell.
//
// Renderer = the panel UI served by t6-paneld over localhost (so its relative
// /api fetches keep working). The main process only adds what a plain kiosk
// browser can't: GPU acceleration switches, a fullscreen locked-down window,
// applying the fnOS Preview cookie, and hosting the Preview micro-app itself
// in its own WebContentsView (below — the one thing that needs the privileged
// session/view APIs, not IPC/RPC plumbing).
//
// fnOS authentication for everything else is handled natively by t6-paneld
// (its Rust WS client at /api/fnos) — no login/session/network bridge here.

const { app, BrowserWindow, WebContentsView, session, ipcMain } = require('electron');
const fs = require('fs');

// Where Chromium keeps this app's profile (localStorage = the UI's prefs such as
// file-browser view/sort and "show recent", cookies, caches). Under the systemd
// kiosk unit there is no $HOME, and Chromium then silently falls back to the
// temp dir — /tmp/.config/t6-panel — which systemd-tmpfiles wipes on every boot,
// so every pref was lost on reboot. The unit sets PANEL_DATA_DIR to a real
// state dir (/var/lib/t6-paneld/kiosk, removed with "remove settings" on
// uninstall); desktop/dev runs without it keep Electron's default ~/.config.
if (process.env.PANEL_DATA_DIR) {
  fs.mkdirSync(process.env.PANEL_DATA_DIR, { recursive: true });
  app.setPath('userData', process.env.PANEL_DATA_DIR);
}

// GPU acceleration (panel/Linux only). The Meteor Lake iGPU (PCI 0x7d55) needs
// Mesa >= 23 to drive iris; with a new-enough system Mesa, ANGLE's GLES backend
// composites on the iGPU (~10% CPU vs ~9 cores pegged under SwiftShader). We
// pick the GLES backend explicitly (the most reliable path on Mesa) and turn
// off the GPU blocklist so rasterization/compositing stay on hardware.
//
// NOTE: --ozone-platform=wayland is NOT set here on purpose — Electron reads the
// ozone platform from the real command line before this module runs, so
// appendSwitch can't set it. The panel launcher (run-kiosk.sh) passes it on the
// CLI. These GPU switches, by contrast, are consumed by the later-spawned GPU
// process, so setting them here takes effect.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('use-angle', 'gles');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
}

// On the panel/kiosk NAS_HOST is localhost; for a remote dev machine set it to
// the NAS's address (e.g. its Tailscale IP) so the UI comes from it.
const NAS = process.env.NAS_HOST || '127.0.0.1';
const PANEL_URL = process.env.PANEL_URL || `http://${NAS}:${process.env.PANEL_PORT || '8901'}/`;
// fnOS's own gateway (the Preview micro-app and its cookie both live here —
// see refs/fnos-preview-app.md), separate from the panel's own PANEL_URL above.
const FNOS_ORIGIN = process.env.FNOS_ORIGIN || `http://${NAS}:5666`;
const SIZE = { width: 1080, height: 2160 };

// Apply the fnOS `ost` session cookie (minted by t6-paneld from our native WS
// login's ticket — GET /api/fnos/preview-cookie) to this app's own cookie jar,
// so the Preview view at FNOS_ORIGIN/app/trim-preview/ authenticates without
// any separate browser-based login. httpOnly cookies can only be set via this
// privileged main-process API, not from renderer JS. previewView shares this
// app's default session (no partition given below), so the cookie applies to
// it too.
async function ensurePreviewCookie() {
  const res = await fetch(new URL('api/fnos/preview-cookie', PANEL_URL));
  const { cookie } = await res.json();
  if (!cookie) return false;
  await session.defaultSession.cookies.set({
    url: FNOS_ORIGIN, name: 'ost', value: cookie,
    httpOnly: true, sameSite: 'lax', path: '/',
  });
  return true;
}

// File preview (fnOS's "Preview" trim-preview micro-app) renders in its own
// WebContentsView, layered over the renderer's subpage content area (below
// the title/Done header, which stays part of the renderer's own DOM) rather
// than an <iframe> inside the renderer's page. Two reasons: it's genuinely a
// different origin with its own cookie-based auth, so it gets a real separate
// web-contents boundary instead of sharing the renderer's DOM/CSP; and the
// file-listing page underneath is never touched while Preview is open, so
// closing it is an instant bounds change, not a reload/refetch of the folder.
let previewView = null;
// Renderer-chosen colour theme, mirrored here so the window background
// matches it. Light unless set to dark, like the
// UI (panel/www/js/core/theme.js). The colours are Ridgeline's desk
// (surface-100 in each theme).
const THEME_BG = { dark: '#1b1b1b', light: '#f5f5f4' };
// Preview sits inside the panel's viewer, which is dark in both themes, so
// it always runs dark; this is its page colour, which the viewer's bar
// matches (panel/www/css/app.css .t6-viewer), so loading shows no flash.
const VIEWER_BG = '#1f2021';
// Seed from t6-paneld's own settings file (the source of truth) so a cold start
// in dark mode doesn't flash the light window background before the renderer
// has loaded and reported back through theme:set.
let theme = (() => {
  try {
    const s = JSON.parse(fs.readFileSync('/var/lib/t6-paneld/settings.json', 'utf8'));
    if (s.theme !== 'night') return s.theme === 'dark' ? 'dark' : 'light';
    // 跟随夜间 (t6-paneld night.rs): a 夜案 hold, else dark inside the window
    if (s.theme_hold && Date.now() / 1000 < s.theme_hold.until) return s.theme_hold.theme === 'dark' ? 'dark' : 'light';
    const min = (v, d) => { const m = /^(\d\d):(\d\d)$/.exec(v || d); return +m[1] * 60 + +m[2]; };
    const from = min(s.night_from, '22:00');
    const to = min(s.night_to, '07:00');
    const d = new Date();
    const now = d.getHours() * 60 + d.getMinutes();
    const dark = from < to ? from <= now && now < to : now >= from || now < to;
    return dark ? 'dark' : 'light';
  } catch (e) { return 'light'; }
})();
let themeBg = THEME_BG[theme];
let mainWindow = null;
ipcMain.handle('theme:set', async (event, { theme: t, bg }) => {
  theme = t === 'dark' ? 'dark' : 'light';
  if (bg) themeBg = bg;
  if (mainWindow) mainWindow.setBackgroundColor(themeBg);
  return { ok: true };
});
ipcMain.handle('preview:open', async (event, { path, bounds }) => {
  if (!previewView) return { ok: false, reason: 'no window' };
  // bounds are in the page's CSS px; the page may be zoomed (fitLayoutWidth)
  const z = mainWindow.webContents.getZoomFactor();
  previewView.setBounds({
    x: Math.round(bounds.x * z), y: Math.round(bounds.y * z),
    width: Math.round(bounds.width * z), height: Math.round(bounds.height * z),
  });
  previewView.setVisible(true); // show immediately (themed bg) while it loads
  try { await ensurePreviewCookie(); } catch (e) { /* best-effort; the preview app surfaces its own auth error if this fails */ }
  previewView.webContents.loadURL(`${FNOS_ORIGIN}/app/trim-preview/?path=${encodeURIComponent(path)}&theme=dark`);
  return { ok: true };
});
ipcMain.handle('preview:close', async () => {
  if (!previewView) return { ok: false };
  previewView.setVisible(false);
  previewView.webContents.loadURL('about:blank'); // release the loaded page
  return { ok: true };
});

// A captive portal's sign-in page (a hotel's or café's "Connect" page) in its
// own WebContentsView, placed by the panel under its own bar like Preview
// (www/js/pages/network/portal.js). Not an <iframe>: such pages forbid being
// framed (X-Frame-Options), and they must be loaded over the Wi-Fi that needs
// signing in, whatever the routes say. So the view gets its own in-memory
// session whose every request goes through t6-paneld's portal proxy (bound
// to the Wi-Fi interface, names from the Wi-Fi's DNS; crates/t6-paneld/src/
// portal.rs), loopback included, and which can't download, open windows,
// leave http(s) or get any permission. Closing it clears that session.
// portal-preload.js only reports when a text field takes focus, so the
// panel's keyboard can type into the page (portal:type).
const PORTAL_PARTITION = 'portal'; // no "persist:": kept in memory only
// Load this and the portal redirects it to its sign-in page; once signed in
// it shows Apple's "Success".
const PORTAL_START = 'http://captive.apple.com/hotspot-detect.html';
let portalView = null;

function portalSession() {
  return session.fromPartition(PORTAL_PARTITION);
}

function createPortalView() {
  const ses = portalSession();
  ses.setPermissionRequestHandler((wc, permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  portalView = new WebContentsView({
    webPreferences: {
      partition: PORTAL_PARTITION,
      preload: `${__dirname}/portal-preload.js`,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // the panel's own zoom, so a phone-sized page reads like the panel
      zoomFactor: mainWindow.webContents.getZoomFactor(),
    },
  });
  portalView.setBackgroundColor('#ffffff'); // sign-in pages assume white; no flash while loading
  mainWindow.contentView.addChildView(portalView);
  routeNavKeys(portalView.webContents, PREVIEW_EXIT_KEYS);
  const wc = portalView.webContents;
  const web = (url) => /^https?:/i.test(url);
  wc.setWindowOpenHandler(({ url }) => {
    if (web(url)) wc.loadURL(url); // a "new window" opens here
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => { if (!web(url)) event.preventDefault(); });
  wc.on('will-redirect', (event, url) => { if (!web(url)) event.preventDefault(); });
  const send = (extra = {}) => {
    if (!mainWindow || wc.getURL() === 'about:blank') return;
    mainWindow.webContents.send('portal:state', { url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), ...extra });
  };
  for (const e of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(e, () => send());
  wc.on('did-fail-load', (event, code, description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) send({ error: description }); // -3: aborted by a redirect
  });
  ipcMain.on('portal:focus', (event, editable) => {
    if (event.sender === wc && mainWindow) mainWindow.webContents.send('portal:focus', !!editable);
  });
}

function placePortal(bounds) {
  const z = mainWindow.webContents.getZoomFactor(); // bounds are the page's CSS px
  portalView.setBounds({
    x: Math.round(bounds.x * z), y: Math.round(bounds.y * z),
    width: Math.round(bounds.width * z), height: Math.max(0, Math.round(bounds.height * z)),
  });
}

ipcMain.handle('portal:open', async (event, { port, bounds }) => {
  if (!mainWindow) return { ok: false, reason: 'no window' };
  if (!portalView) createPortalView();
  await portalSession().setProxy({ proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
  placePortal(bounds);
  portalView.setVisible(true);
  portalView.webContents.loadURL(PORTAL_START);
  return { ok: true };
});
ipcMain.handle('portal:place', async (event, { bounds }) => {
  if (portalView) placePortal(bounds);
  return { ok: true };
});
ipcMain.handle('portal:reload', async () => {
  if (!portalView) return { ok: false };
  const wc = portalView.webContents;
  // after a failed load the URL may be the error page's; start again then
  if (!/^https?:/i.test(wc.getURL())) wc.loadURL(PORTAL_START); else wc.reload();
  return { ok: true };
});
ipcMain.handle('portal:close', async () => {
  if (!portalView) return { ok: false };
  portalView.setVisible(false);
  portalView.webContents.loadURL('about:blank');
  const ses = portalSession();
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  await ses.closeAllConnections().catch(() => {});
  return { ok: true };
});
// The panel's keyboard typing into the page: { text } or { key: 'Backspace' | 'Enter' }.
ipcMain.handle('portal:type', async (event, k) => {
  if (!portalView) return { ok: false };
  const wc = portalView.webContents;
  wc.focus(); // a tap on the keyboard took focus to the panel's page
  if (k.text) wc.insertText(String(k.text));
  else if (k.key === 'Backspace') {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  } else if (k.key === 'Enter') {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    wc.sendInputEvent({ type: 'char', keyCode: '\r' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  }
  return { ok: true };
});

// Video player: the bundled mpv (../mpv, see panel/mpv/README.md) runs as its
// own Wayland window. appliance-compositor's shell stacks it above this window
// (app-id "mpv", layer 10 in compositor.ini), gives it keyboard focus and brings the panel back
// when it exits, so all this process does is start it and keep the screen on
// while a video plays: mpv's IPC socket reports `pause`, and a playing video
// holds t6-paneld's screen timeout (a renewed lease, so a crash here can't
// leave the screen on for good).
const { spawn } = require('child_process');
const net = require('net');
const MPV = require('path').join(__dirname, '..', 'mpv', 'run-mpv.sh');
const MPV_IPC = `${process.env.XDG_RUNTIME_DIR || '/tmp'}/t6-panel-mpv.sock`;
const HOLD_SECS = 90;   // lease length
const HOLD_RENEW_MS = 60 * 1000;
let player = null;      // { proc, ipc, renew }

function holdScreen(secs) {
  return fetch(new URL('api/display/timeout-hold', PANEL_URL), {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secs }),
  }).catch(() => {});
}

function setPlaying(p, playing) {
  if (playing && !p.renew) {
    holdScreen(HOLD_SECS);
    p.renew = setInterval(() => holdScreen(HOLD_SECS), HOLD_RENEW_MS);
  } else if (!playing && p.renew) {
    clearInterval(p.renew);
    p.renew = null;
    holdScreen(0);
  }
}

// Follow mpv's `pause` property over its JSON IPC socket. mpv creates the
// socket shortly after start, so retry the connect for a few seconds.
function watchPlayer(p, tries = 20) {
  const ipc = net.connect(MPV_IPC);
  let buf = '';
  ipc.on('connect', () => {
    p.ipc = ipc;
    ipc.write(JSON.stringify({ command: ['observe_property', 1, 'pause'] }) + '\n');
  });
  ipc.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const m = JSON.parse(line);
        if (m.event === 'property-change' && m.name === 'pause') setPlaying(p, m.data === false);
      } catch (e) { /* not JSON: ignore */ }
    }
  });
  ipc.on('error', () => {
    if (!p.ipc && player === p && tries > 0) setTimeout(() => watchPlayer(p, tries - 1), 250);
  });
}

function stopPlayer() {
  if (player) player.proc.kill('SIGTERM');
}

ipcMain.handle('player:open', async (event, { path }) => {
  if (!fs.existsSync(MPV)) return { ok: false, reason: 'no player' };
  stopPlayer(); // one video at a time
  try { fs.unlinkSync(MPV_IPC); } catch (e) { /* not there */ }
  // `--` so a file name starting with '-' is never read as an option.
  const proc = spawn(MPV, [`--input-ipc-server=${MPV_IPC}`, '--', path], { stdio: 'ignore' });
  const p = { proc, ipc: null, renew: null };
  player = p;
  proc.on('exit', () => {
    setPlaying(p, false);
    if (p.ipc) p.ipc.destroy();
    if (player === p) player = null;
    if (mainWindow) mainWindow.webContents.send('player:closed');
  });
  watchPlayer(p);
  return { ok: true };
});
app.on('before-quit', stopPlayer);

// Remote/keyboard keys that a browser acts on by itself (BrowserBack is a
// history navigation) or that must work wherever focus is — including inside
// the Preview view — are taken here and handed to the panel UI's navigator
// (www/js/shell/remote.js). Arrows, Enter and Escape reach the page normally.
const NAV_KEYS = new Set(['BrowserBack', 'BrowserHome', 'ContextMenu',
  'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute']);
// Also taken from Preview: leaving it must not depend on its own key handling.
const PREVIEW_EXIT_KEYS = new Set(['Escape']);
// Volume works with the screen off (music); every other key only wakes it.
const WAKE_PASS_KEYS = new Set(['AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute']);
// Power-management keys never wake: the front power button's KEY_SCREENLOCK
// (LaunchScreenSaver) arrives just after t6-ledd switched the screen off with
// it, and waking on it would turn the screen straight back on.
const NOT_WAKE_KEYS = new Set(['LaunchScreenSaver', 'PowerOff', 'Standby', 'WakeUp']);

// The screen is lit: backlight powered and above 0, read from sysfs, the
// same test as t6-hw-rs Display::is_on. This is decided here rather than by
// the page's sleep flag, which lags or goes stale while the page sits unseen
// behind a dark screen (Chromium throttles it), so keys could land on the
// UI without waking the screen.
const BACKLIGHT = (() => {
  try {
    const d = fs.readdirSync('/sys/class/backlight');
    return d.length ? `/sys/class/backlight/${d.includes('t6_ec_backlight') ? 't6_ec_backlight' : d[0]}` : null;
  } catch { return null; }
})();
function screenOn() {
  if (!BACKLIGHT) return true;
  try {
    const power = parseInt(fs.readFileSync(`${BACKLIGHT}/bl_power`, 'utf8'), 10);
    const level = parseInt(fs.readFileSync(`${BACKLIGHT}/brightness`, 'utf8'), 10);
    return !(power !== 0 || level === 0);
  } catch { return true; }
}
let wakeSentAt = 0;
function wakeScreen() {
  if (Date.now() - wakeSentAt < 1500) return;
  wakeSentAt = Date.now();
  fetch(new URL('api/display/power', PANEL_URL), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }),
  }).catch((e) => console.error('wake screen:', e.message));
}
// Keys whose press woke the screen: their release is swallowed too.
const wakeKeys = new Set();

function routeNavKeys(contents, extra) {
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyUp' && wakeKeys.delete(input.code)) { event.preventDefault(); return; }
    if (input.type !== 'keyDown') return;
    if (NOT_WAKE_KEYS.has(input.key)) { event.preventDefault(); return; }
    if (!WAKE_PASS_KEYS.has(input.key) && (wakeKeys.has(input.code) || !screenOn())) {
      // Dark screen: this key only wakes it (autorepeat of the same key too).
      event.preventDefault();
      wakeKeys.add(input.code);
      wakeScreen();
      return;
    }
    if (NAV_KEYS.has(input.key) || (extra && extra.has(input.key))) {
      event.preventDefault();
      if (mainWindow) mainWindow.webContents.send('nav:key', input.key === 'Escape' ? 'BrowserBack' : input.key);
    }
  });
}

// A page that is laid out for a fixed width (the Ridgeline UI declares
// <meta name="t6-layout-width" content="390">) is zoomed to fill the window:
// 540 / 390 on the panel, whose weston output is already scaled 2x. A page
// without the tag (the old UI) is shown at 1:1.
function fitLayoutWidth(win) {
  win.webContents.on('dom-ready', async () => {
    let width = 0;
    try {
      width = await win.webContents.executeJavaScript(
        "Number(document.querySelector('meta[name=\"t6-layout-width\"]')?.content) || 0");
    } catch { /* page gone */ }
    const [contentWidth] = win.getContentSize();
    win.webContents.setZoomFactor(width > 0 ? contentWidth / width : 1);
  });
}

// A failed load of the panel page is retried. At boot the first load can fail
// even though t6-paneld is already listening: Chromium aborts requests in
// flight when the host's network changes (ERR_NETWORK_CHANGED while
// NetworkManager brings the links up), 127.0.0.1 included. Nothing else
// reloads a failed main frame, so the kiosk would stay on its background
// colour (a lit black screen) until restarted.
function retryFailedLoad(win) {
  let tries = 0;
  let timer = null;
  win.webContents.on('did-fail-load', (event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: aborted by another navigation
    clearTimeout(timer);
    const delay = Math.min(500 * 2 ** tries++, 5000);
    console.error(`panel: loading ${url} failed (${description}), retry in ${delay} ms`);
    timer = setTimeout(() => { if (!win.isDestroyed()) win.loadURL(PANEL_URL); }, delay);
  });
  win.webContents.on('did-finish-load', () => { tries = 0; });
}

function createWindow() {
  const windowed = !!process.env.WINDOWED;
  const win = new BrowserWindow({
    // The UI scales to the window, so a smaller framed window is fine for
    // desktop testing; the panel itself runs fullscreen kiosk at native size.
    width: windowed ? 540 : SIZE.width,
    height: windowed ? 1040 : SIZE.height,
    fullscreen: !windowed,
    frame: windowed,
    kiosk: !windowed,
    backgroundColor: themeBg,
    webPreferences: {
      preload: `${__dirname}/preload.js`,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow = win;
  routeNavKeys(win.webContents);
  fitLayoutWidth(win);
  retryFailedLoad(win);
  win.loadURL(PANEL_URL);
  // No more Preview-toolbar geometry hack here: the weston compositor scale
  // (panel/app/compositor.ini) plus a genuinely responsive panel UI (no more fixed
  // 1080x2160 canvas + JS transform, see style.css) means the Preview view
  // now sees the real, correctly-scaled viewport on its own — see
  // refs/linux-wayland-dpi.md.

  previewView = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  previewView.setBackgroundColor(VIEWER_BG); // the viewer's colour, so loading shows no flash
  win.contentView.addChildView(previewView);
  routeNavKeys(previewView.webContents, PREVIEW_EXIT_KEYS);
  previewView.setVisible(false); // hidden until preview:open

  // On-panel verification: screenshot once after load, but keep running so the
  // app stays on the physical screen for interactive testing.
  // PANEL_SHOT_JS optionally runs a snippet first (e.g. openSettings()) so a
  // screenshot can target a sub-page, not just the home screen.
  if (process.env.PANEL_SHOT) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 4000));
      if (process.env.PANEL_SHOT_JS) {
        try { await win.webContents.executeJavaScript(process.env.PANEL_SHOT_JS); } catch (e) { console.error('PANEL_SHOT_JS', e); }
        await new Promise((r) => setTimeout(r, 2500));
      }
      fs.writeFileSync(process.env.PANEL_SHOT, (await win.webContents.capturePage()).toPNG());
      console.log('PANEL_SHOT written');
    });
  }
  return win;
}

app.whenReady().then(() => {
  createWindow();
});
app.on('window-all-closed', () => app.quit());
