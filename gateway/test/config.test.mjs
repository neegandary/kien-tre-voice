import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';

test('startup rejects missing credentials, unsafe public URL and duplicate keys', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { CLIENTS_FILE: join(dir, 'clients.json'), ENGINE_KEY_FILE: join(dir, 'engine-key') };
  await assert.rejects(() => loadConfig(env), /ENOENT/);
  await writeFile(env.CLIENTS_FILE, JSON.stringify([{ subject: 'alice', token: 'a'.repeat(40) }]));
  await writeFile(env.ENGINE_KEY_FILE, 'e'.repeat(40));
  assert.equal((await loadConfig(env)).clients[0].subject, 'alice');
  for (const url of ['http://voice.example.org', 'https://voice.example.org/path', 'https://user:password@voice.example.org']) {
    await assert.rejects(() => loadConfig({ ...env, PUBLIC_BASE_URL: url }), /PUBLIC_BASE_URL/);
  }
  await writeFile(env.CLIENTS_FILE, JSON.stringify([{ subject: 'alice', token: 'a'.repeat(40) }, { subject: 'bob', token: 'a'.repeat(40) }]));
  await assert.rejects(() => loadConfig(env), /Duplicate/);
});
