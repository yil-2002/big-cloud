'use strict';
// Huge Cloud Mini App. It holds no secrets: every call goes to the Worker's /app/*
// endpoints, which verify Telegram's signed init data. Names come from users, so they are
// only ever set with textContent; innerHTML is used for the built-in icons alone.

const SDK = 'https://telegram.org/js/telegram-web-app.js';
const $ = (id) => document.getElementById(id);
const GROUPS = [
  ['all', 'Barchasi', 'clipboard'], ['video', 'Videolar', 'film'], ['photo', 'Rasmlar', 'image'],
  ['audio', 'Audiolar', 'music'], ['document', 'Hujjatlar', 'file'],
];
const TYPE_ICONS = { photo: 'image', video: 'film', video_note: 'film', animation: 'film', audio: 'music', voice: 'mic', document: 'file' };

const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key, value) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* private mode or a full quota: work without it */ }
};

let tg = null; // set once Telegram's script has loaded; the cached list shows before that
// `unlocked` lives in memory only, so every reopen asks for biometrics again.
const state = {
  folders: [], files: [], folderId: null, q: '', group: 'all', sort: 'new', cursor: null, isPro: false,
  layout: stored('hc:layout') === 'list' ? 'list' : 'grid', view: 'files', unlocked: false, request: 0, loaded: false,
};
const seen = new Map(); // pages already shown in this session, repainted at once

// ---------- stale-while-revalidate cache ----------

function launchUserId() {
  try {
    const data = new URLSearchParams(location.hash.slice(1)).get('tgWebAppData');
    return JSON.parse(new URLSearchParams(data).get('user')).id;
  } catch {
    return null;
  }
}

let userId = launchUserId();
const cacheKey = () => `hc:v2:${userId}`;

// Only the public first page is kept on the device: never anything seen while unlocked.
function persist() {
  if (!userId || state.unlocked || state.q || state.folderId !== null || state.group !== 'all' || state.sort !== 'new') return;
  store(cacheKey(), JSON.stringify({ folders: state.folders, files: state.files, isPro: state.isPro }));
}

// After a change that may hide or move files.
function forget() {
  seen.clear();
  if (userId) store(cacheKey(), null);
}

function restore() {
  try {
    const cached = JSON.parse(stored(cacheKey()));
    if (!userId || !Array.isArray(cached?.files)) return false;
    Object.assign(state, { folders: cached.folders, files: cached.files, isPro: cached.isPro, loaded: true });
    return true;
  } catch {
    return false;
  }
}

// ---------- helpers ----------

const supports = (version) => Boolean(tg?.isVersionAtLeast(version));
const status = (text) => { $('status').textContent = text || ''; };
const haptic = (kind) => tg?.HapticFeedback?.notificationOccurred(kind);

