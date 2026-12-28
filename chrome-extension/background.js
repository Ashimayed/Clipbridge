import * as D from './drive.js';
import * as C from './crypto.js';
import * as S from './store.js';
import { pollIntervalMs, jittered, normalizeMode, redact, cleanDeviceName, DEFAULT_MODE, MAX_PINS } from './logic.js';

const OFFSCREEN_URL = 'offscreen.html';
const PAGE_SIZE = 200;   // room for a big batch from another device
const SEEN_CAP = 500;    // must stay above PAGE_SIZE, or old clips would look new again
const MAX_ATTEMPTS = 5;  // failed downloads of one file before giving up
const OUTBOX_MAX_AGE = 3 * 24 * 60 * 60 * 1000;

// ================================================================ state
// Service workers are killed when idle, so everything durable lives in storage.

const DEFAULTS = {
  authOk: false, email: null, seenIds: null, lastHash: null, suppressImageUntil: 0,
  autoSend: true, receive: true, keyB64: null, oldKeys: [], keyCheck: null, failCount: 0, nextPollAt: 0,
  syncMode: DEFAULT_MODE, lastActivityAt: 0,
};
async function getState() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}
const setState = (patch) => chrome.storage.local.set(patch);

/** Read-change-write on one stored value, one at a time, so concurrent updates don't undo each other. */
let writes = Promise.resolve();
function update(name, fallback, change) {
  const run = writes.then(async () => {
    const got = await chrome.storage.local.get(name);
    await chrome.storage.local.set({ [name]: change(got[name] ?? fallback) });
  });
  writes = run.catch((e) => console.warn(name, e));
  return run;
}
const addSeen = (ids) => update('seenIds', [], (cur) => [...new Set([...ids, ...(cur || [])])].slice(0, SEEN_CAP));
const dropSeen = (ids) => update('seenIds', [], (cur) => (cur ? cur.filter((x) => !ids.includes(x)) : cur));

// "Something happened" clock, kept separately from DEFAULTS so a debug-log read never has to
// pull it. Fresh activity (a send, a receive, the popup opening) makes polling fast again.
async function touchNow() { await setState({ lastActivityAt: Date.now() }); }
/** Lets a clip's own timestamp count as activity too, so a busy OTHER device keeps this one polling fast. */
async function bumpActivity(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t) || t > Date.now()) return; // never trust a bad or future timestamp
  const { lastActivityAt = 0 } = await chrome.storage.local.get('lastActivityAt');
  if (t > lastActivityAt) await setState({ lastActivityAt: t });
}

// ================================================================ debug log
// A short, redacted record of what this extension has been doing, for the "Copy debug info"
// button. Every line goes through logic.js redact() before it's stored, so it can never contain
// your passphrase, your clips, or an access token — safe to paste into an email or a bug report.

const LOG_MAX = 150;
async function pushLog(line) {
  try {
    const { debugLog = [] } = await chrome.storage.local.get('debugLog');
    debugLog.push(`${new Date().toTimeString().slice(0, 8)}  ${redact(String(line))}`);
    while (debugLog.length > LOG_MAX) debugLog.shift();
    await chrome.storage.local.set({ debugLog });
  } catch (e) { console.warn('pushLog:', e); }
}
async function getLog(st) {
  const { debugLog = [] } = await chrome.storage.local.get('debugLog');
  const header = [
    'ClipBridge debug log',
    `Chrome extension v${chrome.runtime.getManifest().version}`,
    `Chrome ${/Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] || '?'}`,
    `Sync mode: ${st.syncMode}, auto-send: ${st.autoSend ? 'on' : 'off'}, receive: ${st.receive ? 'on' : 'off'}`,
    '----------',
  ];
  return header.concat(debugLog.length ? debugLog : ['(nothing logged yet this session)']).join('\n');
}

// ================================================================ offscreen page

let creating = null;
async function ensureOffscreen() {
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (existing.length) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['CLIPBOARD'],
      justification: 'Watch and update the clipboard to keep it in sync with your phone',
    }).then(requeueInterrupted).catch((e) => {
      if (!String(e?.message).includes('single offscreen')) console.warn('offscreen:', e);
    }).finally(() => { creating = null; });
  }
  await creating;
}

