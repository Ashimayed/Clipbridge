// Small IndexedDB helper shared by the popup, the offscreen page and the background worker
// (they all share this extension's private origin; no web page or other extension can read it).
//   outbox: files and text waiting to be encrypted and sent. Handing them over through here lets an
//           upload keep going after the popup closes, and lets it wait for a connection.
//           Removed as soon as each is sent.
//   thumbs: small downscaled previews of image clips, so the list doesn't re-download images every
//           time it opens. Cleared on sign-out, passphrase change and "Delete all clips".

const DB = 'clipbridge';
let dbp = null;

function open() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('outbox', { keyPath: 'id' });
        r.result.createObjectStore('thumbs');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => { dbp = null; reject(r.error); };
    });
  }
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// ------------------------------------------------------------------ outbox
// Everything waiting to be sent. A record is { id, kind: 'file'|'text', blob, name, type, size, at,
// state: 'sending'|'waiting', batch, attempts, nextTryAt }.

export const MAX_QUEUED = 50;

const record = (blob, extra) => ({
  id: crypto.randomUUID(), blob, name: '', type: blob.type || '', size: blob.size, at: Date.now(),
  kind: 'file', state: 'sending', batch: false, attempts: 0, nextTryAt: 0, ...extra,
});

async function putAll(records) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction('outbox', 'readwrite');
    const s = t.objectStore('outbox');
    for (const r of records) s.put(r);
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** Queues files about to be sent; returns their outbox ids, in order. */
export async function queueFiles(files) {
  const batch = files.length > 1;
  const records = [...files].map((f) => record(f, { name: f.name || '', batch }));
  await putAll(records);
  return records.map((r) => r.id);
}

/** Holds something that could not be sent (no connection) until it can be. Oldest make room. */
export async function queueWaiting(blob, extra = {}) {
  const all = await allQueued();
  const overflow = all.sort((a, b) => a.at - b.at).slice(0, Math.max(0, all.length + 1 - MAX_QUEUED));
  for (const r of overflow) await dropQueued(r.id);
  const r = record(blob, { state: 'waiting', batch: true, ...extra });
  await putAll([r]);
  return r.id;
}

export const takeQueued = (id) => tx('outbox', 'readonly', (s) => s.get(id));
export const allQueued = () => tx('outbox', 'readonly', (s) => s.getAll());
export const dropQueued = (id) => tx('outbox', 'readwrite', (s) => s.delete(id));
export const clearQueue = () => tx('outbox', 'readwrite', (s) => s.clear());

/** Changes some fields of a queued record; does nothing if it is gone (cancelled or sent). */
export async function updateQueued(id, patch) {
  const r = await takeQueued(id);
  if (r) await putAll([{ ...r, ...patch }]);
}

// ------------------------------------------------------------------ thumbnails

export const getThumb = (clipId) => tx('thumbs', 'readonly', (s) => s.get(clipId));
export const putThumb = (clipId, blob) => tx('thumbs', 'readwrite', (s) => s.put(blob, clipId));
export const clearThumbs = () => tx('thumbs', 'readwrite', (s) => s.clear());

/** Forgets previews of clips that are no longer in Drive. */
export async function keepThumbs(clipIds) {
  const keep = new Set(clipIds);
  const keys = await tx('thumbs', 'readonly', (s) => s.getAllKeys());
  const gone = keys.filter((k) => !keep.has(k));
  if (gone.length) await tx('thumbs', 'readwrite', (s) => { gone.forEach((k) => s.delete(k)); });
}

/** A small preview (longest side 128 px, WebP) of an image, or null if it can't be decoded. */
export async function makeThumb(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 128 / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close();
    return await canvas.convertToBlob({ type: 'image/webp', quality: 0.7 });
  } catch { return null; }
}
