// ============================================================================
//  Title        : Dialogs
//  File         : src/dialogs.js
//  Description  : Dialogs to add or edit columns, change settings and show help
//  Author       : Sergio Farfan <sergio.farfan@gmail.com>
//  Version      : 0.1.7
//  Created      : 2026-10-21
//  Updated      : 2026-12-04
//  License      : MIT (see LICENSE)
//  Repository   : https://github.com/sergio-farfan/x-deck
//  Runtime      : JavaScript
// ============================================================================
// Dialogs: add/edit column (source, display, filters), settings, help.

import { h, icon, openDialog, clear, toast } from './dom.js';
import { termsError } from './terms.js';
import { IMPORT_LIMITS } from './store.js';
import {
  COLUMN_TYPES, TYPE_BY_ID, SEARCH_MODES, EXPLORE_TABS, SEARCH_PRESETS, DEFAULT_FILTERS,
  makeColumn, normalizeColumn, buildSearchQuery, cleanHandle, isValidHandle, safeXUrl,
} from './columns.js';

export const REFRESH_CHOICES = [
  [0, chrome.i18n.getMessage('refresh_off')], [15, chrome.i18n.getMessage('every_seconds', ['15'])], [30, chrome.i18n.getMessage('every_seconds', ['30'])], [60, chrome.i18n.getMessage('refresh_minute')], [120, chrome.i18n.getMessage('every_minutes', ['2'])],
  [300, chrome.i18n.getMessage('every_minutes', ['5'])], [600, chrome.i18n.getMessage('every_minutes', ['10'])], [900, chrome.i18n.getMessage('every_minutes', ['15'])], [1800, chrome.i18n.getMessage('every_minutes', ['30'])], [3600, chrome.i18n.getMessage('refresh_hour')],
];

export const REFRESH_METHODS = [
  ['soft', chrome.i18n.getMessage('refresh_soft')],
  ['reload', chrome.i18n.getMessage('refresh_reload')],
];

const WIDTH_CHOICES = [['narrow', chrome.i18n.getMessage('width_narrow')], ['medium', chrome.i18n.getMessage('width_medium')], ['wide', chrome.i18n.getMessage('width_wide')], ['xwide', chrome.i18n.getMessage('width_extra')]];

const languageNames = new Intl.DisplayNames([chrome.i18n.getMessage('ui_language')], { type: 'language' });
const LANGS = [
  ['', chrome.i18n.getMessage('any_language')], ['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese'], ['fr', 'French'],
  ['de', 'German'], ['it', 'Italian'], ['nl', 'Dutch'], ['ja', 'Japanese'], ['ko', 'Korean'],
  ['zh', 'Chinese'], ['ar', 'Arabic'], ['hi', 'Hindi'], ['ru', 'Russian'], ['tr', 'Turkish'],
];

const ACCENTS = [
  ['#1d9bf0', chrome.i18n.getMessage('blue')], ['#7856ff', chrome.i18n.getMessage('violet')], ['#a100ff', chrome.i18n.getMessage('purple')], ['#f91880', chrome.i18n.getMessage('pink')],
  ['#ff7a00', chrome.i18n.getMessage('orange')], ['#00ba7c', chrome.i18n.getMessage('green')], ['#ffd400', chrome.i18n.getMessage('yellow')],
];

// ---------- small form helpers ----------

function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', null, label), control, hint ? h('small', { class: 'hint' }, hint) : null);
}

// A current value that is not among the options (an interval from an imported file, say)
// gets its own option so the dialog shows it and saving keeps it, instead of falling back to the first option.
function select(options, value, attrs = {}, describeOther = (v) => String(v)) {
  const list = options.some(([v]) => String(v) === String(value)) || value === undefined || value === null || value === ''
    ? options : [...options, [value, describeOther(value)]];
  return h('select', { class: 'input', ...attrs },
    list.map(([v, l]) => h('option', { value: String(v), selected: String(v) === String(value) }, l)));
}
const everySeconds = (v) => chrome.i18n.getMessage('every_seconds', [String(v)]);

function check(label, checked, attrs = {}) {
  const input = h('input', { type: 'checkbox', checked: !!checked, ...attrs });
  return { el: h('label', { class: 'check' }, input, h('span', null, label)), input };
}

function text(value, attrs = {}) {
  return h('input', { class: 'input', type: 'text', value: value || '', spellcheck: 'false', ...attrs });
}

