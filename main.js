const { app, BaseWindow, BrowserWindow, WebContentsView, ipcMain, Menu, dialog, net, shell, session, nativeImage, Tray, clipboard } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');   // zlib.crc32 needs Node 20.15+ or 22.2+
const { spawn, execFile } = require('child_process');
const extract = require('extract-zip');
const { LIBRARY_VERSION, SETTINGS_VERSION, versionOf, readLibrary, readSettings, writeLibrary, writeSettings } = require('./versions');
const { path7z } = require('7zip-bin-full');   // reads .7z and .rar

// ---- log file: errors and warnings are kept in <app data>/Logs/main.log ----
const logPath = () => path.join(app.getPath('userData'), 'Logs', 'main.log');
const fmtLog = (v) => {
  if (v instanceof Error) return v.stack || v.message;
  if (typeof v === 'object' && v !== null) { try { return JSON.stringify(v); } catch { return String(v); } }
  return String(v);
};
function writeLog(level, args) {
  try {
    const file = logPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > 1048576) fs.renameSync(file, file.replace(/\.log$/, '.old.log')); } catch { /* no log yet */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${args.map(fmtLog).join(' ')}\n`);
  } catch { /* logging must never break the app */ }
}
for (const level of ['error', 'warn']) {
  const original = console[level].bind(console);
  console[level] = (...args) => { original(...args); writeLog(level.toUpperCase(), args); };
}
const logInfo = (...args) => writeLog('INFO', args);

let lastCrashNotice = 0;
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  if (app.isReady() && Date.now() - lastCrashNotice > 60000) {   // one message a minute at most
    lastCrashNotice = Date.now();
    notice('Something went wrong', `${err.message}\n\nDetails were saved to the log file (Settings, then Open log folder).`).catch(() => {});
  }
});
process.on('unhandledRejection', (reason) => console.error('Unhandled rejection:', reason));

// Only one copy at a time: a second launch just brings the first window forward
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();
app.setAppUserModelId('com.kaya.itchAltLibrary');   // matches appId in package.json
app.on('second-instance', () => { if (win) showWindow(); });   // also brings it back from the tray

const TOOLBAR_H = 48;
const ITCH_URL = 'https://itch.io';
const ITCH_HOST = /(^|\.)itch\.io$/;
const isItchPage = (u) => u.protocol === 'https:' && ITCH_HOST.test(u.hostname);
const tryUrl = (raw) => { try { return new URL(raw); } catch { return null; } };
const here = (file) => path.join(__dirname, file);

// itch.io pages sometimes jump to itch:// links, which make the OS open the official itch app.
// Only normal web pages may load here; anything else is dropped.
const isWebUrl = (raw) => /^(https?:|about:|blob:|data:)/i.test(String(raw));
const logLoadError = (err) => console.error('Page failed to load:', err.message);   // e.g. when offline
let lastBlocked = 0;
function keepInApp(wc) {
  const stop = (e, url) => {
    const target = String(url || e.url);
    if (isWebUrl(target)) return;
    e.preventDefault();
    console.log('Blocked link:', target);
    if (Date.now() - lastBlocked < 3000) return;   // one message per burst
    lastBlocked = Date.now();
    sendProgress({   // shows as a red bar in the toolbar
      id: 'blocked-link', phase: 'error', name: 'Link blocked',
      error: `That link opens the official itch app (${target.slice(0, 60)}). Use the Download button next to the file instead.`,
    });
  };
  wc.on('will-navigate', stop);
  wc.on('will-redirect', stop);
  wc.on('will-frame-navigate', (e) => stop(e));   // also catches links inside iframes
}
const downloads = new Map();   // game id -> { item, cancelled }
const retryInfo = new Map();   // game id -> { url, page, name }: what a failed download needs to be tried again
let pendingRetry = null;       // a retry that is waiting for its download to begin
let win, toolbarView, storeView, libraryView, navView, settingsView;

const running = new Map();    // game id -> the launched game's process
const coverCache = new Map();   // game page URL -> cover image URL
const updaters = new Map();     // hidden window's webContents -> the reinstall job using it
const busy = new Set();         // ids of games being downloaded or installed
const sessions = new Map();     // game id -> when the current play session began
let badge = null;               // the taskbar overlay picture, drawn once

const popups = new Map();       // popup webContents -> { data, win, finish }

// Custom replacement for the Windows message box.
// Resolves to 0 for the ok button, the list position for an option, or -1 for cancel.
// askFull also gives back the text typed into the box when data.input is set: { index, text }.
const ask = (data) => askFull(data).then((r) => r.index);
function askFull(data) {
  return new Promise((resolve) => {
    showWindow();   // a question can't be answered while the app sits in the tray
    const popup = new BrowserWindow({
      parent: win,
      modal: true,
      show: false,
      frame: false,
      resizable: false,
      width: 440,
      height: 200,
      useContentSize: true,
      backgroundColor: '#222222',
      webPreferences: { preload: here('dialog-preload.js') },
    });
    const wc = popup.webContents;
    let answer = -1;                        // closing the window any other way counts as cancel
    let typed = '';
    popups.set(wc, {
      data,
      win: popup,
      finish: (index, text) => { answer = index; typed = typeof text === 'string' ? text.slice(0, 2048) : ''; popup.close(); },
    });
    popup.on('closed', () => { popups.delete(wc); resolve({ index: answer, text: typed }); });
    popup.loadFile(here('dialog.html'));
  });
}

ipcMain.handle('dialog:data', (e) => popups.get(e.sender)?.data);
ipcMain.on('dialog:answer', (e, index, text) => popups.get(e.sender)?.finish(index, text));
ipcMain.on('dialog:ready', (e, height) => {   // size the window to its text, then show it
  const popup = popups.get(e.sender)?.win;
  if (!popup) return;
  popup.setContentSize(440, Math.ceil(height));
  popup.center();
  popup.show();
});

const notice = (title, detail) => ask({ title: String(title), detail: String(detail), ok: 'OK' });
ipcMain.handle('app:notice', (e, title, detail) => notice(title, detail));

const dbPath = () => path.join(app.getPath('userData'), 'library.json');
function loadLib() {
  try { return readLibrary(dbPath()); } catch { /* try the backup */ }
  try {
    const list = readLibrary(dbPath() + '.bak');
    fs.copyFileSync(dbPath() + '.bak', dbPath());
    return list;
  } catch {
    // keep a damaged file for hand recovery before anything saves over it
    if (fs.existsSync(dbPath())) fs.copyFileSync(dbPath(), dbPath() + '.corrupt');
    return [];
  }
}
function saveLib(lib) {
  try { readLibrary(dbPath()); fs.copyFileSync(dbPath(), dbPath() + '.bak'); } catch { /* nothing good to back up */ }
  writeLibrary(dbPath(), lib);
}
const findGame = (id) => loadLib().find((g) => g.id === id);
const rmFile = (file) => file && fs.rmSync(file, { force: true });
const libraryChanged = () => {   // the Library page re-renders itself
  if (!libraryView.webContents.isDestroyed()) libraryView.webContents.send('library:changed');
  refreshBadge();
};

// ---- keeping saves on reinstall ----
const manifestPath = (slug) => path.join(app.getPath('userData'), 'Manifests', slug + '.json');

async function crcOf(file) {
  let crc = 0;
  for await (const chunk of fs.createReadStream(file)) crc = zlib.crc32(chunk, crc);
  return crc;
}

function filesIn(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return filesIn(full, base);
    return e.isFile() ? [path.relative(base, full).split(path.sep).join('/')] : [];
  });
}

// Copies the player's files from the old install into the new one, before the swap
async function mergeSaves(oldDir, newDir, oldList, newList, backupDir) {
  for (const rel of filesIn(oldDir)) {
    if (/^_cover\.\w+$/.test(rel)) continue;
    const from = path.join(oldDir, rel);
    const to = path.join(newDir, rel);
    const crc = await crcOf(from);
    if (crc === oldList[rel]) continue;               // untouched game file
    const clash = fs.existsSync(to);
    if (clash && crc === newList[rel]) continue;      // already identical
    // carry over if created while playing, or changed by you but not by the new version
    const keep = oldList[rel] === undefined ? !clash : newList[rel] === oldList[rel];
    const target = keep ? to : path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(from, target);
  }
}

// ---- update check ----
// The date from the "Updated" row in the page's information panel, as milliseconds, or null
function parseUpdated(html) {
  const m = String(html).match(/<td[^>]*>\s*Updated\s*<\/td>\s*<td[^>]*>\s*<abbr[^>]*\btitle="([^"]+)"/i);
  if (!m) return null;
  const t = Date.parse(m[1].replace('@', ' ').replace(/&amp;/g, '&'));
  return Number.isFinite(t) ? t : null;
}

async function pageUpdatedAt(pageUrl) {   // { fetched: did the page load, at: its Updated date or null }
  const u = new URL(pageUrl);
  if (!isItchPage(u)) return { fetched: false, at: null };
  const res = await session.fromPartition('persist:itch').fetch(u.href, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    console.warn(`Update check: ${u.href} answered ${res.status}`);
    return { fetched: false, at: null };
  }
  return { fetched: true, at: parseUpdated(await res.text()) };
}

let checking = null;
const checkUpdates = (manual = false) => (checking ||= runUpdateCheck(manual).finally(() => { checking = null; }));

async function runUpdateCheck(manual) {
  const queue = loadLib().filter((g) => g.pageUrl);
  const found = [];   // titles of games with a new update
  let read = 0;       // pages that loaded
  let dated = 0;      // of those, pages with an "Updated" date
  const worker = async () => {
    for (let g = queue.shift(); g; g = queue.shift()) {
      try {
        await new Promise((r) => setTimeout(r, 3000));   // space out requests to itch.io
        const { fetched, at } = await pageUpdatedAt(g.pageUrl);
        if (fetched) read++;
        if (at) dated++;
        const lib = loadLib();   // reload: it may have changed while fetching
        const entry = lib.find((x) => x.id === g.id);
        if (!entry || !at || at <= (entry.installedAt || entry.addedAt) || at <= (entry.updateAt || 0)) continue;
        entry.updateAt = at;
        saveLib(lib);
        found.push(entry.title);
      } catch (err) {
        console.error('Update check failed:', g.title, err.message);
      }
    }
  };
  await worker();   // one page at a time
  logInfo(`Update check: ${read} page(s) read, ${dated} with an Updated date, ${found.length} newer than the install.`);
  if (read && !dated) {   // every page loaded but none had the date: the page layout probably changed
    console.warn('Update check: no page had an "Updated" date. The itch.io page layout may have changed.');
    if (manual) notice('Could not read update dates', 'The game pages loaded, but none showed an "Updated" date. Details are in the log file.').catch(() => {});
  }
  if (found.length) libraryChanged();
  return found.length;
}

ipcMain.handle('library:seen', (e, id) => {
  const lib = loadLib();
  const entry = lib.find((g) => g.id === id);
  if (entry?.updateAt) { entry.seenAt = entry.updateAt; saveLib(lib); refreshBadge(); }
});

async function rememberCover(wc) {
  try {
    const url = wc.getURL();
    const u = new URL(url);
    if (!ITCH_HOST.test(u.hostname) || u.pathname === '/') return;

    const info = await wc.executeJavaScript(`(() => {
      const meta = (sel) => document.querySelector(sel)?.content || null;
      return {
        cover: meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]') ||
               document.querySelector('link[rel="image_src"]')?.href || null,
        rawTitle: document.title || null,
        summary: meta('meta[property="og:description"]') || meta('meta[name="description"]') || null,
      };
    })()`);

    const isDownloadView = u.searchParams.has('download') || /\/download(\/|$)/.test(u.pathname);
    const { title, author } = parseTitle(info.rawTitle, isDownloadView);

    const key = cleanPageUrl(url);
    const prev = coverCache.get(key) || {};
    coverCache.set(key, {
      cover: info.cover || prev.cover || null,
      title: title || prev.title || null,
      author: author || prev.author || null,
      summary: info.summary || prev.summary || null,
    });
  } catch (err) {
    console.error('page lookup failed:', err.message);
  }
}

function layout() {
  const { width, height } = win.getContentBounds();
  toolbarView.setBounds({ x: 0, y: 0, width, height: TOOLBAR_H });
  const body = { x: 0, y: TOOLBAR_H, width, height: height - TOOLBAR_H };
  storeView.setBounds(body);
  navView.setBounds({ x: width - 104, y: height - 60, width: 80, height: 36 });   // clear of the scrollbar
  libraryView.setBounds(body);
  settingsView.setBounds(body);
}

// newer Electron keeps history on navigationHistory, older on webContents
const storeHistory = () => {
  const wc = storeView.webContents;
  return wc.navigationHistory?.canGoBack ? wc.navigationHistory : wc;
};
function sendNavState() {
  if (navView.webContents.isDestroyed() || storeView.webContents.isDestroyed()) return;
  const h = storeHistory();
  navView.webContents.send('nav:state', { back: h.canGoBack(), forward: h.canGoForward() });
}
ipcMain.handle('nav:back', () => { const h = storeHistory(); if (h.canGoBack()) h.goBack(); });
ipcMain.handle('nav:forward', () => { const h = storeHistory(); if (h.canGoForward()) h.goForward(); });

let currentTab = 'store';
function showTab(tab) {
  // settings is an overlay: the page underneath stays visible
  if (tab !== 'settings') currentTab = tab;
  settingsView.setVisible(tab === 'settings');
  navView.setVisible(tab === 'store');   // hidden while settings is open
  storeView.setVisible(currentTab === 'store');
  libraryView.setVisible(currentTab === 'library');
  if (tab === 'library') {
    libraryChanged();   // look again for games deleted outside the app
    libraryView.webContents.focus();   // so Ctrl+F and the keyboard reach the Library page
  }
  if (tab === 'settings') {
    settingsView.webContents.focus();   // so Escape works
    settingsView.webContents.send('settings:shown');
  }
}

// tells the toolbar which tab is current, after the main process switched tabs
const syncTab = () => toolbarView.webContents.send('tab:changed', currentTab === 'store' ? 'Store' : 'Library');

function createWindow() {
  win = new BaseWindow({
    width: 1280,
    height: 800,
    title: 'Alt Itch Library',
    icon: here('assets/icon.ico'),
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#111111', symbolColor: '#eeeeee', height: TOOLBAR_H },
  });
  const preload = here('preload.js');

  // itch.io treats a user agent with "itch" in it as its own app and offers itch:// links, so drop
  // this app's name. The Electron token stays, so the browser is not passed off as plain Chrome.
  const itchSession = session.fromPartition('persist:itch');
  lockPermissions(itchSession);
  lockPermissions(session.defaultSession);
  itchSession.setUserAgent(itchSession.getUserAgent().replace(/\s+(?:itch[ -]?library|itch-manager)\/\S+/gi, ''));

  toolbarView = new WebContentsView({ webPreferences: { preload } });
  libraryView = new WebContentsView({ webPreferences: { preload } });
  // No preload on the store view: the website must never touch your IPC.
  // The partition keeps your itch.io login between restarts.
  storeView = new WebContentsView({ webPreferences: { partition: 'persist:itch' } });
  keepInApp(storeView.webContents);
  attachStoreMenu(storeView.webContents);
  hookDownloads(storeView.webContents.session);
  storeView.webContents.on('did-finish-load', () => rememberCover(storeView.webContents));
  storeView.webContents.on('did-navigate-in-page', () => rememberCover(storeView.webContents));

  settingsView = new WebContentsView({ webPreferences: { preload } });
  navView = new WebContentsView({ webPreferences: { preload } });
  for (const v of [settingsView, navView]) v.setBackgroundColor('#00000000');
  settingsView.webContents.loadFile(here('settings.html'));
  navView.webContents.loadFile(here('nav.html'));
  navView.webContents.on('did-finish-load', sendNavState);
  storeView.webContents.on('did-navigate', sendNavState);
  storeView.webContents.on('did-navigate-in-page', sendNavState);

  // navView goes last so it sits on top of the store
  for (const v of [storeView, libraryView, settingsView, toolbarView, navView]) win.contentView.addChildView(v);

  toolbarView.webContents.loadFile(here('toolbar.html'));
  // library.html is loaded after the start-up self-check (see the end of this file)
  storeView.webContents.loadURL(ITCH_URL).catch(logLoadError);

  // Keep target=_blank links in the same view instead of spawning windows
  storeView.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) storeView.webContents.loadURL(url).catch(logLoadError);   // itch:// and the like are ignored
    return { action: 'deny' };
  });

  // no connection: show a page with a Retry button instead of a blank view
  storeView.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || code > -100 || /^file:/i.test(url)) return;   // -3 is a cancelled load
    console.warn(`The store page did not load (${code} ${desc}): ${url}`);
    storeView.webContents.loadFile(here('offline.html'), { query: { u: url } }).catch(logLoadError);
  });
  for (const [view, name] of [[toolbarView, 'toolbar'], [libraryView, 'Library'], [storeView, 'Store'], [settingsView, 'Settings'], [navView, 'navigation']]) {
    recoverOnCrash(view.webContents, name);
  }

  win.on('resize', layout);
  win.on('closed', () => app.quit());   // a hidden reinstall window must not keep the app running
  layout();
  showTab('store');
}

// Websites may go fullscreen and capture the pointer (browser games); everything else is refused
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write']);
function lockPermissions(ses) {
  ses.setPermissionRequestHandler((wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
  ses.setPermissionCheckHandler((wc, permission) => ALLOWED_PERMISSIONS.has(permission));
}

// A page that crashes is reloaded; one that keeps crashing is left alone and logged
const crashes = new Map();
function recoverOnCrash(wc, name) {
  wc.on('render-process-gone', (e, details) => {
    console.error(`The ${name} page stopped working (${details.reason}).`);
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    const recent = (crashes.get(name) || []).filter((t) => now - t < 60000);
    recent.push(now);
    crashes.set(name, recent);
    if (recent.length > 3) { notice(`The ${name} page keeps stopping`, 'Restart the app. Details are in the log file.').catch(() => {}); return; }
    setTimeout(() => { if (!wc.isDestroyed()) wc.reload(); }, 500);
  });
  wc.on('unresponsive', () => console.warn(`The ${name} page is not responding.`));
}

function sendProgress(data) {
  if (toolbarView && !toolbarView.webContents.isDestroyed()) {
    toolbarView.webContents.send('download:progress', data);
  }
}

ipcMain.handle('app:showTab', (e, tab) => showTab(tab));

ipcMain.handle('app:home', () => {
  showTab('store');
  storeView.webContents.loadURL(ITCH_URL).catch(logLoadError);
});

// the entry goes first, so a failed file removal can't leave a half-deleted game listed
function removeEntry(game) {
  saveLib(loadLib().filter((g) => g.id !== game.id));   // reload: the library may have changed meanwhile
  rmFile(game.customCover);
  libraryChanged();
}

// ---- deleting a game ----
const deleting = new Set();      // ids being deleted: their cover is let go, and they can't be deleted twice
const deletingDirs = new Set();  // folders being emptied right now

// closes programs and everything they started; resolves when that is done
const killPids = (pids) => new Promise((resolve) => {
  if (process.platform === 'win32') {
    const c = spawn('taskkill', ['/T', '/F', ...pids.flatMap((p) => ['/pid', String(p)])], { windowsHide: true });
    c.on('error', resolve);
    c.on('close', resolve);
  } else {
    for (const p of pids) {
      try { process.kill(-p, 'SIGKILL'); } catch { try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ } }
    }
    resolve();
  }
});

// Empties a folder without freezing the app, a few files at a time, and reports how far it got.
// A file that stays locked is counted, not fatal.
async function removeTree(dir, onProgress) {
  const files = [];
  const dirs = [];
  const walk = async (d) => {
    dirs.push(d);
    for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else files.push(full);   // links are removed as links, never followed
    }
  };
  await walk(dir);

  const unlink = async (f) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try { await fs.promises.unlink(f); return true; } catch (err) {
        if (err.code === 'ENOENT') return true;
        if (err.code === 'EPERM' || err.code === 'EACCES') await fs.promises.chmod(f, 0o666).catch(() => {});   // read-only files
        if (attempt < 3) await sleep(250 * (attempt + 1));
      }
    }
    return false;
  };

  let done = 0;
  let next = 0;
  let failed = 0;
  let last = 0;
  onProgress?.(0, files.length);
  const worker = async () => {
    while (next < files.length) {
      if (!(await unlink(files[next++]))) failed++;
      done++;
      if (onProgress && Date.now() - last > 100) { last = Date.now(); onProgress(done, files.length); }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  onProgress?.(done, files.length);

  dirs.sort((a, b) => b.length - a.length);   // deepest first
  for (const d of dirs) { try { await fs.promises.rmdir(d); } catch { /* not empty if a file stayed */ } }
  return { total: files.length, failed };
}

// the folder was renamed out of the way already; empty it in the background with a progress bar
async function backgroundDelete(title, dir, id) {
  const key = `delete:${id}`;
  deletingDirs.add(dir);
  sendProgress({ id: key, phase: 'deleting', name: title, percent: null });
  try {
    const res = await removeTree(dir, (done, total) => sendProgress({ id: key, phase: 'deleting', name: title, percent: total ? done / total : 1 }));
    if (res.failed) {
      sendProgress({ id: key, phase: 'error', name: title,
        error: `${res.failed} file${res.failed === 1 ? '' : 's'} could not be removed because something is using them. They will be removed the next time the app starts.` });
    } else {
      sendProgress({ id: key, phase: 'deleted', name: title });
    }
  } catch (err) {
    console.error('Delete failed:', err);
    sendProgress({ id: key, phase: 'error', name: title, error: err.message });
  } finally {
    deletingDirs.delete(dir);
  }
}

// finishes deletions that were cut off or had locked files; returns what it removed
async function finishDeletions() {
  const out = { items: 0, bytes: 0 };
  const roots = new Set([defaultDir(), libraryDir(), ...(loadSettings().libraryDirs || [])].map((r) => path.resolve(r)));
  for (const root of roots) {
    for (const n of safeReaddir(root).filter((x) => x.startsWith('.deleting-'))) {
      const dir = path.join(root, n);
      if (deletingDirs.has(dir)) continue;
      deletingDirs.add(dir);
      try {
        const size = await sizeOf(dir);
        if (!(await removeTree(dir)).failed) { out.items++; out.bytes += size; }
      } catch (err) {
        console.error('Could not finish deleting', dir, err.message);
      } finally {
        deletingDirs.delete(dir);
      }
    }
  }
  return out;
}

ipcMain.handle('library:delete', async (e, id) => {
  const game = findGame(id);
  if (!game) return { ok: false, error: 'Game not found' };
  if (deleting.has(id)) return { ok: false, error: 'This game is already being deleted.' };
  if (busy.has(id)) return { ok: false, error: 'This game is downloading. Try again when it finishes.' };
  if (running.has(id)) return { ok: false, error: 'Close the game first' };

  if (game.external) {
    const gone = !fs.existsSync(game.folder);
    const sure = await ask({
      title: `Remove "${game.title}"?`,
      detail: gone ? 'The game files are no longer on your computer.' : 'The game files stay on your computer.',
      ok: 'Remove',
      cancel: 'Cancel',
    });
    if (sure !== 0 || running.has(id)) return { ok: false, cancelled: true };
    removeEntry(game);
    return { ok: true };
  }

  // Safety: never delete anything outside our own Library folder
  const target = path.resolve(game.folder);
  if (!isManaged(target)) {
    return { ok: false, error: 'Refusing to delete outside the library folder' };
  }

  if (!fs.existsSync(target)) {   // deleted outside the app: only the entry is left
    const sure = await ask({
      title: `Remove "${game.title}" from the library?`,
      detail: 'The game folder is already gone, so only the library entry is removed.',
      ok: 'Remove',
      cancel: 'Cancel',
    });
    if (sure !== 0 || running.has(id)) return { ok: false, cancelled: true };
    rmFile(manifestPath(id));
    removeEntry(game);
    return { ok: true };
  }

  const answer = await ask({
    danger: true,
    title: `Delete "${game.title}"?`,
    detail: 'The game folder will be permanently deleted, including any saves stored inside it. ' +
            'It will not go to the Recycle Bin. Saves kept in AppData or Documents stay where they are.',
    ok: 'Delete game',
    cancel: 'Keep game',
  });
  if (answer !== 0) return { ok: false, cancelled: true };
  if (busy.has(id)) return { ok: false, error: 'This game started downloading. Try again when it finishes.' };
  if (running.has(id)) return { ok: false, error: 'The game was started while you were deciding. Close it first.' };

  deleting.add(id);
  libraryChanged();   // the tile lets go of its cover image, which lives in the folder
  try {
    await sleep(400);
    // Renaming is instant and all-or-nothing, and Windows refuses it while anything is using the
    // folder, so a lock shows up before a single file has been deleted.
    const hidden = path.join(path.dirname(target), `.deleting-${path.basename(target)}-${Date.now()}`);
    const tryRename = async (tries, wait) => {
      for (let n = 0; n < tries; n++) {
        try { fs.renameSync(target, hidden); return null; } catch (err) {
          if (err.code === 'ENOENT') return null;   // already gone
          if (n === tries - 1) return err;
        }
        await sleep(wait);
      }
      return null;
    };

    let err = await tryRename(3, 500);
    while (err) {
      const procs = await gameProcessInfo(target);
      if (procs.length) {
        const names = [...new Set(procs.map((p) => p.name))];
        const close = await ask({
          danger: true,
          title: `"${game.title}" is still in use`,
          detail: `These programs are running from the game's folder: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', and more' : ''}. ` +
                  'Close them and delete the game? Unsaved progress will be lost.',
          ok: 'Close them and delete',
          cancel: 'Keep game',
        });
        if (close !== 0) return { ok: false, cancelled: true };
        await killPids(procs.map((p) => p.pid));
        err = await tryRename(5, 600);
      } else {
        const again = await ask({
          title: `"${game.title}" can't be deleted yet`,
          detail: 'Something is still using its files. Close any File Explorer window showing the game\'s folder, ' +
                  'and wait for any antivirus scan to finish, then try again.',
          ok: 'Try again',
          cancel: 'Keep game',
        });
        if (again !== 0) return { ok: false, cancelled: true };
        err = await tryRename(2, 500);
      }
    }

    rmFile(manifestPath(id));
    removeEntry(game);   // the game leaves the library now; the files go in the background
    if (fs.existsSync(hidden)) backgroundDelete(game.title, hidden, id);
    return { ok: true };
  } finally {
    deleting.delete(id);
    libraryChanged();
  }
});

