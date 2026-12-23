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
      const { openSettings, openColumnEditor, openHelp, openRefreshDialog } = await import(chrome.runtime.getURL('src/dialogs.js'));
      const { CollectionsDrawer } = await import(chrome.runtime.getURL('src/collections.js'));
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
      editor.close();
      editor.remove();
      openHelp();
      const help = document.querySelector('dialog');
      const helpText = help.innerText;
      help.close();
      help.remove();
      const homeCol = makeColumn('home', { homeTab: 'following' });
      openRefreshDialog({ workspace: { name: 'Main', columns: [homeCol] }, titleOf: (c) => describe(c).title, onApply() {} });
      const refresh = document.querySelector('dialog');
      const refreshText = refresh.innerText;
      refresh.close();
      refresh.remove();
      const drawerEl = document.createElement('aside');
      document.body.appendChild(drawerEl);
      const drawer = new CollectionsDrawer({ el: drawerEl, openReader() {} });
      await drawer.open();
      const collText = drawerEl.innerText;
      drawer.close();
      drawerEl.remove();
      const home = describe(homeCol);
      const custom = describe(makeColumn('home', {}, { title: 'My custom title' }));
      return { settingsText, editorText, helpText, refreshText, collText, values, home, custom };
    });
    for (const key of ['settings', 'appearance', 'deck_theme', 'default_refresh', 'global_mute', 'done'])
      assert.ok(ui.settingsText.includes(catalog[key].message), language + ': missing settings label ' + key);
    for (const key of ['add_column', 'home', 'notifications', 'display', 'refresh_method', 'filters'])
      assert.ok(ui.editorText.includes(catalog[key].message), language + ': missing editor label ' + key);
    for (const key of ['help_title', 'help_tips', 'help_key_refresh', 'close'])
      assert.ok(ui.helpText.includes(catalog[key].message), language + ': missing help label ' + key);
    for (const key of ['refresh_keep', 'cancel', 'save'])
      assert.ok(ui.refreshText.includes(catalog[key].message), language + ': missing refresh label ' + key);
    for (const key of ['collections', 'coll_import', 'coll_clear', 'coll_empty'])
      assert.ok(ui.collText.includes(catalog[key].message), language + ': missing collections label ' + key);
    assert.deepEqual(ui.values, ['following', 'foryou']);
    assert.equal(ui.home.title, catalog.home.message);
    assert.equal(ui.home.sub, catalog.following.message);
    assert.equal(ui.custom.title, 'My custom title');
    console.log('PASS ' + language + ' -> ' + expected + ': native messages, manifest, settings, column editor, help, refresh and collections');
  } finally {
    if (context) await context.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