function area(value, attrs = {}) {
  const t = h('textarea', { class: 'input', rows: 2, spellcheck: 'false', ...attrs });
  t.value = value || '';
  return t;
}

function number(value, attrs = {}) {
  return h('input', { class: 'input', type: 'number', min: '0', step: '1', value: String(+value || 0), ...attrs });
}

function section(title, ...children) {
  return h('section', { class: 'form-section' }, h('h3', null, title), ...children);
}

// ---------- advanced search builder ----------

function searchBuilder(onApply) {
  const all = text('', { placeholder: 'climate summit' });
  const exact = text('', { placeholder: 'press conference' });
  const any = text('', { placeholder: 'cats dogs' });
  const none = text('', { placeholder: 'spoilers giveaway' });
  const hashtags = text('', { placeholder: '#AI #news' });
  const from = text('', { placeholder: '@reuters @AP' });
  const to = text('', { placeholder: '@handle' });
  const mentions = text('', { placeholder: '@handle' });
  const list = text('', { placeholder: 'List URL or ID (members of)' });
  const lang = select(LANGS, '');
  const minFaves = number(0);
  const minRetweets = number(0);
  const minReplies = number(0);
  const since = h('input', { class: 'input', type: 'date' });
  const until = h('input', { class: 'input', type: 'date' });
  const replies = select([['', chrome.i18n.getMessage('replies_include')], ['exclude', chrome.i18n.getMessage('replies_exclude')], ['only', chrome.i18n.getMessage('replies_only')]], 'exclude');
  const newsSites = check(chrome.i18n.getMessage('news_sites'), false);
  const news = check(chrome.i18n.getMessage('news_filter'), false);
  const links = check(chrome.i18n.getMessage('has_links'), false);
  const media = check(chrome.i18n.getMessage('has_media'), false);
  const verified = check(chrome.i18n.getMessage('verified_accounts'), false);
  const reposts = check(chrome.i18n.getMessage('include_reposts'), false);
  const preview = h('code', { class: 'builder-preview' });
  const values = () => ({
    all: all.value, exact: exact.value, any: any.value, none: none.value, hashtags: hashtags.value,
    from: from.value, to: to.value, mentions: mentions.value, list: list.value, lang: lang.value,
    minFaves: minFaves.value, minRetweets: minRetweets.value, minReplies: minReplies.value,
    since: since.value, until: until.value, replies: replies.value,
    newsSites: newsSites.input.checked, news: news.input.checked, links: links.input.checked, media: media.input.checked,
    verified: verified.input.checked, reposts: reposts.input.checked,
  });
  const box = h('div', { class: 'builder-grid' },
    field(chrome.i18n.getMessage('all_words'), all), field(chrome.i18n.getMessage('exact_phrase'), exact),
    field(chrome.i18n.getMessage('any_words'), any), field(chrome.i18n.getMessage('none_words'), none),
    field(chrome.i18n.getMessage('hashtags'), hashtags), field(chrome.i18n.getMessage('language'), lang),
    field(chrome.i18n.getMessage('from_accounts'), from), field(chrome.i18n.getMessage('to_accounts'), to),
    field(chrome.i18n.getMessage('mentioning'), mentions), field(chrome.i18n.getMessage('from_list'), list),
    field(chrome.i18n.getMessage('min_likes'), minFaves), field(chrome.i18n.getMessage('min_reposts'), minRetweets),
    field(chrome.i18n.getMessage('min_replies'), minReplies), field(chrome.i18n.getMessage('replies'), replies),
    field(chrome.i18n.getMessage('since'), since), field(chrome.i18n.getMessage('until'), until),
    h('div', { class: 'builder-checks' }, newsSites.el, news.el, links.el, media.el, verified.el, reposts.el));
  const update = () => { preview.textContent = buildSearchQuery(values()) || chrome.i18n.getMessage('empty_query'); };
  box.addEventListener('input', update);
  box.addEventListener('change', update);
  update();
  return h('details', { class: 'builder' },
    h('summary', null, chrome.i18n.getMessage('advanced_search')),
    box,
    h('div', { class: 'builder-foot' }, preview,
      h('button', { type: 'button', class: 'btn', onclick: () => { const q = buildSearchQuery(values()); if (q) onApply(q); } }, chrome.i18n.getMessage('use_query'))));
}

// ---------- column editor ----------

