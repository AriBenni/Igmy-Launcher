const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLibrary } = require('../lib/library');

function setup() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lib-')), 'library.json');
  return { file, ...createLibrary(() => file) };
}
const answer = (n) => ({ ask: async () => n, notice: async () => {} });
const titles = (games) => games.map((g) => g.title);

test('saving keeps the previous list as a backup', () => {
  const lib = setup();
  lib.saveLib([{ id: 'a', title: 'A' }]);
  lib.saveLib([{ id: 'b', title: 'B' }]);
  assert.deepStrictEqual(titles(lib.loadLib()), ['B']);
  assert.match(fs.readFileSync(lib.file + '.bak', 'utf8'), /"A"/);
});

for (const [name, choice, expected] of [['restores the backup', 0, ['A']], ['can start empty', -1, []]]) {
  test(`a damaged library ${name}`, async () => {
    const lib = setup();
    lib.saveLib([{ id: 'a', title: 'A' }]);
    lib.saveLib([{ id: 'a', title: 'A' }]);
    fs.writeFileSync(lib.file, '{broken');
    await lib.checkLibrary(answer(choice));
    assert.deepStrictEqual(titles(lib.loadLib()), expected);
    assert.strictEqual(fs.readFileSync(lib.file + '.corrupt', 'utf8'), '{broken');
  });
}