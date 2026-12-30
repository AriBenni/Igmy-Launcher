const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const v = require('../versions');

const temp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lib-')), 'library.json');
const sample = path.join(__dirname, 'fixtures', 'library.v1.json');

test('1 -> 2 keeps the games, fills defaults and backs up the original', () => {
  const file = temp();
  fs.copyFileSync(sample, file);
  const games = v.readLibrary(file);
  assert.strictEqual(games[0].favorite, false);
  assert.strictEqual(games[1].totalPlayed, 5000);
  v.writeLibrary(file, games);
  assert.strictEqual(v.versionOf(file), 2);
  assert.deepStrictEqual(v.readLibrary(file), games);
  assert.deepStrictEqual(fs.readFileSync(file.replace('.json', '.v1.bak')), fs.readFileSync(sample));
});

test('a newer file is neither read nor overwritten', () => {
  const file = temp();
  const text = '{"version":99,"games":[]}';
  fs.writeFileSync(file, text);
  assert.throws(() => v.readLibrary(file));
  assert.throws(() => v.writeLibrary(file, []));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
});