export function openColumnEditor({ column, isNew, settings, onSave, onDelete }) {
  const draft = column
    ? normalizeColumn(structuredClone(column))
    : makeColumn('home', { homeTab: 'following' }, { width: settings.columnWidth, refreshSec: settings.autoRefreshSec });
  let typeSel = draft.type;
  let readSource = () => ({});
  const sourceBox = h('div', { class: 'source' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });

  function renderSource() {
    clear(sourceBox);
    const p = typeSel === draft.type ? draft.params : {};
    const t = TYPE_BY_ID[typeSel];
    sourceBox.append(h('div', { class: 'source-head' }, icon(t.icon, 20), h('div', null, h('strong', null, t.label), h('div', { class: 'muted' }, t.desc))));
    const add = (...els) => sourceBox.append(...els);
    switch (typeSel) {
      case 'home': {
        const s = select([['following', chrome.i18n.getMessage('following_chrono')], ['foryou', chrome.i18n.getMessage('for_you_algo')]], p.homeTab || 'following');
        add(field(chrome.i18n.getMessage('timeline'), s, chrome.i18n.getMessage('timeline_hint')));
        readSource = () => ({ homeTab: s.value });
        break;
      }
      case 'notifications': {
        const s = select([['all', chrome.i18n.getMessage('all')], ['verified', chrome.i18n.getMessage('verified')], ['mentions', chrome.i18n.getMessage('mentions')]], p.scope || 'all');
        add(field(chrome.i18n.getMessage('show'), s));
        readSource = () => ({ scope: s.value });
        break;
      }
      case 'search': {
        const q = area(p.query, { rows: 3, class: 'input mono', placeholder: '(AI OR LLM) -filter:replies lang:en min_faves:20' });
        const mode = select(SEARCH_MODES, p.mode || 'live');
        const presets = h('div', { class: 'chips' }, SEARCH_PRESETS.map((pr) => h('button', {
          type: 'button', class: 'chip', title: pr.query, onclick: () => { q.value = pr.query; q.focus(); },
        }, pr.label)));
        add(
          field(chrome.i18n.getMessage('query'), q, chrome.i18n.getMessage('search_operators')),
          field(chrome.i18n.getMessage('results'), mode),
          h('div', { class: 'field' }, h('span', null, chrome.i18n.getMessage('presets')), presets),
          searchBuilder((query) => { q.value = query; }));
        readSource = () => {
          const v = q.value.trim();
          if (!v) throw new Error(chrome.i18n.getMessage('err_query'));
          return { query: v, mode: mode.value };
        };
        break;
      }
      case 'list': {
        const i = text(p.list, { placeholder: 'https://x.com/i/lists/1234567890' });
        add(field(chrome.i18n.getMessage('list_url'), i));
        readSource = () => {
          const m = i.value.match(/(\d{3,})/);
          if (!m) throw new Error(chrome.i18n.getMessage('err_list'));
          return { list: m[1] };
        };
        break;
      }
      case 'community': {
        const i = text(p.community, { placeholder: 'https://x.com/i/communities/1234567890' });
        add(field(chrome.i18n.getMessage('community_url'), i));
        readSource = () => {
          const m = i.value.match(/(\d{3,})/);
          if (!m) throw new Error(chrome.i18n.getMessage('err_community'));
          return { community: m[1] };
        };
        break;
      }
      case 'user': {
        const i = text(p.handle, { placeholder: '@handle' });
        const tab = select([['posts', chrome.i18n.getMessage('posts')], ['replies', chrome.i18n.getMessage('posts_replies')], ['media', chrome.i18n.getMessage('media')]], p.tab || 'posts');
        add(field(chrome.i18n.getMessage('account'), i), field(chrome.i18n.getMessage('show'), tab));
        readSource = () => {
          if (!isValidHandle(i.value)) throw new Error(chrome.i18n.getMessage('err_handle'));
          return { handle: cleanHandle(i.value), tab: tab.value };
        };
        break;
      }
      case 'likes': {
        const i = text(p.handle, { placeholder: '@yourhandle' });
        add(field(chrome.i18n.getMessage('account'), i, chrome.i18n.getMessage('own_likes')));
        readSource = () => {
          if (!isValidHandle(i.value)) throw new Error(chrome.i18n.getMessage('err_handle'));
          return { handle: cleanHandle(i.value) };
        };
        break;
      }
      case 'explore': {
        const s = select(EXPLORE_TABS, p.exploreTab || 'trending');
        add(field(chrome.i18n.getMessage('tab'), s));
        readSource = () => ({ exploreTab: s.value });
        break;
      }
      case 'custom': {
        const i = text(p.url, { placeholder: 'https://x.com/...' });
        add(field('x.com URL', i, chrome.i18n.getMessage('custom_hint')));
        readSource = () => {
          const u = safeXUrl(i.value);
          if (!u) throw new Error(chrome.i18n.getMessage('err_url'));
          return { url: u };
        };
        break;
      }
      default:
        add(h('p', { class: 'muted' }, chrome.i18n.getMessage('no_options')));
        readSource = () => ({});
    }
  }

  // Type picker (new columns only).
  const typeCards = COLUMN_TYPES.map((t) => {
    const b = h('button', {
      type: 'button', class: `type-card${t.type === typeSel ? ' on' : ''}`, 'aria-pressed': String(t.type === typeSel),
      onclick: () => {
        typeSel = t.type;
        for (const c of typeCards) { c.classList.toggle('on', c === b); c.setAttribute('aria-pressed', String(c === b)); }
        renderSource();
        error.hidden = true;
      },
    }, icon(t.icon, 20), h('span', null, h('strong', null, t.label), h('small', null, t.desc)));
    return b;
  });

  // Display options.
  const title = text(draft.title, { placeholder: chrome.i18n.getMessage('automatic') });
  const width = select(WIDTH_CHOICES, draft.width);
  const refresh = select(REFRESH_CHOICES, draft.refreshSec, {}, everySeconds);
  const refreshMode = select(REFRESH_METHODS, draft.refreshMode);
  const notify = check(chrome.i18n.getMessage('desktop_alert'), draft.notify);

  // Filters.
  const f = draft.filters;
  const include = area(f.include, { placeholder: chrome.i18n.getMessage('include_hint') });
  const exclude = area(f.exclude, { placeholder: chrome.i18n.getMessage('exclude_hint') });
  const users = text(f.excludeUsers, { placeholder: '@handle1, @handle2' });
  const lang = text(f.lang, { placeholder: 'en, es' });
  const checks = {
    onlyMedia: check(chrome.i18n.getMessage('only_media'), f.onlyMedia),
    onlyLinks: check(chrome.i18n.getMessage('only_links'), f.onlyLinks),
    hideReplies: check(chrome.i18n.getMessage('hide_replies'), f.hideReplies),
    hideReposts: check(chrome.i18n.getMessage('hide_reposts'), f.hideReposts),
    hideQuotes: check(chrome.i18n.getMessage('hide_quotes'), f.hideQuotes),
    onlyVerified: check(chrome.i18n.getMessage('only_verified'), f.onlyVerified),
    hideVerified: check(chrome.i18n.getMessage('hide_verified'), f.hideVerified),
    dedupe: check(chrome.i18n.getMessage('dedupe'), f.dedupe),
  };
  const minLikes = number(f.minLikes);
  const minReposts = number(f.minReposts);
  const minReplies = number(f.minReplies);
  const activeFilters = Object.keys(DEFAULT_FILTERS).filter((k) => f[k] && f[k] !== DEFAULT_FILTERS[k]).length;

  const display = section(chrome.i18n.getMessage('display'),
    h('div', { class: 'row' }, field(chrome.i18n.getMessage('title'), title), field(chrome.i18n.getMessage('width'), width)),
    h('div', { class: 'row' }, field(chrome.i18n.getMessage('auto_refresh'), refresh, chrome.i18n.getMessage('refresh_wait_hint')), field(chrome.i18n.getMessage('refresh_method'), refreshMode)),
    notify.el,
    h('small', { class: 'hint' }, chrome.i18n.getMessage('alert_hint')));

  const filters = h('details', { class: 'form-section filters', open: activeFilters > 0 },
    h('summary', null, h('h3', null, activeFilters ? chrome.i18n.getMessage('filters_active', [String(activeFilters)]) : chrome.i18n.getMessage('filters'))),
    h('div', { class: 'row' }, field(chrome.i18n.getMessage('must_include'), include), field(chrome.i18n.getMessage('exclude_words'), exclude)),
    h('div', { class: 'row' }, field(chrome.i18n.getMessage('exclude_accounts'), users), field(chrome.i18n.getMessage('languages'), lang, chrome.i18n.getMessage('language_codes'))),
    h('div', { class: 'check-grid' }, Object.values(checks).map((c) => c.el)),
    h('div', { class: 'row' }, field(chrome.i18n.getMessage('min_likes'), minLikes), field(chrome.i18n.getMessage('min_reposts'), minReposts), field(chrome.i18n.getMessage('min_replies'), minReplies)),
    h('small', { class: 'hint' }, chrome.i18n.getMessage('filters_hint')));

  renderSource();

  const form = h('div', { class: 'editor-form' }, section(chrome.i18n.getMessage('source'), sourceBox), display, filters, error);
  const body = isNew
    ? h('div', { class: 'editor' }, h('div', { class: 'type-grid', role: 'group', 'aria-label': chrome.i18n.getMessage('column_type') }, typeCards), form)
    : form;

  openDialog({
    title: isNew ? chrome.i18n.getMessage('add_column') : chrome.i18n.getMessage('edit_column'),
    wide: isNew,
    body,
    actions: [
      !isNew && onDelete ? { label: chrome.i18n.getMessage('remove_column'), danger: true, left: true, onClick: () => onDelete() } : null,
      { label: chrome.i18n.getMessage('cancel') },
      {
        label: isNew ? chrome.i18n.getMessage('add_column') : chrome.i18n.getMessage('save'),
        primary: true,
        onClick: () => {
          let params;
          try {
            params = readSource();
          } catch (err) {
            error.textContent = err.message;
            error.hidden = false;
            return false;
          }
          const bad = termsError(chrome.i18n.getMessage('must_include'), include.value) || termsError(chrome.i18n.getMessage('exclude_words'), exclude.value);
          if (bad) {
            error.textContent = bad;
            error.hidden = false;
            return false;
          }
          const filtersOut = {
            include: include.value.trim(),
            exclude: exclude.value.trim(),
            excludeUsers: users.value.trim(),
            lang: lang.value.trim(),
            minLikes: +minLikes.value || 0,
            minReposts: +minReposts.value || 0,
            minReplies: +minReplies.value || 0,
          };
          for (const [k, c] of Object.entries(checks)) filtersOut[k] = c.input.checked;
          onSave(normalizeColumn({
            ...draft,
            type: typeSel,
            params,
            title: title.value.trim().slice(0, 60),
            width: width.value,
            refreshSec: +refresh.value,
            refreshMode: refreshMode.value,
            notify: notify.input.checked,
            filters: filtersOut,
          }));
          return true;
        },
      },
    ].filter(Boolean),
  });
}