/** A new hidden page means whatever the old one was doing stopped half way: do it again. */
async function requeueInterrupted() {
  const { pending = {} } = await chrome.storage.local.get('pending');
  const ids = Object.keys(pending);
  if (ids.length) { await dropSeen(ids); await setState({ pending: {} }); }
  for (const r of await S.allQueued()) if (r.state === 'sending') await S.updateQueued(r.id, { state: 'waiting' });
}

const toOffscreen = async (msg) => {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
};

// ================================================================ notifications (always silent)

const notified = new Set();
async function notify(id, title, message, once = false) {
  if (once && notified.has(id)) return;
  notified.add(id);
  try {
    await chrome.notifications.create(id, {
      type: 'basic', iconUrl: 'icons/icon128.png', title, message: message || ' ', silent: true, priority: 0,
    });
  } catch (e) { console.warn('notify:', e); }
}

chrome.notifications.onClicked.addListener(async (id) => {
  const { dlMap = {} } = await chrome.storage.session.get('dlMap');
  if (dlMap[id] != null) { try { chrome.downloads.show(dlMap[id]); } catch { /* file gone */ } }
  chrome.notifications.clear(id);
});

async function setBadge() {
  const st = await getState();
  const problem = !st.authOk || !st.keyB64;
  chrome.action.setBadgeText({ text: problem ? '!' : st.autoSend ? '' : '||' });
  chrome.action.setBadgeBackgroundColor({ color: problem ? '#B3261E' : '#5B6472' });
}

// ================================================================ auth

async function markSignedOut(reason) {
  const st = await getState();
  if (st.authOk) {
    await setState({ authOk: false });
    await notify('auth', 'Sign in to ClipBridge again', 'Click the ClipBridge icon in the toolbar.');
  }
  await setBadge();
  console.warn('signed out:', reason);
}

async function signIn() {
  await D.getToken(true);
  const email = await D.email();
  const st = await getState();
  const sameAccount = st.email === email;
  if (!sameAccount) await forgetLocalCopies(); // nothing queued for one account may go to another
  await setState({
    authOk: true, email, failCount: 0, nextPollAt: 0,
    seenIds: sameAccount ? st.seenIds : null,
    keyB64: sameAccount ? st.keyB64 : null, keyCheck: sameAccount ? st.keyCheck : null, // key is tied to the account
    oldKeys: sameAccount ? st.oldKeys : [],
  });
  chrome.notifications.clear('auth');
  await setBadge();
  await ensureOffscreen();
  await pushLog(`Signed in as ${email}`);
  await touchNow();
  return email;
}

async function signOut() {
  try { await D.dropToken(await D.getToken(false)); } catch { /* already signed out */ }
  // Forget the key too: someone else signing in on this PC must not inherit it.
  await setState({ authOk: false, email: null, seenIds: null, lastHash: null, keyB64: null, keyCheck: null, oldKeys: [] });
  await forgetLocalCopies();
  await setBadge();
}

/** Decrypted leftovers on this computer: previews and anything still waiting to send. */
async function forgetLocalCopies() {
  await S.clearThumbs().catch(() => {});
  await S.clearQueue().catch(() => {});
  await chrome.storage.session.remove(['transfers', 'snapshot', 'previews']).catch(() => {});
}

/** The newest list Drive returned, kept in memory so the popup opens at once and updates itself. */
async function publishSnapshot(clips) {
  const list = clips.slice(0, D.MAX_VISIBLE);
  const { snapshot } = await chrome.storage.session.get('snapshot');
  const sig = (l) => l.map((c) => `${c.id}:${c.pinned ? 1 : 0}`).join();
  if (!snapshot || sig(snapshot) !== sig(list)) await chrome.storage.session.set({ snapshot: list });
}

// ================================================================ receiving

