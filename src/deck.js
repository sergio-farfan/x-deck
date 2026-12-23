// ============================================================================
//  Title        : Deck page
//  File         : src/deck.js
//  Description  : Deck page logic: workspaces, columns, layouts, reading pane, shortcuts and alerts
//  Author       : Sergio Farfan <sergio.farfan@gmail.com>
//  Version      : 0.1.7
//  Created      : 2026-10-21
//  Updated      : 2026-12-04
//  License      : MIT (see LICENSE)
//  Repository   : https://github.com/sergio-farfan/x-deck
//  Runtime      : JavaScript
// ============================================================================
// XDeck deck page: workspaces, live x.com columns, layouts, reading pane,
// composer, keyboard shortcuts, unread counters and keyword-alert relay.

import { loadState, onSaveFailure, saveColumnConfigs, planImport, gridRowsFor, autoGridRows, saveWorkspaces, flushWorkspaces, cancelPendingSave, saveSettings, readInbox, INBOX_PREFIX, mergeSettings, normalizeWorkspace, DEFAULT_SETTINGS, LAYOUTS } from './store.js';
import { buildUrl, describe, makeColumn, normalizeColumn, columnFromUrl, safeXUrl, uid, WIDTHS } from './columns.js';
import { h, icon, iconButton, append, clear, toast, popMenu, closeMenu, focusQuietly, confirmDialog, promptDialog, copyText, downloadText } from './dom.js';
import { openColumnEditor, openSettings, openHelp, openRefreshDialog } from './dialogs.js';
import { CollectionsDrawer } from './collections.js';
import { onAccent, readableOn, THEME_BACKGROUNDS } from './color.js';

const X_ORIGINS = new Set(['https://x.com']);
const FRAME_ORIGIN = 'https://x.com';
const FORWARD = /^(Digit[1-9]|Key[NARMCLPS]|BracketLeft|BracketRight)$/;
const IFRAME_ALLOW = 'clipboard-read; clipboard-write; fullscreen; autoplay; encrypted-media; picture-in-picture';

const $ = (id) => document.getElementById(id);
const $rail = $('rail');
const $topbar = $('topbar');
const $workspaces = $('workspaces');
const $reader = $('reader');
const $composer = $('composer');
const $drawer = $('drawer');
const $banner = $('banner');

const app = {
  settings: { ...DEFAULT_SETTINGS },
  workspaces: [],
  activeId: null,
  views: new Map(),       // columnId -> ColumnView
  wsEls: new Map(),       // workspaceId -> { el, tabs, cols, empty, io }
  firstSeen: new Map(),   // postId -> columnId, for cross-column de-duplication
  qsearch: null,
  collections: null,
  colState: new Map(),   // columnId -> { mark, unread } kept across workspace switches (views are destroyed)
  tokens: new Map(),     // columnId -> secret shared with that column's frame through extension storage
  lastColcfg: '',
  booted: false,
  invalidated: false,   // the extension was updated or reloaded under this deck: saving is impossible
  refreshPaused: false,  // pauses every column's auto-refresh timer (not saved)
  lastTick: 0,
  superseded: false,   // another tab opened the deck; this one is paused
  bootPaths: new Set(),  // x.com paths X refuses in frames; opened via the boot page
};

// ---------- helpers ----------

function activeWs() {
  return app.workspaces.find((w) => w.id === app.activeId) || app.workspaces[0];
}

function findColumn(id) {
  for (const ws of app.workspaces) {
    const index = ws.columns.findIndex((c) => c.id === id);
    if (index >= 0) return { ws, col: ws.columns[index], index };
  }
  return null;
}

function save() {
  if (app.superseded || app.invalidated || checkAlive()) return;
  saveWorkspaces(app.workspaces, app.activeId);
  syncColumnConfigs();
}

function persistSettings() {
  if (app.superseded || app.invalidated || checkAlive()) return;
  saveSettings(app.settings);
}

// The extension was updated or reloaded while this deck stayed open: its
// storage calls now fail, so stop pretending to save and say so.
function checkAlive() {
  if (app.invalidated) return true;
  let alive = false;
  try { alive = !!chrome.runtime.id; } catch { alive = false; }
  if (alive) return false;
  markInvalidated();
  return true;
}

function markInvalidated() {
  if (app.invalidated) return;
  app.invalidated = true;
  cancelPendingSave();
  showBanner(chrome.i18n.getMessage('banner_invalidated'), { label: chrome.i18n.getMessage('reload'), onClick: () => location.reload() });
}

let lastSaveToast = 0;
function reportSaveFailure(err) {
  const msg = String((err && err.message) || err || '');
  if (/context invalidated|Extension context/i.test(msg)) { markInvalidated(); return; }
  if (Date.now() - lastSaveToast < 10000) return;
  lastSaveToast = Date.now();
  toast(chrome.i18n.getMessage('save_failed', [msg || chrome.i18n.getMessage('unknown_error')]), 8000);
}

// Replace a frame's document without adding an entry to the tab's joint
// session history, which the in-column Back button must not walk through.
function setFrameSrc(iframe, url) {
  try {
    if (iframe.getAttribute('src') && iframe.contentWindow) { iframe.contentWindow.location.replace(url); return; }
  } catch { /* not ready yet */ }
  iframe.src = url;
}

// ---------- column settings for frames ----------
// Frames get their settings from extension storage (key colcfg), not from page
// messages: scripts running on x.com inside a frame can read every message the deck
// posts to it, but not chrome.storage. Each entry carries a random token that the
// frame must echo in every message it sends back, so a script in the frame cannot
// forge messages to the deck either.

function tokenFor(id) {
  let t = app.tokens.get(id);
  if (!t) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    t = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    app.tokens.set(id, t);
  }
  return t;
}

function syncColumnConfigs() {
  if (app.superseded || app.invalidated) return;
  const colcfg = { __reader: { token: tokenFor('__reader') }, __composer: { token: tokenFor('__composer') } };
  for (const ws of app.workspaces) {
    for (const col of ws.columns) {
      colcfg[col.id] = {
        token: tokenFor(col.id),
        id: col.id, type: col.type, params: col.params, url: buildUrl(col), label: describe(col).title,
        filters: col.filters, refreshMode: col.refreshMode,
      };
    }
  }
  const json = JSON.stringify(colcfg);
  if (json === app.lastColcfg) return;
  app.lastColcfg = json;
  saveColumnConfigs(colcfg);
}

// ---------- loading x.com pages into frames ----------
// X refuses some URLs inside frames even with the deck's header rule (seen for
// /home and /notifications in a logged-in session). A refused load leaves
// Chrome's error page, which is not readable as x.com. Such a path is then
// opened through /i/xdk-boot?go=<path>, where content/frame.js navigates to
// the real page in-app, and remembered so later loads go there directly.

const BOOT_PATH = '/i/xdk-boot';
const BOOT_KEY = 'xdeckBootPaths';

function bootUrl(url) {
  const u = new URL(url);
  return `https://x.com${BOOT_PATH}?go=${encodeURIComponent(u.pathname + u.search)}`;
}

function isBootUrl(url) {
  try { return new URL(url).pathname === BOOT_PATH; } catch { return false; }
}

function pathOf(url) {
  try { return new URL(url).pathname.replace(/\/+$/, '') || '/'; } catch { return ''; }
}

// Only called once a boot hop has really delivered the page (see confirmHop):
// a failed load is not proof that X refuses the path (offline, header rule not
// active, ad blocker), and a wrong entry would send that path through the hop
// for good.
function rememberBootPath(path) {
  if (!path || app.bootPaths.has(path)) return;
  app.bootPaths.add(path);
  chrome.storage.local.set({ [BOOT_KEY]: [...app.bootPaths].slice(-50) }).catch(() => {});
}

class FrameLoader {
  constructor(iframe, { onReady = () => {}, onRefused = () => {}, onGo = () => {} } = {}) {
    this.iframe = iframe;
    this.onReady = onReady;
    this.onRefused = onRefused;
    this.onGo = onGo;
    this.attempts = []; // recent boot-hop starts, to stop a refuse/heal/refuse loop
    this.target = '';
    this.requested = '';
    this.retried = false;
    this.trial = ''; // path whose direct load failed and is now being tried through the boot hop
    iframe.addEventListener('load', () => this.check());
  }

  go(url) {
    this.target = url;
    this.retried = false;
    this.trial = '';
    this.attempts = [];
    this.onGo();
    this.requested = app.bootPaths.has(pathOf(url)) ? bootUrl(url) : url;
    setFrameSrc(this.iframe, this.requested);
  }

  // Runs after every document load in the frame. A refused load (Chrome's
  // error page) is retried through the boot page: first for a path not yet
  // known to be refused, and once more when the frame was already on the boot
  // route (X reloaded the page itself, e.g. after an update). Only then is the
  // load reported as refused.
  check() {
    if (!this.requested) return;
    let href = '';
    try { href = this.iframe.contentWindow.location.href; } catch { href = ''; }
    if (href === 'about:blank') return;
    if (href.startsWith('https://x.com/')) { this.retried = false; this.onReady(href); return; }
    // Whatever the retry flags say, give up after 5 boot attempts within a minute.
    const now = Date.now();
    this.attempts = this.attempts.filter((t) => now - t < 60000);
    if (this.attempts.length >= 5) { this.attempts = []; this.onRefused(this.target); return; }
    if (!isBootUrl(this.requested)) {
      this.attempts.push(now);
      this.trial = pathOf(this.target);
      this.requested = bootUrl(this.target);
      setFrameSrc(this.iframe, this.requested);
    } else if (!this.retried) {
      this.attempts.push(now);
      this.retried = true;
      setFrameSrc(this.iframe, this.requested);
    } else {
      this.onRefused(this.target);
    }
  }
}

