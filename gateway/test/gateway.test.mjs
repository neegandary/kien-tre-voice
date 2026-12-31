import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Engine } from '../src/engine.mjs';
import { Jobs } from '../src/jobs.mjs';
import { createApp } from '../src/app.mjs';

const alice = 'a'.repeat(40);
const bob = 'b'.repeat(40);
const wav = Buffer.alloc(46);
wav.write('RIFF'); wav.writeUInt32LE(38, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(2, 40);

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, options = {}) {
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${'e'.repeat(40)}`);
    if (req.url === '/v1/audio/speech') {
      calls++;
      let body = '';
      for await (const data of req) body += data;
      assert.equal(JSON.parse(body).stream, false);
      if (options.fail) { res.writeHead(500); res.end('private upstream stack and secrets'); return; }
      if (options.slow) await new Promise(resolve => setTimeout(resolve, 250));
      res.writeHead(200, { 'Content-Type': 'audio/wav' }); res.end(options.invalid ? 'not audio' : wav);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/health' ? { status: 'ok' } : { voices: [{ id: 'hai_dang' }] }));
  });
  const engineUrl = await listen(upstream);
  const dataDir = await mkdtemp(join(tmpdir(), 'kientre-voice-test-'));
  const config = { clients: [{ subject: 'alice', token: alice }, { subject: 'bob', token: bob }],
    engineUrl, engineKey: 'e'.repeat(40), dataDir, maxJobs: 20, maxPending: 10,
    engineTimeoutMs: options.timeout || 2000, maxAudioBytes: 100000 };
  const engine = new Engine(config);
  const jobs = new Jobs(config, engine);
  await jobs.init();
  const server = createServer((req, res) => app(req, res));
  config.publicUrl = await listen(server);
  const app = createApp(config, jobs, engine);
  t.after(async () => {
    await jobs.close();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const request = (path, { token = alice, body, ...init } = {}) => fetch(`${config.publicUrl}${path}`, {
    ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { config, jobs, engine, request, calls: () => calls };
}

async function done(jobs, subject, id) {
  for (let i = 0; i < 200; i++) {
    const job = jobs.get(subject, id);
    if (['completed', 'failed'].includes(job.status)) return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Generation did not terminate');
}

const input = { text: 'Xin chào Kiến Trẻ.', voice: 'hai_dang', format: 'wav', idempotency_key: 'request_001' };

test('REST generation persists, downloads exact audio, isolates accounts and deduplicates concurrent retries', async t => {
  const f = await fixture(t);
  const responses = await Promise.all(Array.from({ length: 6 }, () => f.request('/api/v1/jobs', { method: 'POST', body: input })));
  assert.ok(responses.every(r => r.status === 202));
  const results = await Promise.all(responses.map(r => r.json()));
  assert.equal(new Set(results.map(j => j.id)).size, 1);
  const id = results[0].id;
  assert.equal((await done(f.jobs, 'alice', id)).status, 'completed');
  assert.equal(f.calls(), 1);
  const response = await f.request(`/api/v1/jobs/${id}/audio`);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav);
  for (const suffix of ['', '/audio']) {
    assert.equal((await f.request(`/api/v1/jobs/${id}${suffix}`, { token: bob })).status, 404);
    assert.equal((await f.request(`/api/v1/jobs/${id}${suffix}`, { token: null })).status, 401);
  }
  const listing = await (await f.request('/api/v1/jobs', { token: bob })).json();
  assert.deepEqual(listing.jobs, []);
  const conflict = await f.request('/api/v1/jobs', { method: 'POST', body: { ...input, text: 'Different text' } });
  assert.equal(conflict.status, 409);
  const restored = new Jobs(f.config, f.engine);
  await restored.init();
  assert.equal((await restored.create('alice', input)).id, id);
  await restored.close();
  assert.equal(f.calls(), 1);
});

test('real MCP client discovers tools, creates job and shares ownership with REST', async t => {
  const f = await fixture(t);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${f.config.publicUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${alice}` } },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['generate_speech', 'get_generation', 'list_generations', 'list_voices']);
  const voices = await client.callTool({ name: 'list_voices', arguments: {} });
  assert.match(voices.content[0].text, /hai_dang/);
  const result = await client.callTool({ name: 'generate_speech', arguments: input });
  assert.ok(!result.isError, JSON.stringify(result));
  const job = JSON.parse(result.content[0].text);
  await done(f.jobs, 'alice', job.id);
  const status = await client.callTool({ name: 'get_generation', arguments: { job_id: job.id } });
  assert.equal(JSON.parse(status.content[0].text).status, 'completed');
  assert.equal((await f.request(`/api/v1/jobs/${job.id}`, { token: bob })).status, 404);
});

test('guards reject missing auth, hostile origins/hosts, oversized text and injected subjects', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/healthz', { token: null })).status, 200);
  assert.equal((await f.request('/api/v1/voices', { token: null })).status, 401);
  assert.equal((await f.request('/api/v1/voices', { headers: { Origin: 'https://attacker.example' } })).status, 403);
  const hostileHostStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(`${f.config.publicUrl}/api/v1/voices`, {
      headers: { Host: 'attacker.example', Authorization: `Bearer ${alice}` },
    }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(hostileHostStatus, 403);
  assert.equal((await f.request('/api/v1/jobs', { method: 'POST', body: { ...input, subject: 'bob' } })).status, 400);
  assert.equal((await f.request('/api/v1/jobs', { method: 'POST', body: { ...input, text: 'x'.repeat(5001) } })).status, 400);
  assert.equal(f.calls(), 0);
});

test('engine failures are terminal, redact upstream details and never silently regenerate', async t => {
  const f = await fixture(t, { fail: true });
  const response = await f.request('/api/v1/jobs', { method: 'POST', body: input });
  const job = await response.json();
  const failed = await done(f.jobs, 'alice', job.id);
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(failed.error, /private|secrets/);
  assert.equal((await f.request(`/api/v1/jobs/${job.id}/audio`)).status, 409);
  await f.jobs.create('alice', input);
  assert.equal(f.calls(), 1);
});

test('invalid audio and engine timeout fail the job', async t => {
  for (const options of [{ invalid: true }, { slow: true, timeout: 100 }]) {
    await t.test(JSON.stringify(options), async sub => {
      const f = await fixture(sub, options);
      const job = await f.jobs.create('alice', input);
      assert.equal((await done(f.jobs, 'alice', job.id)).status, 'failed');
    });
  }
});

test('restart marks interrupted work failed and does not replay synthesis', async t => {
  const f = await fixture(t);
  const id = 'f85fdfcb-e414-4d88-96c6-1199d317db37';
  await writeFile(join(f.config.dataDir, `${id}.json`), JSON.stringify({ id, subject: 'alice', ...input, status: 'running' }));
  const restored = new Jobs(f.config, f.engine);
  await restored.init();
  assert.equal(restored.get('alice', id).status, 'failed');
  assert.match(restored.get('alice', id).error, /outcome unknown/);
  assert.equal(f.calls(), 0);
  await restored.close();
});
