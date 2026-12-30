const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { crcOf, filesIn, mergeSaves, removeTree, renameRetry, flatten } = require('../lib/files');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
function make(files) {
  const dir = temp();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const crcs = async (dir) => Object.fromEntries(await Promise.all(filesIn(dir).map(async (f) => [f, await crcOf(path.join(dir, f))])));
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

test('an update keeps saves and backs up clashing edits', async () => {
  const original = make({ 'game.txt': 'v1', 'config.ini': 'default' });
  const oldList = await crcs(original);
  const oldDir = make({ 'game.txt': 'v1', 'config.ini': 'mine', 'saves/1.sav': 'progress' });
  const newDir = make({ 'game.txt': 'v2', 'config.ini': 'new default' });
  const backup = temp();
  await mergeSaves(oldDir, newDir, oldList, await crcs(newDir), backup);
  assert.strictEqual(read(newDir, 'saves/1.sav'), 'progress');
  assert.strictEqual(read(newDir, 'game.txt'), 'v2');
  assert.strictEqual(read(newDir, 'config.ini'), 'new default');
  assert.strictEqual(read(backup, 'config.ini'), 'mine');
});

test('deleting a game folder leaves linked folders alone', async () => {
  const outside = make({ 'keep.txt': 'keep' });
  const dir = make({ 'a/b/c.txt': 'x' });
  fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
  const result = await removeTree(dir);
  assert.strictEqual(result.failed, 0);
  assert.strictEqual(fs.existsSync(dir), false);
  assert.strictEqual(read(outside, 'keep.txt'), 'keep');
});

test('a briefly locked rename is tried again', async () => {
  let calls = 0;
  await renameRetry('a', 'b', async () => {
    if (++calls < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
  });
  assert.strictEqual(calls, 3);
});

test('flatten lifts the game out of its wrapper folder', async () => {
  const dir = make({ 'Game/Game/data.txt': 'x', 'Game/run.exe': 'y' });
  assert.strictEqual(await flatten(dir), 'Game/');
  assert.deepStrictEqual(filesIn(dir).sort(), ['Game/data.txt', 'run.exe']);
});