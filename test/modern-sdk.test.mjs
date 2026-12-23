import { decodePairingTestLink } from './pairing-fixture.mjs';
import { secureRequest } from './secure-client.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, get as httpGet } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { createModernAdapter, assistantBaseline } from '../lib/modern.js';
import { createSecurity, RELAY_REQUEST, SECURE_CHANNEL } from '../lib/security.js';
import * as plugin from '../lib/index.js';
import { fetchCompatiblePort, listenLoopback } from './loopback.mjs';

// Explicit isolated SDK fixture; no auto-discovery of installed apps or user data.
const runtime = process.env.DSH_TEST_RUNTIME;
const backend = process.env.DSH_RELAY_BACKEND;
if (runtime && !existsSync(runtime)) throw new Error('DSH_TEST_RUNTIME must point to an isolated SDK directory');
const sdk = p => import(pathToFileURL(join(runtime, p, 'lib/index.js')).href);
const metadata = p => import(pathToFileURL(join(runtime, p, 'lib/typert.host.js')).href);
const untilAbort = signal => signal.aborted ? Promise.resolve() : new Promise(r => signal.addEventListener('abort', r, { once: true }));

const version = runtime && JSON.parse(readFileSync(join(runtime, 'dsh/package.json'), 'utf8')).version;
const newer = version?.startsWith('0.3.');
test('plugin manifest passes the DSH compatibility check without an exemption', { skip: !runtime }, async () => {
  const boot = await sdk('dsh-app-boot');
  if (!boot.evaluatePluginCompatibility) {
    assert.ok(!newer, 'expected the 0.3 compatibility checker');
    return;
  }
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(boot.evaluatePluginCompatibility(manifest), undefined);
});