// Called with the frame's reported location. When a boot hop that followed a
// failed direct load delivers the real page, that path is known to need the hop.
FrameLoader.prototype.confirmHop = function confirmHop(href) {
  if (!this.trial || !isBootUrl(this.requested) || isBootUrl(href)) return;
  if (pathOf(href) === this.trial) rememberBootPath(this.trial);
  this.trial = '';
};

function samePage(href, url) {
  try {
    const a = new URL(href);
    const b = new URL(url);
    // Handles are case-insensitive: X may canonicalise /nasa to /NASA.
    if (a.pathname.replace(/\/+$/, '').toLowerCase() !== b.pathname.replace(/\/+$/, '').toLowerCase()) return false;
    if (b.pathname === '/search') return a.searchParams.get('q') === b.searchParams.get('q');
    return true;
  } catch {
    return true;
  }
}

function postTo(iframe, msg) {
  try { iframe.contentWindow.postMessage({ ns: 'xdeck', ...msg }, FRAME_ORIGIN); } catch { /* not loaded */ }
}

function isTyping(e) {
  const t = e.target;
  return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

function setDragging(on) {
  document.body.classList.toggle('dragging', on);
}

// ---------- keyboard order across columns (visual order, not DOM order) ----------

function headFocusables(head) {
  return [...head.querySelectorAll('button, a[href]')].filter((el) => !el.hidden && !el.disabled && el.offsetParent !== null);
}

function visualViews() {
  const ws = activeWs();
  return ws ? ws.columns.map((c) => app.views.get(c.id)).filter((v) => v && v.el.offsetParent !== null) : [];
}

function focusFirstIn(root) {
  const el = root && [...root.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')].find((x) => !x.hidden && !x.disabled && x.offsetParent !== null);
  if (el) { el.focus(); return true; }
  return false;
}

// Tab left the frame of `view`: continue with the next column on screen, then the reading pane, then the rail.
function tabForwardFrom(view) {
  const list = visualViews();
  const next = list[list.indexOf(view) + 1];
  if (next) { const first = headFocusables(next.head)[0]; if (first) { first.focus(); return; } }
  if (!$reader.hidden && focusFirstIn($reader)) return;
  focusFirstIn($rail);
}

// Shift+Tab from the first header button: into the previous column's frame, or back to the top bar.
function tabBackwardFrom(view) {
  const list = visualViews();
  const prev = list[list.indexOf(view) - 1];
  if (prev && prev.loaded) { prev.iframe.focus(); return; }
  if (prev) { const b = headFocusables(prev.head); if (b.length) { b[b.length - 1].focus(); return; } }
  const bar = [...$topbar.querySelectorAll('button, input, select')].filter((x) => !x.hidden && x.offsetParent !== null);
  if (bar.length) bar[bar.length - 1].focus();
}

// ---------- column view ----------

class ColumnView {
  constructor(wsId, col) {
    this.wsId = wsId;
    this.col = col;
    this.url = buildUrl(col);
    this.loaded = false;
    this.href = '';
    this.unread = 0;
    this.mark = 0;        // newest post time the column has shown (survives column reloads)
    this.nextAt = 0;      // when the next auto refresh is due (0 = not scheduled yet)
    this.pending = 0;     // when an auto refresh was requested and is awaiting the frame's answer
    this.holding = false; // the frame declined the last request (hovered, scrolled, typing)
    this.holdReason = '';
    this.timerText = '';
    this.ids = new Set(); // post IDs this column has reported, for de-duplication
    this.ready = false;   // the current document's script is set up (it has read its settings and said ready)
    this.token = tokenFor(col.id);
    this.pendingNav = ''; // navigation requested before the frame was ready
    this.build();
    this.loader = new FrameLoader(this.iframe, {
      onReady: (href) => { if (!isBootUrl(href)) this.showReady(); },
      onRefused: (url) => this.showRefused(url),
      onGo: () => { this.ready = false; this.pendingNav = ''; },
    });
    // Unread counts and the newest post seen survive a workspace switch.
    const saved = app.colState.get(col.id);
    if (saved) { this.mark = saved.mark; this.unread = saved.unread; this.setUnread(this.unread); }
  }

  build() {
    const d = describe(this.col);
    this.iconEl = h('span', { class: 'col-icon' }, icon(d.icon, 18));
    this.titleEl = h('div', { class: 'col-title' }, d.title);
    this.subTextEl = h('span', null, d.sub);
    this.timerEl = h('span', { class: 'col-timer', hidden: true });
    this.subEl = h('div', { class: 'col-sub' }, this.subTextEl, this.timerEl);
    this.badgeEl = h('button', {
      type: 'button', class: 'badge', hidden: true, title: chrome.i18n.getMessage('mark_read_top'),
      onclick: (e) => { e.stopPropagation(); this.setUnread(0); this.post({ type: 'top' }); },
    });
    this.backBtn = iconButton('back', chrome.i18n.getMessage('back'), (e) => { e.stopPropagation(); this.back(); }, { class: 'col-back' });
    this.backBtn.hidden = true;
    const actions = h('div', { class: 'col-actions' },
      iconButton('arrowUp', chrome.i18n.getMessage('scroll_top'), () => this.post({ type: 'top' })),
      iconButton('refresh', chrome.i18n.getMessage('refresh'), () => this.refresh()),
      iconButton('sliders', chrome.i18n.getMessage('edit_column_filters'), () => editColumn(this.col.id)),
      iconButton('more', chrome.i18n.getMessage('more'), (e) => columnMenu(this, e.currentTarget)));
    this.head = h('header', { class: 'col-head', draggable: 'true' },
      this.backBtn, this.iconEl,
      h('div', { class: 'col-titles' }, this.titleEl, this.subEl),
      this.badgeEl, actions);
    this.head.addEventListener('mousedown', () => setActiveColumn(this.col.id, false));
    this.head.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) this.post({ type: 'top' }); });
    this.placeholder = h('div', { class: 'col-placeholder' }, h('div', { class: 'spinner' }), h('span', null, chrome.i18n.getMessage('loading')));
    this.iframe = h('iframe', { title: d.title, allow: IFRAME_ALLOW });
    this.body = h('div', { class: 'col-body' }, this.placeholder, this.iframe);
    // Columns are reordered with CSS order (moving an iframe in the DOM would reload it), so the
    // keyboard order is routed by hand: Tab out of this column's frame lands on the next column
    // in VISUAL order, Shift+Tab from the first header button goes into the previous one.
    this.endSentinel = h('div', { class: 'tab-sentinel', tabindex: '0', 'aria-hidden': 'true' });
    this.endSentinel.addEventListener('focus', () => tabForwardFrom(this));
    this.head.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || !e.shiftKey) return;
      const first = headFocusables(this.head)[0];
      if (first && document.activeElement === first) { e.preventDefault(); tabBackwardFrom(this); }
    });
    this.el = h('section', { class: 'col', dataset: { id: this.col.id } }, this.head, this.body, this.endSentinel);
    this.applyWidth();
    wireDrag(this);
  }

  applyWidth() {
    this.el.style.setProperty('--w', `${WIDTHS[this.col.width] || WIDTHS.medium}px`);
  }

  load() {
    if (this.loaded) return;
    this.loaded = true;
    this.restartTimer();
    this.loader.go(this.url);
  }

  // ----- auto refresh timer (driven by tickRefresh) -----

  restartTimer() {
    this.nextAt = 0;
    this.pending = 0;
    this.holding = false;
  }

  showTimer(text, hold = false, reason = '') {
    const key = `${text}|${reason}`;
    if (this.timerText === key) return;
    this.timerText = key;
    this.timerEl.hidden = !text;
    const shown = text === 'paused' ? chrome.i18n.getMessage('timer_paused')
      : text === 'waiting' ? chrome.i18n.getMessage('timer_waiting')
        : text === 'off page' ? chrome.i18n.getMessage('timer_offpage')
          : text.startsWith('next ') ? chrome.i18n.getMessage('timer_next', [text.slice(5)]) : text;
    this.timerEl.textContent = shown ? ` \u00b7 ${shown}` : '';
    this.timerEl.classList.toggle('hold', hold);
    const WHY = {
      hover: chrome.i18n.getMessage('timer_reason_hover'),
      scrolled: chrome.i18n.getMessage('timer_reason_scrolled'),
      typing: chrome.i18n.getMessage('timer_reason_typing'),
      dialog: chrome.i18n.getMessage('timer_reason_dialog'),
      offpage: chrome.i18n.getMessage('timer_reason_offpage'),
    };
    this.timerEl.title = hold && text === 'waiting'
      ? chrome.i18n.getMessage('timer_wait_reason', [WHY[reason] || chrome.i18n.getMessage('timer_reason_busy')])
      : hold && text === 'off page' ? chrome.i18n.getMessage('timer_offpage_hint')
        : text === 'paused' ? chrome.i18n.getMessage('timer_paused_hint') : chrome.i18n.getMessage('timer_hint');
  }

  tick(now, dt) {
    const sec = +this.col.refreshSec || 0;
    if (sec < 15 || !this.loaded || !this.placeholder.hidden) {
      // off, still loading, or showing an error card
      this.nextAt = 0;
      this.pending = 0;
      this.showTimer('');
      return;
    }
    if (!this.nextAt) this.nextAt = now + sec * 1000;
    if (app.refreshPaused) { this.nextAt += dt; this.showTimer('paused', true); return; }
    if (this.pending) {
      if (now - this.pending > 4000) { this.pending = 0; this.nextAt = now + sec * 1000; } // the frame never answered
      return;
    }
    if (now >= this.nextAt) {
      this.pending = now;
      this.post({ type: 'autoRefresh' });
      return;
    }
    if (this.holding) { this.showTimer(this.holdReason === 'offpage' ? 'off page' : 'waiting', true, this.holdReason); return; }
    const left = Math.ceil((this.nextAt - now) / 1000);
    this.showTimer(`next ${left >= 3600 ? `${Math.floor(left / 3600)}h ${String(Math.floor(left / 60) % 60).padStart(2, '0')}m` : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`}`);
  }

  onRefreshResult(done, reason = '') {
    const sec = +this.col.refreshSec || 0;
    this.pending = 0;
    this.holding = !done;
    this.holdReason = done ? '' : String(reason || '').slice(0, 12);
    this.nextAt = Date.now() + (done ? sec * 1000 : 5000);
  }

  resetPlaceholder() {
    this.placeholder.classList.remove('col-error');
    this.placeholder.replaceChildren(h('div', { class: 'spinner' }), h('span', null, chrome.i18n.getMessage('loading')));
    this.placeholder.hidden = false;
  }

  showReady() {
    if (this.placeholder.classList.contains('col-error')) this.resetPlaceholder();
    this.placeholder.hidden = true;
  }

  showRefused(url) {
    this.placeholder.classList.add('col-error');
    this.placeholder.replaceChildren(
      h('strong', null, chrome.i18n.getMessage('col_refused_title')),
      h('span', null, chrome.i18n.getMessage('col_refused_hint')),
      h('div', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { this.resetPlaceholder(); this.loader.go(this.url); } }, chrome.i18n.getMessage('retry')),
        h('a', { class: 'btn btn-sm', href: safeXUrl(url) || this.url, target: '_blank', rel: 'noopener' }, chrome.i18n.getMessage('open_tab'))));
    this.placeholder.hidden = false;
  }

  post(msg) {
    if (this.loaded) postTo(this.iframe, msg);
  }

  sendConfig() {
    // Only an id and the newest-post mark; the frame reads everything else from storage.
    this.post({ type: 'config', role: 'column', id: this.col.id, mark: this.mark });
  }

  update(col) {
    const oldUrl = this.url;
    this.col = col;
    this.url = buildUrl(col);
    const d = describe(col);
    this.titleEl.textContent = d.title;
    this.subTextEl.textContent = d.sub;
    this.restartTimer();
    this.iconEl.replaceChildren(icon(d.icon, 18));
    this.iframe.title = d.title;
    this.applyWidth();
    if (oldUrl !== this.url) {
      // A different page: its posts are not "new" relative to the old page's.
      this.mark = 0;
      this.ids.clear();
      this.setUnread(0);
      app.colState.delete(col.id);
    }
    this.sendConfig();
    if (this.loaded && oldUrl !== this.url) this.navigate(this.url);
    if (col.filters.dedupe) {
      const dups = [...this.ids].filter((id) => isDuplicate(this, id));
      if (dups.length) this.post({ type: 'dups', ids: dups, reset: true });
    }
  }

  navigate(url) {
    if (!this.loaded) { this.load(); return; }
    // A frame that has not said hello yet (still loading, or on the boot page) would drop this.
    if (!this.ready) { this.pendingNav = url; return; }
    this.post({ type: 'navigate', url });
  }

  frameReady() {
    this.ready = true;
    if (!this.pendingNav) return;
    const url = this.pendingNav;
    this.pendingNav = '';
    if (!this.href || !samePage(this.href, url)) this.post({ type: 'navigate', url });
  }

  reset() {
    this.navigate(this.url);
  }

  hardReload() {
    if (!this.loaded) { this.load(); return; }
    this.restartTimer();
    this.resetPlaceholder();
    this.loader.go(this.url);
  }

  // Refresh-by-reload (auto refresh, Refresh button): keep the old content on
  // screen until the new page is ready.
  reloadQuietly() {
    if (!this.loaded) { this.load(); return; }
    this.restartTimer();
    this.loader.go(this.url);
  }

  refresh() {
    if (!this.loaded) { this.load(); return; }
    if (!this.ready) { this.hardReload(); return; } // nothing there to message; load again
    this.restartTimer();
    if (this.href && !samePage(this.href, this.url)) this.reset();
    else this.post({ type: 'refresh' });
  }

  back() {
    this.post({ type: 'back' });
  }

  setUnread(n) {
    this.unread = Math.max(0, n | 0);
    const show = app.settings.showUnread && this.unread > 0;
    this.badgeEl.hidden = !show;
    this.badgeEl.textContent = this.unread > 99 ? '99+' : String(this.unread);
    scheduleBadges();
  }

  onMessage(m) {
    switch (m.type) {
      case 'hello': // unauthenticated: only answer with the id
        this.sendConfig();
        break;
      case 'ready':
        this.href = String(m.href || '');
        this.backBtn.hidden = samePage(this.href, this.url) || isBootUrl(this.href);
        if (!isBootUrl(this.href)) { this.loader.confirmHop(this.href); this.frameReady(); }
        break;
      case 'nav':
        this.href = String(m.href || '');
        this.backBtn.hidden = samePage(this.href, this.url) || isBootUrl(this.href);
        if (!isBootUrl(this.href)) {
          this.loader.confirmHop(this.href);
          this.loader.target = this.href; // heal to where the frame really is, not to its start page
          this.showReady();
          this.frameReady();
        }
        break;
      case 'navFailed': this.loader.go(safeXUrl(m.url) || this.url); break;
      case 'reloadRequest': this.reloadQuietly(); break;
      case 'refreshResult': this.onRefreshResult(!!m.done, m.reason); break;
      case 'bootFailed': this.showRefused(this.url); break;
      case 'collectFailed': toast(chrome.i18n.getMessage('collect_failed', [String(m.error || '').slice(0, 200)]), 7000); break;
      case 'posts': onPosts(this, m); break;
      case 'read': this.setUnread(0); break;
      case 'focus': setActiveColumn(this.col.id, false); break;
      case 'openDetail': reader.open(m.url); break;
      case 'resetRequest': this.reset(); break;
      case 'key': handleKey(String(m.code || '')); break;
      default: break;
    }
  }

  destroy() {
    app.colState.set(this.col.id, { mark: this.mark, unread: this.unread });
    this.el.remove();
  }
}

// ---------- posts, unread, alerts ----------

// A post is a duplicate for this view when another live column of the same
// workspace reported it first.
function isDuplicate(view, id) {
  const owner = app.firstSeen.get(id);
  if (!owner || owner === view.col.id) return false;
  const ov = app.views.get(owner);
  return !!(ov && ov.wsId === view.wsId);
}

function onPosts(view, m) {
  if (Number.isFinite(+m.mark) && +m.mark > view.mark) view.mark = +m.mark;
  const ids = Array.isArray(m.ids) ? m.ids.slice(0, 500).map(String) : [];
  const dups = [];
  for (const id of ids) {
    view.ids.add(id);
    // Ownership counts only while the owner is a live column of this workspace;
    // otherwise (never seen, owner removed, or owner in another workspace) this column claims it.
    const owner = app.firstSeen.get(id);
    const ov = owner && app.views.get(owner);
    if (!ov || ov.wsId !== view.wsId) app.firstSeen.set(id, view.col.id);
    else if (view.col.filters.dedupe && owner !== view.col.id) dups.push(id);
  }
  if (view.ids.size > 5000) view.ids = new Set([...view.ids].slice(-2000));
  if (app.firstSeen.size > 20000) {
    let n = 0;
    for (const k of app.firstSeen.keys()) { app.firstSeen.delete(k); if (++n >= 5000) break; }
  }
  if (dups.length) view.post({ type: 'dups', ids: dups });
  const fresh = (Array.isArray(m.fresh) ? m.fresh : [])
    .filter((p) => p && p.id && !dups.includes(String(p.id)))
    .slice(0, 100);
  if (!fresh.length) return;
  if (app.settings.showUnread) view.setUnread(view.unread + fresh.length);
  if (view.col.notify) alertFresh(view, fresh);
}

function alertFresh(view, fresh) {
  const label = describe(view.col).title;
  const focused = document.visibilityState === 'visible' && document.hasFocus();
  if (focused) {
    toast(chrome.i18n.getMessage(fresh.length === 1 ? 'alert_new_post_one' : 'alert_new_post_many', [label, String(fresh.length)]), 3500, {
      label: chrome.i18n.getMessage('btn_show'), onClick: () => setActiveColumn(view.col.id, true),
    });
    return;
  }
  const send = (msg) => chrome.runtime.sendMessage({ type: 'notify', ...msg }).catch(() => {});
  if (fresh.length <= 3) {
    for (const p of fresh) {
      const handle = String(p.handle || '');
      send({
        title: `${p.name || `@${handle}`} (@${handle})`,
        message: String(p.text || (p.hasMedia ? chrome.i18n.getMessage('media_placeholder') : '')),
        contextMessage: `XDeck · ${label}`,
        url: safeXUrl(p.url),
      });
    }
  } else {
    send({
      title: chrome.i18n.getMessage('alert_new_post_many', [label, String(fresh.length)]),
      message: fresh.slice(0, 3).map((p) => `@${p.handle}: ${String(p.text || '').slice(0, 90)}`).join('\n'),
      contextMessage: 'XDeck',
      url: null,
    });
  }
}

let badgeTimer = null;
function scheduleBadges() {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(updateBadges, 300);
}

function updateBadges() {
  if (app.superseded) return;
  const perWs = new Map();
  let total = 0;
  for (const v of app.views.values()) {
    perWs.set(v.wsId, (perWs.get(v.wsId) || 0) + v.unread);
    total += v.unread;
  }
  // Workspaces that are not loaded keep the counts they had when they were unloaded.
  for (const w of app.workspaces) {
    for (const c of w.columns) {
      if (app.views.has(c.id)) continue;
      const n = (app.colState.get(c.id) || {}).unread || 0;
      if (n) { perWs.set(w.id, (perWs.get(w.id) || 0) + n); total += n; }
    }
  }
  if (!app.settings.showUnread) total = 0;
  for (const b of $topbar.querySelectorAll('.ws-badge')) {
    const n = app.settings.showUnread ? perWs.get(b.dataset.ws) || 0 : 0;
    b.hidden = n === 0;
    b.textContent = n > 99 ? '99+' : String(n);
  }
  const ws = activeWs();
  const rec = ws && app.wsEls.get(ws.id);
  if (rec) {
    for (const b of rec.tabs.querySelectorAll('.tab-badge')) {
      const v = app.views.get(b.dataset.col);
      const n = v && app.settings.showUnread ? v.unread : 0;
      b.hidden = n === 0;
      b.textContent = n > 99 ? '99+' : String(n);
    }
  }
  document.title = total ? `(${total}) XDeck` : 'XDeck';
  chrome.runtime.sendMessage({ type: 'badge', count: total }).catch(() => {});
}

// ---------- reading pane & composer ----------

const reader = {
  iframe: null,
  loaded: false,
  ready: false,     // the frame's content script has said hello
  pending: null,    // URL requested while the first page was still loading
  requestedAt: 0,   // when the current page load was started
  href: '',
  get token() { return tokenFor('__reader'); },
  build() {
    this.iframe = h('iframe', { title: chrome.i18n.getMessage('reading_pane'), allow: IFRAME_ALLOW });
    this.loader = new FrameLoader(this.iframe, {
      // A refused load never says hello; reset so the next open() loads again.
      onRefused: (url) => {
        this.loaded = false; this.ready = false; this.pending = null;
        toast(chrome.i18n.getMessage('reader_refused'), 4000, { label: chrome.i18n.getMessage('open_tab'), onClick: () => window.open(url, '_blank', 'noopener') });
      },
    });
    this.openTab = h('a', { class: 'icon-btn', target: '_blank', rel: 'noopener', title: chrome.i18n.getMessage('open_new_tab'), 'aria-label': chrome.i18n.getMessage('open_new_tab'), href: 'https://x.com/' }, icon('external', 18));
    const handle = h('div', { class: 'reader-resize', title: chrome.i18n.getMessage('resize_hint') });
    handle.addEventListener('pointerdown', (e) => startResize(e));
    append($reader, [
      handle,
      h('header', { class: 'pane-head' },
        iconButton('back', chrome.i18n.getMessage('back'), () => postTo(this.iframe, { type: 'back' })),
        h('div', { class: 'pane-title' }, chrome.i18n.getMessage('reading_pane')),
        this.openTab,
        iconButton('close', chrome.i18n.getMessage('close_reading_pane'), () => this.close())),
      h('div', { class: 'pane-body' }, this.iframe),
    ]);
    $reader.style.setProperty('--rw', `${app.settings.readingPaneWidth || 560}px`);
  },
  open(url) {
    const safe = safeXUrl(url);
    if (!safe) return;
    if (!this.iframe) this.build();
    $reader.hidden = false;
    this.openTab.href = safe;
    // Not ready for more than 15 s means the first load never reported in: load again.
    const stuck = this.loaded && !this.ready && Date.now() - this.requestedAt > 15000;
    if (!this.loaded || stuck) { this.start(safe); }
    else if (!this.ready) this.pending = safe;
    else postTo(this.iframe, { type: 'navigate', url: safe });
  },
  start(url) {
    this.loaded = true;
    this.ready = false;
    this.pending = null;
    this.requestedAt = Date.now();
    this.loader.go(url);
  },
  // Unload the page too: a hidden frame keeps playing video and audio.
  close() {
    $reader.hidden = true;
    if (this.iframe && this.loaded) {
      setFrameSrc(this.iframe, 'about:blank');
      this.loaded = false;
      this.ready = false;
      this.pending = null;
    }
  },
  onMessage(m) {
    if (m.type === 'hello') postTo(this.iframe, { type: 'config', role: 'detail', id: '__reader' });
    if (m.type === 'ready') {
      this.ready = true;
      if (this.pending) { postTo(this.iframe, { type: 'navigate', url: this.pending }); this.pending = null; }
    }
    if (m.type === 'ready' || m.type === 'nav') {
      const safe = safeXUrl(m.href);
      if (safe) { this.href = safe; this.openTab.href = safe; }
      if (m.type === 'nav') this.loader.confirmHop(String(m.href || ''));
    }
    if (m.type === 'navFailed') { const url = safeXUrl(m.url) || this.href; if (url) this.start(url); }
    if (m.type === 'bootFailed') this.loader.onRefused(this.loader.target);
    if (m.type === 'key') handleKey(String(m.code || ''));
  },
};

function startResize(e) {
  e.preventDefault();
  const startX = e.clientX;
  const startW = $reader.getBoundingClientRect().width;
  setDragging(true);
  const move = (ev) => {
    const w = Math.max(360, Math.min(window.innerWidth - 400, startW + (startX - ev.clientX)));
    $reader.style.setProperty('--rw', `${w}px`);
  };
  const up = () => {
    setDragging(false);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    app.settings.readingPaneWidth = Math.round($reader.getBoundingClientRect().width);
    persistSettings();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

const composer = {
  iframe: null,
  sawCompose: false,
  get token() { return tokenFor('__composer'); },
  build() {
    this.iframe = h('iframe', { title: chrome.i18n.getMessage('new_post'), allow: IFRAME_ALLOW });
    this.loader = new FrameLoader(this.iframe, {
      onRefused: () => toast(chrome.i18n.getMessage('composer_refused'), 4000, { label: chrome.i18n.getMessage('open_tab'), onClick: () => window.open('https://x.com/compose/post', '_blank', 'noopener') }),
    });
    append($composer, [
      h('header', { class: 'pane-head' },
        h('div', { class: 'pane-title' }, chrome.i18n.getMessage('new_post')),
        iconButton('close', chrome.i18n.getMessage('close'), () => this.close())),
      h('div', { class: 'pane-body' }, this.iframe),
    ]);
  },
  open() {
    if (!this.iframe) this.build();
    if (!$composer.hidden) { focusQuietly(this.iframe); return; } // keep the draft
    $composer.hidden = false;
    this.sawCompose = false;
    this.loader.go('https://x.com/compose/post');
  },
  // The composer is a same-origin frame, so its text box can be read to see whether there is a draft.
  hasDraft() {
    try {
      const doc = this.iframe && this.iframe.contentDocument;
      const box = doc && doc.querySelector('[data-testid="tweetTextarea_0"], [role="textbox"][contenteditable="true"]');
      return !!(box && box.textContent.trim());
    } catch { return false; }
  },
  // Closing blanks the frame, which throws an unposted draft away: ask first (force = after posting).
  async close(force = false) {
    if ($composer.hidden) return;
    if (!force && this.hasDraft() && !(await confirmDialog(chrome.i18n.getMessage('composer_discard_confirm'), { okLabel: chrome.i18n.getMessage('discard'), danger: true }))) return;
    $composer.hidden = true;
    if (this.iframe) setFrameSrc(this.iframe, 'about:blank');
  },
  onMessage(m) {
    if (m.type === 'hello') postTo(this.iframe, { type: 'config', role: 'compose', id: '__composer' });
    if (m.type === 'nav') this.loader.confirmHop(String(m.href || ''));
    if (m.type === 'ready' || m.type === 'nav') {
      const href = String(m.href || '');
      if (href.includes('/compose/')) this.sawCompose = true;
      else if (this.sawCompose && !$composer.hidden) setTimeout(() => this.close(true), 300); // posted or discarded inside X
    }
    if (m.type === 'bootFailed') this.loader.onRefused(this.loader.target);
    if (m.type === 'key') handleKey(String(m.code || ''));
  },
};

// ---------- frame message router ----------

function frameFor(source) {
  for (const v of app.views.values()) if (v.iframe.contentWindow === source) return v;
  if (reader.iframe && reader.iframe.contentWindow === source) return reader;
  if (composer.iframe && composer.iframe.contentWindow === source) return composer;
  return null;
}

window.addEventListener('message', (e) => {
  if (!X_ORIGINS.has(e.origin)) return;
  const m = e.data;
  if (!m || typeof m !== 'object' || m.ns !== 'xdeck' || typeof m.type !== 'string') return;
  const target = frameFor(e.source);
  if (!target) return;
  // Everything except the first hello must carry the token the frame read from storage;
  // a script on x.com inside the frame cannot know it.
  if (m.type !== 'hello' && m.token !== target.token) return;
  target.onMessage(m);
});

// ---------- workspaces & layouts ----------

function ensureWsEl(ws) {
  let rec = app.wsEls.get(ws.id);
  if (rec) return rec;
  const tabs = h('div', { class: 'ws-tabs', role: 'tablist', hidden: true });
  const cols = h('div', { class: 'ws-cols' });
  const empty = h('div', { class: 'empty', hidden: true },
    h('h2', null, chrome.i18n.getMessage('empty_ws_title')),
    h('p', null, chrome.i18n.getMessage('empty_ws_desc')),
    h('div', { class: 'empty-actions' },
      h('button', { type: 'button', class: 'btn btn-primary', onclick: () => addColumnDialog() }, chrome.i18n.getMessage('add_column')),
      h('button', { type: 'button', class: 'btn', onclick: () => addColumn(withDefaults(makeColumn('home', { homeTab: 'following' }))) }, chrome.i18n.getMessage('empty_add_home')),
      h('button', { type: 'button', class: 'btn', onclick: () => addColumn(withDefaults(makeColumn('notifications', { scope: 'all' }))) }, chrome.i18n.getMessage('empty_add_notifications'))));
  const el = h('div', { class: 'ws', dataset: { id: ws.id } }, tabs, cols, empty);
  $workspaces.appendChild(el);
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) { const v = app.views.get(en.target.dataset.id); if (v) v.load(); }
  }, { root: cols, rootMargin: '0px 300px 0px 300px' });
  rec = { el, tabs, cols, empty, io };
  app.wsEls.set(ws.id, rec);
  cols.addEventListener('dragover', onColsDragOver);
  cols.addEventListener('drop', onColsDrop);
  return rec;
}

function renderWorkspace(ws) {
  if (app.superseded) return;
  syncColumnConfigs(); // frames read their settings from storage; write before any frame can ask
  const rec = ensureWsEl(ws);
  const ids = new Set(ws.columns.map((c) => c.id));
  for (const [id, v] of app.views) {
    if (v.wsId === ws.id && !ids.has(id)) { rec.io.unobserve(v.el); v.destroy(); app.views.delete(id); }
  }
  if (ws.layout === 'tabs' && !ids.has(ws.activeColumnId)) ws.activeColumnId = ws.columns[0] ? ws.columns[0].id : null;
  ws.columns.forEach((col, i) => {
    let v = app.views.get(col.id);
    if (!v) {
      v = new ColumnView(ws.id, col);
      app.views.set(col.id, v);
      rec.cols.appendChild(v.el);
      rec.io.observe(v.el);
    } else if (v.col !== col) {
      v.update(col);
    }
    // Reorder with CSS `order`: moving an iframe in the DOM would reload it.
    v.el.style.order = String(i);
    v.el.classList.toggle('active', ws.layout === 'tabs' && ws.activeColumnId === col.id);
    v.el.classList.toggle('focused', ws.activeColumnId === col.id);
    v.el.setAttribute('aria-label', chrome.i18n.getMessage('col_aria_label', [describe(col).title, String(i + 1), String(ws.columns.length)]));
    if (!app.settings.lazyLoad || col.notify) v.load();
  });
  rec.cols.className = `ws-cols l-${ws.layout}`;
  const rows = gridRowsFor(ws);
  const rowsAuto = document.querySelector('#grid-rows option[value="0"]');
  if (rowsAuto && ws.id === app.activeId) rowsAuto.textContent = autoRowsLabel(ws);
  rec.cols.style.setProperty('--grid-rows', String(rows));
  rec.cols.style.setProperty('--grid-cols', String(Math.max(1, Math.ceil(ws.columns.length / rows))));
  renderTabStrip(ws, rec);
  rec.empty.hidden = ws.columns.length > 0;
  rec.cols.hidden = ws.columns.length === 0;
  resyncDups(ws);
}

// De-duplication follows who currently owns a post. When a column is removed or
// moved away, posts it hid in another column must show again.
function resyncDups(ws) {
  for (const col of ws.columns) {
    const v = app.views.get(col.id);
    if (!v || !v.loaded || !v.col.filters.dedupe) continue;
    v.post({ type: 'dups', ids: [...v.ids].filter((id) => isDuplicate(v, id)), reset: true });
  }
}

function autoRowsLabel(ws) {
  const n = autoGridRows(ws.columns.length);
  return chrome.i18n.getMessage(n === 1 ? 'auto_row_one' : 'auto_row_many', [String(n)]);
}

function renderTabStrip(ws, rec) {
  rec.tabs.hidden = ws.layout !== 'tabs' || ws.columns.length === 0;
  clear(rec.tabs);
  if (rec.tabs.hidden) return;
  ws.columns.forEach((col) => {
    const d = describe(col);
    const v = app.views.get(col.id);
    const n = v ? v.unread : 0;
    rec.tabs.appendChild(h('button', {
      type: 'button', role: 'tab',
      class: `col-tab${ws.activeColumnId === col.id ? ' on' : ''}`,
      'aria-selected': String(ws.activeColumnId === col.id),
      onclick: () => setActiveColumn(col.id, true),
    }, icon(d.icon, 16), h('span', null, d.title),
    h('span', { class: 'badge tab-badge', hidden: !(app.settings.showUnread && n > 0), dataset: { col: col.id } }, n > 99 ? '99+' : String(n))));
  });
}

function destroyWorkspaceEl(wsId) {
  for (const [cid, v] of app.views) if (v.wsId === wsId) { v.destroy(); app.views.delete(cid); }
  const rec = app.wsEls.get(wsId);
  if (!rec) return;
  rec.io.disconnect();
  rec.el.remove();
  app.wsEls.delete(wsId);
}

function showWorkspace(id) {
  if (app.superseded) return;
  app.activeId = app.workspaces.some((w) => w.id === id) ? id : app.workspaces[0].id;
  for (const ws of app.workspaces) {
    if (ws.id === app.activeId) {
      renderWorkspace(ws);
      app.wsEls.get(ws.id).el.hidden = false;
    } else if (app.wsEls.has(ws.id)) {
      if (app.settings.keepWorkspacesAlive) app.wsEls.get(ws.id).el.hidden = true;
      else destroyWorkspaceEl(ws.id);
    }
  }
  save();
  renderTopbar();
  scheduleBadges();
}

function setLayout(layout) {
  const ws = activeWs();
  ws.layout = layout;
  if (layout === 'tabs' && !ws.activeColumnId && ws.columns[0]) ws.activeColumnId = ws.columns[0].id;
  renderWorkspace(ws);
  renderTopbar();
  save();
}

function cycleLayout() {
  const ws = activeWs();
  const next = LAYOUTS[(LAYOUTS.indexOf(ws.layout) + 1) % LAYOUTS.length];
  setLayout(next);
  const labels = {
    columns: chrome.i18n.getMessage('layout_columns'),
    grid: chrome.i18n.getMessage('layout_grid'),
    tabs: chrome.i18n.getMessage('layout_tabs'),
  };
  toast(chrome.i18n.getMessage('layout_toast', [labels[next]]));
}

function setActiveColumn(id, focusFrame) {
  const found = findColumn(id);
  if (!found) return;
  const { ws } = found;
  const changed = ws.activeColumnId !== id;
  ws.activeColumnId = id;
  if (ws.id === app.activeId) {
    if (ws.layout === 'tabs' && changed) renderWorkspace(ws);
    else for (const v of app.views.values()) if (v.wsId === ws.id) v.el.classList.toggle('focused', v.col.id === id);
  }
  if (changed) save();
  if (!focusFrame) return;
  const v = app.views.get(id);
  if (!v) return;
  v.load();
  v.el.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  v.el.classList.remove('flash');
  void v.el.offsetWidth;
  v.el.classList.add('flash');
  try { focusQuietly(v.iframe); } catch { /* ignore */ }
}

function focusColumnIndex(i) {
  const ws = activeWs();
  if (ws.columns[i]) setActiveColumn(ws.columns[i].id, true);
}

// ---------- column operations ----------

// New columns made from a link or a shortcut button follow the default width and refresh settings.
function withDefaults(col) {
  return { ...col, width: app.settings.columnWidth, refreshSec: app.settings.autoRefreshSec };
}

function addColumn(col, { focus = true } = {}) {
  if (app.superseded) return null;
  const ws = activeWs();
  const c = normalizeColumn(col);
  ws.columns.push(c);
  renderWorkspace(ws);
  save();
  if (focus) setTimeout(() => setActiveColumn(c.id, true), 50);
  return c;
}

function addSearchColumn(query) {
  return addColumn(makeColumn('search', { query, mode: 'live' }, {
    width: app.settings.columnWidth, refreshSec: app.settings.autoRefreshSec,
  }));
}

function addColumnDialog() {
  openColumnEditor({
    column: null,
    isNew: true,
    settings: app.settings,
    onSave: (col) => addColumn(col),
  });
}

function editColumn(id) {
  const found = findColumn(id);
  if (!found) return;
  openColumnEditor({
    column: found.col,
    isNew: false,
    settings: app.settings,
    onSave: (col) => {
      const f = findColumn(id);
      if (!f) return;
      f.ws.columns[f.index] = normalizeColumn({ ...col, id });
      renderWorkspace(f.ws);
      renderTopbar();
      save();
    },
    onDelete: () => removeColumn(id),
  });
}

function removeColumn(id) {
  const found = findColumn(id);
  if (!found) return;
  const { ws, col, index } = found;
  ws.columns.splice(index, 1);
  if (ws.activeColumnId === id) ws.activeColumnId = null;
  renderWorkspace(ws);
  save();
  scheduleBadges();
  const removed = { wsId: ws.id, col, index };
  toast(chrome.i18n.getMessage('col_removed', [describe(col).title]), 5000, {
    label: chrome.i18n.getMessage('undo'),
    onClick: () => {
      const w = app.workspaces.find((x) => x.id === removed.wsId);
      if (!w || findColumn(removed.col.id)) return;
      w.columns.splice(Math.min(removed.index, w.columns.length), 0, removed.col);
      if (w.id === app.activeId) renderWorkspace(w);
      save();
    },
  });
}

function moveColumn(id, delta) {
  const found = findColumn(id);
  if (!found) return;
  const { ws, index } = found;
  const to = index + delta;
  if (to < 0 || to >= ws.columns.length) return;
  const [c] = ws.columns.splice(index, 1);
  ws.columns.splice(to, 0, c);
  renderWorkspace(ws);
  save();
}

function duplicateColumn(id) {
  const found = findColumn(id);
  if (!found) return;
  const copy = normalizeColumn({ ...structuredClone(found.col), id: uid() });
  found.ws.columns.splice(found.index + 1, 0, copy);
  renderWorkspace(found.ws);
  save();
}

function columnMenu(view, anchor) {
  const found = findColumn(view.col.id);
  if (!found) return;
  const { ws, index } = found;
  popMenu(anchor, [
    { label: chrome.i18n.getMessage('edit_column_filters'), icon: 'sliders', onClick: () => editColumn(view.col.id) },
    { label: chrome.i18n.getMessage('back_column'), icon: 'home', onClick: () => view.reset() },
    { label: chrome.i18n.getMessage('reload_column'), icon: 'refresh', onClick: () => view.hardReload() },
    '-',
    { label: chrome.i18n.getMessage('move_left'), icon: 'chevronLeft', disabled: index === 0, onClick: () => moveColumn(view.col.id, -1) },
    { label: chrome.i18n.getMessage('move_right'), icon: 'chevronRight', disabled: index === ws.columns.length - 1, onClick: () => moveColumn(view.col.id, 1) },
    { label: chrome.i18n.getMessage('duplicate'), icon: 'duplicate', onClick: () => duplicateColumn(view.col.id) },
    { label: chrome.i18n.getMessage('move_workspace'), icon: 'columns', disabled: app.workspaces.length < 2, onClick: () => moveToWorkspace(view.col.id, anchor) },
    '-',
    { label: chrome.i18n.getMessage('open_tab'), icon: 'external', onClick: () => window.open(safeXUrl(view.href) || view.url, '_blank', 'noopener') },
    { label: chrome.i18n.getMessage('copy_link'), icon: 'copy', onClick: () => copyText(safeXUrl(view.href) || view.url) },
    '-',
    { label: chrome.i18n.getMessage('remove_column'), icon: 'trash', danger: true, onClick: () => removeColumn(view.col.id) },
  ]);
}

function moveToWorkspace(id, anchor) {
  const found = findColumn(id);
  if (!found) return;
  popMenu(anchor, app.workspaces.filter((w) => w.id !== found.ws.id).map((w) => ({
    label: w.name,
    icon: 'columns',
    onClick: () => {
      const f = findColumn(id);
      if (!f) return;
      const [c] = f.ws.columns.splice(f.index, 1);
      w.columns.push(c);
      renderWorkspace(f.ws);
      if (app.wsEls.has(w.id)) renderWorkspace(w);
      save();
      toast(chrome.i18n.getMessage('col_moved', [w.name]));
    },
  })));
}

// ---------- drag to reorder ----------

let dragId = null;

function wireDrag(view) {
  view.head.addEventListener('dragstart', (e) => {
    if (e.target.closest && e.target.closest('button')) { e.preventDefault(); return; }
    dragId = view.col.id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', view.col.id);
    setTimeout(() => { setDragging(true); view.el.classList.add('drag-src'); }, 0);
  });
  view.head.addEventListener('dragend', () => {
    dragId = null;
    setDragging(false);
    for (const el of document.querySelectorAll('.drag-src, .drop-before, .drop-after')) el.classList.remove('drag-src', 'drop-before', 'drop-after');
  });
}

function dropTarget(e) {
  const colEl = e.target.closest && e.target.closest('.col');
  if (!colEl || colEl.dataset.id === dragId) return null;
  const r = colEl.getBoundingClientRect();
  return { colEl, before: e.clientX < r.left + r.width / 2 };
}

function onColsDragOver(e) {
  if (!dragId) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  for (const el of document.querySelectorAll('.drop-before, .drop-after')) el.classList.remove('drop-before', 'drop-after');
  const t = dropTarget(e);
  if (t) t.colEl.classList.add(t.before ? 'drop-before' : 'drop-after');
}

function onColsDrop(e) {
  if (!dragId) return;
  e.preventDefault();
  const t = dropTarget(e);
  const id = dragId;
  dragId = null;
  setDragging(false);
  if (!t) return;
  const ws = activeWs();
  const from = ws.columns.findIndex((c) => c.id === id);
  if (from < 0) return;
  const [c] = ws.columns.splice(from, 1);
  let to = ws.columns.findIndex((x) => x.id === t.colEl.dataset.id);
  if (!t.before) to += 1;
  ws.columns.splice(to, 0, c);
  renderWorkspace(ws);
  save();
}

// ---------- workspace operations ----------

async function addWorkspace() {
  const name = await promptDialog(chrome.i18n.getMessage('new_workspace'), chrome.i18n.getMessage('workspace_default_name', [String(app.workspaces.length + 1)]), { label: chrome.i18n.getMessage('name'), okLabel: chrome.i18n.getMessage('create') });
  if (!name) return;
  const ws = normalizeWorkspace({ id: uid('w'), name, layout: 'columns', columns: [] });
  app.workspaces.push(ws);
  showWorkspace(ws.id);
}

async function renameWorkspace(id) {
  const ws = app.workspaces.find((w) => w.id === id);
  if (!ws) return;
  const name = await promptDialog(chrome.i18n.getMessage('rename_workspace'), ws.name, { label: chrome.i18n.getMessage('name') });
  if (!name) return;
  ws.name = name.slice(0, 40);
  renderTopbar();
  save();
}

function duplicateWorkspace(id) {
  const ws = app.workspaces.find((w) => w.id === id);
  if (!ws) return;
  const copy = normalizeWorkspace({
    ...structuredClone(ws),
    id: uid('w'),
    name: chrome.i18n.getMessage('workspace_copy_name', [ws.name]).slice(0, 40),
    activeColumnId: null,
    columns: ws.columns.map((c) => ({ ...structuredClone(c), id: uid() })),
  });
  app.workspaces.splice(app.workspaces.indexOf(ws) + 1, 0, copy);
  showWorkspace(copy.id);
}

async function deleteWorkspace(id) {
  if (app.workspaces.length < 2) { toast(chrome.i18n.getMessage('keep_one_workspace')); return; }
  const ws = app.workspaces.find((w) => w.id === id);
  if (!ws) return;
  if (!(await confirmDialog(chrome.i18n.getMessage('delete_ws_confirm', [ws.name, String(ws.columns.length)]), { okLabel: chrome.i18n.getMessage('delete'), danger: true }))) return;
  destroyWorkspaceEl(id);
  app.workspaces = app.workspaces.filter((w) => w.id !== id);
  showWorkspace(app.activeId === id ? app.workspaces[0].id : app.activeId);
}

function moveWorkspace(id, delta) {
  const i = app.workspaces.findIndex((w) => w.id === id);
  const to = i + delta;
  if (i < 0 || to < 0 || to >= app.workspaces.length) return;
  const [w] = app.workspaces.splice(i, 1);
  app.workspaces.splice(to, 0, w);
  renderTopbar();
  save();
}

function workspaceMenu(ws, anchor) {
  const i = app.workspaces.indexOf(ws);
  popMenu(anchor, [
    { label: chrome.i18n.getMessage('rename'), icon: 'pen', onClick: () => renameWorkspace(ws.id) },
    { label: chrome.i18n.getMessage('auto_refresh_menu'), icon: 'timer', onClick: () => refreshDialog(ws.id) },
    { label: chrome.i18n.getMessage('duplicate'), icon: 'duplicate', onClick: () => duplicateWorkspace(ws.id) },
    { label: chrome.i18n.getMessage('move_left'), icon: 'chevronLeft', disabled: i === 0, onClick: () => moveWorkspace(ws.id, -1) },
    { label: chrome.i18n.getMessage('move_right'), icon: 'chevronRight', disabled: i === app.workspaces.length - 1, onClick: () => moveWorkspace(ws.id, 1) },
    '-',
    { label: chrome.i18n.getMessage('delete_workspace'), icon: 'trash', danger: true, disabled: app.workspaces.length < 2, onClick: () => deleteWorkspace(ws.id) },
  ]);
}

function switchWorkspace(delta) {
  const i = app.workspaces.findIndex((w) => w.id === app.activeId);
  const next = app.workspaces[(i + delta + app.workspaces.length) % app.workspaces.length];
  if (next) showWorkspace(next.id);
}

// ---------- global actions ----------

function markAllRead() {
  for (const v of app.views.values()) if (v.wsId === app.activeId) v.setUnread(0);
  const ws = activeWs();
  for (const c of ws ? ws.columns : []) {
    const st = app.colState.get(c.id);
    if (st && st.unread) app.colState.set(c.id, { ...st, unread: 0 });
  }
  scheduleBadges();
}

// One ticker for every column timer. Timestamps (not tick counts) drive the
// countdowns, so they stay correct when Chrome throttles a background tab.
function tickRefresh() {
  const now = Date.now();
  const dt = Math.max(0, now - (app.lastTick || now));
  app.lastTick = now;
  if (app.superseded) return;
  for (const v of app.views.values()) v.tick(now, dt);
}

function toggleRefreshPause() {
  app.refreshPaused = !app.refreshPaused;
  renderTopbar();
  tickRefresh();
  toast(chrome.i18n.getMessage(app.refreshPaused ? 'refresh_paused_toast' : 'refresh_resumed_toast'));
}

function refreshDialog(wsId) {
  const ws = app.workspaces.find((w) => w.id === wsId);
  if (!ws) return;
  openRefreshDialog({
    workspace: ws,
    titleOf: (c) => describe(c).title,
    onApply: (list) => {
      const byId = new Map(list.map((x) => [x.id, x]));
      ws.columns = ws.columns.map((c) => (byId.has(c.id) ? normalizeColumn({ ...c, ...byId.get(c.id) }) : c));
      if (app.wsEls.has(ws.id)) renderWorkspace(ws); // also a kept-alive workspace that is not showing
      save();
      const active = ws.columns.filter((c) => c.refreshSec >= 15).length;
      toast(chrome.i18n.getMessage('refresh_set_toast', [String(active), String(ws.columns.length)]));
    },
  });
}

function refreshAll() {
  for (const v of app.views.values()) if (v.wsId === app.activeId && v.loaded) v.refresh();
  toast(chrome.i18n.getMessage('refreshing_columns'));
}

function toggleReadingPane() {
  app.settings.readingPane = !app.settings.readingPane;
  persistSettings();
  if (!app.settings.readingPane) reader.close();
  renderTopbar();
  toast(chrome.i18n.getMessage(app.settings.readingPane ? 'reader_on_toast' : 'reader_off_toast'));
}

function applySettings(next) {
  const prev = app.settings;
  app.settings = mergeSettings(next);
  persistSettings();
  applyTheme();
  if (prev.keepWorkspacesAlive && !app.settings.keepWorkspacesAlive) {
    for (const id of [...app.wsEls.keys()]) if (id !== app.activeId) destroyWorkspaceEl(id);
  }
  if (!app.settings.readingPane) reader.close();
  renderWorkspace(activeWs());
  for (const v of app.views.values()) v.setUnread(v.unread);
  renderTopbar();
}

function applyTheme() {
  const s = app.settings;
  const accent = /^#[0-9a-f]{6}$/i.test(s.accent) ? s.accent : DEFAULT_SETTINGS.accent;
  const theme = ['dark', 'dim', 'light'].includes(s.theme) ? s.theme : 'dark';
  document.documentElement.style.setProperty('--on-accent', onAccent(accent));
  document.documentElement.style.setProperty('--accent-text', readableOn(accent, THEME_BACKGROUNDS[theme]));
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty('--accent', accent);
}

function describeImport(plan, replacing) {
  const s = plan.summary;
  const replacingLabel = chrome.i18n.getMessage(replacing === 1 ? 'count_workspace_one' : 'count_workspace_many', [String(replacing)]);
  const columnsLabel = chrome.i18n.getMessage(s.columns === 1 ? 'count_column_one' : 'count_column_many', [String(s.columns)]);
  const parts = [
    chrome.i18n.getMessage('import_ws_confirm', [replacingLabel, String(s.workspaces), columnsLabel]),
  ];
  if (s.settingsChanged.length) parts.push(chrome.i18n.getMessage('import_ws_settings', [s.settingsChanged.join(', ')]));
  if (s.notify) parts.push(chrome.i18n.getMessage(s.notify === 1 ? 'import_ws_notify_one' : 'import_ws_notify_many', [String(s.notify)]));
  if (s.regexTerms) parts.push(chrome.i18n.getMessage(s.regexTerms === 1 ? 'import_ws_regex_one' : 'import_ws_regex_many', [String(s.regexTerms)]));
  const dropped = [];
  if (s.droppedWorkspaces) dropped.push(chrome.i18n.getMessage(s.droppedWorkspaces === 1 ? 'count_workspace_one' : 'count_workspace_many', [String(s.droppedWorkspaces)]));
  if (s.droppedColumns) dropped.push(chrome.i18n.getMessage(s.droppedColumns === 1 ? 'count_column_one' : 'count_column_many', [String(s.droppedColumns)]));
  if (s.droppedNotify) dropped.push(chrome.i18n.getMessage(s.droppedNotify === 1 ? 'import_ws_dropped_notify_one' : 'import_ws_dropped_notify_many', [String(s.droppedNotify)]));
  if (dropped.length) parts.push(chrome.i18n.getMessage('import_ws_dropped', [dropped.join(', ')]));
  parts.push(chrome.i18n.getMessage('import_ws_undo_hint'));
  return parts.join(' ');
}

// Returns true when the import was applied (the settings dialog then closes).
async function importWorkspaces(data) {
  const plan = planImport(data, app.settings); // throws with a message for the user
  if (!(await confirmDialog(describeImport(plan, app.workspaces.length), { okLabel: chrome.i18n.getMessage('replace') }))) return false;
  const before = { workspaces: app.workspaces, settings: app.settings, activeId: app.activeId };
  for (const id of [...app.wsEls.keys()]) destroyWorkspaceEl(id);
  app.workspaces = plan.workspaces;
  applySettings({ ...app.settings, ...plan.settings, clean: { ...app.settings.clean, ...(plan.settings.clean || {}) } });
  showWorkspace(app.workspaces[0].id);
  toast(chrome.i18n.getMessage(app.workspaces.length === 1 ? 'import_ws_done_one' : 'import_ws_done_many', [String(app.workspaces.length)]), 12000, {
    label: chrome.i18n.getMessage('undo'),
    onClick: () => {
      for (const id of [...app.wsEls.keys()]) destroyWorkspaceEl(id);
      app.workspaces = before.workspaces;
      applySettings(before.settings);
      showWorkspace(app.workspaces.some((w) => w.id === before.activeId) ? before.activeId : app.workspaces[0].id);
      toast(chrome.i18n.getMessage('import_undone'));
    },
  });
  return true;
}

function settingsDialog() {
  openSettings({
    settings: app.settings,
    onChange: applySettings,
    onExport: () => {
      const data = { app: 'XDeck', version: 1, exportedAt: new Date().toISOString(), settings: app.settings, workspaces: app.workspaces };
      downloadText(`xdeck-workspaces-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), 'application/json');
    },
    onImport: importWorkspaces,
    onReset: async () => {
      if (!(await confirmDialog(chrome.i18n.getMessage('reset_confirm'), { okLabel: chrome.i18n.getMessage('reset'), danger: true }))) return false;
      await flushWorkspaces();
      await chrome.storage.local.remove(['settings', 'workspaces', 'activeWorkspaceId', BOOT_KEY]);
      location.reload();
      return true;
    },
  });
}

