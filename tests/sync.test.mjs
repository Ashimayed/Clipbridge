// The extension's sync logic (drive.js) against a stand-in for Google Drive kept in memory.
// Run: node --test tests/
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const files = new Map();
let n = 0;
let offline = false;
const stored = {};
globalThis.chrome = {
  identity: { getAuthToken: async () => ({ token: 't' }), removeCachedAuthToken: async () => {} },
  storage: { local: { get: async () => ({ ...stored }), set: async (p) => Object.assign(stored, p) } },
};
const json = (o) => new Response(JSON.stringify(o), { status: 200 });
globalThis.fetch = async (url, o = {}) => {
  if (offline) throw new TypeError('network');
  const u = new URL(url);
  if (u.pathname.startsWith('/upload/')) {
    const meta = JSON.parse((await o.body.text()).split('\r\n\r\n')[1].split('\r\n--')[0]);
    const id = 'fileid' + String(++n).padStart(8, '0');
    files.set(id, { id, ...meta, size: '1', createdTime: new Date(Date.now() - 60_000 + n).toISOString() });
    return json({ id });
  }
  if (o.method === 'DELETE') { files.delete(u.pathname.split('/').pop()); return new Response(null, { status: 204 }); }
  // two files per page, to exercise paging
  const all = [...files.values()].sort((a, b) => b.createdTime.localeCompare(a.createdTime));
  const from = Number(u.searchParams.get('pageToken') || 0);
  const size = Math.min(Number(u.searchParams.get('pageSize')), 2);
  return json({ files: all.slice(from, from + size), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) });
};

const D = await import('../chrome-extension/drive.js');
const C = await import('../chrome-extension/crypto.js');
const key = await C.importKey(new Uint8Array(32));
const who = { deviceId: 'phone', deviceLabel: 'Phone' };
const send = (name, batch) => D.sendBlob(key, new Blob(['x']), name, who, undefined, { batch });

beforeEach(() => { files.clear(); offline = false; });

test('only the newest 10 single clips are kept', async () => {
  for (let i = 0; i < 15; i++) await send(`f${i}`, false);
  assert.equal(files.size, 10);
});

test('files sent together all survive, more than 10 included', async () => {
  for (let i = 0; i < 15; i++) await send(`f${i}`, true);
  await send('later single', false);
  assert.equal(files.size, 16);
});

test('listing follows Drive pages', async () => {
  for (let i = 0; i < 7; i++) await send(`f${i}`, false);
  assert.equal((await D.listClips(100)).length, 7);
  assert.equal((await D.listClips(3)).length, 3);
});

test('a clip sealed with an earlier passphrase opens with the old key', async () => {
  await send('old.txt', false);
  const clip = (await D.listClips(1))[0];
  const newer = { b64: 'new', key: await C.importKey(new Uint8Array(32).fill(9)) };
  assert.equal(await D.openClip([newer], clip), null);
  const opened = await D.openClip([newer, { b64: 'old', key }], clip);
  assert.equal(opened.header.name, 'old.txt');
});

test('no connection is reported as temporary, so the send can be queued', async () => {
  offline = true;
  await assert.rejects(D.sendText(key, 'hi', who), D.TransientError);
});
