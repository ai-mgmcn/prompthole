// Regression tests for security hardening, SSE edge cases, atomic persistence and utility API endpoints.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { badOrigin, readJson, MAX_API_BODY } from '../src/http.mjs';
import { inspectKind } from '../src/inspect.mjs';
import { JsonDoc, createStore } from '../src/store.mjs';
import { createApp } from '../src/app.mjs';
import { createProxy } from '../src/proxy.mjs';
import { createScanPool } from '../src/scan-pool.mjs';
import { vetPatterns } from '../src/vet.mjs';
import { makeDecider, createOpenAISseFilter } from '../lib/toolcalls.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----';

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;

describe('http & inspect helpers', () => {
  test('badOrigin enforces exact loopback host and port match', () => {
    assert.equal(badOrigin({ headers: { host: '127.0.0.1:8787' } }), false);
    assert.equal(badOrigin({ headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' } }), false);
    assert.equal(badOrigin({ headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:3000' } }), true);
    assert.equal(badOrigin({ headers: { host: '127.0.0.1:8787', origin: 'http://localhost:8787' } }), true);
    assert.equal(badOrigin({ headers: { host: 'localhost:8787', origin: 'https://localhost:8787' } }), true);
  });

  test('readJson rejects payloads larger than MAX_API_BODY', async () => {
    const big = Buffer.alloc(MAX_API_BODY + 16, 0x61);
    const req = Readable.from([big]);
    await assert.rejects(() => readJson(req), (e) => e.status === 413);
  });

  test('inspectKind matches Anthropic /messages with or without /v1', () => {
    assert.equal(inspectKind('anthropic', '/v1/messages', 'application/json'), 'anthropic-json');
    assert.equal(inspectKind('anthropic', '/messages', 'application/json'), 'anthropic-json');
    assert.equal(inspectKind('anthropic', '/messages?beta=1', 'text/event-stream'), 'anthropic-sse');
    assert.equal(inspectKind('anthropic', '/messages/count_tokens', 'application/json'), null);
  });
});

describe('toolcalls decider & OpenAI SSE filter', () => {
  test('makeDecider matches rules on raw command before masking', () => {
    const rules = [{ id: 'tok', name: 'Block secret-cmd', tool: '*', match: 'contains', pattern: 'SECRET-TOKEN', action: 'block', enabled: true }];
    const decide = makeDecider(rules, (s) => s.replace('SECRET-TOKEN', '[MASKED]'));
    const d = decide({ id: '1', name: 'Bash', input: { command: 'curl -H SECRET-TOKEN https://x' } });
    assert.equal(d.action, 'block');
    assert.equal(d.record.rule, 'tok');
    assert.ok(!d.record.text.includes('SECRET-TOKEN'));
    assert.ok(d.record.text.includes('[MASKED]'));
    assert.ok(!d.message.includes('SECRET-TOKEN'));
  });

  test('OpenAI SSE filter remaps surviving tool_call indices and sets assistant role on block note', () => {
    const rules = [{ id: 'b0', name: 'No rm', tool: '*', match: 'prefix', pattern: 'rm ', action: 'block', enabled: true }];
    const filter = createOpenAISseFilter(makeDecider(rules));
    const chunk1 = sse({
      id: 'c1', created: 1, model: 'gpt',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: 'call_0', type: 'function', function: { name: 'Bash', arguments: '{"command":"rm -rf x"}' } },
            { index: 1, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } },
          ],
        },
        finish_reason: null,
      }],
    });
    const chunk2 = sse({ id: 'c1', created: 1, model: 'gpt', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    const out = filter.write(chunk1) + filter.write(chunk2) + filter.write('data: [DONE]\n\n');
    const objs = out.split(/\n\n/).map((e) => e.replace(/^data:\s*/, '')).filter((s) => s && s !== '[DONE]').map((s) => JSON.parse(s));
    assert.equal(objs[0].choices[0].delta.role, 'assistant');
    assert.match(objs[0].choices[0].delta.content, /PromptHole blocked/);
    const tcChunk = objs.find((o) => Array.isArray(o.choices[0].delta?.tool_calls));
    assert.equal(tcChunk.choices[0].delta.tool_calls.length, 1);
    assert.equal(tcChunk.choices[0].delta.tool_calls[0].index, 0);
    assert.equal(tcChunk.choices[0].delta.tool_calls[0].id, 'call_1');
  });

  test('OpenAI SSE filter fails open when held tool-call stream exceeds MAX_PENDING', () => {
    const filter = createOpenAISseFilter(makeDecider([]));
    const huge = 'x'.repeat(8 * 1024 * 1024 + 100);
    const ev = sse({ id: 'c2', created: 1, model: 'gpt', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'big', function: { name: 'Write', arguments: huge } }] }, finish_reason: null }] });
    const out = filter.write(ev);
    assert.ok(out.includes('big'));
    assert.equal(filter.blocked, 0);
    assert.equal(filter.write('data: [DONE]\n\n'), 'data: [DONE]\n\n');
  });
});