ipcMain.handle('library:chooseExe', async (e, id) => {
  const game = findGame(id);
  if (!game) return { ok: false, error: 'Game not found' };
  if (busy.has(id)) return { ok: false, error: 'This game is downloading. Try again when it finishes.' };

  const folder = path.resolve(game.folder);
  const picked = await dialog.showOpenDialog(win, {
    title: `Choose the executable for ${game.title}`,
    defaultPath: game.launcher ? path.dirname(game.launcher) : folder,
    filters: process.platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : [],
    properties: ['openFile'],
  });
  if (picked.canceled) return { ok: false, cancelled: true };

  const file = path.resolve(picked.filePaths[0]);
  if (!game.external && !file.startsWith(folder + path.sep)) {
    return { ok: false, error: 'Choose a file inside this game\'s folder.' };
  }

  const lib = loadLib();   // reload: the library may have changed while the picker was open
  const entry = lib.find((g) => g.id === id);
  if (!entry) return { ok: false, error: 'Game not found' };
  entry.launcher = file;
  if (entry.external) entry.folder = path.dirname(file);
  else entry.customLauncher = path.relative(folder, file);
  saveLib(lib);
  libraryChanged();
  return { ok: true };
});

ipcMain.handle('library:openPage', (e, id) => {
  const u = tryUrl(findGame(id)?.pageUrl);
  if (!u) return { ok: false, error: 'No store page saved for this game' };
  if (!isItchPage(u)) return { ok: false, error: 'Not an itch.io page' };
  storeView.webContents.loadURL(u.href).catch((err) => console.error(err.message));
  showTab('store');
  syncTab();
  return { ok: true };
});

