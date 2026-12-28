// Hidden page with clipboard and disk access (service workers have neither). Jobs:
//  1. notice when you copy something,  2. put incoming text and images on the clipboard,
//  3. fetch incoming files and decrypt them straight to disk, whatever their size,
//  4. wake the worker every 3 s to check Drive,
//  5. encrypt and upload whatever is in the outbox, so it keeps going after the popup closes.
// Only chrome.runtime exists here: keys, tokens and names all arrive in messages.
import * as C from './crypto.js';
import * as D from './drive.js';
import * as S from './store.js';

// This page has no chrome.identity: Google tokens come from the background worker, on request.
D.useTokenSource(
  async () => {
    const r = await chrome.runtime.sendMessage({ target: 'bg', type: 'get-token' });
    if (!r?.ok) throw r?.transient ? new D.TransientError(r.error) : new D.AuthError(r?.error || 'Sign in again');
    return r.token;
  },
  (token) => chrome.runtime.sendMessage({ target: 'bg', type: 'drop-token', token }),
);

const ta = document.getElementById('ta');
const ed = document.getElementById('ed');
const WATCH_MS = 1500;
const TICK_MS = 3000;
const MAX_IMAGE_CHARS = 36_000_000; // ~26 MB image; larger ones are sent from the popup instead
const MAX_CLIPBOARD_IMAGE = 30_000_000;

let lastKey = null;
let baselined = false;
let lastLocalCopyAt = 0;  // when you last copied something here
let newestCopiedAt = 0;   // age of the newest incoming clip already put on the clipboard

function readClipboard() {
  ta.value = '';
  ta.focus();
  ta.select();
  document.execCommand('paste');
  if (ta.value) return { kind: 'text', value: ta.value };
  // No text: maybe an image. Pasting into contenteditable turns it into <img src="data:...">.
  ed.innerHTML = '';
  ed.focus();
  document.execCommand('paste');
  const src = ed.querySelector('img')?.getAttribute('src') || '';
  ed.textContent = '';
  if (src.startsWith('data:image/')) return { kind: 'image', value: src };
  return null;
}

// Cheap fingerprint: big images aren't re-sent to the worker every 1.5 s.
const keyOf = (item) =>
  !item ? 'empty' : item.kind === 'text' ? 't:' + item.value : `i:${item.value.length}:${item.value.slice(-96)}`;

function watch() {
  let item = null;
  try { item = readClipboard(); } catch { return; }
  const key = keyOf(item);
  if (key === lastKey) return;
  lastKey = key;
  if (!baselined) { baselined = true; return; } // never upload what was there before we started
  if (!item) return;
  lastLocalCopyAt = Date.now();
  if (item.kind === 'image' && item.value.length > MAX_IMAGE_CHARS) {
    chrome.runtime.sendMessage({ target: 'bg', type: 'image-too-big' }).catch(() => {});
    return;
  }
  chrome.runtime.sendMessage({
    target: 'bg', type: item.kind === 'text' ? 'local-text' : 'local-image', value: item.value,
  }).catch(() => {});
}

function writeText(text, createdTime) {
  ta.value = text;
  ta.focus();
  ta.select();
  if (!document.execCommand('copy')) throw new Error("Couldn't write to the clipboard");
  lastKey = keyOf({ kind: 'text', value: ta.value }); // don't bounce it straight back
  baselined = true;
  newestCopiedAt = Math.max(newestCopiedAt, Date.parse(createdTime) || 0);
}

/**
 * Puts an image on the clipboard. The async Clipboard API needs a focused window, which a hidden
 * page never has; copying inside a frame that shows just the image does not.
 */
async function copyImage(blob) {
  const url = URL.createObjectURL(blob);
  const frame = document.createElement('iframe');
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The image did not load')), 15000);
      frame.onload = () => { clearTimeout(timer); resolve(); };
      frame.src = url;
      document.body.append(frame);
    });
    frame.contentWindow.focus();
    if (!frame.contentDocument.execCommand('copy')) throw new Error("Couldn't write to the clipboard");
  } finally {
    frame.remove();
    URL.revokeObjectURL(url);
  }
  // Remember what the clipboard now reads back as, so it isn't sent to the other devices again.
  try { lastKey = keyOf(readClipboard()); baselined = true; } catch { /* ignore */ }
}

// ------------------------------------------------------------------ receiving

const held = new Map(); // clip id -> blob: URL waiting for chrome.downloads to finish
const inbox = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('incoming', { create: true });
const removeFromInbox = async (name) => { try { await (await inbox()).removeEntry(name); } catch { /* already gone */ } };
// Anything left from an earlier run is useless: its download links died with that page.
const cleared = (async () => {
  try { await (await navigator.storage.getDirectory()).removeEntry('incoming', { recursive: true }); } catch { /* none */ }
})();

const tellBg = (m) => chrome.runtime.sendMessage({ target: 'incoming', ...m }).catch(() => {});

