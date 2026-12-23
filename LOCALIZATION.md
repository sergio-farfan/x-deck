# Localization

XDeck uses Chrome's native extension internationalization API; no runtime dependency,
network request, extra permission, or build step is required.

Localization covers extension metadata, toolbar and context menus, the deck shell,
rail, top bar, workspace actions, column headings, refresh timers, settings, the
add/edit column dialog (including filters and advanced search), collections,
shortcuts and help, auto-refresh settings, notifications, banners, toasts, and the
in-column save button. X's own pages, user-entered names (such as workspace names),
export formats (Markdown/CSV/JSON), keyboard shortcuts, and detection/filter logic
are not part of this translation layer. English is the default locale and Chrome
supplies fallback strings for unsupported browser languages.

## Add or update a language

1. Copy `_locales/en/messages.json` to `_locales/<locale>/messages.json` using a
   [Chrome-supported locale code](https://developer.chrome.com/docs/extensions/reference/api/i18n#locales).
2. Translate the message values, not their keys. Set `ui_language` to the BCP 47
   language tag (e.g. `pt-BR` for the `pt_BR` folder).
3. Keep named placeholders (e.g. `$count$`), their definitions, and the context
   menu selection marker `%s` intact. Keep keyboard shortcuts unchanged.
4. Run `npm run check` and the normal test suites. Load the extension unpacked in
   a browser with the target UI language, reload, and check labels, tooltips,
   keyboard navigation and narrow layouts. Only one XDeck copy should be enabled
   at a time. The initial translations should be reviewed by native speakers.

When moving more text into the catalogs, use `chrome.i18n.getMessage('key')`
or pass an array of string substitutions for named placeholders. Do not translate
stored identifiers, URLs, user-entered names, search operators or selectors.
Translate whole messages rather than concatenating fragments. For languages with
more plural categories, extend the row-count message selection as needed.
The foundation currently supports left-to-right layouts only.

The ZIP package includes `_locales`; the package check and CI validate catalog
presence, matching keys and placeholder parity. Run `npm run test:i18n-browser`
with Playwright Chromium installed to verify native locale selection, substitution,
manifest strings and English fallback in isolated profiles.
