import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const deploy = resolve(dirname(fileURLToPath(import.meta.url)), '../../deploy');
const env = await readFile(resolve(deploy, '.env'), 'utf8');
const base = env.match(/^PUBLIC_BASE_URL=(.+)$/m)?.[1]?.trim();
if (!base) throw new Error('PUBLIC_BASE_URL missing');
const clients = JSON.parse(await readFile(resolve(deploy, 'secrets/clients.json'), 'utf8'));
const token = clients[0].token;
const client = new Client({ name: 'kientre-host-smoke', version: '0.1.0' });
const format = process.argv[2] || 'wav';
if (!['wav', 'mp3'].includes(format)) throw new Error('Usage: node scripts/smoke.mjs [wav|mp3]');
let job;
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const tools = await client.listTools();
  if (tools.tools.length !== 4) throw new Error('Unexpected MCP tool list');
  const voices = await client.callTool({ name: 'list_voices', arguments: {} });
  if (voices.isError || !voices.content?.length) throw new Error('Voice list failed');
  const result = await client.callTool({ name: 'generate_speech', arguments: {
    text: 'Xin chào, đây là bản kiểm tra giọng nói của Kiến Trẻ.',
    voice: 'hai_dang', format, idempotency_key: randomUUID(),
  } });
  if (result.isError) throw new Error(result.content[0].text);
  job = JSON.parse(result.content[0].text);
  for (let i = 0; i < 120; i++) {
    const status = await client.callTool({ name: 'get_generation', arguments: { job_id: job.id } });
    if (status.isError) throw new Error(status.content[0].text);
    job = JSON.parse(status.content[0].text);
    if (job.status === 'completed') break;
    if (job.status === 'failed') throw new Error(job.error);
    await new Promise(resolveWait => setTimeout(resolveWait, 2000));
  }
  if (job.status !== 'completed') throw new Error('Generation did not complete before smoke deadline');
  const response = await fetch(job.audio_url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`Audio download returned ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const valid = format === 'wav'
    ? bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE'
    : bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
  if (bytes.length <= 44 || !valid) throw new Error('Invalid audio');
  const unauthenticated = await fetch(job.audio_url);
  if (unauthenticated.status !== 401) throw new Error('Audio download must require authentication');
  console.log(JSON.stringify({ mcp: 'ok', tools: tools.tools.map(tool => tool.name), generation: job.status, format, audio_bytes: bytes.length, auth: 'ok' }));
} finally {
  await client.close();
  if (job && ['completed', 'failed'].includes(job.status)) {
    const deleted = await fetch(`${base}/api/v1/jobs/${job.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    if (!deleted.ok) throw new Error(`Smoke cleanup returned ${deleted.status}`);
  }
}