ipcMain.handle('library:openFolder', async (e, id) => {
  const game = findGame(id);   // look it up yourself, like Play and Delete
  if (!game) return { ok: false, error: 'Game not found' };

  const target = path.resolve(game.folder);
  if ((!game.external && !isManaged(target)) || !fs.existsSync(target)) {
    return { ok: false, error: 'Folder not found' };
  }

  const err = await shell.openPath(target);   // returns '' on success, an error string on failure
  return err ? { ok: false, error: err } : { ok: true };
});

function flatten(dir) {
  const entries = fs.readdirSync(dir).filter((n) => n !== '__MACOSX');
  if (entries.length !== 1) return '';
  const inner = path.join(dir, entries[0]);
  if (!fs.statSync(inner).isDirectory()) return '';
  const tmp = path.join(dir, `.flatten-${Date.now()}`);
  fs.renameSync(inner, tmp);
  for (const n of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, n), path.join(dir, n));
  fs.rmdirSync(tmp);
  return entries[0] + '/';
}

function extract7z(file, dir, onProgress) {
  const exe = path7z.replace('app.asar', 'app.asar.unpacked');   // binaries can't run from inside an asar
  if (process.platform !== 'win32') { try { fs.chmodSync(exe, 0o755); } catch { /* already set */ } }
  return new Promise((resolve, reject) => {
    // -p with no password makes protected archives fail instead of waiting for input
    const child = spawn(exe, ['x', file, `-o${dir}`, '-y', '-p', '-bsp1', '-bso0'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let errors = '';
    child.stdout.on('data', (d) => {
      const pct = String(d).match(/(\d+)%/g)?.pop();
      if (pct && onProgress) onProgress(parseInt(pct, 10) / 100);
    });
    child.stderr.on('data', (d) => { errors += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(
      /password/i.test(errors) ? 'This archive needs a password.' : 'Could not extract the archive.'))));
  });
}

// Private download pages (paid games) may carry no cover, so read it from the game's own page
async function pageCover(pageUrl) {
  try {
    const u = new URL(pageUrl);
    if (!isItchPage(u)) return null;
    const res = await session.fromPartition('persist:itch').fetch(u.href, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const tag = (await res.text()).match(/<meta\b[^>]*\bproperty=["']og:image["'][^>]*>/i)?.[0];
    return tag?.match(/\bcontent=["']([^"']+)["']/i)?.[1].replace(/&amp;/g, '&') || null;
  } catch (err) {
    console.error('Cover lookup failed:', err.message);
    return null;
  }
}

async function installGame({ filePath, pageUrl, downloadUrl, coverUrl, title, author, summary, uploadLabel, startedAt, onExtract }) {
  const slug = slugFromUrl(pageUrl);
  // an installed game stays where it is, so its saves are found
  const old = findGame(slug);
  const dest = old && !old.external ? old.folder : path.join(libraryDir(), slug);
  const staging = dest + '.new';
  const backup = `${dest}.old-${Date.now()}`;   // unique, so a kept copy is never overwritten
  const backupDir = path.join(app.getPath('userData'), 'Backups', `${slug}-${Date.now()}`);
  let newList = {};

  await requireSpace(path.dirname(dest), installSpaceNeeded(filePath));   // before anything is created

  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });

  let coverTmp = null;
  let oldList = null;
  try {
    if (filePath.toLowerCase().endsWith('.zip')) {
      let count = 0, last = -1;
      await extract(filePath, {
        dir: staging,
        onEntry: (entry, zipfile) => {
          count++;
          if (!entry.fileName.endsWith('/')) newList[entry.fileName] = entry.crc32;
          const pct = Math.floor((count / zipfile.entryCount) * 100);
          if (onExtract && pct !== last) { last = pct; onExtract(pct / 100); }
        },
      });
      const prefix = flatten(staging);
      newList = Object.fromEntries(Object.entries(newList)
        .filter(([n]) => !n.startsWith('__MACOSX/'))
        .map(([n, crc]) => [n.slice(prefix.length), crc]));
    } else if (/\.(7z|rar)$/i.test(filePath)) {
      await extract7z(filePath, staging, onExtract);
      flatten(staging);
      for (const rel of filesIn(staging)) newList[rel] = await crcOf(path.join(staging, rel));
    } else {
      fs.copyFileSync(filePath, path.join(staging, path.basename(filePath)));
      newList[path.basename(filePath)] = await crcOf(filePath);
    }

    const coverSource = coverUrl || await pageCover(pageUrl);
    coverTmp = coverSource ? await saveCover(coverSource, staging) : null;

    // No new cover: carry the old one over before the old folder is removed
    const oldEntry = findGame(slug);
    const oldCover = oldEntry?.customCover ? null : oldEntry?.cover;   // your own cover lives elsewhere
    if (!coverTmp && oldCover && fs.existsSync(oldCover)) {
      coverTmp = path.join(staging, path.basename(oldCover));
      fs.copyFileSync(oldCover, coverTmp);
    }

    try { oldList = JSON.parse(fs.readFileSync(manifestPath(slug), 'utf8')); } catch { /* installed before lists */ }
    // an error here stops the install and leaves the old copy alone
    if (oldList && fs.existsSync(dest)) await mergeSaves(dest, staging, oldList, newList, backupDir);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });   // never leave a half-extracted copy behind
    if (err.code === 'ENOSPC') throw new Error('The drive ran out of space while installing.');
    throw err;
  }

  // Swap the new copy in. If the game is running, the first rename fails before anything is deleted.
  try {
    if (fs.existsSync(dest)) fs.renameSync(dest, backup);
    fs.renameSync(staging, dest);
  } catch (err) {
    console.error('Swap failed:', err);
    if (!fs.existsSync(dest) && fs.existsSync(backup)) fs.renameSync(backup, dest);   // put the old copy back
    fs.rmSync(staging, { recursive: true, force: true });
    throw new Error('Could not replace the game folder. Is the game still running?');
  }
  try {
    if (!oldList && fs.existsSync(backup)) {   // no file list: keep the whole old folder
      fs.mkdirSync(path.dirname(backupDir), { recursive: true });
      try {
        fs.renameSync(backup, backupDir);
      } catch {   // a different drive: copy, then remove
        fs.cpSync(backup, backupDir, { recursive: true });
        fs.rmSync(backup, { recursive: true, force: true });
      }
    } else {
      fs.rmSync(backup, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    }
    fs.mkdirSync(path.dirname(manifestPath(slug)), { recursive: true });
    fs.writeFileSync(manifestPath(slug), JSON.stringify(newList));
  } catch (err) {
    console.error('Could not remove the old copy:', err.message);   // the new copy is already in place
  }

  const cover = coverTmp ? path.join(dest, path.basename(coverTmp)) : null;

  // a hand-picked executable wins, as long as the new copy still has it
  const before = findGame(slug);
  const custom = before?.customLauncher ? path.join(dest, before.customLauncher) : null;
  let launcher = custom && fs.existsSync(custom) ? custom : null;
  let customLauncher = launcher ? before.customLauncher : null;
  if (!launcher) {
    const found = findLauncher(dest, slug);
    launcher = found.best;
    if (!found.confident) {   // several files look about equally likely: the player decides
      const picked = await ask({
        title: 'Which file starts the game?',
        detail: `Several files in "${before?.customTitle || title || slug}" could be its launcher. ` +
                'Pick the one that starts the game. You can change it later in the game\'s settings.',
        options: found.choices.map((c) => path.relative(dest, c.full)),
        cancel: 'Use the best guess',
      });
      if (picked >= 0) {
        launcher = found.choices[picked].full;
        customLauncher = path.relative(dest, launcher);   // remembered across reinstalls
      }
    }
  }

  const all = loadLib();   // reload: the library may have changed during the install
  const prev = all.find((g) => g.id === slug);
  const lib = all.filter((g) => g.id !== slug);
  lib.push({
    id: slug,
    title: prev?.customTitle || (title || pageUrl.split('/').pop().replace(/-/g, ' ')).slice(0, 120),
    customTitle: prev?.customTitle || null,
    favorite: !!prev?.favorite,
    author: author || null,
    summary: (summary || prev?.summary || '').trim().slice(0, 400) || null,   // the page's short description
    pageUrl,
    downloadUrl: downloadUrl || prev?.downloadUrl || null,   // private link, needed for paid games
    fileName: path.basename(filePath),     // remembered so the reinstall can pick the same file
    // the choice made in the reinstall list; dropped if a different file was installed by hand
    uploadLabel: uploadLabel || (prev?.fileName === path.basename(filePath) ? prev.uploadLabel : null) || null,
    folder: dest,
    launcher,
    customLauncher,
    cover: prev?.customCover || cover,
    customCover: prev?.customCover || null,
    addedAt: prev ? prev.addedAt : Date.now(),
    installedAt: startedAt,
    lastPlayed: prev?.lastPlayed || null,
    totalPlayed: prev?.totalPlayed || 0,
    launchArgs: prev?.launchArgs || null,
  });
  saveLib(lib);
  libraryChanged();
}

// Runs INSIDE the itch page, so it can't use Node or anything else from main.js
// wanted: { fileName, label } from the last install. choice: what the player picked from the list.
function pickDownload(wanted, choice) {
  const isDl = (el) => /^\s*download\s*$/i.test(el.textContent);
  // Drop version numbers, but keep 32/64-bit apart
  const norm = (s) => s.toLowerCase()
    .replace(/x86[ _-]64/g, 'x64')
    .replace(/(win(?:dows)?|linux|x)[ _-]?(32|64|86)/g, (m, os, bits) => os + (bits === '64' ? 'sixfour' : 'threetwo'))
    .replace(/v?\d+(\.\d+)*/g, '')
    .replace(/[^a-z]/g, '');
  const rowOf = (btn) => {            // the biggest container holding only this one Download button
    let row = btn;
    while (row.parentElement && row.parentElement !== document.body &&
           [...row.parentElement.querySelectorAll('a, button')].filter(isDl).length === 1) {
      row = row.parentElement;
    }
    return row;
  };
  const labelOf = (btn) => {          // file name plus platforms, as shown in the list
    const row = rowOf(btn);
    const name = (row.querySelector('.name, strong') || row).textContent.replace(/\s+/g, ' ').trim();
    const platforms = [...row.querySelectorAll('[title^="Download for"]')]
      .map((el) => el.title.replace('Download for ', ''));
    return (platforms.length ? `${name} (${platforms.join(', ')})` : name).slice(0, 120);
  };

  return (async () => {
    for (let i = 0; i < 20; i++) {    // the file list can appear a moment after load
      const btns = [...document.querySelectorAll('a, button')].filter(isDl);
      if (btns.length) {
        const options = btns.map(labelOf);
        if (choice) {
          if (options[choice.index] !== choice.label) return { status: 'not-found' };
          btns[choice.index].click();
          return { status: 'clicked' };
        }
        let matches = btns;
        if (btns.length > 1) {
          const rowText = (b) => rowOf(b).textContent.toLowerCase();
          const w = (wanted.fileName || '').toLowerCase();
          const nw = norm(w);
          const nl = norm(wanted.label || '');
          matches = nl ? btns.filter((b, n) => norm(options[n]) === nl) : [];
          if (matches.length !== 1 && w) matches = btns.filter((b) => rowText(b).includes(w));
          if (!matches.length && nw.length > 3) {      // same file, new version number
            matches = btns.filter((b) => norm(rowText(b)).includes(nw));
          }
        }
        if (matches.length !== 1) return { status: 'choose', options };
        matches[0].click();
        return { status: 'clicked' };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return { status: 'not-found' };
  })();
}

// The saved private download page, only if it belongs to the same itch.io site as the game
function safeDownloadUrl(game) {
  const d = tryUrl(game.downloadUrl);
  const page = tryUrl(game.pageUrl);
  return d && page && d.protocol === 'https:' && d.hostname === page.hostname ? d.href : null;
}

ipcMain.handle('library:update', async (e, id) => {
  const game = findGame(id);
  if (!game) return { ok: false, error: 'Game not found' };
  if (busy.has(id)) return { ok: false, error: 'This game is already downloading' };
  if (running.has(id)) return { ok: false, error: 'Close the game first' };

  const u = tryUrl(game.pageUrl);
  if (!u) return { ok: false, error: 'Bad page URL' };
  if (!isItchPage(u)) return { ok: false, error: 'Not an itch.io page' };

  busy.add(id);   // claimed before the dialog, so a second click can't start another one

  // Asked here in the main process, so the page can't skip it
  const answer = await ask({
    title: `Reinstall "${game.title}"?`,
    detail:
      'The current copy will be replaced by a fresh download of the newest files. ' +
      'Your saves and changed files are kept or backed up. ' +
      'The new version may not be able to read old saves. ' +
      'Close the game first if it is running.',
    ok: 'Delete and reinstall',
    cancel: 'Cancel',
  });
  if (answer !== 0) { busy.delete(id); return { ok: false, cancelled: true }; }

  sendProgress({ id, phase: 'downloading', name: game.title, percent: null });   // instant feedback

  let hidden, hwc, ses, onStart;
  const job = { id, window: null, started: false, label: null };

  const stop = () => {   // give up: close the hidden window and free the game
    updaters.delete(hwc);
    busy.delete(id);
    if (hidden && !hidden.isDestroyed()) hidden.destroy();
  };
  const fail = (error) => {
    stop();
    sendProgress({ id, phase: 'error', name: game.title, error });
    return { ok: false, error };
  };

  try {
    // An invisible window on the same session (same itch login). The Store tab is never touched.
    hidden = new BrowserWindow({
      show: false,
      webPreferences: { partition: 'persist:itch', backgroundThrottling: false },
    });
    hwc = hidden.webContents;
    ses = hwc.session;
    job.window = hidden;
    updaters.set(hwc, job);
    keepInApp(hwc);
    hwc.setWindowOpenHandler(({ url }) => {          // never let a popup become a visible window
      if (/^https?:/i.test(url)) hwc.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });

    // Resolves once the download really begins; hookDownloads takes over from there
    const started = new Promise((resolve) => {
      onStart = (ev, item, wc) => { if (wc === hwc) { job.started = true; resolve(true); } };
      ses.on('will-download', onStart);
    });

    const wanted = { fileName: game.fileName || '', label: game.uploadLabel || '' };
    const run = (choice = null) => hwc.executeJavaScript(
      `(${pickDownload.toString()})(${JSON.stringify(wanted)}, ${JSON.stringify(choice)})`, true);

    await hidden.loadURL(safeDownloadUrl(game) || game.pageUrl);

    // Refresh the cover, but keep the title and author we already have
    const key = cleanPageUrl(game.pageUrl);
    await rememberCover(hwc);
    coverCache.set(key, {
      cover: coverCache.get(key)?.cover || null,
      title: game.title,
      author: game.author || null,
      summary: coverCache.get(key)?.summary || game.summary || null,
    });

    let result = await run();

    // Pay-what-you-want games hide the files behind the purchase page
    if (result.status === 'not-found') {
      await hidden.loadURL(game.pageUrl + '/purchase');
      const loaded = new Promise((r) => { hwc.once('did-finish-load', r); setTimeout(r, 10000); });
      const skipped = await hwc.executeJavaScript(`(() => {
        const a = [...document.querySelectorAll('a, button')]
          .find((el) => /take me to the downloads/i.test(el.textContent));
        a?.click();
        return !!a;
      })()`, true);
      if (skipped) { await loaded; result = await run(); }
    }
    console.log('update:', game.title, '->', result.status);

    // Several files and no clear match: let the player choose
    if (result.status === 'choose') {
      const { options } = result;
      const picked = await ask({
        title: 'Choose a download',
        detail: `Which file of "${game.title}" do you want to install?`,
        options,
        cancel: 'Cancel',
      });
      if (picked < 0) {
        stop();
        sendProgress({ id, phase: 'cancelled' });
        return { ok: false, cancelled: true };
      }
      job.label = options[picked];
      result = await run({ index: picked, label: job.label });
    }

    if (result.status !== 'clicked') {
      return fail('No download button was found. Check that you are signed in to itch.io. ' +
                  'If you bought this game, download it once from the Store tab first.');
    }

    const began = await Promise.race([started, new Promise((r) => setTimeout(() => r(false), 20000))]);
    if (!began) return fail('The download did not start.');
    return { ok: true };
  } catch (err) {
    return job.started ? { ok: true } : fail(err.message);   // once started, the download handler owns it
  } finally {
    if (onStart) ses.removeListener('will-download', onStart);
  }
});

function hookDownloads(ses) {
  ses.on('will-download', (event, item, wc) => {
    // a retry starts from the game's own page, whatever page the Store tab is on now
    const retrying = pendingRetry && wc === storeView.webContents && Date.now() < pendingRetry.until ? pendingRetry : null;
    if (retrying) pendingRetry = null;
    const from = retrying ? retrying.page : wc.getURL();
    const pageUrl = cleanPageUrl(from);
    const job = updaters.get(wc);
    const id = job ? job.id : slugFromUrl(pageUrl);
    const name = item.getFilename();

    // A second download of the same game would collide with the first
    if (!job && busy.has(id)) {
      event.preventDefault();
      notice('Already downloading', 'This game is already downloading.');
      return;
    }

    busy.add(id);
    const startedAt = Date.now();

    const dlRoot = path.join(app.getPath('userData'), 'Downloads');
    fs.mkdirSync(dlRoot, { recursive: true });
    const dlDir = fs.mkdtempSync(path.join(dlRoot, 'dl-'));   // own folder, so equal file names can't collide
    const savePath = path.join(dlDir, name);
    item.setSavePath(savePath);

    let downloadUrl = null;
    try {
      if (/^\/[^/]+\/download\//.test(new URL(from).pathname)) downloadUrl = from;
    } catch { /* not a normal web address */ }

    const download = { item, cancelled: false, error: null };
    downloads.set(id, download);
    retryInfo.set(id, { url: item.getURL(), page: from, name });

    // Not enough room for the file itself: stop now instead of failing half way
    const expected = item.getTotalBytes();
    if (expected > 0) {
      freeBytes(dlDir).then((free) => {
        if (free === null || free >= expected + MIN_FREE) return;
        download.error = `Not enough disk space to download this: ${formatSize(expected + MIN_FREE)} needed, ${formatSize(free)} free.`;
        try { if (item.getState() === 'progressing') item.cancel(); } catch { /* already finished */ }
      });
    }
    sendProgress({ id, phase: 'downloading', name, percent: null, cancellable: true });

    // Hold the download until the player decides: it comes from a site other than itch.io, or the game is already in the library
    const owned = !job && findGame(id);
    const foreign = !job && (() => { try { return !ITCH_HOST.test(new URL(from).hostname); } catch { return true; } })();
    let approved = Promise.resolve(true);
    if (owned || foreign) {
      item.pause();
      approved = (async () => {
        let yes = true;
        if (foreign) {
          const host = tryUrl(from)?.hostname || 'another site';
          yes = (await ask({
            danger: true,
            title: `Install \"${name}\" as a game?`,
            detail: `This file comes from ${host}, not itch.io. Only install games from sites you trust.`,
            ok: 'Install',
            cancel: 'Cancel download',
          })) === 0;
        }
        if (yes && owned) {
          yes = (await ask({
            danger: true,
            title: `Replace \"${owned.title}\"?`,
            detail: `You already have this game. Installing \"${name}\" replaces your copy. ` +
                    'Your saves and changed files are kept or backed up. Close the game first if it is running.',
            ok: 'Replace',
            cancel: 'Keep current',
          })) === 0;
        }
        if (item.getState() === 'progressing') { if (yes) item.resume(); else item.cancel(); }
        return yes;
      })();
    }

    item.on('updated', (e, state) => {
      const total = item.getTotalBytes();       // 0 means the server didn't say
      const received = item.getReceivedBytes();
      if (state === 'interrupted') {
        if (item.canResume()) {   // e.g. the connection dropped: keep what was downloaded and let the player retry
          sendProgress({ id, phase: 'interrupted', name, received, total, cancellable: true, retry: true });
          return;
        }
        item.cancel();   // makes sure 'done' fires
        return;
      }
      sendProgress({
        id, phase: 'downloading', name, received, total, cancellable: true,
        percent: total > 0 ? received / total : null,
      });
    });

    item.once('done', async (e, state) => {
      if (job) {
        updaters.delete(wc);
        if (!job.window.isDestroyed()) job.window.destroy();
      }

      downloads.delete(id);
      try {
        if (download.cancelled || !(await approved)) { retryInfo.delete(id); sendProgress({ id, phase: 'cancelled' }); return; }
        if (download.error) throw new Error(download.error);
        if (state !== 'completed') throw new Error('The download was interrupted.');
        const info = coverCache.get(pageUrl) || {};
        await installGame({
          filePath: savePath,
          pageUrl,
          downloadUrl,
          coverUrl: info.cover,
          title: info.title,
          author: info.author,
          summary: info.summary,
          uploadLabel: job?.label,
          startedAt,
          onExtract: (p) => sendProgress({ id, phase: 'extracting', name, percent: p }),
        });
        retryInfo.delete(id);
        sendProgress({ id, phase: 'done', name });
      } catch (err) {
        console.error('Install failed:', err);
        sendProgress({ id, phase: 'error', name, error: err.message, retry: retryInfo.has(id) });
      } finally {
        busy.delete(id);
        try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (err) { console.error(err.message); }
      }
    });
  });
}

const JUNK = /(unitycrashhandler|crashpad|unins|vc_?redist|dxsetup|dotnet|updater)/i;
const PICK_MARGIN = 12;   // launchers scoring this close together count as a tie

function readHead(file, n) {   // the first n bytes as text, or '' if the file can't be read
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(n);
      const got = fs.readSync(fd, buf, 0, n, 0);
      return buf.toString('latin1', 0, got);
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

// Whether a file (or, on a Mac, a .app folder) can start a game on this computer
function canLaunch(full, isDir) {
  const ext = path.extname(full).toLowerCase();
  if (process.platform === 'win32') return !isDir && ext === '.exe';
  if (process.platform === 'darwin') return isDir ? ext === '.app' : ext === '.sh';
  if (isDir) return false;
  if (['.appimage', '.sh', '.x86_64', '.x86', '.bin'].includes(ext)) return true;
  try { return ext === '' && (fs.statSync(full).mode & 0o111) !== 0 && readHead(full, 4) === '\x7fELF'; } catch { return false; }
}

// A Mac .app is a folder; the program inside it is what actually runs
function appBinary(appDir) {
  const dir = path.join(appDir, 'Contents', 'MacOS');
  try {
    const names = fs.readdirSync(dir);
    const name = names.find((n) => n === path.basename(appDir, '.app')) || names[0];
    return name ? path.join(dir, name) : null;
  } catch { return null; }
}
const programFile = (full) => (process.platform === 'darwin' && /\.app$/i.test(full) ? appBinary(full) : full);

function launchSpec(file) {
  if (process.platform === 'darwin' && /\.app$/i.test(file)) {
    const exe = appBinary(file);
    if (exe) { try { fs.chmodSync(exe, 0o755); } catch { /* not ours to change */ } }
    return exe ? { cmd: exe, args: [], cwd: path.dirname(exe) } : null;
  }
  if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o755); } catch { /* not ours to change */ } }
  // a script with no #! line can't run on its own
  if (/\.sh$/i.test(file) && readHead(file, 2) !== '#!') return { cmd: '/bin/sh', args: [file], cwd: path.dirname(file) };
  return { cmd: file, args: [], cwd: path.dirname(file) };
}

function walk(dir, depth = 0, out = []) {
  if (depth > 3) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (/^(__MACOSX|_redist|redist)$/i.test(e.name)) continue;
      if (canLaunch(full, true)) out.push({ full, depth });   // a .app is one program, don't look inside
      else walk(full, depth + 1, out);
    } else if (canLaunch(full, false)) {
      out.push({ full, depth });
    }
  }
  return out;
}

