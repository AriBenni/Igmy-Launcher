// Loading, saving and restoring library.json. The path is passed in, so tests can use a temporary folder.
const fs = require('fs');
const { readLibrary, writeLibrary } = require('../versions');

const tryList = (file) => { try { return readLibrary(file); } catch { return null; } };

function createLibrary(dbPathOf) {
  function loadLib() {
    try { return readLibrary(dbPathOf()); } catch { /* try the backup */ }
    try {
      const list = readLibrary(dbPathOf() + '.bak');
      fs.copyFileSync(dbPathOf() + '.bak', dbPathOf());
      return list;
    } catch {
      // keep a damaged file for hand recovery before anything saves over it
      if (fs.existsSync(dbPathOf())) fs.copyFileSync(dbPathOf(), dbPathOf() + '.corrupt');
      return [];
    }
  }
  function saveLib(lib) {
    try { readLibrary(dbPathOf()); fs.copyFileSync(dbPathOf(), dbPathOf() + '.bak'); } catch { /* nothing good to back up */ }
    writeLibrary(dbPathOf(), lib);
  }

  // Run at start-up. ask and notice show the pop-ups.
  async function checkLibrary({ ask, notice }) {
    const file = dbPathOf();
    fs.rmSync(file + '.tmp', { force: true });   // a save that was cut off half way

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
  }

  return { loadLib, saveLib, checkLibrary };
}

module.exports = { createLibrary };