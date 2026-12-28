import * as D from './drive.js';
import * as C from './crypto.js';
import * as S from './store.js';
import { SYNC_MODES, normalizeMode, buildPairing, MAX_DEVICE_NAME } from './logic.js';
import qrcode from './qr.js';

const $ = (id) => document.getElementById(id);
const bg = (msg) => chrome.runtime.sendMessage({ target: 'bg', ...msg });
const VIEWS = ['viewSignIn', 'viewPass', 'viewDone', 'viewMain', 'viewSettings', 'viewSync', 'viewQr', 'viewQrCheck', 'viewName'];
let status = {};
let pendingKey = null;
let passFromSettings = false;
let loadSeq = 0;
let searchQuery = '';

/** Exactly one screen is visible at any time. */
function show(view) {
  for (const v of VIEWS) $(v).hidden = v !== view;
}

let toastTimer;
function toast(text, { kind = '', ms = 2200 } = {}) {
  const t = $('toast');
  t.textContent = text;
  t.className = `show ${kind}`;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.className = ''; }, ms);
}

async function refreshStatus() {
  status = (await bg({ type: 'status' })) || {};
  const on = !!status.autoSend;
  $('autoSend').setAttribute('aria-checked', String(on));
  $('dot').className = on ? 'dot' : 'dot off';
  $('dot').title = on ? `Syncing as ${status.email || ''}` : 'Auto-send is paused';
  const receive = status.receive !== false;
  $('receive').setAttribute('aria-checked', String(receive));
  $('paused').hidden = receive;
}

async function route() {
  await refreshStatus();
  if (!status.authOk) return show('viewSignIn');
  if (!status.hasKey) return openPass(false);
  show('viewMain');
  showCached().finally(loadHistory); // last known list at once, then the live one
  restoreTransfers();
  renderWaiting();
}

// ================================================================ sign in

$('signIn').addEventListener('click', async () => {
  $('authError').textContent = '';
  $('signIn').disabled = true;
  $('signIn').textContent = 'Opening Google…';
  const r = await bg({ type: 'sign-in' });
  $('signIn').disabled = false;
  $('signIn').textContent = 'Continue with Google';
  if (r?.ok) return route();
  const e = r?.error || 'unknown error';
  $('authError').textContent = /not signed in/i.test(e)
    ? 'Sign Chrome itself in to your Google account first (profile icon, top right), then try again.'
    : `Sign-in failed: ${e}`;
});

// ================================================================ passphrase

function openPass(fromSettings) {
  passFromSettings = fromSettings;
  pendingKey = null;
  $('passBack').hidden = !fromSettings;
  $('warn').hidden = true;
  $('passStatus').textContent = '';
  $('passHint').className = 'hint';
  $('pass1').value = '';
  $('pass2').value = '';
  show('viewPass');
  $('pass1').focus();
}

async function commitKey(raw, note = '') {
  const code = await C.keyCheck(raw);
  await bg({ type: 'save-key', keyB64: C.b64(raw), keyCheck: code });
  $('pass1').value = '';
  $('pass2').value = '';
  pendingKey = null;
  $('doneCode').textContent = code;
  $('doneNote').textContent = note || 'Your phone should show this same key check code. If it differs, the passphrases don\'t match.';
  show('viewDone');
}

/** Does [raw] open what is already in Drive? 'match', 'different', 'none' (empty) or 'unknown' (offline). */
async function compareWithDrive(raw) {
  try {
    const clips = (await D.listClips()).filter((c) => c.description).slice(0, 3);
    if (!clips.length) return 'none';
    const key = await C.importKey(raw);
    const opens = await Promise.all(clips.map((c) => C.openHeader(key, c.description).then(() => true, () => false)));
    return opens.some(Boolean) ? 'match' : 'different';
  } catch { return 'unknown'; }
}