// best: the top scorer. choices: everything within PICK_MARGIN of it. confident: no real tie.
function findLauncher(dir, slug) {
  const want = slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  const found = walk(dir).filter((f) => !JUNK.test(path.basename(f.full)));
  if (!found.length) return { best: null, choices: [], confident: true };

  const scored = found.map((f) => {
    const name = path.basename(f.full, path.extname(f.full));
    const base = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const siblings = fs.readdirSync(path.dirname(f.full));
    let score = -f.depth * 10;                                   // shallower is better
    if (base && want && (base.includes(want) || want.includes(base))) score += 30;  // name matches game
    try { score += Math.min(fs.statSync(programFile(f.full) || f.full).size / 1e6, 20); } catch { /* unreadable */ }   // bigger is better, capped
    if (siblings.includes(name + '_Data')) score += 25;          // Unity
    if (siblings.some((n) => /\.pck$/i.test(n))) score += 25;    // Godot
    if (siblings.includes('data.win')) score += 25;              // GameMaker
    return { ...f, score };
  }).sort((a, b) => b.score - a.score);

  const choices = scored.filter((c) => scored[0].score - c.score < PICK_MARGIN).slice(0, 8);
  return { best: scored[0].full, choices, confident: choices.length < 2 };
}

ipcMain.handle('download:retry', async (e, id) => {
  const live = downloads.get(id);
  if (live) {   // interrupted but not finished: carry on from where it stopped
    if (live.item.getState() === 'interrupted' && live.item.canResume()) { live.item.resume(); return { ok: true }; }
    return { ok: true };   // it is already running
  }
  const info = retryInfo.get(id);
  if (!info) return { ok: false, error: 'Nothing to retry. Start the download again from the Store tab.' };
  if (busy.has(id)) return { ok: false, error: 'This game is already downloading.' };
  const mine = pendingRetry = { page: info.page, until: Date.now() + 10000 };
  try {
    storeView.webContents.downloadURL(info.url);
  } catch (err) {
    pendingRetry = null;
    return { ok: false, error: err.message };
  }
  setTimeout(() => {   // the link may have expired: say so instead of waiting forever
    if (pendingRetry !== mine) return;
    pendingRetry = null;
    retryInfo.delete(id);
    sendProgress({ id, phase: 'error', name: info.name, error: 'The download link no longer works. Start it again from the game\'s page in the Store tab.', retry: false });
  }, 10000);
  return { ok: true };
});