// ---------- chrome: rail & top bar ----------

function logo() {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('width', '30');
  svg.setAttribute('height', '30');
  svg.setAttribute('aria-hidden', 'true');
  const bg = document.createElementNS(svgNs, 'rect');
  bg.setAttribute('width', '32');
  bg.setAttribute('height', '32');
  bg.setAttribute('rx', '8');
  bg.setAttribute('fill', 'var(--accent)');
  svg.appendChild(bg);
  [[7, 8, 18], [14, 8, 13], [21, 8, 16]].forEach(([x, y, hgt]) => {
    const r = document.createElementNS(svgNs, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', '4.5');
    r.setAttribute('height', String(hgt));
    r.setAttribute('rx', '1.5');
    r.setAttribute('fill', '#fff');
    svg.appendChild(r);
  });
  return svg;
}

function railBtn(name, title, onClick, cls = '') {
  return h('button', { type: 'button', class: `rail-btn ${cls}`.trim(), title, 'aria-label': title, onclick: onClick }, icon(name, 22));
}

function renderRail() {
  clear($rail);
  append($rail, [
    h('div', { class: 'logo', title: 'XDeck' }, logo()),
    railBtn('pen', chrome.i18n.getMessage('rail_new_post'), () => composer.open(), 'compose'),
    railBtn('plus', chrome.i18n.getMessage('rail_add_column'), () => addColumnDialog()),
    railBtn('search', chrome.i18n.getMessage('rail_search'), () => { if (app.qsearch) app.qsearch.focus(); }),
    railBtn('bookmark', chrome.i18n.getMessage('rail_collections'), () => app.collections.toggle()),
    h('div', { class: 'rail-spacer' }),
    railBtn('sliders', chrome.i18n.getMessage('settings'), settingsDialog),
    railBtn('help', chrome.i18n.getMessage('shortcuts_help'), () => openHelp()),
  ]);
}

function renderTopbar() {
  // The bar is rebuilt on every change; remember what had focus (and what was typed) and restore it.
  const ae = document.activeElement;
  const fid = ae && $topbar.contains(ae) && ae.dataset ? ae.dataset.fid || '' : '';
  const typed = app.qsearch ? { value: app.qsearch.value, focused: ae === app.qsearch } : null;
  clear($topbar);
  const ws = activeWs();
  const tabs = h('div', { class: 'ws-switch', role: 'tablist', 'aria-label': chrome.i18n.getMessage('workspaces') },
    app.workspaces.map((w) => h('button', {
      type: 'button',
      role: 'tab',
      class: `ws-tab${w.id === app.activeId ? ' active' : ''}`,
      'aria-selected': String(w.id === app.activeId),
      title: chrome.i18n.getMessage('workspace_tab_hint'),
      dataset: { fid: `ws-${w.id}` },
      onclick: () => { if (w.id !== app.activeId) showWorkspace(w.id); },
      ondblclick: () => renameWorkspace(w.id),
      oncontextmenu: (e) => { e.preventDefault(); workspaceMenu(w, e.currentTarget); },
    }, h('span', null, w.name), h('span', { class: 'badge ws-badge', hidden: true, dataset: { ws: w.id } }))),
    iconButton('plus', chrome.i18n.getMessage('new_workspace'), addWorkspace, { size: 16, class: 'ws-add', attrs: { 'data-fid': 'ws-add' } }));

  const q = h('input', { class: 'qsearch-input', type: 'search', placeholder: chrome.i18n.getMessage('quick_search_placeholder'), 'aria-label': chrome.i18n.getMessage('quick_search_label') });
  q.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // Enter that confirms an IME candidate is not a submit
    if (e.key === 'Enter' && q.value.trim()) {
      const col = columnFromUrl(q.value.trim());
      if (col && /^https?:/i.test(q.value.trim())) addColumn(withDefaults(col));
      else addSearchColumn(q.value.trim());
      q.value = '';
      q.blur();
    } else if (e.key === 'Escape') {
      q.blur();
    }
  });
  app.qsearch = q;

  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': chrome.i18n.getMessage('layout') },
    [['columns', chrome.i18n.getMessage('layout_columns')], ['grid', chrome.i18n.getMessage('layout_grid')], ['tabs', chrome.i18n.getMessage('layout_tabs')]].map(([id, label]) => h('button', {
      type: 'button',
      class: ws.layout === id ? 'on' : '',
      title: chrome.i18n.getMessage('layout_hint', [label]),
      'aria-pressed': String(ws.layout === id),
      'data-fid': `layout-${id}`,
      onclick: () => setLayout(id),
    }, icon(id, 16), h('span', null, label))));

  const rows = ws.layout === 'grid'
    ? h('select', {
      id: 'grid-rows', class: 'select-sm', title: chrome.i18n.getMessage('grid_rows'), 'aria-label': chrome.i18n.getMessage('grid_rows'), 'data-fid': 'rows',
      onchange: (e) => { ws.gridRows = +e.target.value; renderWorkspace(ws); save(); },
    }, [[0, autoRowsLabel(ws)], ...[1, 2, 3, 4].map((n) => [n, chrome.i18n.getMessage(n === 1 ? 'row_one' : 'row_many', [String(n)])])]
      .map(([n, label]) => h('option', { value: String(n), selected: ws.gridRows === n }, label)))
    : null;

  append($topbar, [
    tabs,
    h('div', { class: 'spacer' }),
    h('label', { class: 'qsearch' }, icon('search', 16), q),
    seg,
    rows,
    iconButton('panel', chrome.i18n.getMessage(app.settings.readingPane ? 'reading_on' : 'reading_off'), toggleReadingPane, { class: app.settings.readingPane ? 'on' : '', attrs: { 'data-fid': 'panel' } }),
    iconButton('timer', chrome.i18n.getMessage('auto_refresh_settings'), () => refreshDialog(ws.id), { attrs: { 'data-fid': 'timer' } }),
    iconButton(app.refreshPaused ? 'play' : 'pause', app.refreshPaused ? chrome.i18n.getMessage('resume_refresh') : chrome.i18n.getMessage('pause_refresh'), toggleRefreshPause, { class: app.refreshPaused ? 'on' : '', attrs: { 'data-fid': 'pause' } }),
    iconButton('checkAll', chrome.i18n.getMessage('mark_all_read'), markAllRead, { attrs: { 'data-fid': 'readall' } }),
    iconButton('refresh', chrome.i18n.getMessage('refresh_all'), refreshAll, { attrs: { 'data-fid': 'refreshall' } }),
  ]);
  if (typed && typed.value) q.value = typed.value;
  if (typed && typed.focused) focusQuietly(q);
  else if (fid) { const again = $topbar.querySelector(`[data-fid="${fid}"]`); if (again) focusQuietly(again); }
  scheduleBadges();
}