async function savePass() {
  const a = $('pass1').value;
  const b = $('pass2').value;
  $('warn').hidden = true;
  if (a.length < 10) { $('passHint').className = 'hint error'; $('pass1').focus(); return; }
  $('passHint').className = 'hint';
  if (a !== b) { $('passStatus').textContent = "The two passphrases don't match."; return; }
  $('savePass').disabled = true;
  $('passStatus').textContent = 'Checking…';
  try {
    const email = status.email || '';
    const raw = await C.deriveKey(a, email);
    // Changing it is meant to differ from what's in Drive, so there is nothing to warn about.
    if (passFromSettings) {
      await commitKey(raw, 'Set the same passphrase on your phone. It should then show this same code.');
      return;
    }
    let verdict = await compareWithDrive(raw);
    if (verdict === 'different') {
      // The other device may have set it up with version 2.2.0 or earlier.
      const legacy = await C.deriveKey(a, email, C.LEGACY_ITERATIONS);
      if ((await compareWithDrive(legacy)) === 'match') {
        await commitKey(legacy);
        return;
      }
      pendingKey = raw;
      $('warn').hidden = false;
      $('passStatus').textContent = '';
    } else {
      await commitKey(raw);
    }
  } catch (e) {
    $('passStatus').textContent = `Couldn't save: ${e.message}`;
  } finally {
    $('savePass').disabled = false;
  }
}
$('savePass').addEventListener('click', savePass);
for (const id of ['pass1', 'pass2']) $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') savePass(); });
$('useAnyway').addEventListener('click', () => { if (pendingKey) commitKey(pendingKey); });
$('passBack').addEventListener('click', () => openSettings());
$('doneBtn').addEventListener('click', () => route());

// ================================================================ header + settings

$('autoSend').addEventListener('click', async () => {
  const on = $('autoSend').getAttribute('aria-checked') !== 'true';
  await bg({ type: 'set-auto-send', on });
  await refreshStatus();
  toast(on ? 'Auto-send on' : 'Auto-send paused. Copies stay on this PC.');
});

async function openSettings() {
  await refreshStatus();
  const keys = Object.fromEntries((status.shortcuts || []).map((c) => [c.name, c.shortcut]));
  $('keySend').textContent = keys['send-clipboard'] || 'Not set';
  $('keyPause').textContent = keys['toggle-auto-send'] || 'Not set';
  $('setEmail').textContent = status.email || '';
  $('setCode').textContent = status.keyCheck || '';
  $('setSyncMode').textContent = SYNC_MODES[normalizeMode(status.syncMode)].label;
  $('setName').textContent = status.deviceName || status.defaultDeviceName || '';
  $('setVersion').textContent = status.version ? `ClipBridge ${status.version}` : '';
  show('viewSettings');
}

// ================================================================ device name

