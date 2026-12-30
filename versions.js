// Versioning for library.json and settings.json. No Electron here, so it can be tested with plain Node.
const fs = require('fs');

// Raise a number only for a real change (rename, new meaning, different shape), and add a step
// under the OLD number. A new field only needs a line in gameDefaults.
const LIBRARY_VERSION = 2;   // 1 = the plain list, 2 = { version, games }
const SETTINGS_VERSION = 1;
const LIBRARY_STEPS = {
  1: (games) => games,   // only the wrapper is new, the games don't change
};
const SETTINGS_STEPS = {};

const gameDefaults = {
  title: 'Untitled', customTitle: null, author: null, summary: null, pageUrl: null, downloadUrl: null,
  fileName: null, uploadLabel: null, folder: null, launcher: null, customLauncher: null, launchArgs: null,
  cover: null, customCover: null, external: false, favorite: false, addedAt: 0, lastPlayed: null, totalPlayed: 0,
};

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const parse = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const versionIn = (data) => (Array.isArray(data) ? 1 : isObject(data) ? data.version ?? 1 : null);
// null when the file is missing or damaged
const versionOf = (file) => { try { return versionIn(parse(file)); } catch { return null; } };

function upgrade(value, from, to, steps) {
  if (!Number.isInteger(from) || from < 1 || from > to) throw new Error(`Unsupported file version: ${from}`);
  for (let v = from; v < to; v++) value = steps[v](value);
  return value;
}

// Always returns today's shape, whatever version is on disk. Throws if damaged or too new.
function readLibrary(file) {
  const data = parse(file);
  const games = Array.isArray(data) ? data : data?.games;
  if (!Array.isArray(games) || !games.every(isObject)) throw new Error('Not a game list');
  return upgrade(games, versionIn(data), LIBRARY_VERSION, LIBRARY_STEPS).map((g) => ({ ...gameDefaults, ...g }));
}

function readSettings(file) {
  const data = parse(file);
  if (!isObject(data)) throw new Error('Not a settings file');
  return upgrade(data, versionIn(data), SETTINGS_VERSION, SETTINGS_STEPS);
}

// keeps library.v1.bak (or settings.v1.bak), and never replaces an earlier, different copy
function backupOld(file, version) {
  let copy = file.replace(/\.json$/, `.v${version}.bak`);
  if (fs.existsSync(copy) && !fs.readFileSync(copy).equals(fs.readFileSync(file))) {
    copy = copy.replace(/\.bak$/, `.${Date.now()}.bak`);
  }
  fs.copyFileSync(file, copy);
}

function write(file, current, data) {
  const onDisk = versionOf(file);
  if (onDisk > current) throw new Error('This file was saved by a newer version of the app, so it was not changed.');
  if (onDisk !== null && onDisk < current) backupOld(file, onDisk);   // if this fails, nothing is written
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
const writeLibrary = (file, games) => write(file, LIBRARY_VERSION, { version: LIBRARY_VERSION, games });
const writeSettings = (file, settings) => write(file, SETTINGS_VERSION, { ...settings, version: SETTINGS_VERSION });

module.exports = { LIBRARY_VERSION, SETTINGS_VERSION, versionOf, readLibrary, readSettings, writeLibrary, writeSettings };