ipcMain.handle('download:cancel', (e, id) => {
  const download = downloads.get(id);
  if (!download) { retryInfo.delete(id); return; }   // dismissing a failed download forgets its retry
  download.cancelled = true;
  download.item.cancel();
});

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  const defaults = { checkOnLaunch: true, checkIntervalHours: 0 };
  try { return { ...defaults, ...readSettings(settingsPath()) }; }
  catch { return defaults; }
}
function saveSettings(patch) {
  writeSettings(settingsPath(), { ...loadSettings(), ...patch });
}

const defaultDir = () => path.join(app.getPath('userData'), 'Library');
const libraryDir = () => loadSettings().libraryDir || defaultDir();
// every folder ever used, so older installs can still be opened and deleted
const isManaged = (target) => [defaultDir(), ...(loadSettings().libraryDirs || [])]
  .some((root) => target.startsWith(path.resolve(root) + path.sep));

ipcMain.handle('settings:chooseDir', async () => {
  const current = libraryDir();
  try { fs.mkdirSync(current, { recursive: true }); } catch { /* the picker falls back to its own folder */ }
  const picked = await dialog.showOpenDialog(win, {
    title: 'Choose where new games are installed',
    defaultPath: current,   // opens where games are installed now
    properties: ['openDirectory', 'createDirectory'],
  });
  if (picked.canceled) return { ok: false, cancelled: true };
  let dir = path.resolve(picked.filePaths[0]);
  // our own subfolder, so a download can never replace something that was already there
  if (path.basename(dir) !== 'ItchLibrary') dir = path.join(dir, 'ItchLibrary');
  if (isManaged(dir)) return { ok: false, error: 'Choose a folder outside your current game folders.' };
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { return { ok: false, error: err.message }; }
  saveSettings({ libraryDir: dir, libraryDirs: [...new Set([...(loadSettings().libraryDirs || []), dir])] });
  return { ok: true };
});
ipcMain.handle('settings:resetDir', () => saveSettings({ libraryDir: null }));
ipcMain.handle('settings:close', () => {
  showTab(currentTab);
  syncTab();
});
ipcMain.handle('settings:get', () => ({ ...loadSettings(), currentDir: libraryDir() }));
ipcMain.handle('settings:set', (e, s) => {
  const patch = Object.fromEntries(['checkOnLaunch', 'minimizeOnLaunch'].filter((k) => k in s).map((k) => [k, !!s[k]]));
  if ('checkIntervalHours' in s) patch.checkIntervalHours = [3, 6, 12, 24].includes(Number(s.checkIntervalHours)) ? Number(s.checkIntervalHours) : 0;
  saveSettings(patch);
  if ('checkIntervalHours' in patch) scheduleChecks();
});
ipcMain.handle('temp:clear', () => cleanTemp());
ipcMain.handle('updates:check', () => checkUpdates(true));
ipcMain.handle('data:open', (e, name) => {
  if (!['Library', 'Backups', 'Logs'].includes(name)) return;
  const dir = name === 'Library' ? libraryDir() : path.join(app.getPath('userData'), name);
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});