function openName() {
  $('nameInput').maxLength = MAX_DEVICE_NAME;
  $('nameInput').placeholder = status.defaultDeviceName || 'Chrome';
  $('nameInput').value = status.deviceName || '';
  show('viewName');
  $('nameInput').focus();
}
async function saveName() {
  $('saveName').disabled = true;
  const r = await bg({ type: 'set-device-name', name: $('nameInput').value });
  $('saveName').disabled = false;
  if (!r?.ok) { toast(`Couldn't save: ${r?.error}`, { kind: 'err', ms: 4000 }); return; }
  toast(r.name ? `Now called "${r.name}"` : 'Using the default name');
  openSettings();
}
$('openName').addEventListener('click', openName);
$('nameBack').addEventListener('click', openSettings);
$('saveName').addEventListener('click', saveName);
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveName(); });
$('openSettings').addEventListener('click', openSettings);
$('settingsBack').addEventListener('click', () => route());
$('changePass').addEventListener('click', () => openPass(true));
$('openSync').addEventListener('click', openSync);
$('syncBack').addEventListener('click', openSettings);
$('openQr').addEventListener('click', askForQr);
$('qrCheckBack').addEventListener('click', openSettings);
$('qrUnlock').addEventListener('click', unlockQr);
$('qrPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlockQr(); });
$('receive').addEventListener('click', async () => {
  const on = $('receive').getAttribute('aria-checked') !== 'true';
  await bg({ type: 'set-receive', on });
  await refreshStatus();
  toast(on ? 'Receiving on' : 'Receiving paused. New clips stay in the list.');
});
$('editKeys').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
$('qrBack').addEventListener('click', closeQr);
$('qrHide').addEventListener('click', closeQr);
$('copyDebug').addEventListener('click', async () => {
  const r = await bg({ type: 'get-debug-log' });
  if (!r?.ok) { toast(`Couldn't get the log: ${r?.error}`, { kind: 'err', ms: 4000 }); return; }
  await navigator.clipboard.writeText(r.text);
  toast('Debug info copied');
});

// ================================================================ sync speed

function openSync() {
  const box = $('syncOptions');
  box.replaceChildren();
  const current = normalizeMode(status.syncMode);
  for (const [id, mode] of Object.entries(SYNC_MODES)) {
    const btn = el('button', 'item sync-option' + (id === current ? ' selected' : ''));
    const label = el('div', 'sync-label');
    label.append(el('div', null, mode.label), el('div', 'hint', mode.hint));
    btn.append(label);
    if (id === current) btn.append(icon('check', 18));
    btn.addEventListener('click', async () => {
      await bg({ type: 'set-sync-mode', mode: id });
      status.syncMode = id;
      openSettings();
    });
    box.append(btn);
  }
  show('viewSync');
}

// ================================================================ QR pairing
// Chrome already has the key; this lets a phone join without retyping the passphrase. The code
// carries the key itself, so showing it asks for the passphrase again, and it hides after a minute.

const QR_SECONDS = 60;
let qrTimer = null;

function closeQr() {
  clearInterval(qrTimer);
  qrTimer = null;
  $('qrImg').src = '';
  $('qrCode').textContent = '';
  show('viewSettings');
}

function askForQr() {
  $('qrPass').value = '';
  $('qrPassStatus').textContent = '';
  show('viewQrCheck');
  $('qrPass').focus();
}

async function unlockQr() {
  const pass = $('qrPass').value;
  if (!pass) return;
  $('qrUnlock').disabled = true;
  $('qrPassStatus').textContent = 'Checking…';
  try {
    const stored = await D.getRawKeyB64();
    let ok = false;
    for (const rounds of [C.ITERATIONS, C.LEGACY_ITERATIONS]) {
      if (C.b64(await C.deriveKey(pass, status.email || '', rounds)) === stored) { ok = true; break; }
    }
    $('qrPass').value = '';
    if (ok) await openQr();
    else $('qrPassStatus').textContent = "That isn't your passphrase.";
  } catch (e) {
    $('qrPassStatus').textContent = `Couldn't check: ${e.message}`;
  } finally {
    $('qrUnlock').disabled = false;
  }
}

async function openQr() {
  show('viewQr');
  $('qrCountdown').textContent = '';
  $('qrImg').src = '';
  $('qrCode').textContent = '';
  try {
    const raw = C.unb64(await D.getRawKeyB64());
    const pairing = await buildPairing(raw, status.email || '');
    const qr = qrcode(0, 'M');
    qr.addData(pairing);
    qr.make();
    $('qrImg').src = qr.createDataURL(6, 4);
    $('qrCode').textContent = await C.keyCheck(raw);
  } catch (e) {
    toast(`Couldn't build the code: ${e.message}`, { kind: 'err', ms: 4000 });
    show('viewSettings');
    return;
  }
  let remaining = QR_SECONDS;
  const tick = () => {
    if (remaining <= 0) { closeQr(); return; }
    $('qrCountdown').textContent = `Hides itself in ${remaining}s`;
    remaining--;
  };
  tick();
  clearInterval(qrTimer);
  qrTimer = setInterval(tick, 1000);
}

/** Destructive actions need a second click within 4 s (no ugly native dialogs). */
function twoStep(btn, label, confirmLabel, action) {
  let timer;
  btn.addEventListener('click', async () => {
    if (btn.dataset.armed) {
      clearTimeout(timer);
      btn.dataset.armed = '';
      btn.textContent = label;
      await action();
      return;
    }
    btn.dataset.armed = '1';
    btn.textContent = confirmLabel;
    timer = setTimeout(() => { btn.dataset.armed = ''; btn.textContent = label; }, 4000);
  });
}
twoStep($('deleteAll'), 'Delete all clips', 'Tap again to delete everything', async () => {
  const r = await bg({ type: 'delete-all' });
  if (r?.ok) { toast('All clips deleted'); route(); } else toast(`Couldn't delete: ${r?.error}`, { kind: 'err', ms: 4000 });
});
twoStep($('signOut'), 'Sign out', 'Tap again to sign out', async () => {
  await bg({ type: 'sign-out' });
  route();
});

// ================================================================ sending

const composerText = $('text');
function syncComposer() {
  composerText.style.height = 'auto';
  composerText.style.height = `${Math.min(composerText.scrollHeight, 96)}px`;
  $('send').disabled = !composerText.value.trim();
}
composerText.addEventListener('input', syncComposer);
composerText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!$('send').disabled) $('send').click(); }
});