/**
 * How often to check Drive. Two things decide the wait, computed fresh after every round in
 * scheduleNextPoll(): logic.js pollIntervalMs() gives the normal pace for the current sync mode
 * and how long it's been since anything happened, and a separate error-streak multiplier
 * stretches that out further after consecutive failures — whichever of the two is longer wins,
 * so a struggling connection doesn't get hammered just because you're actively pasting things.
 */
async function scheduleNextPoll(failCount) {
  const st = await getState();
  const idle = Date.now() - (st.lastActivityAt || 0);
  const normal = jittered(pollIntervalMs(st.syncMode, idle), Math.random());
  const afterErrors = failCount ? Math.min(3000 * 2 ** (failCount - 1), 60000) : 0;
  await setState({ nextPollAt: Date.now() + Math.max(normal, afterErrors) });
}

/**
 * The actual Drive round-trip. Returns normally (including "nothing new") or throws.
 *
 * Everything new from another device is handled, oldest first: every file and image is saved
 * (so sending five photos delivers five photos), but only the NEWEST text or image goes on the
 * clipboard, since each would just overwrite the one before it. Older ones stay in history.
 */
async function pollOnce(st) {
  const keys = await D.getKeys();
  const { deviceId } = await D.identity();
  const clips = await D.listClips(PAGE_SIZE);
  if (clips.length) await bumpActivity(clips[0].createdTime);
  await publishSnapshot(clips);

  if (!st.seenIds) { await setState({ seenIds: clips.slice(0, SEEN_CAP).map((c) => c.id) }); return; } // first run: replay nothing
  const fresh = clips.filter((c) => !st.seenIds.includes(c.id));
  if (!fresh.length) return;

  const retry = new Set();     // ids to try again next round (offline mid-download)
  const handedOff = new Set(); // ids the hidden page is downloading; it reports back
  const incoming = [];
  for (const c of st.receive ? [...fresh].reverse() : []) { // oldest first
    if (c.origin === deviceId) continue;
    const opened = await D.openClip(keys, c);
    if (!opened) {
      await pushLog("Couldn't unlock an incoming clip: passphrase mismatch");
      await notify(`bad-${c.id}`, "A clip couldn't be unlocked",
        'Your devices seem to use different passphrases. Compare the key check codes in ClipBridge settings.', true);
      continue;
    }
    incoming.push({ c, opened });
  }
  const isClipboardText = ({ opened: { header: h } }) => h.kind === 'text' && h.size <= D.MAX_CLIPBOARD_TEXT;
  const forClipboard = [...incoming].reverse().find((i) => isClipboardText(i) || i.opened.header.kind === 'image');

  let failure = null;
  for (const item of incoming) {
    const { c, opened } = item;
    if (isClipboardText(item) && item !== forClipboard) continue; // superseded by something newer
    try {
      if (isClipboardText(item)) {
        await applyText(c, opened);
        await pushLog(`Received a text from ${opened.header.device || 'another device'}`);
      } else {
        handedOff.add(c.id);
        await startReceive(c, opened, item === forClipboard);
      }
      await touchNow();
    } catch (e) {
      if (handedOff.delete(c.id) || e instanceof D.TransientError || e instanceof D.AuthError) { retry.add(c.id); await dropSeen([c.id]); }
      if (e instanceof C.DecryptError) await pushLog('Rejected an incoming clip: it was altered or used another passphrase');
      else await pushLog(`Couldn't apply an incoming clip: ${e?.message || e}`);
      failure ??= e;
      if (e instanceof D.AuthError) break; // nothing else will work until you sign in again
    }
  }
  await addSeen(fresh.map((c) => c.id).filter((id) => !retry.has(id) && !handedOff.has(id)));
  if (failure) throw failure;
}