/** Fetch, decrypt to disk piece by piece (so size doesn't matter), then ask the worker to save it. */
async function receive(m) {
  const startedAt = Date.now();
  try {
    await cleared;
    const key = await C.importKey(C.unb64(m.keyB64));
    const res = await D.download(m.id);
    const handle = await (await inbox()).getFileHandle(D.checkId(m.id), { create: true });
    const out = await handle.createWritable();
    try {
      await C.decryptStream(key, C.unb64(m.prefixB64), res.body, (piece) => out.write(piece));
      await out.close();
    } catch (e) {
      await out.abort().catch(() => {});
      throw e;
    }
    const file = await handle.getFile();
    const blob = file.slice(0, file.size, m.mime); // still backed by the disk file, not memory
    let copied = false;
    const stillNewest = (Date.parse(m.createdTime) || 0) >= newestCopiedAt && lastLocalCopyAt < startedAt;
    if (m.copy && blob.size <= MAX_CLIPBOARD_IMAGE && stillNewest) {
      try {
        await copyImage(blob);
        copied = true;
        newestCopiedAt = Math.max(newestCopiedAt, Date.parse(m.createdTime) || 0);
      } catch (e) { console.warn('copy image:', e); }
    }
    const url = URL.createObjectURL(blob);
    held.set(m.id, url);
    await tellBg({ id: m.id, state: 'ready', url, copied });
  } catch (e) {
    await removeFromInbox(m.id);
    const permanent = e instanceof C.DecryptError || e instanceof D.PermanentError;
    await tellBg({ id: m.id, state: 'failed', error: e?.message || String(e), transient: !permanent, auth: e instanceof D.AuthError });
  }
}

async function release(id) {
  const url = held.get(id);
  if (url) URL.revokeObjectURL(url);
  held.delete(id);
  await removeFromInbox(id);
}

// ------------------------------------------------------------------ uploads

const PROGRESS_MIN = 5 * 1024 * 1024; // smaller files finish too fast for a progress bar to help
let uploads = Promise.resolve();
const inFlight = new Set(); // outbox ids queued here, so a retry can't send one twice

const report = (p) => chrome.runtime.sendMessage({ target: 'progress', ...p }).catch(() => {});

async function uploadOne(id, keyB64, who) {
  const rec = await S.takeQueued(id);
  if (!rec) return; // cancelled, or already sent
  await S.updateQueued(id, { state: 'sending' });
  const isText = rec.kind === 'text';
  const name = isText ? 'Text' : rec.name || `file-${Date.now()}`;
  const blob = rec.type && rec.blob.type !== rec.type ? new Blob([rec.blob], { type: rec.type }) : rec.blob;
  const big = !isText && blob.size >= PROGRESS_MIN;
  let last = 0;
  const onProgress = big ? (sent, total) => {
    const now = Date.now();
    if (now - last < 250 && sent < total) return; // a few updates a second is plenty
    last = now;
    report({ id, name, size: blob.size, sent, total, state: 'sending' });
  } : null;
  try {
    report({ id, name, size: blob.size, sent: 0, total: 1, state: 'sending' });
    const key = await C.importKey(C.unb64(keyB64));
    if (isText) {
      await D.sendText(key, await blob.text(), who, null, { batch: rec.batch });
    } else {
      const clipId = await D.sendBlob(key, blob, name, who, onProgress, { batch: rec.batch });
      // Our own image: make its preview now, so no device ever downloads it again just to show it.
      if (clipId && blob.type.startsWith('image/') && blob.size <= 30_000_000) {
        const t = await S.makeThumb(blob);
        if (t) await S.putThumb(clipId, t).catch(() => {});
      }
    }
    await S.dropQueued(id);
    report({ id, name, size: blob.size, state: 'done' });
  } catch (e) {
    const auth = e instanceof D.AuthError;
    if (auth || e instanceof D.TransientError) { // keep it and try again later
      const attempts = (rec.attempts || 0) + 1;
      const wait = Math.min(30_000 * 2 ** (attempts - 1), 15 * 60_000);
      await S.updateQueued(id, { state: 'waiting', attempts, nextTryAt: Date.now() + wait });
      report({ id, name, size: blob.size, state: 'waiting', error: e.message, auth });
    } else {
      await S.dropQueued(id).catch(() => {});
      report({ id, name, size: blob.size, state: 'failed', error: e?.message || String(e) });
    }
  }
}

function upload({ ids, keyB64, who }) {
  for (const id of ids || []) {
    if (inFlight.has(id)) continue;
    inFlight.add(id);
    uploads = uploads.then(() => uploadOne(id, keyB64, who)).catch((e) => console.warn('upload:', e)).finally(() => inFlight.delete(id));
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || msg?.target !== 'offscreen') return; // only our own extension
  if (msg.type === 'upload') { upload(msg); sendResponse({ ok: true }); }
  else if (msg.type === 'receive') { receive(msg); sendResponse({ ok: true }); }
  else if (msg.type === 'release') { release(msg.id); sendResponse({ ok: true }); }
  else if (msg.type === 'write-text') {
    try { writeText(msg.text, msg.createdTime); sendResponse({ ok: true }); }
    catch (e) { sendResponse({ ok: false, error: String(e) }); }
  } else if (msg.type === 'read-clipboard') {
    try { const item = readClipboard(); lastKey = keyOf(item); sendResponse({ ok: true, item }); }
    catch (e) { sendResponse({ ok: false, error: String(e) }); }
  }
});

setInterval(watch, WATCH_MS);
setInterval(() => { chrome.runtime.sendMessage({ target: 'bg', type: 'tick' }).catch(() => {}); }, TICK_MS);
watch();