// ---------- settings ----------

export function openSettings({ settings, onChange, onExport, onImport, onReset }) {
  const s = structuredClone(settings);
  const commit = () => onChange(structuredClone(s));
  const bind = (el, key, read) => {
    el.addEventListener('change', () => { s[key] = read(el); commit(); });
    return el;
  };
  const bindCheck = (label, obj, key) => {
    const c = check(label, obj[key]);
    c.input.addEventListener('change', () => { obj[key] = c.input.checked; commit(); });
    return c.el;
  };

  const theme = bind(select([['dark', chrome.i18n.getMessage('theme_dark')], ['dim', chrome.i18n.getMessage('theme_dim')], ['light', chrome.i18n.getMessage('theme_light')]], s.theme), 'theme', (el) => el.value);
  const accent = h('input', { type: 'color', class: 'color', value: s.accent, 'aria-label': chrome.i18n.getMessage('accent_color') });
  accent.addEventListener('input', () => { s.accent = accent.value; commit(); });
  const swatches = h('div', { class: 'swatches' }, ACCENTS.map(([c, name]) => h('button', {
    type: 'button', class: 'swatch', title: name, 'aria-label': name, 'aria-pressed': String(String(s.accent).toLowerCase() === c), style: { background: c },
    onclick: (e) => {
      s.accent = c; accent.value = c; commit();
      for (const b of e.currentTarget.parentElement.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
    },
  })));
  const width = bind(select(WIDTH_CHOICES, s.columnWidth), 'columnWidth', (el) => el.value);
  const refresh = bind(select(REFRESH_CHOICES, s.autoRefreshSec, {}, everySeconds), 'autoRefreshSec', (el) => +el.value);
  const mute = area(s.muteWords, { rows: 3, placeholder: chrome.i18n.getMessage('mute_placeholder') });
  const muteError = h('small', { class: 'form-error', role: 'alert', hidden: true });
  mute.addEventListener('change', () => {
    const bad = termsError(chrome.i18n.getMessage('mute_words'), mute.value);
    muteError.textContent = bad;
    muteError.hidden = !bad;
    if (bad) return; // keep the last valid list
    s.muteWords = mute.value.trim();
    commit();
  });

  const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  file.addEventListener('change', async () => {
    const f = file.files && file.files[0];
    file.value = '';
    if (!f) return;
    try {
      if (f.size > IMPORT_LIMITS.bytes) throw new Error(chrome.i18n.getMessage('file_too_large'));
      let data;
      try { data = JSON.parse(await f.text()); } catch { throw new Error(chrome.i18n.getMessage('invalid_json')); }
      if (await onImport(data)) close();
    } catch (err) {
      toast(chrome.i18n.getMessage('import_failed', [err.message]), 6000);
    }
  });

  const body = h('div', { class: 'settings' },
    section(chrome.i18n.getMessage('appearance'),
      h('div', { class: 'row' }, field(chrome.i18n.getMessage('deck_theme'), theme), field(chrome.i18n.getMessage('default_column_width'), width)),
      h('div', { class: 'field' }, h('span', null, chrome.i18n.getMessage('accent_color')), h('div', { class: 'accent-row' }, accent, swatches)),
      h('small', { class: 'hint' }, chrome.i18n.getMessage('column_display_hint'))),
    section(chrome.i18n.getMessage('layout_columns'),
      field(chrome.i18n.getMessage('default_refresh'), refresh),
      bindCheck(chrome.i18n.getMessage('pause_hover'), s, 'pauseOnHover'),
      bindCheck(chrome.i18n.getMessage('open_in_reader'), s, 'readingPane'),
      bindCheck(chrome.i18n.getMessage('show_unread'), s, 'showUnread'),
      bindCheck(chrome.i18n.getMessage('lazy_load'), s, 'lazyLoad'),
      bindCheck(chrome.i18n.getMessage('keep_alive'), s, 'keepWorkspacesAlive')),
    section('Clean X',
      h('div', { class: 'check-grid' },
        bindCheck(chrome.i18n.getMessage('hide_promoted'), s.clean, 'hidePromoted'),
        bindCheck(chrome.i18n.getMessage('hide_suggestions'), s.clean, 'hideWhoToFollow'),
        bindCheck(chrome.i18n.getMessage('hide_views'), s.clean, 'hideViews'),
        bindCheck(chrome.i18n.getMessage('hide_composer'), s.clean, 'hideComposer'),
        bindCheck(chrome.i18n.getMessage('hide_top_tabs'), s.clean, 'hideTopTabs'),
        bindCheck(chrome.i18n.getMessage('hide_trends'), s.clean, 'hideTrends'),
        bindCheck(chrome.i18n.getMessage('hide_premium'), s.clean, 'hidePremium'),
        bindCheck(chrome.i18n.getMessage('hide_grok'), s.clean, 'hideGrok')),
      bindCheck(chrome.i18n.getMessage('show_filtered'), s, 'showFiltered'),
      bindCheck(chrome.i18n.getMessage('clean_regular'), s, 'cleanRegularTabs')),
    section(chrome.i18n.getMessage('global_mute'), mute, muteError,
      h('small', { class: 'hint' }, chrome.i18n.getMessage('regex_hint'))),
    section(chrome.i18n.getMessage('data'),
      h('div', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn', onclick: onExport }, icon('download', 16), chrome.i18n.getMessage('export_workspaces')),
        h('button', { type: 'button', class: 'btn', onclick: () => file.click() }, icon('upload', 16), chrome.i18n.getMessage('import_workspaces')),
        h('button', { type: 'button', class: 'btn btn-danger', onclick: async () => { if (await onReset()) close(); } }, chrome.i18n.getMessage('reset_defaults')),
        file),
      h('small', { class: 'hint' }, chrome.i18n.getMessage('export_hint'))));

  const { close } = openDialog({ title: chrome.i18n.getMessage('settings'), body, actions: [{ label: chrome.i18n.getMessage('done'), primary: true }] });
}

// ---------- help ----------

export function openHelp() {
  const keys = [
    ['Alt + 1...9', 'Focus column 1 to 9. Then X\'s own keys work inside it: j / k next / previous, l like, r reply, t repost, b bookmark, Enter open'],
    ['Alt + N', chrome.i18n.getMessage('new_post')],
    ['Alt + A', chrome.i18n.getMessage('add_column')],
    ['Alt + S  or  /', 'Search X: Enter adds a search column (paste an x.com URL to add that page)'],
    ['Alt + R', 'Refresh all columns'],
    ['Alt + M', 'Mark all as read'],
    ['Alt + C', chrome.i18n.getMessage('collections')],
    ['Alt + L', 'Cycle layout: columns, grid, tabs'],
    ['Alt + P', 'Toggle the reading pane'],
    ['Alt + [  /  Alt + ]', 'Previous / next workspace'],
    ['?', 'This help'],
    ['Esc', 'Close menus, panels and dialogs'],
    ['Alt + Shift + X', 'Open XDeck from any tab (change at chrome://extensions/shortcuts)'],
  ];
  const tips = [
    'Columns are live x.com pages using your normal X login. If a column asks you to sign in, log in to x.com once in a regular tab and press Refresh.',
    'Drag a column header to reorder. Double-click a header to scroll to the top. The unread badge marks the column read.',
    'The bookmark-plus button on every post saves it to XDeck Collections, with tags, notes and Markdown/CSV/JSON export.',
    'Right-click any x.com page or link: "Add as an XDeck column". Select text on any site: "Search X in XDeck".',
    'Search columns accept X operators. Combine with column filters (min likes, media only, exclude words) for focused news monitoring.',
    'Turn on "Desktop alert" in a column to get notifications for new matching posts while the deck is open.',
  ];
  openDialog({
    title: 'Shortcuts and tips',
    body: h('div', { class: 'help' },
      h('table', { class: 'keys' }, h('tbody', null, keys.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d))))),
      h('h3', null, 'Tips'),
      h('ul', null, tips.map((t) => h('li', null, t)))),
    actions: [{ label: chrome.i18n.getMessage('close'), primary: true }],
  });
}