// Existing games stay where they are; the library only points at them
ipcMain.handle('library:add', async () => {
  const picked = await dialog.showOpenDialog(win, {
    title: 'Choose the game\'s executable',
    filters: process.platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : [],
    properties: ['openFile'],
  });
  if (picked.canceled) return { ok: false, cancelled: true };
  const file = path.resolve(picked.filePaths[0]);
  const lib = loadLib();
  if (lib.some((g) => g.launcher === file)) return { ok: false, error: 'That game is already in your library.' };
  const folder = path.dirname(file);
  lib.push({
    id: `local-${Date.now()}`, external: true,
    title: (path.basename(folder) || path.basename(file, path.extname(file))).slice(0, 120),
    author: null, pageUrl: null, folder, launcher: file, cover: null, addedAt: Date.now(),
  });
  saveLib(lib);
  libraryChanged();
  return { ok: true };
});

function updateGame(id, change) {
  const lib = loadLib();
  const entry = lib.find((g) => g.id === id);
  if (!entry) return { ok: false, error: 'Game not found' };
  change(entry);
  saveLib(lib);
  return { ok: true };
}

ipcMain.handle('library:favorite', (e, id, on) => updateGame(id, (g) => { g.favorite = !!on; }));

ipcMain.handle('library:rename', (e, id, title) => {
  const name = String(title).trim().slice(0, 120);
  if (!name) return { ok: false, error: 'The title is empty' };
  const res = updateGame(id, (g) => { g.title = g.customTitle = name; });
  libraryChanged();
  return res;
});

// ---- game options ----
ipcMain.handle('library:setOptions', (e, id, opts) => {
  const args = String(opts?.launchArgs ?? '').trim().slice(0, 1000);
  const res = updateGame(id, (g) => { g.launchArgs = args || null; });
  libraryChanged();
  return res;
});

ipcMain.handle('library:gameSize', async (e, id) => {   // not for added games: their folder could be anything
  const g = findGame(id);
  return g && !g.external && g.folder ? folderSize(g.folder) : null;
});

ipcMain.handle('library:copyLink', (e, id) => {
  const u = tryUrl(findGame(id)?.pageUrl);
  if (!u) return { ok: false, error: 'No store page saved for this game' };
  clipboard.writeText(u.href);
  return { ok: true };
});

ipcMain.handle('library:resetCover', (e, id) => {
  const game = findGame(id);
  if (!game) return { ok: false, error: 'Game not found' };
  if (!game.customCover) return { ok: true };
  let original = null;   // the cover that came with the game is still in its folder
  try {
    const n = fs.readdirSync(game.folder).find((f) => /^_cover\.\w+$/.test(f));
    if (n) original = path.join(game.folder, n);
  } catch { /* folder gone */ }
  let old = null;
  const res = updateGame(id, (g) => { old = g.customCover; g.customCover = null; g.cover = original; });
  rmFile(old);
  libraryChanged();
  return res;
});

ipcMain.handle('library:resetPlaytime', async (e, id) => {
  const game = findGame(id);
  if (!game) return { ok: false, error: 'Game not found' };
  if (running.has(id)) return { ok: false, error: 'Close the game first' };
  const sure = await ask({
    danger: true,
    title: `Reset playtime for "${game.title}"?`,
    detail: 'The total time played is set back to zero.',
    ok: 'Reset',
    cancel: 'Keep',
  });
  if (sure !== 0 || running.has(id)) return { ok: false, cancelled: true };
  const res = updateGame(id, (g) => { g.totalPlayed = 0; });
  libraryChanged();
  return res;
});

// Picks the program again, like right after an install
ipcMain.handle('library:autoExe', async (e, id) => {
  const game = findGame(id);
  if (!game) return { ok: false, error: 'Game not found' };
  if (busy.has(id)) return { ok: false, error: 'This game is downloading. Try again when it finishes.' };
  if (running.has(id)) return { ok: false, error: 'Close the game first' };
  if (!game.folder || !fs.existsSync(game.folder)) return { ok: false, error: 'The game files are missing.' };
  const found = findLauncher(game.folder, game.id);
  if (!found.best) return { ok: false, error: 'No program that can start the game was found in its folder.' };
  let file = found.best, chosen = false;
  if (!found.confident) {
    const picked = await ask({
      title: 'Which file starts the game?',
      detail: `Several files in "${game.title}" could be its launcher. Pick the one that starts the game.`,
      options: found.choices.map((c) => path.relative(game.folder, c.full)),
      cancel: 'Use the best guess',
    });
    if (picked >= 0) { file = found.choices[picked].full; chosen = true; }
  }
  const res = updateGame(id, (g) => {
    g.launcher = file;
    g.customLauncher = chosen && !g.external ? path.relative(game.folder, file) : null;   // a pick is remembered
  });
  libraryChanged();
  return res;
});

const COVER_MAX = 20 * 1048576;
function imageExt(buf) {   // what the bytes really are, whatever the link or the server says
  if (buf.length > 12) {
    if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return '.png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
    if (buf.toString('latin1', 0, 4) === 'GIF8') return '.gif';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  }
  return null;
}

async function downloadCover(raw) {
  const u = tryUrl(String(raw).trim());
  if (!u || !/^https?:$/.test(u.protocol)) throw new Error('Enter a web address that starts with http:// or https://');
  const res = await net.fetch(u.href, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`The server answered with error ${res.status}.`);
  if (Number(res.headers.get('content-length')) > COVER_MAX) throw new Error('That image is too large (over 20 MB).');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > COVER_MAX) throw new Error('That image is too large (over 20 MB).');
  const ext = imageExt(buf);
  if (!ext) throw new Error('That link is not a PNG, JPG, GIF or WebP image.');
  return { buf, ext };
}

// how: 'file' opens a file picker; 'clipboard' uses a copied image, or a copied image link
ipcMain.handle('library:chooseCover', async (e, id, how) => {
  if (!findGame(id)) return { ok: false, error: 'Game not found' };
  const dir = path.join(app.getPath('userData'), 'Covers');
  const target = (ext) => path.join(dir, `${path.basename(id)}-${Date.now()}${ext}`);
  let file;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (how === 'clipboard') {
      const image = clipboard.readImage();
      if (!image.isEmpty()) {
        file = target('.png');
        fs.writeFileSync(file, image.toPNG());
      } else {
        const link = tryUrl(String(clipboard.readText() || '').trim());
        if (!link || !/^https?:$/.test(link.protocol)) {
          return { ok: false, error: 'The clipboard has no image or image link. Copy one first, then try again.' };
        }
        const { buf, ext } = await downloadCover(link.href);
        file = target(ext);
        fs.writeFileSync(file, buf);
      }
    } else {
      const picked = await dialog.showOpenDialog(win, {
        title: 'Choose a cover image',
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
        properties: ['openFile'],
      });
      if (picked.canceled) return { ok: false, cancelled: true };
      const source = picked.filePaths[0];
      file = target(path.extname(source).toLowerCase());
      fs.copyFileSync(source, file);
    }
  } catch (err) {
    return { ok: false, error: err.name === 'TimeoutError' ? 'The image took too long to download.' : err.message };
  }
  let old = null;
  const res = updateGame(id, (g) => { old = g.customCover; g.cover = g.customCover = file; });
  if (!res.ok) { rmFile(file); return res; }   // the game was removed meanwhile
  rmFile(old);
  libraryChanged();
  return res;
});

