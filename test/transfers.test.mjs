import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm, symlink, link, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { registerTransfers, DELIVERY_ROUTE, UPLOAD_ROUTE, MAX_DOWNLOAD, MAX_UPLOAD } from '../lib/transfers.js';
import { DEVICE_ID, SECURE_CHANNEL } from '../lib/security.js';
import { listenLoopback } from './loopback.mjs';

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-file-test-'));
  const cwd = join(temp, 'repo');
  await mkdir(cwd);
  const state = {
    cwd, temp, paired: true, encrypted: true, uploads: [],
    event: { type: 'deliverables/presented', seq: 9, data: { turn: 1, callId: 'c', files: [{ path: 'output.bin' }] } },
  };
  const routes = new Map();
  const lifetime = new AbortController();
  registerTransfers(r => routes.set(r.path, r.handler), lifetime.signal, () => state.service, async ({ sessionId }) => {
    if (sessionId !== 's1') throw Error('invalid ' + cwd);
    return { cwd: state.cwd, event: state.event };
  });
  const server = createServer((req, res) => {
    // Only this isolated test harness sets these symbols. The SDK relay test uses real pairing.
    if (state.encrypted) req[SECURE_CHANNEL] = true;
    if (state.paired) req[DEVICE_ID] = 'd';
    routes.get(req.url.split('?')[0])(req, res);
  });
  t.after(async () => {
    lifetime.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(temp, { recursive: true, force: true });
  });
  await listenLoopback(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  state.base = base;
  state.read = (options = {}) => fetch(base + DELIVERY_ROUTE, { method: 'POST',
    body: JSON.stringify({ mode: 'info', sessionId: 's1', index: 0, seq: 9, ...options }) });
  state.upload = (name, body = Buffer.from('body')) => fetch(base + UPLOAD_ROUTE + '?' +
    new URLSearchParams({ sessionId: 's1', name }), { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } });
  return state;
}

test('files require an encrypted paired device and an exact, append-only host declaration', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'output.bin'), 'test');
  f.paired = false;
  assert.equal((await f.read()).status, 401);
  f.paired = true; f.encrypted = false;
  assert.equal((await f.read()).status, 401);
  assert.equal((await f.upload('a.txt')).status, 401);
  f.encrypted = true;
  for (const query of [{ path: 'output.bin' }, { mode: 'open' }, { index: -1 }, { seq: 1.2 }, { extra: 'x'.repeat(4096) }]) {
    assert.equal((await f.read(query)).status, 400);
  }
  for (const query of [{ sessionId: 's2' }, { seq: 8 }, { index: 1 }]) {
    const res = await f.read(query);
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes(f.temp));
  }
  f.event.surfaceOp = 'replace';
  assert.equal((await f.read()).status, 404);
  f.event.surfaceOp = 'append';
  f.event.type = 'assistant/message';
  assert.equal((await f.read()).status, 404);
});

test('delivery excludes traversal, non-files, links, aliases and foreign roots', async t => {
  const f = await fixture(t);
  const outside = join(f.temp, 'secret');
  await writeFile(outside, 'private');
  await link(outside, join(f.cwd, 'hardlink'));
  await symlink(f.temp, join(f.cwd, 'external'), 'junction');
  await mkdir(join(f.cwd, 'folder'));
  for (const path of ['../secret', outside, 'folder', './', 'hardlink', 'external/secret', '//server/share', 'x:stream']) {
    f.event.data.files = [{ path }];
    const res = await f.read();
    assert.equal(res.status, 403, path);
    assert.deepEqual(await res.json(), { error: 'outside_workspace' });
  }
});

test('metadata guards changes, full stream is exact, preview bounded, empty and large files handled', async t => {
  const f = await fixture(t);
  const path = join(f.cwd, 'output.bin');
  const bytes = randomBytes(3 * 1024 * 1024 + 9);
  await writeFile(path, bytes);
  const info = await (await f.read()).json();
  assert.equal(info.name, 'output.bin');
  assert.equal(info.size, bytes.length);
  assert.equal(info.maxDownload, MAX_DOWNLOAD);
  assert.match(info.version, /^[a-f0-9]{64}$/);
  const read = (mode, version = info.version) => f.read({ mode, version });
  const preview = await read('preview');
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.ok(Buffer.from(await preview.arrayBuffer()).equals(bytes.subarray(0, 256 * 1024)));
  assert.ok(Buffer.from(await (await read('download')).arrayBuffer()).equals(bytes));
  assert.equal((await f.read({ mode: 'download' })).status, 409);
  await truncate(path, 0);
  assert.equal((await read('preview')).status, 409);
  const empty = await read('download', (await (await f.read()).json()).version);
  assert.equal(empty.status, 200);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);
  await truncate(path, MAX_DOWNLOAD + 1);
  assert.equal((await read('download', (await (await f.read()).json()).version)).status, 413);
});

test('uploads require native support, safe names and exact acknowledged lengths', async t => {
  const f = await fixture(t);
  assert.equal((await f.upload('f')).status, 501);
  f.service = { async uploadStream({ data, name, sessionId }) {
    assert.equal(sessionId, 's1');
    let bytes = 0;
    for await (const chunk of data) bytes += chunk.length;
    if (name === 'error') throw Error(f.cwd);
    return { receiptId: String(f.uploads.push(name)), file: { name, bytes: name === 'mismatch' ? 2 : bytes } };
  } };
  for (const name of ['..', 'one/two', 'x\\y', 'bad\n', 'd:foo', '']) assert.equal((await f.upload(name)).status, 400);
  for (const id of ['1', '2']) {
    const res = await f.upload('数据 1.csv');
    assert.deepEqual(await res.json(), { sessionId: 's1', receiptId: id, name: '数据 1.csv', bytes: 4 });
  }
  assert.equal((await f.upload('mismatch')).status, 502);
  const error = await f.upload('error');
  assert.equal(error.status, 422);
  assert.ok(!(await error.text()).includes(f.temp));
  const oversized = await new Promise((resolve, reject) => {
    request(f.base + UPLOAD_ROUTE + '?sessionId=s1&name=large', { method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': MAX_UPLOAD + 1 } },
    res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(oversized, 413);
});

test('disconnect cancels an ongoing upload before any receipt can be issued', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  let started, cancelled;
  const receiving = new Promise(resolve => { started = resolve; });
  const aborted = new Promise(resolve => { cancelled = resolve; });
  f.service = { async uploadStream({ data, signal }) {
    signal.addEventListener('abort', () => cancelled(), { once: true });
    for await (const _ of data) started();
    throw Error('no receipt for a partial upload');
  } };
  const req = request(f.base + UPLOAD_ROUTE + '?sessionId=s1&name=partial', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' },
  });
  req.on('error', () => {});
  t.after(() => req.destroy());
  req.write(Buffer.alloc(16384));
  await receiving;
  req.destroy();
  await aborted;
});