// ---------- auto refresh for a whole workspace ----------

export function openRefreshDialog({ workspace, titleOf, onApply }) {
  const rows = workspace.columns.map((col) => ({
    id: col.id,
    title: titleOf(col),
    sec: select(REFRESH_CHOICES, col.refreshSec, { class: 'input input-sm', 'aria-label': `Interval for ${titleOf(col)}` }, everySeconds),
    mode: select(REFRESH_METHODS, col.refreshMode, { class: 'input input-sm', 'aria-label': `Method for ${titleOf(col)}` }),
  }));
  const keep = ['', 'Keep each column as it is'];
  const allSec = select([keep, ...REFRESH_CHOICES], '', { class: 'input input-sm', 'aria-label': 'Interval for all columns' });
  const allMode = select([keep, ...REFRESH_METHODS], '', { class: 'input input-sm', 'aria-label': 'Method for all columns' });
  allSec.addEventListener('change', () => { if (allSec.value !== '') for (const r of rows) r.sec.value = allSec.value; });
  allMode.addEventListener('change', () => { if (allMode.value !== '') for (const r of rows) r.mode.value = allMode.value; });

  const body = rows.length
    ? h('div', { class: 'refresh-table' },
      h('p', { class: 'hint' }, `Each column refreshes on its own timer; the countdown shows in its header. A refresh waits while you hover, scroll down or type in that column, then retries every 5 seconds. Intervals under a minute work best with "Load new posts"; "Reload the page" loads X's page each time.`),
      h('div', { class: 'refresh-row refresh-all' }, h('strong', null, `All columns in "${workspace.name}"`), allSec, allMode),
      rows.map((r) => h('div', { class: 'refresh-row' }, h('span', { class: 'refresh-name', title: r.title }, r.title), r.sec, r.mode)))
    : h('p', { class: 'muted' }, 'This workspace has no columns yet.');

  openDialog({
    title: `Auto refresh: ${workspace.name}`,
    wide: true,
    body,
    actions: [
      { label: chrome.i18n.getMessage('cancel') },
      rows.length ? {
        label: chrome.i18n.getMessage('save'),
        primary: true,
        onClick: () => onApply(rows.map((r) => ({ id: r.id, refreshSec: +r.sec.value, refreshMode: r.mode.value }))),
      } : null,
    ].filter(Boolean),
  });
}
