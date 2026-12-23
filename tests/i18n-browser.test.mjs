import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cases = [['en-US', 'en'], ['ja', 'ja'], ['es', 'es'], ['de', 'de'], ['fr', 'en']];
for (const [language, expected] of cases) {
  const catalog = JSON.parse(fs.readFileSync(path.join(root, '_locales', expected, 'messages.json'), 'utf8'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xdeck-i18n-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true, locale: language,
      args: [`--lang=${language}`, `--disable-extensions-except=${root}`, `--load-extension=${root}`],
    });
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const actual = await worker.evaluate(() => ({
      catalog: chrome.i18n.getMessage('ui_language'),
      settings: chrome.i18n.getMessage('settings'),
      rows: chrome.i18n.getMessage('row_many', ['3']),
      description: chrome.runtime.getManifest().description,
    }));
    assert.deepEqual(actual, {
      catalog: expected,
      settings: catalog.settings.message,
      rows: catalog.row_many.message.replace('$count$', '3'),
      description: catalog.extension_description.message,
    }, language);
    const page = await context.newPage();
    // The unpacked extension includes the local fixture; no live X request is needed.
    await page.goto(new URL('/tests/fixtures/x-timeline.html', worker.url()).href);
    const ui = await page.evaluate(async () => {
      const { openSettings, openColumnEditor } = await import(chrome.runtime.getURL('src/dialogs.js'));
      const { DEFAULT_SETTINGS } = await import(chrome.runtime.getURL('src/store.js'));
      const { describe, makeColumn } = await import(chrome.runtime.getURL('src/columns.js'));
      openSettings({ settings: DEFAULT_SETTINGS, onChange() {}, onExport() {}, onImport() {}, onReset() {} });
      const settings = document.querySelector('dialog');
      const settingsText = settings.innerText;
      settings.close();
      settings.remove();
      openColumnEditor({ column: null, isNew: true, settings: DEFAULT_SETTINGS, onSave() {} });
      const editor = document.querySelector('dialog');
      const editorText = editor.innerText;
      const source = editor.querySelector('.source select');
      const values = Array.from(source.options).map((option) => option.value);
      const home = describe(makeColumn('home', { homeTab: 'following' }));
      const custom = describe(makeColumn('home', {}, { title: 'My custom title' }));
      return { settingsText, editorText, values, home, custom };
    });
    for (const key of ['settings', 'appearance', 'deck_theme', 'default_refresh', 'global_mute', 'done'])
      assert.ok(ui.settingsText.includes(catalog[key].message), language + ': missing settings label ' + key);
    for (const key of ['add_column', 'home', 'notifications', 'display', 'refresh_method', 'filters'])
      assert.ok(ui.editorText.includes(catalog[key].message), language + ': missing editor label ' + key);
    assert.deepEqual(ui.values, ['following', 'foryou']);
    assert.equal(ui.home.title, catalog.home.message);
    assert.equal(ui.home.sub, catalog.following.message);
    assert.equal(ui.custom.title, 'My custom title');
    console.log('PASS ' + language + ' -> ' + expected + ': native messages, manifest, settings and column editor');
  } finally {
    if (context) await context.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