let polling = false;
async function pollDrive() {
  if (polling) return;
  const st0 = await getState();
  if (!st0.authOk || !st0.keyB64 || Date.now() < st0.nextPollAt) return;
  polling = true;
  try {
    await pollOnce(st0);
    await setState({ failCount: 0 });
    await scheduleNextPoll(0);
    flushOutbox(); // the connection works: send anything that was waiting
  } catch (e) {
    if (e instanceof D.AuthError) { await markSignedOut(e.message); polling = false; return; }
    // Known, isolated problems (not this device's connection): don't punish future polling speed.
    const benign = (e instanceof D.PermanentError && e.code === 404) || e instanceof C.DecryptError;
    if (e instanceof C.DecryptError) { // altered in Drive, or a different passphrase: never retry
      await notify('tampered', "A clip couldn't be unlocked", 'It was changed in Drive or sent with a different passphrase, so it was ignored.');
    } else if (!benign) {
      await pushLog(`Poll failed: ${e?.message || e}`);
      console.warn('poll:', e?.message || e);
    }
    const st = await getState();
    const failCount = benign ? (st.failCount || 0) : Math.min((st.failCount || 0) + 1, 10);
    await setState({ failCount });
    await scheduleNextPoll(failCount);
  } finally {
    polling = false;
  }
}

async function applyText(clip, opened) {
  const { header } = opened;
  const text = await D.readText(clip, opened);
  await setState({ lastHash: await D.sha256Text(text) });
  const r = await toOffscreen({ type: 'write-text', text, createdTime: clip.createdTime });
  if (!r?.ok) throw new Error(r?.error || "Couldn't write to the clipboard");
  await notify(`in-${clip.id}`, `From ${header.device || 'your phone'}, ready to paste`, text.slice(0, 180));
}

/**
 * Images, files and huge text: the hidden page decrypts them to disk and reports back
 * (onIncoming). The worker doesn't wait, so a big download never holds up the next text clip.
 */
async function startReceive(clip, opened, copy) {
  const { header } = opened;
  await ensureOffscreen();
  await addSeen([clip.id]);
  await update('pending', {}, (p) => ({
    ...p,
    [clip.id]: {
      name: header.kind === 'text' ? `clip-${Date.now()}.txt` : D.safeName(header.name),
      from: header.device || 'your phone', kind: header.kind,
    },
  }));
  const r = await toOffscreen({
    type: 'receive', id: D.checkId(clip.id), keyB64: opened.keyB64, prefixB64: C.b64(opened.prefix),
    mime: header.mime, createdTime: clip.createdTime, copy: copy && header.kind === 'image',
  });
  if (!r?.ok) throw new D.TransientError(r?.error || "Couldn't start the download");
}

/** The hidden page has a file ready to save, or couldn't fetch it. */
async function onIncoming(m) {
  const { pending = {} } = await chrome.storage.local.get('pending');
  const info = pending[m.id];
  if (!info) return;
  await update('pending', {}, ({ [m.id]: _done, ...rest }) => rest);

  if (m.state === 'ready') {
    const what = info.kind === 'image' ? 'Image' : info.name;
    try {
      const downloadId = await chrome.downloads.download({
        url: m.url, filename: `ClipBridge/${info.name}`, conflictAction: 'uniquify', saveAs: false,
      });
      const nid = `in-${m.id}`;
      const { dlMap = {}, saving = {} } = await chrome.storage.session.get(['dlMap', 'saving']);
      const keep = Object.fromEntries(Object.entries(dlMap).slice(-20)); // bounded
      await chrome.storage.session.set({ dlMap: { ...keep, [nid]: downloadId }, saving: { ...saving, [downloadId]: m.id } });
      await notify(nid, `From ${info.from}`, m.copied
        ? 'Image copied. Paste it, or click to show the file.'
        : `${what} saved to Downloads/ClipBridge. Click to show it.`);
      await update('attempts', {}, ({ [m.id]: _n, ...rest }) => rest);
      await pushLog(`Received a ${info.kind} from ${info.from}`);
    } catch (e) {
      await toOffscreen({ type: 'release', id: m.id });
      await pushLog(`Couldn't save an incoming file: ${e?.message || e}`);
      await notify(`lost-${m.id}`, `Couldn't save ${what}`, 'Open ClipBridge and save it from the list.');
    }
    return;
  }

  await pushLog(`Couldn't fetch an incoming clip: ${m.error}`);
  if (m.auth) { await dropSeen([m.id]); await markSignedOut(m.error); return; }
  const { attempts = {} } = await chrome.storage.local.get('attempts');
  const n = (attempts[m.id] || 0) + 1;
  await update('attempts', {}, (a) => ({ ...a, [m.id]: n }));
  if (m.transient && n < MAX_ATTEMPTS) await dropSeen([m.id]); // the next poll picks it up again
  else await notify(`lost-${m.id}`, `Couldn't get ${info.name}`, 'Open ClipBridge and save it from the list.');
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!['complete', 'interrupted'].includes(delta.state?.current)) return;
  const { saving = {} } = await chrome.storage.session.get('saving');
  const clipId = saving[delta.id];
  if (!clipId) return;
  const { [delta.id]: _done, ...rest } = saving;
  await chrome.storage.session.set({ saving: rest });
  await toOffscreen({ type: 'release', id: clipId }); // frees the decrypted copy
});