$('send').addEventListener('click', async () => {
  const text = composerText.value;
  if (!text.trim()) return;
  $('send').disabled = true;
  toast('Sending…', { ms: 0 });
  const r = await bg({ type: 'send-text', text });
  if (r?.ok) {
    composerText.value = '';
    syncComposer();
    toast(r.queued ? "No connection. It'll send when you're back online." : 'Sent to your other devices', r.queued ? { ms: 4000 } : {});
    renderWaiting();
    loadHistory();
  } else {
    toast(`Not sent: ${r?.error || 'no connection'}`, { kind: 'err', ms: 4000 });
    syncComposer();
  }
});

// Files go into a private outbox and the background takes it from there, so a big upload keeps
// going after this popup closes. Files of 5 MB and up show a progress bar.
const PROGRESS_MIN = 5 * 1024 * 1024;
const transfers = new Map(); // outbox id -> { name, size, sent, total }
let pendingSmall = 0;

async function sendFiles(files) {
  const list = [...files].filter((f) => f.size > 0 || f.type);
  if (!list.length) { toast('Nothing to send'); return; }
  try {
    const ids = await S.queueFiles(list);
    list.forEach((f, i) => {
      if (f.size >= PROGRESS_MIN) transfers.set(ids[i], { name: f.name || 'file', size: f.size, sent: 0, total: f.size });
      else pendingSmall++;
    });
    renderTransfers();
    const r = await bg({ type: 'send-files', ids });
    if (!r?.ok) throw new Error(r?.error || 'not started');
    if (pendingSmall) toast(list.length > 1 ? `Sending ${list.length} files…` : `Sending ${list[0].name || 'file'}…`, { ms: 0 });
  } catch (e) {
    transfers.clear(); pendingSmall = 0; renderTransfers();
    toast(`Not sent: ${e.message}`, { kind: 'err', ms: 4000 });
  }
}

function renderTransfers() {
  const ul = $('transfers');
  ul.replaceChildren();
  for (const [id, t] of transfers) {
    const pct = t.total ? Math.min(100, Math.floor((t.sent / t.total) * 100)) : 0;
    const li = el('li', 'transfer');
    li.dataset.id = id;
    const top = el('div', 't-top');
    top.append(el('span', 't-name', t.name), el('span', 't-pct', `${pct}% of ${sizeOf(t.size)}`));
    const bar = el('div', 't-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', `Sending ${t.name}`);
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(pct));
    const fill = el('i');
    fill.style.width = `${pct}%`;
    bar.append(fill);
    li.append(top, bar);
    ul.append(li);
  }
}

/** A reopened popup picks up uploads that were already running. */
async function restoreTransfers() {
  const { transfers: saved = {} } = await chrome.storage.session.get('transfers').catch(() => ({}));
  for (const [id, t] of Object.entries(saved)) {
    if (t.size >= PROGRESS_MIN && Date.now() - t.at < 10 * 60 * 1000) transfers.set(id, t);
  }
  renderTransfers();
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.id !== chrome.runtime.id || msg?.target !== 'progress') return;
  if (msg.state === 'sending') {
    if (msg.size >= PROGRESS_MIN) transfers.set(msg.id, { name: msg.name, size: msg.size, sent: msg.sent, total: msg.total });
  } else if (msg.state === 'waiting') {
    transfers.delete(msg.id);
    pendingSmall = Math.max(0, pendingSmall - 1);
    toast(msg.auth ? 'Sign in again to send it.' : "No connection. It'll send when you're back online.", { ms: 4000 });
    setTimeout(renderWaiting, 100);
  } else {
    const wasBig = transfers.delete(msg.id);
    if (!wasBig) pendingSmall = Math.max(0, pendingSmall - 1);
    if (msg.state === 'done') {
      if (!pendingSmall && !transfers.size) toast('Sent to your other devices');
      renderWaiting();
      loadHistory();
    } else {
      toast(`${msg.name} not sent: ${msg.error}`, { kind: 'err', ms: 5000 });
    }
  }
  renderTransfers();
});

