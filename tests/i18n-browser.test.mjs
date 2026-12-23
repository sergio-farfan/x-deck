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
    console.log(`PASS ${language} -> ${expected}: native messages, substitution and manifest`);
  } finally {
    if (context) await context.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
