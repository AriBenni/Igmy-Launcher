// Checks that the pieces of the app still connect to each other. Needs no Electron window.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ESLint } = require('eslint');
const globals = require('globals');
const js = require('@eslint/js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const rootFiles = fs.readdirSync(root);
const html = rootFiles.filter((f) => f.endsWith('.html'));
const lib = fs.existsSync(path.join(root, 'lib'))
  ? fs.readdirSync(path.join(root, 'lib'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f.replace(/\\/g, '/'))
  : [];
const preloads = rootFiles.filter((f) => f.endsWith('preload.js'));
const appJs = [...rootFiles.filter((f) => f.endsWith('.js') && f !== 'eslint.config.js'), ...lib];
const mainJs = appJs.filter((f) => !preloads.includes(f));

const found = (files, regex) => [...new Set(files.flatMap((f) => [...read(f).matchAll(regex)].map((m) => m[1])))].sort();
const call = (start) => new RegExp(start + `\\(\\s*['"]([^'"]+)['"]`, 'g');

test('every request from a page has a handler, and every handler is used', () => {
  assert.deepStrictEqual(found(preloads, call('ipcRenderer\\.invoke')), found(mainJs, call('ipcMain\\.handle')));
  assert.deepStrictEqual(found(preloads, call('ipcRenderer\\.send')), found(mainJs, call('ipcMain\\.on')));
});

test('every message to a page has a listener, and every listener gets messages', () => {
  assert.deepStrictEqual(found(mainJs, call('webContents\\.send')), found(preloads, call('ipcRenderer\\.on')));
});

test('pages only call functions that a preload provides', () => {
  const provided = found(preloads, /^\s*(\w+):/gm);
  const missing = found(html, /window\.(?:api|popup)\.(\w+)/g).filter((n) => !provided.includes(n));
  assert.deepStrictEqual(missing, []);
});

test('every file the app loads exists and is in the build list', () => {
  const patterns = JSON.parse(read('package.json')).build.files.map((p) =>
    new RegExp('^' + p.replace(/\./g, '\\.').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*') + '$'));
  const used = new Set();
  for (const f of [...appJs, ...html]) {
    for (const [, target] of read(f).matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const file = path.posix.join(path.posix.dirname(f), target);
      used.add(file.endsWith('.js') ? file : file + '.js');
    }
    for (const [, file] of read(f).matchAll(/(?:here\(\s*|src=|href=)['"]([\w./-]+\.\w+)['"]/g)) used.add(file);
  }
  for (const file of used) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} is missing`);
    assert.ok(patterns.some((p) => p.test(file)), `${file} is not in build.files in package.json`);
  }
});

test('the scripts inside the pages pass lint', async () => {
  const eslint = new ESLint({
    overrideConfigFile: true,
    overrideConfig: [js.configs.recommended, {
      languageOptions: { sourceType: 'script', globals: globals.browser },
      rules: { 'no-unused-vars': 'off', 'no-useless-assignment': 'off', 'no-empty': ['error', { allowEmptyCatch: true }] },
    }],
  });
  const problems = [];
  for (const f of html) {
    for (const [, code] of read(f).matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      const [result] = await eslint.lintText(code);
      problems.push(...result.messages.map((m) => `${f}: ${m.message}`));
    }
  }
  assert.deepStrictEqual(problems, []);
});