/** "Save" on a file in the popup's history. Runs here so a big download survives the popup closing. */
async function saveFromHistory(id) {
  D.checkId(id);
  const clip = (await D.listClips(PAGE_SIZE)).find((c) => c.id === id);
  if (!clip) throw new D.PermanentError('That clip no longer exists', 404);
  const opened = await D.openClip(await D.getKeys(), clip);
  if (!opened) throw new C.DecryptError("Can't unlock this clip");
  await startReceive(clip, opened, false);
}

// ================================================================ sending

let queue = Promise.resolve();
const enqueue = (job) => (queue = queue.then(job).catch((e) => { console.warn('send:', e); return 'skipped'; }));

async function reportSendError(e, what) {
  await setState({ lastHash: null }); // allow a retry
  if (e instanceof D.AuthError) { await markSignedOut(e.message); return; }
  if (e instanceof D.NoKeyError) return;
  await pushLog(`${what} not sent: ${e?.message || e}`);
  await notify('err', `${what} not sent`, e?.message || 'Check your connection');
}

const hasWaiting = async () => (await S.allQueued()).some((r) => r.state === 'waiting');

/** No connection: hold it in the outbox and send it when there is one. */
async function holdForLater(blob, extra) {
  await S.queueWaiting(blob, extra);
  await pushLog('Waiting to send: no connection');
  await notify('held', 'Waiting to send', "ClipBridge will send it when you're back online.", true);
}

const textBlob = (text) => new Blob([text], { type: 'text/plain' });

/**
 * Sends text now, or queues it. Anything already waiting goes first, so clips arrive in the order
 * you copied them. Returns 'sent', 'queued' or 'skipped'.
 */
async function deliverText(text, hash) {
  await touchNow();
  if (await hasWaiting()) {
    await holdForLater(textBlob(text), { kind: 'text' });
    flushOutbox(true);
    return 'queued';
  }
  try {
    await D.sendText(await D.getKey(), text, await D.identity(), hash);
    await pushLog('Sent a clip');
    return 'sent';
  } catch (e) {
    if (e instanceof D.TransientError) { await holdForLater(textBlob(text), { kind: 'text' }); return 'queued'; }
    throw e;
  }
}

/** [force] = you asked for this one (menu or shortcut): sent even if paused or identical to the last. */
function sendLocalText(text, force = false) {
  return enqueue(async () => {
    const st = await getState();
    if (!text || !st.authOk || !st.keyB64 || (!st.autoSend && !force)) return 'skipped';
    const hash = await D.sha256Text(text);
    if (!force && hash === st.lastHash) return 'skipped'; // it's the clip we just received
    await setState({ lastHash: hash });
    try { return await deliverText(text, hash); }
    catch (e) { await reportSendError(e, 'Clip'); return 'skipped'; }
  });
}