async function folderSize(dir) {
  let total = 0;
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await folderSize(full);
    else if (e.isFile()) total += (await fs.promises.stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}
// installed games only: an added game's folder could be something like the Desktop
ipcMain.handle('library:size', async () => {
  let total = 0;
  for (const g of loadLib().filter((x) => !x.external)) total += await folderSize(g.folder);
  return total;
});

ipcMain.handle('library:list', () =>
  // downloadUrl is private and the page doesn't need it
  loadLib().map(({ downloadUrl, ...g }) => ({
    ...g,
    running: running.has(g.id),
    missing: !g.folder || !fs.existsSync(g.folder),                       // deleted or moved outside the app
    launcher: g.launcher && fs.existsSync(g.launcher) ? g.launcher : null,   // a launcher that is gone can't be played
    cover: g.cover && !deleting.has(g.id) ? pathToFileURL(g.cover).href : null,
  }))
);

// ---- finding a game's programs ----
// Many launchers (Ren'Py games like DDLC, for example) start the real game and quit at once, so
// the process we started is not the game. These find every program that runs from the game's folder.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, timeout: 10000, maxBuffer: 16 * 1048576 }, (err, out) => resolve(err ? '' : String(out)));
});

async function gameProcessInfo(folder) {   // [{ pid, name }] for everything running from the folder
  if (!folder) return [];
  const root = path.resolve(folder) + path.sep;
  const list = [];
  if (process.platform === 'win32') {
    const quoted = root.replace(/['\u2018\u2019\u201A\u201B]/g, (m) => m + m);   // PowerShell single-quote rules
    const script = `$f='${quoted}'; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($f, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "$($_.ProcessId)|$($_.Name)" }`;
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\|(.*)$/);
      if (m) list.push({ pid: Number(m[1]), name: m[2].trim() });
    }
  } else {
    const out = await run('ps', ['-axo', 'pid=,args=']);
    for (const line of out.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (m && m[2].includes(root)) list.push({ pid: Number(m[1]), name: path.basename(m[2].split(' ')[0]) });
    }
  }
  return list.filter((p) => Number.isInteger(p.pid) && p.pid > 0 && p.pid !== process.pid);
}
const gameProcesses = async (folder) => (await gameProcessInfo(folder)).map((p) => p.pid);

// "-windowed -name 'My Game'" -> ['-windowed', '-name', 'My Game']
function splitArgs(text) {
  const out = [];
  let cur = '', quote = null, started = false;
  for (const ch of String(text || '')) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) { if (started || cur) { out.push(cur); cur = ''; started = false; } }
    else { cur += ch; started = true; }
  }
  if (started || cur) out.push(cur);
  return out;
}

const HANDOFF_MS = 10000;   // how long a launcher that quit gets to show its real game
// Waits until nothing from the game's folder is running any more.
// Cheap checks every second; a full look for new programs every 15 seconds.
async function watchGame(id, child, folder) {
  const began = Date.now();
  let known = new Set();
  let seen = false;
  for (let tick = 0; running.get(id) === child; tick++) {
    if (known.size && tick % 15 !== 0) for (const p of known) if (!isAlive(p)) known.delete(p);
    if (!known.size || tick % 15 === 0) known = new Set(await gameProcesses(folder));
    if (known.size) seen = true;
    else if (seen || Date.now() - began > HANDOFF_MS) return;
    await sleep(1000);
  }
}

ipcMain.handle('library:play', (e, id) => {
  const game = findGame(id);   // look it up yourself
  if (!game || !game.launcher) return { ok: false, error: 'No launcher found' };
  if (running.has(id)) return { ok: true };

  if (!fs.existsSync(game.launcher)) {
    notice('Game files not found', `"${game.title}" can't start because its files are missing.`);
    libraryChanged();
    return { ok: false, error: 'Game files not found' };
  }
  const spec = launchSpec(game.launcher);
  if (!spec) {
    notice('Could not start the game', 'No program was found inside this app.');
    return { ok: false, error: 'No program found' };
  }

  const child = spawn(spec.cmd, [...spec.args, ...splitArgs(game.launchArgs)], {
    cwd: spec.cwd,                                   // many games break without this
    detached: true,
    stdio: 'ignore',
  });
  running.set(id, child);
  child.on('spawn', () => {   // only counts if the game actually started
    sessions.set(id, Date.now());
    const lib = loadLib();
    const entry = lib.find((g) => g.id === id);
    if (!entry) return;
    entry.lastPlayed = Date.now();
    if (loadSettings().minimizeOnLaunch) hideToTray();
    saveLib(lib);
    libraryChanged();
  });

  let failed = false;
  const ended = () => {   // the game is closed, or it never started
    if (running.get(id) !== child) return;
    running.delete(id);
    endSession(id);
    libraryChanged();
  };
  // The launcher quitting does not mean the game closed: wait for the programs in its folder too
  child.on('exit', () => {
    if (failed) return;
    watchGame(id, child, game.folder).catch((err) => console.error('Game watch failed:', err.message)).finally(ended);
  });
  child.on('error', (err) => {
    failed = true;
    ended();
    notice('Could not start the game', err.message);
  });
  child.unref();

  libraryChanged();
  return { ok: true };
});

ipcMain.handle('library:stop', async (e, id) => {
  const game = findGame(id);
  if (!game || !running.has(id)) return { ok: false, error: 'The game is not running' };

  const answer = await ask({
    danger: true,
    title: `Close "${game.title}"?`,
    detail: 'The game is closed immediately, so any unsaved progress will be lost.',
    ok: 'Close game',
    cancel: 'Keep playing',
  });
  const child = running.get(id);   // it may have been closed while the question was open
  if (answer !== 0 || !child) return { ok: false, cancelled: true };

  // the launcher may be gone while the real game runs, so close everything from the game's folder
  const pids = [...new Set([child.pid, ...(await gameProcesses(game.folder))])].filter(Boolean);
  if (process.platform === 'win32') {
    // /T also closes any processes a program started
    spawn('taskkill', ['/T', '/F', ...pids.flatMap((p) => ['/pid', String(p)])], { windowsHide: true })
      .on('error', () => child.kill());
  } else {
    for (const p of pids) {
      try { process.kill(-p, 'SIGKILL'); } catch { try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ } }
    }
  }
  return { ok: true };
});

function cleanPageUrl(raw) {
  try {
    const u = new URL(raw);
    const game = u.pathname.split('/').filter(Boolean)[0] || 'unknown-game';
    return `${u.origin}/${game}`;
  } catch {
    return 'https://itch.io/unknown-game';
  }
}