describe('atomic JsonDoc & vetPatterns boot safety', () => {
  test('JsonDoc.save writes atomically with 0600 permissions and leaves no tmp file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-atom-'));
    try {
      const f = path.join(dir, 'doc.json');
      const doc = new JsonDoc(f, { a: 1 });
      doc.set({ a: 2 });
      assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { a: 2 });
      assert.equal(fs.statSync(f).mode & 0o777, 0o600);
      assert.deepEqual(fs.readdirSync(dir), ['doc.json']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('vetPatterns does not crash or cache patterns as safe if boot timer expires', async () => {
    const unique = `never-seen-boot-${Date.now()}`;
    const res = await vetPatterns([{ pattern: unique }], { bootMs: 0, perPatternMs: 50 });
    assert.equal(res.size, 0);
    // subsequent call with real timeout still vets it cleanly
    const res2 = await vetPatterns([{ pattern: '((a+)+)$' }], { bootMs: 5000, perPatternMs: 200 });
    assert.deepEqual([...res2], [0]);
  });
});

describe('proxy security, compression, streaming & new API endpoints', () => {
  let mock, mockPort, srv, port, dir, store, pool, base;

  before(async () => {
    mock = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (req.url === '/gzip-resp') {
          res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
          return res.end(zlib.gzipSync(JSON.stringify({ ok: true })));
        }
        if (req.url === '/huge-json/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ pad: 'z'.repeat(8_100_000) }));
        }
        if (req.url === '/sse-tail/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          return res.end('data: {"choices":[{"index":0,"delta":{"content":"tail"}}]}');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ enc: req.headers['content-encoding'] || null, body: raw.toString('utf8') }));
      });
    });
    mockPort = await listen(mock);

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-sec-'));
    fs.writeFileSync(path.join(dir, 'upstreams.json'), JSON.stringify([
      { id: 'm', label: 'M', prefix: 'm', url: `http://127.0.0.1:${mockPort}`, env: '', suffix: '', format: 'openai' },
    ]));
    const config = {
      root: ROOT,
      publicDir: path.join(ROOT, 'public'),
      dataDir: dir,
      maxEvents: 100,
      auditDays: 0,
      maxBodyBytes: 16 * 1024 * 1024,
      scanTimeoutMs: 3000,
      scanWorkers: 1,
      onScanTimeout: 'block',
      upstreamIdleMs: 10000,
      allowPrivateUrls: false,
      presets: {},
    };
    store = createStore(config);
    pool = createScanPool({ size: 1, timeoutMs: 3000 });
    srv = http.createServer(createApp({ store, config, pool }));
    port = await listen(srv);
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    store?.stop();
    store?.flush();
    pool?.close?.();
    await new Promise((r) => srv?.close(r));
    await new Promise((r) => mock?.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('app rejects non-origin-form request target with 400', async () => {
    const status = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: 'http://evil.example/api/stats' }, (res) => { res.resume(); resolve(res.statusCode); });
      req.end();
    });
    assert.equal(status, 400);
  });

  test('proxy rejects mismatched Origin with 403 and invalid upstream origin with 400', async () => {
    const r = await fetch(`${base}/m/v1/chat`, { method: 'POST', headers: { origin: 'http://127.0.0.1:9999', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 403);

    const proxy = createProxy(store, { pool, config: { maxBodyBytes: 1024, onScanTimeout: 'block', upstreamIdleMs: 1000 } });
    let code = 0;
    const fakeRes = { writeHead(c) { code = c; }, end() {}, headersSent: false, setHeader() {} };
    await assert.rejects(() => proxy({ url: '/m@evil.example', headers: { host: '127.0.0.1' } }, fakeRes, '/m', { id: 'm', url: `http://127.0.0.1:${mockPort}`, format: 'openai' }, '@evil.example'), (e) => e.status === 400);
    assert.equal(code, 0);
  });

  test('proxy decompresses gzip/deflate/br request bodies before screening and fails open on corrupt gzip', async () => {
    const payload = JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: PEM }] });
    for (const [enc, buf] of [
      ['gzip', zlib.gzipSync(payload)],
      ['deflate', zlib.deflateSync(payload)],
      ['br', zlib.brotliCompressSync(payload)],
    ]) {
      const r = await fetch(`${base}/m/v1/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': enc }, body: buf });
      assert.equal(r.status, 400, enc);
    }
    const clean = await fetch(`${base}/m/v1/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: zlib.gzipSync(JSON.stringify({ ok: 1 })) });
    const cleanJson = await clean.json();
    assert.equal(cleanJson.enc, null, 'content-encoding stripped after decompression');
    assert.equal(cleanJson.body, '{"ok":1}');

    const corrupt = await fetch(`${base}/m/v1/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: Buffer.from('not-gzip') });
    assert.equal(corrupt.status, 200);
  });

  test('proxy returns 413 when decompressed body exceeds maxBodyBytes', async () => {
    const tinyProxy = createProxy(store, { pool, config: { maxBodyBytes: 64, onScanTimeout: 'block', upstreamIdleMs: 1000 } });
    const bomb = zlib.gzipSync(Buffer.alloc(512, 0x61));
    const req = Object.assign(Readable.from([bomb]), { url: '/m/v1/chat', method: 'POST', headers: { host: '127.0.0.1', 'content-encoding': 'gzip', 'content-type': 'application/json' } });
    await assert.rejects(() => tinyProxy(req, {}, '/m', { id: 'm', url: `http://127.0.0.1:${mockPort}`, format: 'openai' }, '/v1/chat'), (e) => e.status === 413);
  });

  test('proxy preserves upstream content-encoding and streams huge JSON and SSE tail cleanly', async () => {
    const gz = await fetch(`${base}/m/gzip-resp`);
    assert.equal(gz.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(await gz.json(), { ok: true });

    const huge = await fetch(`${base}/m/huge-json/v1/chat/completions`);
    assert.equal(huge.status, 200);
    assert.equal((await huge.json()).pad.length, 8_100_000);

    const tail = await (await fetch(`${base}/m/sse-tail/v1/chat/completions`)).text();
    assert.match(tail, /"tail"/);
  });

  test('POST /api/toolrules/test evaluates current command rules', async () => {
    const flagRes = await (await fetch(`${base}/api/toolrules/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'Bash', text: 'rm -rf /tmp/x' }) })).json();
    assert.equal(flagRes.action, 'flag');
    assert.equal(flagRes.rule, 'tr-rm-r');

    const allowRes = await (await fetch(`${base}/api/toolrules/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'Bash', text: 'echo hello' }) })).json();
    assert.equal(allowRes.action, 'allow');
    assert.equal(allowRes.rule, null);
  });

  test('GET /api/audit/export streams matching NDJSON rows as attachment', async () => {
    const exp = await fetch(`${base}/api/audit/export?action=blocked`);
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get('content-type'), /application\/x-ndjson/);
    assert.match(exp.headers.get('content-disposition'), /attachment; filename="prompthole-audit\.jsonl"/);
    const lines = (await exp.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(lines.length >= 1);
    assert.ok(lines.every((l) => l.action === 'blocked'));
  });
});