// ---------- keyboard ----------

function handleKey(code) {
  if (app.superseded) return;
  if (/^Digit[1-9]$/.test(code)) { focusColumnIndex(Number(code.slice(5)) - 1); return; }
  switch (code) {
    case 'KeyN': composer.open(); break;
    case 'KeyA': addColumnDialog(); break;
    case 'KeyS': if (app.qsearch) app.qsearch.focus(); break;
    case 'KeyR': refreshAll(); break;
    case 'KeyM': markAllRead(); break;
    case 'KeyC': app.collections.toggle(); break;
    case 'KeyL': cycleLayout(); break;
    case 'KeyP': toggleReadingPane(); break;
    case 'BracketLeft': switchWorkspace(-1); break;
    case 'BracketRight': switchWorkspace(1); break;
    default: break;
  }
}

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  if (e.altKey && !e.ctrlKey && !e.metaKey && FORWARD.test(e.code) && !isTyping(e)) {
    e.preventDefault();
    handleKey(e.code);
    return;
  }
  if (e.key === 'Escape') {
    if (closeMenu()) return;
    if (!$drawer.hidden) { app.collections.close(); return; }
    if (!$composer.hidden) { composer.close(); return; }
    if (!$reader.hidden) { reader.close(); return; }
    return;
  }
  if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '?') { e.preventDefault(); openHelp(); }
  else if (e.key === '/') { e.preventDefault(); if (app.qsearch) app.qsearch.focus(); }
});