/** Things held until there is a connection. */
async function renderWaiting() {
  const waiting = (await S.allQueued().catch(() => [])).filter((r) => r.state === 'waiting').sort((a, b) => a.at - b.at);
  const ul = $('waiting');
  ul.replaceChildren();
  for (const r of waiting) {
    const li = el('li', 'transfer waiting');
    const name = r.kind === 'text' ? await r.blob.slice(0, 200).text() : r.name || 'file';
    const cancel = el('button', 't-cancel', 'Cancel');
    cancel.setAttribute('aria-label', `Don't send ${name}`);
    cancel.addEventListener('click', async () => { await bg({ type: 'cancel-queued', id: r.id }); renderWaiting(); });
    const top = el('div', 't-top');
    top.append(el('span', 't-name', name.replace(/\s+/g, ' ')), el('span', 't-pct', 'Waiting to send'), cancel);
    li.append(top);
    ul.append(li);
  }
}
$('attach').addEventListener('click', () => $('files').click());
$('files').addEventListener('change', (e) => { sendFiles(e.target.files); e.target.value = ''; });
// Ctrl+V of an image or a file copied in Explorer, or dragging files onto the popup.
document.addEventListener('paste', (e) => {
  if ($('viewMain').hidden) return;
  const files = e.clipboardData?.files;
  if (files && files.length) { e.preventDefault(); sendFiles(files); }
});
document.addEventListener('dragover', (e) => { if (!$('viewMain').hidden) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  if ($('viewMain').hidden) return;
  e.preventDefault();
  if (e.dataTransfer?.files?.length) sendFiles(e.dataTransfer.files);
});

$('search').addEventListener('input', () => {
  searchQuery = $('search').value.trim().toLowerCase();
  renderList();
});

// ================================================================ history

const SVG = {
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="12" rx="2.5"/><path d="M15.5 8.5V6a2.5 2.5 0 0 0-2.5-2.5H7A2.5 2.5 0 0 0 4.5 6v7A2.5 2.5 0 0 0 7 15.5h1.5"/>',
  save: '<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M4 18h16"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  pin: '<path d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7z"/><path d="M12 6.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z"/>',
  trash: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M20.5 16l-5-5-8.5 8.5"/>',
};
// Only fixed strings from this file are ever used as SVG markup, never clip content.
function icon(name, size = 17) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
  s.innerHTML = SVG[name];
  return s;
}
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

const timeOf = (iso) => {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return t;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${t}`; // pinned clips can be old
};
const sizeOf = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
/** "PDF", "ZIP", "DOCX"…: what a file is at a glance. */
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || ''); return m ? m[1].toUpperCase() : ''; };

async function toPng(blob) {
  if (blob.type === 'image/png') return blob;
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}

async function copyClip(clip, opened, row) {
  row.disabled = true;
  try {
    const { header } = opened;
    let message = 'Copied';
    if (header.kind === 'text' && header.size <= D.MAX_CLIPBOARD_TEXT) {
      const text = await D.readText(clip, opened);
      await bg({ type: 'mark-hash', hash: await D.sha256Text(text) }); // never send it back out
      await navigator.clipboard.writeText(text);
    } else if (header.kind === 'image') {
      await bg({ type: 'suppress-image' });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': await toPng(await D.readBlob(clip, opened)) })]);
      message = 'Image copied';
    } else {
      // Decrypted and saved by the background, so a big file keeps downloading if this closes.
      toast('Saving…', { ms: 0 });
      const r = await bg({ type: 'save-clip', id: clip.id });
      if (!r?.ok) throw new Error(r?.error || 'not saved');
      message = 'Saving to Downloads/ClipBridge';
    }
    toast(message);
    row.classList.add('done');
    row.querySelector('.act').replaceChildren(icon('check'));
    setTimeout(() => {
      row.classList.remove('done');
      row.querySelector('.act')?.replaceChildren(icon(header.kind === 'file' ? 'save' : 'copy'));
    }, 1600);
  } catch (e) {
    toast(`Couldn't get it: ${e.message}`, { kind: 'err', ms: 4000 });
  } finally {
    row.disabled = false;
  }
}

let clipCache = []; // [{ clip, opened, deviceId, preview }] — what is on screen
let shown = '';     // signature of it, so an unchanged list isn't redrawn under your mouse
const thumbUrls = new Map(); // clip id -> object URL of its preview, kept while the popup is open

function matchesSearch(entry) {
  if (!searchQuery) return true;
  const h = entry.opened?.header;
  if (!h) return 'locked clip'.includes(searchQuery);
  return [h.name, h.device, h.kind, entry.preview].filter(Boolean).join(' ').toLowerCase().includes(searchQuery);
}

const listMessage = (text) => { shown = ''; $('list').replaceChildren(el('li', 'empty', text)); };
/** The newest clips plus every pinned one, however far down it is. */
const visibleOf = (clips) => clips.filter((c, i) => i < D.MAX_VISIBLE || c.pinned);

