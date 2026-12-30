// File work on game folders. No Electron here, so it can be tested with plain Node.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');   // zlib.crc32 needs Node 20.15+ or 22.2+

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// Windows antivirus and search indexing can hold freshly extracted files for a few seconds,
// which makes a rename fail with EPERM. Wait and try again (about 14 seconds in all).
async function renameRetry(from, to, rename = fs.promises.rename) {
  for (let attempt = 1; ; attempt++) {
    try { return await rename(from, to); } catch (err) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt >= 10) throw err;
      await sleep(attempt * 300);
    }
  }
}

// Lifts a game out of the single folder many archives wrap it in
async function flatten(dir) {
  const entries = fs.readdirSync(dir).filter((n) => n !== '__MACOSX');
  if (entries.length !== 1) return '';
  const inner = path.join(dir, entries[0]);
  if (!fs.statSync(inner).isDirectory()) return '';
  const tmp = path.join(dir, `.flatten-${Date.now()}`);
  await renameRetry(inner, tmp);
  for (const n of fs.readdirSync(tmp)) await renameRetry(path.join(tmp, n), path.join(dir, n));
  fs.rmdirSync(tmp);
  return entries[0] + '/';
}

module.exports = { crcOf, filesIn, mergeSaves, removeTree, renameRetry, flatten };