async function call(name, input = {}) {
  const response = await fetch(`/app/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': tg.initData },
    body: JSON.stringify(input),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error('request_failed'), { code: data.error });
  return data;
}

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function timeAgo(seconds) {
  const passed = Date.now() / 1000 - seconds;
  if (passed < 3600) return passed < 90 ? 'hozir' : `${Math.round(passed / 60)} daq oldin`;
  if (passed < 86400) return `${Math.round(passed / 3600)} soat oldin`;
  if (passed < 30 * 86400) return `${Math.round(passed / 86400)} kun oldin`;
  return new Date(seconds * 1000).toLocaleDateString('uz-UZ');
}

function el(tag, className = '', ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function icon(name, size) {
  const node = el('span', 'ic-wrap');
  node.innerHTML = svgIcon(name, size);
  return node;
}

function button(className, onClick, ...children) {
  const node = el('button', className, ...children);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function toast(message, kind = '') {
  const node = el('div', `toast ${kind}`, el('span', 'toast-text', message));
  node.setAttribute('role', 'status');
  $('toastStack').append(node);
  setTimeout(() => {
    node.classList.add('is-out');
    setTimeout(() => node.remove(), 260);
  }, 2600);
}

const MESSAGES = {
  folder_locked: 'Bu papka qulflangan.',
  folder_exists: 'Bunday papka bor.',
  bridge_unavailable: '20 MB dan katta fayl ilovada ochilmaydi. “Chatga yuborish” tugmasini bosing.',
  rate_limited: 'Juda ko‘p so‘rov. Bir daqiqadan keyin urinib ko‘ring.',
  init_data_expired: 'Sessiya eskirdi: ilovani yopib qayta oching.',
};

async function guard(action) {
  if (!tg) return;
  try {
    await action();
  } catch (error) {
    status('');
    toast(MESSAGES[error.code] || 'Xatolik yuz berdi. Qayta urinib ko‘ring.', 'error');
    haptic('error');
  }
}

// ---------- biometric lock ----------

function initBiometrics() {
  if (!supports('7.2') || !tg.BiometricManager) return Promise.resolve(null);
  const manager = tg.BiometricManager;
  return new Promise((resolve) => (manager.isInited ? resolve(manager) : manager.init(() => resolve(manager))));
}

// Fails closed: without biometrics, private folders stay locked.
// This is a lock on the screen, not encryption of the files.
async function unlock() {
  if (state.unlocked) return true;
  const manager = await initBiometrics();
  if (!manager?.isBiometricAvailable) {
    toast('Bu qurilmada Face ID / Touch ID yo‘q — maxfiy papka yopiq qoladi.', 'error');
    return false;
  }
  const granted = manager.isAccessGranted || await new Promise((resolve) =>
    manager.requestAccess({ reason: 'Maxfiy papkani ochish uchun' }, resolve));
  if (!granted) {
    $('btnBiometrics').classList.remove('hidden');
    toast('Biometriyaga ruxsat berilmagan (Hisob → Biometriya ruxsati).', 'error');
    return false;
  }
  state.unlocked = await new Promise((resolve) => manager.authenticate({ reason: 'Maxfiy papka' }, resolve));
  return state.unlocked;
}

function lock() {
  if (!state.unlocked) return;
  state.unlocked = false;
  closeOverlays();
  seen.clear();
  Object.assign(state, { folderId: null, files: [], cursor: null, loaded: false });
  restore();
  render();
  guard(load);
}

// ---------- data ----------

const viewKey = () => `${state.folderId}|${state.group}|${state.sort}|${state.unlocked}`;

// Shows what is already known (this session's page, else skeletons) while loading.
function repaint() {
  const known = state.q ? null : seen.get(viewKey());
  Object.assign(state, { files: known?.files || [], cursor: known?.cursor || null, loaded: Boolean(known) });
  render();
}

async function load({ append = false } = {}) {
  const request = ++state.request;
  // Profile and folders come with the first page in one request; searches skip them.
  const full = !append && !state.q;
  const key = viewKey();
  status('');
  const data = await call(full ? 'library' : 'files', {
    folder_id: state.folderId, q: state.q, group: state.group, sort: state.sort,
    unlocked: state.unlocked, cursor: append ? state.cursor : null,
  });
  if (request !== state.request) return;
  if (full) {
    state.folders = data.folders;
    state.isPro = data.is_pro;
  }
  state.files = append ? state.files.concat(data.files) : data.files;
  state.cursor = data.next_cursor;
  state.loaded = true;
  if (!state.q) seen.set(key, { files: state.files, cursor: state.cursor });
  if (!append) persist();
  render();
}

const reload = () => {
  repaint();
  return load();
};

// ---------- rendering ----------

const currentFolder = () => state.folders.find((f) => f.id === state.folderId);

function renderTabs() {
  $('groupTabs').replaceChildren(...GROUPS.map(([key, label, name]) => {
    const tab = button(`chip${state.group === key ? ' is-active' : ''}`, () => guard(async () => {
      state.group = key;
      await reload();
    }), icon(name, 15), el('span', '', label));
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(state.group === key));
    return tab;
  }));
}

function renderFolderBar() {
  const nodes = [];
  const folder = currentFolder();
  if (folder) {
    nodes.push(button('folder-crumb', () => openFolder(null), icon('house', 14), el('span', '', 'Bulut')));
    nodes.push(el('span', 'folder-crumb-sep', '›'));
    nodes.push(button('folder-crumb is-current', () => {}, icon(folder.is_private ? 'lock' : 'folder', 14), el('span', '', folder.name)));
    nodes.push(button('folder-chip', togglePrivate, icon('shield', 14), el('span', '', folder.is_private ? 'Ochiq qilish' : 'Maxfiy qilish')));
  }
  if (!state.q) {
    for (const child of state.folders.filter((f) => (f.parent_id ?? null) === state.folderId)) {
      nodes.push(button('folder-chip', () => openFolder(child),
        icon(child.is_private ? 'lock' : 'folder', 14), el('span', 'truncate', child.name), el('span', 'count', String(child.file_count))));
    }
  }
  $('folderBar').replaceChildren(...nodes);
}

const isImage = (file) => file.media_type === 'photo' || /^image\/(jpeg|png|gif|webp)/.test(file.mime_type || '');
const isPlayable = (file) => /^(video|audio)\//.test(file.mime_type || '') || ['video', 'audio', 'voice', 'video_note', 'animation'].includes(file.media_type);

function fileCard(file) {
  const list = state.layout === 'list';
  const fallback = el('span', 'thumb-ico', icon(TYPE_ICONS[file.media_type] || 'box', list ? 20 : 30));
  const thumb = el('div', 'card-thumb', fallback);
  if (file.thumb_url) {
    const image = el('img', 'thumb-img');
    Object.assign(image, { loading: 'lazy', decoding: 'async', alt: '' });
    image.addEventListener('load', () => { image.classList.add('is-loaded'); fallback.classList.add('hidden'); });
    image.addEventListener('error', () => image.remove());
    image.src = file.thumb_url;
    thumb.append(image);
  }
  const meta = el('div', 'card-meta', el('span', '', formatSize(file.size_bytes)), el('span', 'dot'), el('span', '', timeAgo(file.created_at)));
  const mini = (name, label, action) => {
    const node = button('mini-btn', (event) => { event.stopPropagation(); action(); }, icon(name, 17));
    node.setAttribute('aria-label', label);
    return node;
  };
  const actions = el('div', 'card-actions',
    isImage(file) ? mini('image', 'Rasmni ko‘rish', () => openViewer(file)) : null,
    isPlayable(file) ? mini('play', 'Ijro etish', () => openMenu(file, true)) : null,
    mini('send', 'Chatga yuborish', () => send(file)),
    mini('dots', 'Boshqa amallar', () => openMenu(file)));
  const name = el('div', 'card-name truncate', file.name);
  name.title = file.name;
  const card = el('div', 'card', thumb, el('div', 'card-body', name, meta), actions);
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  const open = () => (isImage(file) ? openViewer(file) : openMenu(file, isPlayable(file)));
  card.addEventListener('click', open);
  card.addEventListener('keydown', (event) => { if (event.key === 'Enter') open(); });
  return card;
}

function renderFiles() {
  const host = $('filesContainer');
  host.className = state.layout === 'list' ? 'file-list' : 'file-grid';
  const pager = [];
  if (!state.loaded) {
    host.replaceChildren(...Array.from({ length: 6 }, () => el('div', 'skeleton-card',
      state.layout === 'list' ? null : el('div', 'skeleton-thumb'), el('div', 'skeleton-line'), el('div', 'skeleton-line'))));
  } else if (!state.files.length) {
    host.className = 'file-list';
    host.replaceChildren(el('div', 'empty',
      el('div', 'empty-art', icon(state.q ? 'search' : 'upload', 34)),
      el('h3', '', state.q ? 'Hech narsa topilmadi' : 'Bu yer hozircha bo‘sh'),
      el('p', '', state.q ? 'Boshqa nom bilan qidirib ko‘ring.' : 'Faylni bot chatiga yuboring — u shu yerda paydo bo‘ladi.')));
  } else {
    host.replaceChildren(...state.files.map(fileCard));
    if (state.cursor) {
      const more = button('btn btn-sm', () => guard(() => load({ append: true })), 'Yana');
      more.id = 'btnMore';
      pager.push(more);
    }
  }
  $('pager').replaceChildren(...pager);
}

function renderStats() {
  const total = state.folders.reduce((sum, f) => sum + f.file_count, 0);
  const value = (number, label) => el('div', 'stat', el('div', 'stat-value', String(number)), el('div', 'stat-label', label));
  const rows = [...state.folders].sort((a, b) => b.file_count - a.file_count).map((f) => el('div', 'cat-row',
    el('div', 'cat-ico', icon(f.is_private ? 'lock' : 'folder', 17)), el('div', 'grow truncate', f.name), el('b', '', String(f.file_count))));
  $('viewStats').replaceChildren(
    el('div', 'panel', el('div', 'panel-title', 'Xotira'),
      el('div', 'stat-grid', value(total, 'fayl'), value(state.folders.length, 'papka'), value(state.folders.filter((f) => f.is_private).length, 'maxfiy'))),
    el('div', 'panel', el('div', 'panel-title', 'Papkalar bo‘yicha'), ...(rows.length ? rows : [el('p', 'hint', 'Hali papka yo‘q.')])));
}

function renderChrome() {
  $('proBadge').classList.toggle('hidden', !state.isPro);
  $('btnBuy').classList.toggle('hidden', state.isPro);
  $('accountPlan').textContent = state.isPro ? 'Pro tarif' : 'Bepul tarif';
  $('viewGrid').classList.toggle('is-active', state.layout === 'grid');
  $('viewList').classList.toggle('is-active', state.layout === 'list');
}

function render() {
  renderChrome();
  renderTabs();
  renderFolderBar();
  renderFiles();
  if (state.view === 'stats') renderStats();
  updateBackButton();
}

// ---------- navigation and overlays ----------

function positionCapsule() {
  const active = $('bottomNav').querySelector('button.is-active');
  $('navCapsule').style.width = `${active.offsetWidth}px`;
  $('navCapsule').style.transform = `translateX(${active.offsetLeft}px)`;
}

function showView(name) {
  state.view = name;
  for (const [id, view] of [['viewFiles', 'files'], ['viewStats', 'stats'], ['viewAccount', 'account']]) {
    $(id).classList.toggle('hidden', view !== name);
  }
  $('bottomNav').querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.view === name));
  $('fabDock').classList.toggle('hidden', name !== 'files');
  toggleFab(false);
  positionCapsule();
  render();
}

function toggleFab(open = !$('fabDock').classList.contains('is-open')) {
  $('fabDock').classList.toggle('is-open', open);
  $('fabBackdrop').classList.toggle('is-open', open);
  $('fabMain').setAttribute('aria-expanded', String(open));
}

const overlayOpen = () => $('sheetBackdrop').classList.contains('is-open') || $('viewerBackdrop').classList.contains('is-open');

function updateBackButton() {
  if (supports('6.1')) tg.BackButton[overlayOpen() || state.folderId !== null ? 'show' : 'hide']();
}

function closeOverlays() {
  $('sheetBackdrop').classList.remove('is-open');
  $('viewerBackdrop').classList.remove('is-open');
  $('sheetBody').replaceChildren(); // stops any playing media
  $('viewerImage').removeAttribute('src');
  toggleFab(false);
  updateBackButton();
}

function openSheet(title, subtitle, ...nodes) {
  $('sheetTitle').textContent = title;
  $('sheetSub').textContent = subtitle;
  $('sheetBody').replaceChildren(...nodes.filter(Boolean));
  $('sheetBackdrop').classList.add('is-open');
  updateBackButton();
}

function openFolder(folder) {
  guard(async () => {
    if (folder?.is_private && !(await unlock())) return;
    state.folderId = folder ? folder.id : null;
    state.q = '';
    $('searchInput').value = '';
    $('btnClearSearch').classList.add('hidden');
    await reload();
  });
}

// ---------- file actions ----------

const target = (file) => ({ file_id: file.id, unlocked: state.unlocked });
const link = async (file) => (await call('openLink', target(file))).url;

const send = (file) => guard(async () => {
  if (supports('6.9')) await new Promise((resolve) => tg.requestWriteAccess(resolve));
  await call('resend', target(file));
  closeOverlays();
  toast('Fayl chatga yuborildi.', 'success');
  haptic('success');
});

let viewing = null;
function openViewer(file) {
  guard(async () => {
    viewing = file;
    const viewer = $('viewer');
    $('viewerTitle').textContent = file.name;
    $('viewerImage').classList.remove('is-ready');
    $('viewerImage').removeAttribute('src');
    viewer.classList.remove('has-error');
    viewer.classList.add('is-loading');
    $('viewerBackdrop').classList.add('is-open');
    updateBackButton();
    try {
      const url = await link(file);
      if (viewing === file) $('viewerImage').src = url;
    } catch (error) {
      closeOverlays();
      throw error;
    }
  });
}

// Media plays inside the app; everything else opens in the browser.
async function play(file, host) {
  const url = await link(file);
  const mime = file.mime_type || '';
  const audio = mime.startsWith('audio/') || ['audio', 'voice'].includes(file.media_type);
  const node = el(audio ? 'audio' : 'video');
  Object.assign(node, { controls: true, playsInline: true, preload: 'metadata', autoplay: true });
  node.addEventListener('error', () => tg.openLink(url), { once: true });
  node.src = url;
  host.replaceChildren(node);
}

function openMenu(file, autoplay = false) {
  const media = el('div', 'sheet-media');
  const move = el('select', 'select', new Option('Papkaga ko‘chirish…', ''), ...state.folders
    .filter((f) => f.id !== file.folder_id)
    .map((f) => new Option(`${f.is_private ? '🔒 ' : ''}${f.name}`, f.id)));
  move.setAttribute('aria-label', 'Papkaga ko‘chirish');
  move.addEventListener('change', () => guard(async () => {
    const folder = state.folders.find((f) => f.id === Number(move.value));
    if (!folder || (folder.is_private && !(await unlock()))) return;
    await call('moveFile', { ...target(file), folder_id: folder.id });
    forget();
    closeOverlays();
    toast('Fayl ko‘chirildi.', 'success');
    await load();
  }));
  const open = () => guard(async () => {
    if (isPlayable(file)) return play(file, media);
    if (isImage(file)) {
      closeOverlays();
      return openViewer(file);
    }
    return tg.openLink(await link(file));
  });
  openSheet(file.name, `${formatSize(file.size_bytes)} · ${timeAgo(file.created_at)}`, media,
    button('btn btn-primary', open, isPlayable(file) ? 'Ijro etish' : 'Ochish'),
    button('btn', () => send(file), 'Chatga yuborish'),
    move);
  if (autoplay) guard(() => play(file, media));
}

function togglePrivate() {
  guard(async () => {
    const folder = currentFolder();
    // Locking also needs biometrics, so nobody locks a folder they cannot reopen.
    if (!(await unlock())) return;
    await call('setPrivate', { folder_id: folder.id, is_private: !folder.is_private, unlocked: true });
    forget();
    await load();
  });
}

function newFolder() {
  toggleFab(false);
  const name = el('input', 'input');
  Object.assign(name, { maxLength: 128, placeholder: 'Papka nomi', required: true });
  const secret = el('input');
  secret.type = 'checkbox';
  const submit = el('button', 'btn btn-primary', 'Yaratish');
  const form = el('form', 'sheet-list', name, el('label', 'row', secret, 'Maxfiy (Face ID / Touch ID)'), submit);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    guard(async () => {
      if (secret.checked && !(await unlock())) return;
      await call('createFolder', { name: name.value, parent_id: state.folderId, is_private: secret.checked });
      forget();
      closeOverlays();
      await load();
    });
  });
  openSheet('Yangi papka', '', form);
  name.focus();
}

// ---------- theme ----------

function applyTheme(mode) {
  const dark = mode !== 'light';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('themeSwitch').classList.toggle('is-on', dark);
  $('themeSwitch').setAttribute('aria-checked', String(dark));
  $('btnTheme').innerHTML = svgIcon(dark ? 'moon' : 'sun', 18);
  const color = dark ? '#000000' : '#ffffff';
  document.querySelector('meta[name="theme-color"]').content = color;
  if (supports('6.9')) {
    tg.setHeaderColor(color);
    tg.setBackgroundColor(color);
  }
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  store('hc:theme', next);
  applyTheme(next);
}

// ---------- events ----------

$('btnTheme').addEventListener('click', toggleTheme);
$('themeSwitch').addEventListener('click', toggleTheme);
$('btnRefresh').addEventListener('click', () => guard(() => { seen.clear(); return load(); }));
$('bottomNav').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
for (const [id, layout] of [['viewGrid', 'grid'], ['viewList', 'list']]) {
  $(id).addEventListener('click', () => {
    state.layout = layout;
    store('hc:layout', layout);
    render();
  });
}
$('sortSelect').addEventListener('change', (event) => guard(async () => {
  state.sort = event.target.value;
  await reload();
}));

let searchTimer;
function search(value) {
  clearTimeout(searchTimer);
  $('btnClearSearch').classList.toggle('hidden', !value);
  searchTimer = setTimeout(() => {
    state.q = value.trim();
    state.folderId = null;
    guard(reload);
  }, value ? 400 : 0);
}
$('searchInput').addEventListener('input', (event) => search(event.target.value));
$('btnClearSearch').addEventListener('click', () => { $('searchInput').value = ''; search(''); });

$('fabMain').addEventListener('click', () => toggleFab());
$('fabBackdrop').addEventListener('click', () => toggleFab(false));
$('fabFolder').addEventListener('click', newFolder);
$('fabUpload').addEventListener('click', () => {
  toggleFab(false);
  openSheet('Fayl yuklash', 'Faylni bot chatiga yuboring — u avtomatik saralanib, shu yerda paydo bo‘ladi.',
    button('btn btn-primary', () => tg?.close(), 'Chatga o‘tish'));
});

$('sheetClose').addEventListener('click', closeOverlays);
$('sheetBackdrop').addEventListener('click', (event) => { if (event.target === $('sheetBackdrop')) closeOverlays(); });
$('viewerClose').addEventListener('click', closeOverlays);
$('viewerSend').addEventListener('click', () => send(viewing));
$('viewerImage').addEventListener('load', () => {
  $('viewer').classList.remove('is-loading');
  $('viewerImage').classList.add('is-ready');
});
$('viewerImage').addEventListener('error', () => {
  if (!$('viewerImage').getAttribute('src')) return;
  $('viewer').classList.remove('is-loading');
  $('viewer').classList.add('has-error');
});

$('btnExport').addEventListener('click', () => guard(async () => {
  // The export lists private files too, so it is locked when private folders exist.
  if (state.folders.some((f) => f.is_private) && !(await unlock())) return;
  if (supports('6.9')) await new Promise((resolve) => tg.requestWriteAccess(resolve));
  const { count } = await call('exportData');
  toast(`Zaxira chatga yuborildi (${count} ta fayl).`, 'success');
}));
$('btnBuy').addEventListener('click', () => guard(async () => {
  const { link: invoice } = await call('invoice');
  tg.openInvoice(invoice, (result) => {
    // The bot records the payment from its own update; refresh a moment later.
    if (result === 'paid') setTimeout(() => guard(load), 2000);
  });
}));
$('btnHomeScreen').addEventListener('click', () => tg?.addToHomeScreen());
$('btnBiometrics').addEventListener('click', () => tg?.BiometricManager.openSettings());
window.addEventListener('resize', positionCapsule);
document.addEventListener('visibilitychange', () => { if (document.hidden) lock(); });

// ---------- start ----------

function start() {
  tg = window.Telegram.WebApp;
  tg.ready();
  tg.expand();
  const id = tg.initDataUnsafe?.user?.id ?? null;
  if (id !== userId) {
    userId = id;
    Object.assign(state, { folders: [], files: [], isPro: false, loaded: false });
    restore();
  }
  $('accountName').textContent = tg.initDataUnsafe?.user?.first_name || 'Telegram foydalanuvchisi';
  applyTheme(stored('hc:theme') || tg.colorScheme);
  tg.onEvent('themeChanged', () => { if (!stored('hc:theme')) applyTheme(tg.colorScheme); });
  if (supports('8.0')) {
    if (['ios', 'android', 'android_x'].includes(tg.platform)) tg.requestFullscreen();
    tg.checkHomeScreenStatus((result) => { $('btnHomeScreen').classList.toggle('hidden', result === 'added' || result === 'unsupported'); });
    tg.onEvent('homeScreenAdded', () => { $('btnHomeScreen').classList.add('hidden'); });
    tg.onEvent('deactivated', lock);
  }
  if (supports('6.1')) tg.BackButton.onClick(() => (overlayOpen() ? closeOverlays() : openFolder(null)));
  render();
  if (!tg.initData) {
    state.loaded = true;
    renderFiles();
    status('Ilovani Telegram ichidan oching.');
  } else guard(load);
}

// Paint the cached list (or skeletons) first, then load Telegram's script without blocking.
document.querySelectorAll('[data-icon]').forEach((node) => { node.innerHTML = svgIcon(node.dataset.icon, Number(node.dataset.iconSize) || 16); });
applyTheme(stored('hc:theme') || 'dark');
restore();
render();
positionCapsule();

const sdk = document.createElement('script');
sdk.src = SDK;
sdk.addEventListener('load', start);
sdk.addEventListener('error', () => status('Telegram bilan bog‘lanib bo‘lmadi. Ilovani qayta oching.'));
document.head.append(sdk);