/** Text previews live in memory-only session storage, so reopening the popup needs no downloads. */
const previewStore = async () => (await chrome.storage.session.get('previews')).previews || {};

async function previewOf(clip, opened) {
  if (opened?.header.kind !== 'text' || opened.header.size > 64000) return null;
  try { return (await D.readText(clip, opened)).replace(/\s+/g, ' ').trim().slice(0, 2000); } catch { return null; }
}

/** Draws [clips] at once, then fills in any text previews that still have to be fetched. */
async function showClips(clips) {
  const my = ++loadSeq; // a newer list supersedes this one
  const keys = await D.getKeys();
  const { deviceId } = await D.identity();
  const opened = await Promise.all(clips.map((c) => D.openClip(keys, c)));
  const previews = await previewStore();
  if (my !== loadSeq) return;
  const draw = () => {
    clipCache = clips.map((c, i) => ({ clip: c, opened: opened[i], deviceId, preview: previews[c.id] ?? null }));
    const sig = JSON.stringify(clipCache.map((e) => [e.clip.id, e.clip.pinned, e.preview !== null]));
    if (sig !== shown) { shown = sig; renderList(); }
  };
  draw();
  const missing = clips.map((c, i) => [c, opened[i]]).filter(([c, o]) => previews[c.id] === undefined && o?.header.kind === 'text');
  if (!missing.length) return;
  await Promise.all(missing.map(async ([c, o]) => { const p = await previewOf(c, o); if (p !== null) previews[c.id] = p; }));
  if (my !== loadSeq) return;
  const ids = new Set(clips.map((c) => c.id));
  await chrome.storage.session.set({ previews: Object.fromEntries(Object.entries(previews).filter(([id]) => ids.has(id))) }).catch(() => {});
  draw();
}

async function showCached() {
  const { snapshot } = await chrome.storage.session.get('snapshot');
  if (snapshot?.length) await showClips(snapshot).catch(() => {});
}

async function loadHistory() {
  let clips;
  try {
    clips = visibleOf(await D.listClips(200));
  } catch (e) {
    if (e instanceof D.AuthError) listMessage('Sign in again to see your clips.');
    else if (!clipCache.length) listMessage(`Can't reach Drive: ${e.message}`);
    else toast("Offline. Showing what was there last.", { ms: 4000 });
    return;
  }
  await showClips(clips);
  S.keepThumbs(clips.map((c) => c.id)).catch(() => {});
}

// The background checks Drive every few seconds; show what it finds while the popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.snapshot?.newValue || $('viewMain').hidden) return;
  showClips(changes.snapshot.newValue).catch(() => {});
});

function renderList() {
  const ul = $('list');
  if (!clipCache.length) return void ul.replaceChildren(el('li', 'empty', 'Nothing yet. Copy something here or on your phone, or send a file.'));
  const visible = clipCache.filter(matchesSearch);
  if (!visible.length) return void ul.replaceChildren(el('li', 'empty', 'Nothing matches that search.'));
  ul.replaceChildren();
  const pinned = visible.filter((e) => e.clip.pinned);
  const recent = visible.filter((e) => !e.clip.pinned);
  const section = (label, note) => {
    const li = el('li', 'section');
    li.append(el('span', null, label));
    if (note) li.append(el('small', null, note));
    ul.append(li);
  };
  if (pinned.length) { section('Pinned', 'Never removed'); pinned.forEach(buildRow); }
  if (recent.length) { section('Recent', pinned.length ? 'Last 10 kept' : 'Last 10 kept, pin to keep more'); recent.forEach(buildRow); }
}

/** Shows an image clip's preview: from the local cache, or decrypted once and cached. */
async function showThumb(tile, c, o) {
  let url = thumbUrls.get(c.id);
  if (!url) {
    let blob = await S.getThumb(c.id).catch(() => null);
    if (!blob) {
      if (o.header.size > 3_000_000) return; // not worth the download just for a preview
      blob = await S.makeThumb(await D.readBlob(c, o));
      if (!blob) return;
      S.putThumb(c.id, blob).catch(() => {});
    }
    url = URL.createObjectURL(blob);
    thumbUrls.set(c.id, url);
  }
  const img = el('img'); img.alt = ''; img.src = url;
  tile.replaceChildren(img);
}