test('real Gateway + generated schemas: mobile RPC, history, WS, interactions and peer cleanup', { skip: !runtime && 'Set DSH_TEST_RUNTIME to an isolated SDK directory', timeout: 15000 }, async t => {
  const { Context } = await sdk('cordis');
  const { TypertRemoteService } = await sdk('dsh-typert-protocol');
  const { Peer } = await sdk('dsh-client-connection');
  const { AssistantStreamAccumulator } = await sdk('dsh-llm');
  const accumulated = new AssistantStreamAccumulator();
  accumulated.push({ time: 1000, chunk: { type: 'text-delta', index: 0, text: 'before ' } });
  accumulated.push({ time: 1001, chunk: { type: 'text-delta', index: 0, text: 'reconnect' } });
  assert.equal(assistantBaseline({ startedAfterSeq: 2, stream: accumulated.snapshot() }).text, 'before reconnect');
  const ctx = new Context();
  const temp = mkdtempSync(join(tmpdir(), 'dsh-modern-'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(temp, { recursive: true, force: true }); });
  ctx.plugin((await sdk('dsh-typert-registry')).default);
  ctx.plugin((await sdk('dsh-api-remote-access')).default);
  ctx.plugin((await sdk('dsh-api-gateway')).default, { websocketHeartbeatIntervalMs: 20000, streamInboxBytes: 1024 * 1024 });
  const registered = ['dsh-api-session-controller', 'dsh-api-workspace-controller', 'dsh-agent-preset-registry'];
  if (newer) registered.push('dsh-api-settings-controller');
  for (const p of registered) ctx.typert.register((await metadata(p)).TYPERT);
  const calls = [];
  const durable = [0, 1, 2].map(seq => ({ type: 'user/message', seq, time: 1000 + seq, data: { content: [{ type: 'text', text: 'message ' + seq }] } }));
  class Sessions extends TypertRemoteService {
    constructor(c) { super(c, 'sessionController', { namespace: 'session' }); }
    list(request) { calls.push({ method: 'list', request, principal: this.ctx.invocation.peer.principal }); return { items: [{ sessionId: 's1', updatedAt: 1002, running: false, blank: false }] }; }
    create() { calls.push({ method: 'create' }); return { sessionId: 's1' }; }
    fork(request) { calls.push({ method: 'fork', request }); return { sessionId: 'forked' }; }
    prompt(request) { calls.push({ method: 'prompt', request }); return { accepted: true }; }
    state() { return { cursor: 2, running: true, active: true, pendingInput: [], queue: [
      { id: 'm1', placement: 'queued', rpcId: 'req-test', content: [{ type: 'text', text: 'hello' }] },
    ] }; }
    updateQueue(request) { calls.push({ method: 'updateQueue', request }); return { accepted: true }; }
    modelCatalog() { calls.push({ method: 'modelCatalog' }); return { default: { provider: 'test', model: 'test' }, routableProviders: ['test'], groups: [], failures: [] }; }
    projections(request) { calls.push({ method: 'projections', request }); return { kind: 'sequenced', asOfSeq: 2, values: { modelSelection: { next: { provider: 'offline', model: 'custom' } } } }; }
    page(request) { calls.push({ method: 'page', request }); return { records: durable.filter(e => e.seq < request.beforeSeq).map(event => ({ type: 'event', event })), hasMore: false }; }
    async *follow(request, signal) {
      yield { type: 'snapshot', cursor: 2, records: [{ type: 'event', event: durable[2] }], hasMore: true, projections: { asOfSeq: 2, values: { title: 'SDK fixture' } } };
      if (request.assistantStream) {
        yield { type: 'assistant-stream', frame: { type: 'chunk', time: 1003, chunk: { type: 'text-delta', text: 'live' } } };
        yield { type: 'event', event: { ...durable[2], seq: 3 } };
      }
      await untilAbort(signal);
    }
  }
  class Workspaces extends TypertRemoteService {
    constructor(c) { super(c, 'workspaceController', { namespace: 'workspace' }); }
    async *follow(signal) { yield { type: 'baseline', value: { items: [], archivedSessionIds: [] } }; await untilAbort(signal); }
  }
  ctx.plugin(Sessions); ctx.plugin(Workspaces);
  if (newer) ctx.plugin(class extends TypertRemoteService {
    constructor(c) { super(c, 'modelController', { namespace: 'models' }); }
    catalog() { calls.push({ method: 'catalog' }); return { default: { provider: 'test', model: 'test' }, routableProviders: ['test'], groups: [], failures: [] }; }
  });
  const activePeers = new Set();
  // Real scoped Peers, but no browser authentication process or user home.
  const connection = { createPeer(options) {
    const p = new Peer(ctx, options); activePeers.add(p);
    p.signal.addEventListener('abort', () => activePeers.delete(p)); return p;
  }};
  let deliver;
  const remoteEvents = [];
  const stopEvents = ctx.typertGateway.registerRemoteEvents(async function* (signal) {
    while (!signal.aborted) {
      if (!remoteEvents.length) await Promise.race([new Promise(r => { deliver = r; }), untilAbort(signal)]);
      while (remoteEvents.length) yield remoteEvents.shift();
    }
  }, {});
  t.after(stopEvents);
  const exact = new Map(), upgrades = new Map();
  const register = route => (route.kind === 'upgrade' ? upgrades : exact).set(route.path, route);
  const security = createSecurity(temp, register);
  const bridge = createModernAdapter({ typertGateway: ctx.typertGateway, connection, webServer: { prefixes: new Map() } }, register);
  t.after(async () => { security.dispose(); await bridge.dispose(); });
  const server = createServer((req, res) => {
    if (!req.url.startsWith('/local/')) { req[RELAY_REQUEST] = true; req[SECURE_CHANNEL] = true; }
    else req.url = req.url.slice(6);
    if (!security.authorize(req)) { res.writeHead(401); res.end(); return; }
    security.track(req, res);
    const route = exact.get(new URL(req.url, 'http://localhost').pathname);
    if (!route) { res.writeHead(404); res.end(); return; }
    void route.handler(req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    req[RELAY_REQUEST] = true; req[SECURE_CHANNEL] = true;
    if (!security.authorize(req)) { socket.destroy(); return; }
    security.track(req, socket); upgrades.get(req.url)?.handler(req, socket, head);
  });
  await listenLoopback(server);
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const http = async (path, body, token, extra = {}) => {
    const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extra }, body: JSON.stringify(body) });
    return { status: response.status, body: response.status === 401 ? null : await response.json() };
  };
  async function pair(deviceId) {
    const ticket = security.generatePairTicket().ticket;
    const proof = { 'X-DSH-Pairing-Secret': randomBytes(32).toString('hex') };
    assert.equal((await http('/api/remote-access/pair/request', { deviceId, ticket }, undefined, proof)).body.state, 'pending');
    await http('/local/api/remote-access/pair/respond', { deviceId, outcome: 'approve' });
    return (await http('/api/remote-access/pair/claim', { deviceId }, undefined, proof)).body.token;
  }
  const token = await pair('a');
  assert.match(token, /^[a-f0-9]{64}$/);
  const rpc = async (method, payload = {}, auth = token) => {
    const response = await http('/api/' + method, { type: 'client-request', rpcId: 'req-test', method, payload }, auth);
    if (response.status === 200) assert.equal(response.body.result.ok, true, JSON.stringify(response.body));
    return response.body?.result.value;
  };
  assert.equal((await rpc('session.list')).items[0].sessionId, 's1');
  assert.equal(calls[0].principal.kind, 'owner');
  assert.equal((await rpc('session.create', { cwd: '/fixture' })).sessionId, 's1');
  assert.deepEqual(await rpc('workspace.list'), { items: [], archivedSessionIds: [] });
  const beforeCatalog = calls.length;
  assert.deepEqual(await rpc('session.models', {}), { current: { provider: 'test', model: 'test' }, routable: true, groups: [], failures: [] });
  assert.deepEqual(calls.slice(beforeCatalog), [{ method: newer ? 'catalog' : 'modelCatalog' }]);
  assert.deepEqual(await rpc('session.models', { sessionId: 's1' }), { current: { provider: 'offline', model: 'custom' }, routable: false, groups: [], failures: [] });
  assert.deepEqual(calls.at(-1), { method: 'projections', request: { sessionId: 's1' } });
  const history = await rpc('session.history', { sessionId: 's1', beforeSeq: 2 });
  assert.deepEqual(history.events.map(x => x.event.seq), [0, 1]);
  assert.equal(calls.find(x => x.method === 'page').request.throughSeq, 2);
  await rpc('session.prompt', { sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'hello' }] });
  assert.equal(calls.find(x => x.method === 'prompt').request.requestId, 'req-test');
  if (newer) {
    assert.equal((await rpc('host.describe')).capabilities.sessionFork, true);
    assert.deepEqual(await rpc('session.fork', { sessionId: 's1', atSeq: 1, origin: 'side' }),
      { sessionId: 'forked', queueState: 'pending' });
    assert.deepEqual(calls.find(x => x.method === 'fork').request, { sessionId: 's1', atSeq: 1 });
    assert.equal((await rpc('host.describe')).capabilities.promptQueue, true);
    assert.equal((await rpc('session.queue', { sessionId: 's1' })).items[0].rpcId, 'req-test');
    await rpc('session.updateQueue', { sessionId: 's1', itemId: 'm1', kind: 'remove' });
    assert.deepEqual(calls.at(-1).request, { sessionId: 's1', itemId: 'm1', action: { kind: 'remove' } });
  }
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/api/events.mux', { headers: { Authorization: 'Bearer ' + token } });
  t.after(() => socket.terminate());
  const frames = []; socket.on('message', data => frames.push(JSON.parse(data)));
  await once(socket, 'open');
  const waitFor = async predicate => {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 10)); }
    assert.fail('Timed out waiting for Host frame');
  };
  await waitFor(() => frames.some(f => f.payload.event?.type === 'assistant/chunk'));
  await waitFor(() => ctx.typertGateway.hasLiveClient());
  assert.ok(frames.some(f => f.payload.event?.data?.chunk?.text === 'live'));
  const actor = {};
  const sendInteraction = (event, request) => {
    const completion = Promise.withResolvers();
    remoteEvents.push({ event, request: { ...request, agent: actor },
      context: { value: ctx, subject: actor, agentId: 's1' },
      resolve: completion.resolve, reject: completion.reject });
    deliver?.(); return completion.promise;
  };
  const decision = sendInteraction('approval/request', { toolName: 'test', reason: 'fixture' });
  await waitFor(() => frames.some(f => f.payload.type === 'approval/requested'));
  const approval = frames.find(f => f.payload.type === 'approval/requested');
  const body = { type: 'client-response', rpcId: approval.rpcId, result: { ok: true, value: {
    sessionId: 's1', approvalId: approval.payload.approvalId, outcome: 'allowed-once',
  } } };
  const tokenB = await pair('b');
  assert.match(tokenB, /^[a-f0-9]{64}$/);
  assert.equal((await http('/api/respond', body, tokenB)).status, 403);
  assert.equal((await http('/api/respond', body, token)).status, 200);
  assert.deepEqual(await decision, { kind: 'result', value: 'allowed-once' });
  assert.equal((await http('/api/respond', body, token)).status, 403);
  const questionResult = sendInteraction('user-questions/request', { questions: [{ id: 'q1', question: 'Test?', options: [] }] });
  await waitFor(() => frames.some(f => f.payload.type === 'question/requested'));
  const question = frames.find(f => f.payload.type === 'question/requested');
  const answer = { answers: [{ id: 'q1', selected: [], custom: 'test' }] };
  assert.equal((await http('/api/respond', { type: 'client-response', rpcId: question.rpcId,
    result: { ok: true, value: { sessionId: 's1', answer } } }, token)).status, 200);
  assert.deepEqual(await questionResult, { kind: 'result', value: answer });
  const closed = once(socket, 'close');
  await http('/local/api/remote-access/pair/revoke', { deviceId: 'a' });
  await closed;
  await waitFor(() => activePeers.size === 0);
  assert.equal((await http('/api/session.list', { type: 'client-request', rpcId: 'x', method: 'session.list', payload: {} }, token)).status, 401);
});