function slugFromUrl(pageUrl) {
  const u = new URL(pageUrl);
  const dev = u.hostname.split('.')[0];
  const game = u.pathname.split('/').filter(Boolean)[0] || 'unknown-game';
  return `${dev}-${game}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

async function saveCover(coverUrl, destDir) {
  try {
    const u = new URL(coverUrl);
    if (u.protocol !== 'https:') return null;
    const res = await net.fetch(coverUrl);
    if (!res.ok) return null;
    let ext = path.extname(u.pathname).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) ext = '.jpg';
    const file = path.join(destDir, '_cover' + ext);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return file;
  } catch (err) {
    console.error('Cover fetch failed:', err);
    return null;
  }
}

function parseTitle(raw, isDownloadView) { // Helps with the downloaded names
  if (!raw) return { title: null, author: null };
  let t = raw.replace(/\s*[-|–]\s*itch\.io\s*$/i, '').trim();
  if (isDownloadView) t = t.replace(/^Download\s+/i, '');   // only strip it on the download view
  const i = t.lastIndexOf(' by ');                          // last one, in case the game's name contains "by"
  if (i > 0) return { title: t.slice(0, i).trim(), author: t.slice(i + 4).trim() };
  return { title: t, author: null };
}

// ---- playtime ----
function endSession(id) {
  const began = sessions.get(id);
  if (!began) return;
  sessions.delete(id);
  const ms = Date.now() - began;
  if (ms < 1000) return;   // it never really started
  try {
    const lib = loadLib();
    const entry = lib.find((g) => g.id === id);
    if (!entry) return;
    entry.totalPlayed = (entry.totalPlayed || 0) + ms;
    saveLib(lib);
  } catch (err) { console.error('Could not save playtime:', err.message); }
}
// the games keep running after the app closes, so count what has been played so far
app.on('before-quit', () => { for (const id of [...sessions.keys()]) endSession(id); });

// ---- update badge ----
const pendingUpdates = () => loadLib().filter((g) => g.updateAt && g.seenAt !== g.updateAt).length;

function badgeIcon() {   // a round dot in the app's red, drawn here so no picture file is needed
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
      const a = Math.max(0, Math.min(1, size / 2 - 1 - d + 0.5));   // soft edge
      const o = (y * size + x) * 4;   // BGRA, premultiplied
      buf[o] = 92 * a; buf[o + 1] = 92 * a; buf[o + 2] = 250 * a; buf[o + 3] = 255 * a;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
}

function refreshBadge() {
  if (!win || win.isDestroyed()) return;
  try {
    const n = pendingUpdates();   // updates the player hasn't looked at yet
    if (process.platform === 'win32') {
      win.setOverlayIcon(n ? (badge ||= badgeIcon()) : null, n ? `${n} game update${n === 1 ? '' : 's'}` : '');
    } else {
      app.setBadgeCount(n);
    }
  } catch (err) { console.error('Badge failed:', err.message); }
}

// ---- tray: hide the app while a game runs ----
let tray = null;
let asleep = false;           // the store page is muted, and may be stopped
let wasMuted = false;
let storeStopped = false;     // its process was ended to free memory and CPU
let unloadTimer = null;
const UNLOAD_AFTER = 2 * 60 * 1000;   // a quick hide and show never reloads the store

// While the app is hidden the store page is muted. If it stays hidden for a couple of minutes, the
// page's process is ended (the page, its scripts and its memory go), and it is reloaded on return.
function scheduleUnload() {
  clearTimeout(unloadTimer);
  unloadTimer = setTimeout(() => {
    const wc = storeView.webContents;
    if (!asleep || wc.isDestroyed()) return;
    if (busy.size) return scheduleUnload();   // not while something is downloading
    storeStopped = true;
    wc.forcefullyCrashRenderer();
  }, UNLOAD_AFTER);
}

function sleepViews() {
  if (asleep || storeView.webContents.isDestroyed()) return;
  asleep = true;
  wasMuted = storeView.webContents.audioMuted;
  storeView.webContents.setAudioMuted(true);   // a store video must not keep playing out of sight
  scheduleUnload();
}

function wakeViews() {
  clearTimeout(unloadTimer);
  if (!asleep) return;
  asleep = false;
  const wc = storeView.webContents;
  if (wc.isDestroyed()) return;
  wc.setAudioMuted(wasMuted);
  if (storeStopped) { storeStopped = false; wc.reload(); }   // same page, same history
}

const trayImage = () => {
  const img = nativeImage.createFromPath(here('assets/icon.ico'));
  return img.isEmpty() ? (badge ||= badgeIcon()) : img;
};

function hideToTray() {
  if (!win || win.isDestroyed() || !win.isVisible() || tray) return;
  try {
    tray = new Tray(trayImage());
    tray.setToolTip('Alt Itch Library');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Alt Itch Library', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]));
    tray.on('click', showWindow);
  } catch (err) {
    // with no icon to click, hiding would lose the window, so a normal minimize is used instead
    console.error('Tray unavailable, minimizing instead:', err.message);
    try { tray?.destroy(); } catch { /* already gone */ }
    tray = null;
    win.minimize();
    return;
  }
  win.hide();
  sleepViews();
}

// Brings the window back from the tray or the taskbar. Does nothing if it is already showing.
function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (tray) { tray.destroy(); tray = null; }   // the icon is only there while the window is hidden
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  wakeViews();
}
app.on('will-quit', () => { if (tray) { tray.destroy(); tray = null; } });

// ---- right-click menu for the Store tab ----
const isHttp = (u) => /^https?:/i.test(String(u || ''));
const menuText = (t) => t.replace(/&/g, '&&');   // a single & would underline the next letter on Windows

function attachStoreMenu(wc) {
  wc.on('context-menu', (e, p) => {
    const items = [];
    const group = (...entries) => {   // separators only go between groups
      if (!entries.length) return;
      if (items.length) items.push({ type: 'separator' });
      items.push(...entries);
    };

    if (isHttp(p.linkURL)) group(
      { label: 'Open link in browser', click: () => shell.openExternal(p.linkURL) },
      { label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) },
    );

    if (p.mediaType === 'image' && isHttp(p.srcURL)) group(
      { label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) },
      { label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) },
      { label: 'Open image in browser', click: () => shell.openExternal(p.srcURL) },
    );

    const selected = (p.selectionText || '').trim();
    if (p.isEditable) {
      group(
        { role: 'undo', enabled: p.editFlags.canUndo },
        { role: 'redo', enabled: p.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: p.editFlags.canCut },
        { role: 'copy', enabled: p.editFlags.canCopy },
        { role: 'paste', enabled: p.editFlags.canPaste },
        { role: 'selectAll' },
      );
    } else if (selected) {
      const shown = selected.length > 28 ? selected.slice(0, 28) + '…' : selected;
      group(
        { role: 'copy' },
        { label: menuText(`Search itch.io for “${shown}”`), click: () => wc.loadURL(`${ITCH_URL}/search?q=${encodeURIComponent(selected.slice(0, 200))}`).catch(logLoadError) },
      );
    }

    const history = storeHistory();
    group(
      { label: 'Back', enabled: history.canGoBack(), click: () => history.goBack() },
      { label: 'Forward', enabled: history.canGoForward(), click: () => history.goForward() },
      { label: 'Reload', click: () => wc.reload() },
    );

    const page = wc.getURL();
    if (isHttp(page)) group(
      { label: 'Open page in browser', click: () => shell.openExternal(page) },
      { label: 'Copy page address', click: () => clipboard.writeText(page) },
    );

    if (!app.isPackaged) group({ label: 'Inspect element', click: () => wc.inspectElement(p.x, p.y) });   // development only

    Menu.buildFromTemplate(items).popup({ window: win });
  });
}

let checkTimer = null;
function scheduleChecks() {
  clearInterval(checkTimer);
  checkTimer = null;
  const hours = Number(loadSettings().checkIntervalHours) || 0;
  if (hours > 0) checkTimer = setInterval(() => checkUpdates().catch((err) => console.error(err.message)), hours * 3600e3);
}

// ---- disk space ----
const MIN_FREE = 256 * 1048576;   // always leave this much free
const formatSize = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.ceil(b / 1048576) + ' MB');

// Free bytes on the drive that holds dir, or null if the system won't say
async function freeBytes(dir) {
  let d = path.resolve(dir);
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);   // the folder may not exist yet
  try {
    const s = await fs.promises.statfs(d);
    return s.bavail * s.bsize;
  } catch { return null; }
}

async function requireSpace(dir, needed) {
  const free = await freeBytes(dir);
  if (free !== null && free < needed) {
    throw new Error(`Not enough disk space: about ${formatSize(needed)} is needed but only ${formatSize(free)} is free.`);
  }
}

// A rough size for the unpacked game, from the archive that is already on disk
function installSpaceNeeded(filePath) {
  const size = fs.statSync(filePath).size;
  const factor = /\.zip$/i.test(filePath) ? 2 : /\.(7z|rar)$/i.test(filePath) ? 3 : 1;
  return size * factor + MIN_FREE;
}

// ---- temp files ----
const safeReaddir = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };

async function sizeOf(target) {
  const st = await fs.promises.stat(target).catch(() => null);
  if (!st) return 0;
  return st.isDirectory() ? folderSize(target) : st.size;
}

// Removes what a crash or a cancelled install leaves behind. Backups are never touched.
// Everything is listed first and then deleted one item at a time. If a download or install
// starts in the meantime it stops, so nothing that is in use gets deleted.
async function cleanTemp() {
  if (busy.size) return { ok: false, error: 'A download or install is running. Try again when it has finished.' };
  const result = { ok: true, items: 0, bytes: 0, restored: 0, stopped: false };
  const data = app.getPath('userData');

  // 1. list (nothing is awaited here, so nothing can start in between)
  const targets = [];   // restoreTo: an old copy that may be the only one left
  const dlRoot = path.join(data, 'Downloads');
  for (const n of safeReaddir(dlRoot)) targets.push({ file: path.join(dlRoot, n) });   // archives never installed
  const roots = new Set([defaultDir(), libraryDir(), ...(loadSettings().libraryDirs || [])].map((r) => path.resolve(r)));
  for (const root of roots) {
    const names = safeReaddir(root);
    for (const n of names.filter((x) => x.endsWith('.new'))) targets.push({ file: path.join(root, n) });   // half-extracted
    for (const n of names.filter((x) => /\.old-\d+$/.test(x)).sort().reverse()) {   // newest first
      targets.push({ file: path.join(root, n), restoreTo: path.join(root, n.replace(/\.old-\d+$/, '')) });
    }
  }
  for (const f of ['library.json.tmp', 'settings.json.tmp']) {   // half-written files
    if (fs.existsSync(path.join(data, f))) targets.push({ file: path.join(data, f) });
  }

  // 2. delete
  for (const t of targets) {
    const size = await sizeOf(t.file);
    if (busy.size) { result.stopped = true; break; }   // nothing is awaited between this check and the delete below
    // cut off between the two renames: the old copy is the only one left, so put it back
    if (t.restoreTo && !fs.existsSync(t.restoreTo)) {
      try { fs.renameSync(t.file, t.restoreTo); result.restored++; continue; } catch { /* delete it below */ }
    }
    try {
      fs.rmSync(t.file, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      result.items++;
      result.bytes += size;
    } catch (err) { console.error('Could not remove', t.file, err.message); }
  }
  const left = await finishDeletions();   // half-deleted games
  result.items += left.items;
  result.bytes += left.bytes;
  return result;
}

// ---- start-up self-check ----
const tryList = (file) => { try { return readLibrary(file); } catch { return null; } };

// Runs before the Library page loads, so nothing reads a damaged file first
async function selfCheck() {
  try {
    const file = dbPath();
    rmFile(file + '.tmp');   // a save that was cut off half way

    if (!tryList(file)) {
      const exists = fs.existsSync(file);
      const bak = tryList(file + '.bak');
      if (bak && (exists || bak.length)) {
        const answer = await ask({
          danger: true,
          title: exists ? 'Your library file is damaged' : 'Your library file is missing',
          detail: `A backup from your last save lists ${bak.length} game${bak.length === 1 ? '' : 's'}. ` +
                  'Restore it, or start with an empty library? ' +
                  (exists ? 'The damaged file is kept as library.json.corrupt in the app data folder.' : ''),
          ok: 'Restore backup',
          cancel: 'Start empty',
        });
        if (exists) fs.copyFileSync(file, file + '.corrupt');
        if (answer === 0) {
          fs.copyFileSync(file + '.bak', file);
        } else {
          fs.copyFileSync(file + '.bak', file + '.old-backup');   // the next save would overwrite the .bak
          writeLibrary(file, []);
        }
      } else if (exists) {
        fs.copyFileSync(file, file + '.corrupt');
        fs.rmSync(file);
        await notice('Your library file was damaged',
          'No usable backup was found, so the library starts empty. The damaged file was kept as library.json.corrupt in the app data folder.');
      }
    }

    // bring older files up to date (the old one is kept as library.v1.bak and so on)
    for (const [target, latest, save] of [
      [file, LIBRARY_VERSION, () => saveLib(loadLib())],
      [settingsPath(), SETTINGS_VERSION, () => saveSettings({})],
    ]) {
      const found = versionOf(target);
      if (found === null || found >= latest) continue;
      try {
        save();
        logInfo(`Upgraded ${path.basename(target)} from version ${found} to ${latest}`);
      } catch (err) {
        console.error('Could not upgrade', target, err.message);
      }
    }

    // a damaged file list only costs a safer (bigger) backup on the next reinstall, so just remove it
    const dir = path.join(app.getPath('userData'), 'Manifests');
    for (const f of safeReaddir(dir).filter((n) => n.endsWith('.json'))) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('Not a file list');
      } catch {
        rmFile(path.join(dir, f));
        console.warn('Removed a damaged file list:', f);
      }
    }
  } catch (err) {
    console.error('Self-check failed:', err.message);
  }
}

// The name of a data file written by a newer version of the app, or undefined
function newerFile() {
  const db = dbPath();
  const lib = versionOf(db) ?? versionOf(db + '.bak');   // the backup matters if the main file is damaged
  if (lib > LIBRARY_VERSION) return 'library.json';
  if (versionOf(settingsPath()) > SETTINGS_VERSION) return 'settings.json';
}

app.whenReady().then(async () => {
  if (!primary) return;
  const newer = newerFile();       // checked before anything can save over it
  if (newer) {
    dialog.showErrorBox('Please update Itch Library',
      `${newer} was saved by a newer version of this app. Nothing has been changed. Install the newer version to open your library.`);
    app.quit();
    return;
  }
  Menu.setApplicationMenu(null);   // must run before the window is created
  createWindow();
  await selfCheck();               // fixes a damaged library file before the Library page reads it
  if (win.isDestroyed()) return;
  libraryView.webContents.loadFile(here('library.html'));
  cleanTemp().then((r) => {
    if (r.items || r.restored) console.log(`Start-up cleanup: removed ${r.items} item(s), restored ${r.restored} game folder(s)`);
  }).catch((err) => console.error('Start-up cleanup failed:', err.message));
  finishDeletions().then((r) => {
    if (r.items) console.log(`Start-up cleanup: finished deleting ${r.items} game folder(s)`);
  }).catch((err) => console.error('Could not finish deletions:', err.message));
  refreshBadge();
  if (loadSettings().checkOnLaunch) checkUpdates();   // runs in the background
  scheduleChecks();
});