function buildRow({ clip: c, opened: o, deviceId, preview }) {
  const li = el('li', 'clip-row');
  const row = el('button', 'row');
  const tile = el('div', 'tile');
  const body = el('div', 'body');
  const title = el('div', 'clip-title');
  const meta = el('div', 'clip-meta');
  const act = el('span', 'act');
  body.append(title, meta);
  row.append(tile, body, act);

  const pinBtn = el('button', 'icon pin-btn' + (c.pinned ? ' pinned' : ''));
  pinBtn.setAttribute('aria-label', c.pinned ? 'Unpin this clip' : 'Pin this clip');
  pinBtn.title = c.pinned ? 'Unpin' : 'Pin: keep it until you unpin it';
  pinBtn.setAttribute('aria-pressed', String(!!c.pinned));
  pinBtn.append(icon('pin', 16));
  pinBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    pinBtn.disabled = true;
    const r = await bg({ type: 'set-pinned', id: c.id, pinned: !c.pinned });
    if (!r?.ok) { pinBtn.disabled = false; toast(r?.error || "Couldn't update", { kind: 'err', ms: 4000 }); return; }
    loadHistory();
  });

  // Delete: the first click asks, a second click within 3 s deletes it for every device.
  const delBtn = el('button', 'icon del-btn');
  delBtn.setAttribute('aria-label', 'Delete this clip from all your devices');
  delBtn.title = 'Delete';
  delBtn.append(icon('trash', 16));
  let armTimer;
  const disarm = () => { clearTimeout(armTimer); delBtn.classList.remove('armed'); delBtn.replaceChildren(icon('trash', 16)); delBtn.setAttribute('aria-label', 'Delete this clip from all your devices'); };
  delBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (!delBtn.classList.contains('armed')) {
      delBtn.classList.add('armed');
      delBtn.replaceChildren(document.createTextNode('Delete?'));
      delBtn.setAttribute('aria-label', 'Click again to delete');
      armTimer = setTimeout(disarm, 3000);
      return;
    }
    clearTimeout(armTimer);
    li.classList.add('leaving');
    const r = await bg({ type: 'delete-clip', id: c.id });
    if (!r?.ok) { li.classList.remove('leaving'); disarm(); toast(`Couldn't delete: ${r?.error}`, { kind: 'err', ms: 4000 }); return; }
    clipCache = clipCache.filter((e) => e.clip.id !== c.id);
    renderList();
    toast('Deleted');
  });
  delBtn.addEventListener('blur', () => { if (delBtn.classList.contains('armed')) disarm(); });

  li.append(row, pinBtn, delBtn);
  $('list').append(li);

  if (!o) {
    tile.append(icon('lock'));
    title.textContent = 'Locked clip';
    meta.textContent = 'Sent with a different passphrase';
    row.disabled = true;
    pinBtn.disabled = true; // nothing meaningful to verify locally before pinning it
    return; // deleting it stays possible: it's useless here and may be clutter
  }
  const h = o.header;
  const from = c.origin === deviceId ? 'This computer' : h.device || 'Another device';
  meta.textContent = h.kind === 'text' ? `${from} · ${timeOf(c.createdTime)}` : `${from} · ${sizeOf(h.size)} · ${timeOf(c.createdTime)}`;
  act.append(icon(h.kind === 'file' ? 'save' : 'copy'));
  row.title = h.kind === 'file' ? 'Save to Downloads/ClipBridge' : h.kind === 'image' ? 'Copy image' : 'Copy';
  row.setAttribute('aria-label', `${h.kind === 'file' ? 'Save' : 'Copy'} ${h.kind === 'text' ? 'text' : h.name}`);
  row.addEventListener('click', () => copyClip(c, o, row));

  if (h.kind === 'text') {
    tile.textContent = 'Aa';
    title.textContent = preview?.slice(0, 200) || 'Text';
    if (preview && /^https?:\/\//.test(preview)) tile.replaceChildren(icon('link', 16));
  } else if (h.kind === 'image') {
    title.textContent = h.name;
    tile.append(icon('image', 16));
    showThumb(tile, c, o).catch(() => {});
  } else {
    title.textContent = h.name;
    const ext = extOf(h.name);
    if (ext) { tile.textContent = ext; tile.classList.add('ext'); } else tile.append(icon('file', 16));
  }
}

window.addEventListener('pagehide', () => { thumbUrls.forEach((u) => URL.revokeObjectURL(u)); });

route();