test('actual WebServer/Connection: plugin mounting, native auth, relay RPC and hot-unload', { skip: (!runtime || !backend) && 'Set DSH_TEST_RUNTIME and DSH_RELAY_BACKEND', timeout: 15000 }, async t => {
  const { Context } = await sdk('cordis');
  const { HostConnectionService, ConnectionAuthentication } = await sdk('dsh-client-connection');
  const ctx = new Context();
  const home = mkdtempSync(join(tmpdir(), 'dsh-mount-'));
  const oldHome = process.env.DSH_HOME; process.env.DSH_HOME = home;
  t.after(async () => { await ctx.fiber.dispose(); if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; rmSync(home, { recursive: true, force: true }); });
  const webServer = (await sdk('dsh-host-webserver')).default;
  for (let attempt = 0; ; attempt++) {
    const mount = ctx.plugin(webServer, { host: '127.0.0.1', port: 0, compression: 'none' });
    await mount.await();
    if (fetchCompatiblePort(Number(new URL(ctx.webServer.getOrigin()).port))) break;
    await mount.dispose();
    if (attempt >= 19) throw new Error('Could not allocate a Fetch-compatible SDK port');
  }
  let browserPeer;
  if (newer) {
    await ctx.plugin(c => { new ConnectionAuthentication(c); }).await();
    await ctx.plugin({ inject: ['connection.authentication'], apply(c) {
      const connection = new HostConnectionService(c, ['browser.test']);
      browserPeer = connection.browserPeer;
      c['connection.authentication'].register({ authenticate: req => req.headers.cookie === 'fixture=browser' ? browserPeer : undefined });
    } }).await();
  } else {
    await ctx.plugin(c => { new HostConnectionService(c, ['browser.test'], { isAuthenticated: req => req.headers.cookie === 'fixture=browser', authenticateApi: () => undefined }); }).await();
  }
  ctx.plugin((await sdk('dsh-typert-registry')).default);
  ctx.plugin((await sdk('dsh-api-remote-access')).default);
  ctx.plugin((await sdk('dsh-api-gateway')).default, { websocketHeartbeatIntervalMs: 20000, streamInboxBytes: 1024 * 1024 });
  ctx.typert.register((await metadata('dsh-api-session-controller')).TYPERT);
  const { TypertRemoteService } = await sdk('dsh-typert-protocol');
  let received, submitted;
  ctx.plugin(class extends TypertRemoteService {
    constructor(c) { super(c, 'sessionController', { namespace: 'session' }); }
    async *follow(request, signal) {
      yield { type: 'snapshot', header: { id: 'relay-sdk', cwd: home, version: 1, createdAt: 1, isSeeded: false },
        cursor: 2, records: [], hasMore: true, projections: { asOfSeq: 2, values: {} } };
      await untilAbort(signal);
    }
    page(request) {
      assert.equal(request.address.sessionId, 'relay-sdk');
      assert.equal(request.beforeSeq, 2);
      return { records: [{ type: 'event', event: { type: 'deliverables/presented', seq: 1, time: 2,
        data: { turn: 1, callId: 'test', files: [{ path: 'result.txt' }] } } }], hasMore: false };
    }
    prompt(request) { submitted = request; return { accepted: true }; }
    list() { return { items: [{ sessionId: 'relay-sdk', updatedAt: 1, blank: false, running: false }] }; }
  });
  if (newer) {
    // Use the real staged-file service with an isolated receiver and an in-memory store.
    const agent = { id: 'relay-sdk', session: { header: {} } };
    ctx.provide('agents', { get: id => id === agent.id ? agent : undefined });
    ctx.provide('commands', { registerFileReceiptResolver: () => () => {} });
    ctx.provide('attachments', {
      isAttachmentError: () => false,
      async saveFileStream({ name, data }) {
        const chunks = [];
        for await (const chunk of data) chunks.push(chunk);
        received = Buffer.concat(chunks);
        return { attachmentId: 'sdk-file', name, bytes: received.length };
      },
    });
    const { FileUploads } = await sdk('dsh-client-file-upload');
    await ctx.plugin(FileUploads).await();
    writeFileSync(join(home, 'result.txt'), 'result over the relay');
  }
  const native = { kind: 'prefix', path: '/api', handler: (req, res, peer) => {
    const rejection = newer ? (peer === browserPeer ? undefined : 401) : ctx.connection.requestRejection(req);
    res.writeHead(rejection || 200); res.end(rejection ? 'unauthorized' : 'native browser');
  }};
  ctx.webServer.register(native);
  const staticRoute = { kind: 'exact', path: '/assets/test.js', auth: 'anonymous', handler: (_, res) => res.end('static') };
  ctx.webServer.register(staticRoute);
  // Match the desktop launcher's argv layout while mounting the plugin into the isolated SDK.
  const runtimeDir = join(runtime, '..', '..');
  const expectedVersion = JSON.parse(readFileSync(join(runtimeDir, 'desktop-runtime.json'), 'utf8')).release.version;
  const savedArgv = process.argv;
  process.argv = [...savedArgv.slice(0, 2), runtimeDir];
  t.after(() => { process.argv = savedArgv; });
  const mounted = ctx.plugin(plugin); await mounted.await();
  assert.ok(ctx.connection, 'native Connection service must be ready');
  assert.ok(ctx.typertGateway, 'native Gateway service must be ready');
  for (let i = 0; i < 100 && !ctx.webServer.exact.has('/api/session.list'); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(ctx.webServer.exact.has('/api/session.list'), 'modern adapter must mount with actual Cordis injection');
  const base = ctx.webServer.getOrigin();
  const get = (path, cookie) => new Promise((resolve, reject) => {
    httpGet(base + path, { headers: { Host: 'browser.test', Origin: 'http://browser.test', ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      let body = ''; res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, text: async () => body }));
    }).on('error', reject);
  });
  assert.equal((await get('/assets/test.js')).status, 200);
  assert.equal((await get('/api/session/list')).status, 401);
  assert.equal(await (await get('/api/session/list', 'fixture=browser')).text(), 'native browser');
  assert.equal(await (await get('/api/commands/list', 'fixture=browser')).text(), 'native browser');
  assert.equal((await get('/api/remote-access/pair/code/current', 'fixture=browser')).status, 426);
  const desktopHeaders = { Cookie: 'fixture=browser' };
  if (newer) {
    assert.equal((await fetch(base + '/api/remote-access/access/settings')).status, 401);
    assert.equal((await fetch(base + '/api/remote-access/pair/code/current')).status, 401);
    const disposeWs = ctx.webServer.registerUpgrade({
      path: '/api/test-native-upgrade', auth: 'required',
      handler: (_req, socket, _head, peer) => {
        const status = peer === browserPeer ? '204 No Content' : '403 Forbidden';
        socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
      },
    });
    const upgrade = cookie => new Promise((resolve, reject) => {
      httpGet(base + '/api/test-native-upgrade', { headers: {
        Host: 'browser.test', Connection: 'Upgrade', Upgrade: 'websocket', Cookie: cookie,
      } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(await upgrade(''), 401);
    assert.equal(await upgrade('fixture=browser'), 204);
    disposeWs();
    const discovery = await fetch(base + '/api/remote-access/discovery/info');
    assert.equal((await discovery.json()).error, 'discovery_expired');
    const untrusted = await fetch(base + '/api/remote-access/discovery/info', { headers: { Origin: 'http://untrusted.test' } });
    assert.equal(untrusted.status, 403);
  }
  // Phones reach the host only through the pinned TLS channel on the host port.
  const direct = base.replace(/^http/, 'ws') + '/api/remote-access/secure';
  const describe = await secureRequest(direct, '/api/host.describe', { method: 'POST', body: { type: 'client-request', rpcId: 'describe', method: 'host.describe' } });
  const description = describe.body.result.value;
  assert.equal(description.hostProtocol, 'typert');
  assert.equal(description.version, expectedVersion);
  assert.equal(description.hostVerified, true);
  assert.equal((await secureRequest(direct, '/api/session.list', { method: 'POST', body: {} })).status, 401);
  const { createRelayServer } = await import(pathToFileURL(join(backend, 'src/server.mjs')).href);
  const relay = createRelayServer({ registration: { enabled: true, database: ':memory:' }, allowInsecureLoopback: true });
  await listenLoopback(relay.server);
  t.after(() => relay.close());
  const relayUrl = `http://127.0.0.1:${relay.server.address().port}`;
  const post = async (url, body, token, extra = {}) => {
    const r = await fetch(url, { method: 'POST', headers: { ...desktopHeaders, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extra }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  assert.equal((await post(base + '/api/remote-access/relay/config', { enabled: true, serverUrl: relayUrl, allowInsecureLoopback: true })).body.ok, true);
  for (let i = 0; i < 100 && !relay.online.size; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(relay.online.size, 1);
  const hostId = [...relay.online.keys()][0];
  const viaRelay = relayUrl.replace(/^http/, 'ws') + '/relay/v2/connect/' + hostId;
  const phone = (path, body, token, extra = {}) => secureRequest(viaRelay, path, { method: 'POST', body, pin: describe.pin,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extra } });
  const forwarded = await phone('/api/host.describe', { type: 'client-request', rpcId: 'version', method: 'host.describe' });
  assert.equal(forwarded.body.result.value.version, expectedVersion);
  const qr = (await post(base + '/api/remote-access/relay/pairing', {})).body;
  const ticket = decodePairingTestLink(qr.link).ticket;
  const proof = { 'X-DSH-Pairing-Secret': randomBytes(32).toString('hex') };
  assert.equal(decodePairingTestLink(qr.link).pin, describe.pin, 'QR pin matches the key the host presents');
  assert.equal((await phone('/api/remote-access/pair/request', { deviceId: 'sdk-phone', ticket }, undefined, proof)).body.state, 'pending');
  await post(base + '/api/remote-access/pair/respond', { deviceId: 'sdk-phone', outcome: 'approve' });
  const token = (await phone('/api/remote-access/pair/claim', { deviceId: 'sdk-phone' }, undefined, proof)).body.token;
  assert.match(token, /^[a-f0-9]{64}$/);
  const result = await phone('/api/session.list', { type: 'client-request', rpcId: 'via-relay', method: 'session.list', payload: {} }, token);
  assert.equal(result.body.result.ok, true, JSON.stringify(result));
  assert.equal(result.body.result.value.items[0].sessionId, 'relay-sdk');
  if (newer) {
    assert.equal(description.capabilities.sessionFiles, true);
    assert.equal(description.capabilities.deliveredFiles, true);
    const upload = '/api/remote-access/files/upload?' + new URLSearchParams({ sessionId: 'relay-sdk', name: '记录 #1.bin' });
    const type = { 'content-type': 'application/octet-stream' };
    assert.equal((await phone(upload, Buffer.from('unpaired'), undefined, type)).status, 401);
    assert.equal(received, undefined);
    const bytes = randomBytes(3 * 1024 * 1024 + 17);
    const receipt = await phone(upload, bytes, token, type);
    assert.equal(receipt.status, 200, receipt.text);
    assert.equal(receipt.body.name, '记录 #1.bin');
    assert.equal(receipt.body.bytes, bytes.length);
    assert.ok(bytes.equals(received));
    const content = [{ type: 'file', receiptId: receipt.body.receiptId }];
    const accepted = await phone('/api/session.prompt', { type: 'client-request', rpcId: 'upload-1', method: 'session.prompt',
      payload: { sessionId: 'relay-sdk', mode: 'queue', content } }, token);
    assert.equal(accepted.body.result.ok, true, accepted.text);
    assert.deepEqual(submitted.content, content);
    const route = '/api/remote-access/files/delivered';
    const record = { sessionId: 'relay-sdk', seq: 1, index: 0 };
    const info = await phone(route, { ...record, mode: 'info' }, token);
    assert.equal(info.status, 200, info.text);
    assert.equal(info.body.name, 'result.txt');
    const output = await phone(route, { ...record, version: info.body.version, mode: 'download' }, token);
    assert.equal(output.text, 'result over the relay');
  }
  assert.equal((await phone('/api/remote-access/pair/code/generate', {}, token)).status, 401);
  await post(base + '/api/remote-access/access/settings', { allowConnections: false });
  assert.equal((await get('/api/session/list', 'fixture=browser')).status, 503, 'native auth must not bypass disabled remote access');
  assert.equal((await get('/assets/test.js')).status, 200);
  assert.equal((await fetch(base + '/api/remote-access/access/settings', { headers: desktopHeaders })).status, 200, 'local settings must remain available');
  await post(base + '/api/remote-access/access/settings', { allowConnections: true });
  assert.equal(await (await get('/api/session/list', 'fixture=browser')).text(), 'native browser');
  await mounted.dispose();
  assert.equal(ctx.webServer.prefixes.get('/api'), native, 'surviving host routes must not retain unloaded auth closures');
  assert.equal(ctx.webServer.exact.get('/assets/test.js'), staticRoute);
  assert.equal(ctx.webServer.exact.has('/api/session.list'), false);
});