// ---------- inbox (context menus, notification clicks) ----------

const handledInbox = new Set();

async function handleInboxItem(key, it) {
  if (!app.booted || app.superseded || handledInbox.has(key) || !it) return;
  handledInbox.add(key);
  await chrome.storage.local.remove(key);
  if (it.action === 'addColumn') {
    const col = columnFromUrl(it.url);
    if (col) addColumn(withDefaults(col));
    else toast(chrome.i18n.getMessage('inbox_invalid_url'));
  } else if (it.action === 'addSearch' && it.query) {
    addSearchColumn(String(it.query));
  } else if (it.action === 'openDetail' && it.url) {
    reader.open(it.url);
  }
}

async function drainInbox() {
  for (const it of await readInbox()) await handleInboxItem(it.key, it);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    if (key.startsWith(INBOX_PREFIX) && change.newValue) handleInboxItem(key, change.newValue);
  }
});

// ---------- single active deck, extension updates ----------

function showBanner(text, action) {
  clear($banner);
  append($banner, [
    h('span', null, text),
    action ? h('button', { type: 'button', class: 'btn btn-sm', onclick: action.onClick }, action.label) : null,
  ]);
  $banner.hidden = false;
}

function supersede() {
  if (app.superseded) return;
  app.superseded = true;
  cancelPendingSave();
  for (const id of [...app.wsEls.keys()]) destroyWorkspaceEl(id);
  clear($reader);
  $reader.hidden = true;
  clear($composer);
  $composer.hidden = true;
  app.collections.close();
  document.body.classList.add('superseded'); // the rail, top bar and stage go inert (see deck.css)
  showBanner(chrome.i18n.getMessage('banner_superseded'), {
    label: chrome.i18n.getMessage('use_this_tab'), onClick: () => location.reload(),
  });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.id !== chrome.runtime.id || sender.tab || !msg) return;
  if (msg.type === 'deckSuperseded') supersede();
  // The live deck went away: take over again (a reload registers this tab and its header rule).
  else if (msg.type === 'deckResume' && app.superseded) location.reload();
});

