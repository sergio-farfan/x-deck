import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
assert.equal(manifest.default_locale, 'en');
const locales = fs.readdirSync(path.join(root, '_locales'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const catalog = (locale) => JSON.parse(read(`_locales/${locale}/messages.json`));
const base = catalog(manifest.default_locale);
const keys = Object.keys(base).sort();
const used = new Set();
for (const match of JSON.stringify(manifest).matchAll(/__MSG_([a-z0-9_]+)__/g)) used.add(match[1]);
for (const file of ['background.js', ...['src', 'content'].flatMap((dir) =>
  fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`))]) {
  for (const call of read(file).matchAll(/(?:chrome\.i18n\.getMessage|\btr)\(([^)]+)\)/g)) {
    // Literal keys, including the two branches of a conditional key expression.
    const keyExpression = call[1].split(',')[0];
    for (const match of keyExpression.matchAll(/'([a-z0-9_]+)'/g)) used.add(match[1]);
  }
}
for (const key of used) assert.ok(Object.hasOwn(base, key), `Missing English message: ${key}`);
for (const locale of locales) {
  const messages = catalog(locale);
  assert.deepEqual(Object.keys(messages).sort(), keys, `${locale}: key mismatch`);
  assert.equal(messages.ui_language.message, locale.replaceAll('_', '-'));
  assert.ok(messages.extension_description.message.length <= 132, `${locale}: description too long`);
  for (const key of keys) {
    const value = messages[key];
    assert.ok(typeof value.message === 'string' && value.message.trim(), `${locale}:${key}: empty message`);
    assert.deepEqual(value.placeholders || {}, base[key].placeholders || {}, `${locale}:${key}: placeholder definitions differ`);
    const names = (s) => [...s.matchAll(/\$([a-z_]+)\$/gi)].map((m) => m[1].toLowerCase()).sort();
    assert.deepEqual(names(value.message), names(base[key].message), `${locale}:${key}: placeholder usage differs`);
    for (const name of names(value.message)) assert.ok(value.placeholders?.[name], `${locale}:${key}: undefined placeholder ${name}`);
    assert.equal((value.message.match(/%s/g) || []).length, (base[key].message.match(/%s/g) || []).length,
      `${locale}:${key}: selection placeholder changed`);
  }
  console.log(`PASS ${locale}: ${keys.length} matching, nonempty messages and placeholders`);
}
console.log(`PASS ${used.size} referenced message keys`);