function sendLocalImage(dataUrl, force = false) {
  return enqueue(async () => {
    const st = await getState();
    if (!st.authOk || !st.keyB64 || (!st.autoSend && !force)) return 'skipped';
    if (!force && Date.now() < (st.suppressImageUntil || 0)) return 'skipped'; // copied from our own history
    const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] || 'image/png';
    const raw = await (await fetch(dataUrl)).blob();
    const blob = raw.type === mime ? raw : new Blob([raw], { type: mime });
    const hash = await D.sha256Blob(blob);
    if (!force && hash === st.lastHash) return 'skipped';
    await setState({ lastHash: hash });
    await touchNow();
    const name = `image-${Date.now()}.${(mime.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
    try {
      if (await hasWaiting()) { await holdForLater(blob, { name }); flushOutbox(true); return 'queued'; }
      await D.sendBlob(await D.getKey(), blob, name, await D.identity());
      await pushLog('Sent a clip');
      return 'sent';
    } catch (e) {
      if (e instanceof D.TransientError) { await holdForLater(blob, { name }); return 'queued'; }
      await reportSendError(e, 'Image');
      return 'skipped';
    }
  });
}

/** Text typed into the popup. An explicit choice: sends even if it's identical to the last clip. */
function sendTypedText(text) {
  return new Promise((resolve, reject) => enqueue(async () => {
    try {
      const st = await getState();
      if (!st.authOk) throw new D.AuthError('Sign in first');
      if (!text.trim()) throw new Error('Nothing to send');
      const hash = await D.sha256Text(text);
      const result = await deliverText(text, hash);
      await setState({ lastHash: hash }); // copying the same text next won't send it twice
      resolve({ ok: true, queued: result === 'queued' });
    } catch (e) {
      if (e instanceof D.AuthError) await markSignedOut(e.message);
      reject(e);
    }
  }));
}

/** Files the popup put in the outbox: the offscreen page encrypts and uploads them one by one. */
async function sendQueuedFiles(ids) {
  const st = await getState();
  if (!st.authOk) throw new D.AuthError('Sign in first');
  if (!st.keyB64) throw new D.NoKeyError();
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id.length <= 64)) throw new Error('Bad request');
  await touchNow();
  return toOffscreen({ type: 'upload', ids, keyB64: st.keyB64, who: await D.identity() });
}

/** Sends whatever is waiting and due. [now] skips the back-off (the network just came back). */
let flushing = false;
async function flushOutbox(now = false) {
  if (flushing) return;
  flushing = true;
  try {
    const st = await getState();
    if (!st.authOk || !st.keyB64) return;
    const due = [];
    for (const r of (await S.allQueued()).sort((a, b) => a.at - b.at)) {
      if (Date.now() - r.at > OUTBOX_MAX_AGE) {
        await S.dropQueued(r.id);
        await notify(`old-${r.id}`, 'Gave up sending', `${r.name || 'A text clip'} waited for more than 3 days.`);
      } else if (r.state === 'waiting' && (now || r.nextTryAt <= Date.now())) due.push(r.id);
    }
    if (due.length) await toOffscreen({ type: 'upload', ids: due, keyB64: st.keyB64, who: await D.identity() });
  } catch (e) {
    console.warn('outbox:', e);
  } finally {
    flushing = false;
  }
}
self.addEventListener('online', () => flushOutbox(true));

/** Progress reports from the offscreen page, kept so a reopened popup can show them again. */
const transferWrites = { chain: Promise.resolve() };
function recordProgress(p) {
  transferWrites.chain = transferWrites.chain.then(async () => {
    const { transfers = {} } = await chrome.storage.session.get('transfers');
    if (p.state === 'sending') {
      transfers[p.id] = { name: p.name, size: p.size, sent: p.sent, total: p.total, at: Date.now() };
    } else {
      delete transfers[p.id];
    }
    await chrome.storage.session.set({ transfers });
    if (p.state === 'done') {
      await pushLog(`Sent a file (${Math.round((p.size || 0) / 1024)} KB)`);
      await touchNow();
      if (p.size >= 5 * 1024 * 1024) await notify(`sent-${p.id}`, 'Sent to your other devices', p.name);
      notified.delete('held');
    } else if (p.state === 'waiting') {
      await pushLog(`Waiting to send: ${p.error}`);
      if (p.auth) await markSignedOut(p.error);
      else await notify('held', 'Waiting to send', "ClipBridge will send it when you're back online.", true);
    } else if (p.state === 'failed') {
      await pushLog(`File not sent: ${p.error}`);
      await notify(`fail-${p.id}`, `${p.name} not sent`, p.error || 'Check your connection');
    }
  }).catch((e) => console.warn('progress:', e));
}

async function deleteOne(id) {
  await D.deleteClip(D.checkId(id));
  const { snapshot = [] } = await chrome.storage.session.get('snapshot');
  await chrome.storage.session.set({ snapshot: snapshot.filter((c) => c.id !== id) });
  await setState({ lastHash: null }); // the same thing can be sent again
  await pushLog('Deleted a clip');
  await touchNow();
}

/** Enforces the pin cap, then flips the flag. Errors surface to whoever asked (usually the popup). */
async function pinClip(id, pinned) {
  if (pinned) {
    const all = await D.listClips(100);
    if (all.filter((c) => c.pinned).length >= MAX_PINS) throw new Error(`You can pin up to ${MAX_PINS} clips. Unpin one first.`);
  }
  await D.setPinned(id, pinned);
  const { snapshot = [] } = await chrome.storage.session.get('snapshot');
  await chrome.storage.session.set({ snapshot: snapshot.map((c) => (c.id === id ? { ...c, pinned } : c)) });
  await pushLog(`Clip ${pinned ? 'pinned' : 'unpinned'}`);
  await touchNow();
}

// ================================================================ messages
// Only our own extension pages can talk to us (no externally_connectable, and a sender check).

const OFFSCREEN_PAGE = chrome.runtime.getURL(OFFSCREEN_URL);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg?.target === 'progress' && sender.url === OFFSCREEN_PAGE) { recordProgress(msg); return; }
  if (msg?.target === 'incoming' && sender.url === OFFSCREEN_PAGE) { onIncoming(msg).catch((e) => console.warn('incoming:', e)); return; }
  if (msg?.target !== 'bg') return;
  const reply = (p) => { p.then((v) => sendResponse(v ?? { ok: true }), (e) => sendResponse({ ok: false, error: e?.message || String(e) })); return true; };
  switch (msg.type) {
    case 'tick': pollDrive(); return;
    case 'local-text': sendLocalText(msg.value); return;
    case 'local-image': sendLocalImage(msg.value); return;
    case 'image-too-big':
      notify('big', 'Large image not sent automatically', 'Open ClipBridge and paste it there to send it.', true);
      return;
    case 'sign-in': return reply(signIn().then((email) => ({ ok: true, email })));
    case 'sign-out': return reply(signOut());
    case 'send-text': return reply(sendTypedText(String(msg.text ?? '')));
    case 'cancel-queued': return reply(S.dropQueued(String(msg.id ?? '')));
    case 'send-files': return reply(sendQueuedFiles(msg.ids));
    case 'delete-clip': return reply(deleteOne(msg.id));
    case 'save-clip': return reply(saveFromHistory(msg.id));
    case 'set-device-name': {
      const name = cleanDeviceName(msg.name);
      return reply(setState({ deviceName: name }).then(() => pushLog('Device name changed')).then(() => ({ ok: true, name })));
    }
    case 'get-token':
      // Only the offscreen page (which does the uploads) ever gets a token from here.
      if (sender.url !== OFFSCREEN_PAGE) return;
      return reply(D.getToken(false).then(
        (token) => ({ ok: true, token }),
        (e) => ({ ok: false, error: e?.message || String(e), transient: e instanceof D.TransientError }),
      ));
    case 'drop-token':
      if (sender.url !== OFFSCREEN_PAGE || typeof msg.token !== 'string') return;
      return reply(chrome.identity.removeCachedAuthToken({ token: msg.token }));
    case 'mark-hash': return reply(setState({ lastHash: msg.hash }));
    case 'suppress-image': return reply(setState({ suppressImageUntil: Date.now() + 10000 }));
    case 'save-key':
      return reply(getState().then((st) => setState({
        keyB64: msg.keyB64, keyCheck: msg.keyCheck, failCount: 0, nextPollAt: 0, seenIds: null,
        // Keys used before stay, so older and pinned clips can still be read on this computer.
        oldKeys: [...new Set([st.keyB64, ...(st.oldKeys || [])])].filter((k) => k && k !== msg.keyB64).slice(0, 3),
      }))
        .then(() => S.clearThumbs().catch(() => {}))
        .then(() => chrome.storage.session.remove(['snapshot', 'previews']))
        .then(setBadge).then(() => pushLog('Passphrase saved')));
    case 'set-auto-send': return reply(setState({ autoSend: !!msg.on }).then(setBadge));
    case 'set-receive': return reply(setState({ receive: !!msg.on }));
    case 'set-sync-mode': return reply(setState({ syncMode: normalizeMode(msg.mode) }));
    case 'set-pinned': return reply(pinClip(msg.id, !!msg.pinned));
    case 'get-debug-log': return reply(getState().then((s) => getLog(s)).then((text) => ({ ok: true, text })));
    case 'delete-all':
      return reply(D.deleteAll().then(() => setState({ seenIds: [], lastHash: null })).then(() => S.clearThumbs().catch(() => {}))
        .then(() => chrome.storage.session.remove(['snapshot', 'previews'])));
    case 'status':
      return reply((async () => {
        await touchNow();
        await setState({ nextPollAt: 0 }); // someone is looking: check now
        pollDrive();
        const s = await getState();
        const { deviceName = '' } = await chrome.storage.local.get('deviceName');
        return {
          authOk: s.authOk, email: s.email, hasKey: !!s.keyB64, keyCheck: s.keyCheck, autoSend: s.autoSend, syncMode: s.syncMode,
          receive: s.receive, shortcuts: await chrome.commands.getAll(),
          deviceName, defaultDeviceName: D.defaultDeviceLabel(), version: chrome.runtime.getManifest().version,
        };
      })());
  }
});

// ================================================================ right-click menu

function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'cb-selection', title: 'Send selected text to phone', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'cb-link', title: 'Send link to phone', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'cb-page', title: 'Send this page to phone', contexts: ['page'] });
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const text =
    info.menuItemId === 'cb-selection' ? info.selectionText :
    info.menuItemId === 'cb-link' ? info.linkUrl :
    info.menuItemId === 'cb-page' ? (tab?.url || info.pageUrl) : null;
  if (text) sendLocalText(text, true); // an explicit choice: sends even when auto-send is paused
});

// ================================================================ keyboard shortcuts

chrome.commands.onCommand.addListener(async (command) => {
  const st = await getState();
  if (command === 'toggle-auto-send') {
    await setState({ autoSend: !st.autoSend });
    await setBadge();
    await notify('toggle', st.autoSend ? 'Auto-send paused' : 'Auto-send on', st.autoSend ? 'Copies stay on this computer.' : 'Copies go to your other devices.');
  } else if (command === 'send-clipboard') {
    if (!st.authOk || !st.keyB64) { await notify('setup', 'Finish setting up ClipBridge', 'Click the ClipBridge icon in the toolbar.'); return; }
    const item = (await toOffscreen({ type: 'read-clipboard' }))?.item;
    if (!item) { await notify('shortcut', 'Nothing to send', 'The clipboard is empty.'); return; }
    const result = await (item.kind === 'text' ? sendLocalText(item.value, true) : sendLocalImage(item.value, true));
    if (result === 'sent') await notify('shortcut', 'Clipboard sent', 'It is on its way to your other devices.');
  }
});

// ================================================================ lifecycle

async function boot() {
  await setBadge();
  await ensureOffscreen();
  chrome.alarms.create('keepalive', { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => { setupMenus(); boot(); });
// A browser restart cancels whatever was running; boot() makes a new hidden page, which requeues it.
chrome.runtime.onStartup.addListener(() => { boot(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'keepalive') ensureOffscreen().then(() => flushOutbox()); });