function extensionAlive() {
  try { return !!chrome.runtime.id; } catch { return false; }
}

const aliveTimer = setInterval(() => {
  if (extensionAlive()) return;
  clearInterval(aliveTimer);
  markInvalidated();
}, 5000);

// ---------- boot ----------

async function boot() {
  // Chrome may prerender this page (a typed address it predicts). A prerendered
  // document cannot register its tab with the service worker, so wait until it
  // is actually shown before doing anything that loads columns.
  if (document.prerendering) await new Promise((resolve) => document.addEventListener('prerenderingchange', resolve, { once: true }));
  onSaveFailure(reportSaveFailure);
  const state = await loadState();
  app.settings = state.settings;
  const stored = await chrome.storage.local.get(BOOT_KEY);
  app.bootPaths = new Set(Array.isArray(stored[BOOT_KEY]) ? stored[BOOT_KEY] : []);
  app.workspaces = state.workspaces;
  app.activeId = state.activeWorkspaceId;
  applyTheme();
  renderRail();
  app.collections = new CollectionsDrawer({ el: $drawer, openReader: (url) => reader.open(url) });

  // The service worker must finish preparing this tab (framing rule) before
  // any column iframe starts loading.
  let ready = false;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'registerDeck' });
    ready = !!(res && res.ok);
  } catch (err) {
    console.error('XDeck: registerDeck failed', err);
  }
  if (!ready) {
    showBanner(chrome.i18n.getMessage('banner_register_failed'), {
      label: chrome.i18n.getMessage('reload'), onClick: () => location.reload(),
    });
  }

  renderTopbar();
  syncColumnConfigs();
  showWorkspace(app.activeId);
  app.booted = true;
  app.lastTick = Date.now();
  setInterval(tickRefresh, 1000);
  drainInbox();
  if (state.firstRun) {
    toast(chrome.i18n.getMessage('welcome_toast'), 9000);
  }
}

window.addEventListener('pagehide', () => { flushWorkspaces(); });

// Restored from the back/forward cache: the service worker dropped this tab's
// header rule when the tab left the deck, and nothing would register it again.
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

boot();
