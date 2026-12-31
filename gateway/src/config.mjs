import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const clientsSchema = z.array(z.object({
  subject: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  token: z.string().min(32).max(256),
}).strict()).min(1).max(500);

export async function loadConfig(env = process.env) {
  const publicUrl = new URL(env.PUBLIC_BASE_URL || 'http://localhost:3000');
  if (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('PUBLIC_BASE_URL must be an HTTP(S) origin');
  }
  if (publicUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)) {
    throw new Error('PUBLIC_BASE_URL requires HTTPS outside localhost');
  }
  const clients = clientsSchema.parse(JSON.parse(await readFile(env.CLIENTS_FILE || '/run/secrets/voice_clients', 'utf8')));
  if (new Set(clients.map(c => c.token)).size !== clients.length) throw new Error('Duplicate client tokens');
  const engineUrl = new URL(env.VIENEU_URL || 'http://vieneu:8080');
  if (!['http:', 'https:'].includes(engineUrl.protocol) || engineUrl.username || engineUrl.password) throw new Error('Invalid VIENEU_URL');
  const engineKey = (await readFile(env.ENGINE_KEY_FILE || '/run/secrets/engine_key', 'utf8')).trim();
  if (engineKey.length < 32) throw new Error('Engine key must contain at least 32 characters');
  return {
    publicUrl: publicUrl.origin,
    engineUrl: engineUrl.origin,
    engineKey,
    clients,
    host: env.HOST || '0.0.0.0',
    port: z.coerce.number().int().min(0).max(65535).parse(env.PORT || 3000),
    dataDir: env.DATA_DIR || './data',
    maxJobs: z.coerce.number().int().min(1).max(10000).parse(env.MAX_JOBS || 500),
    maxPending: z.coerce.number().int().min(1).max(100).parse(env.MAX_PENDING || 20),
    engineTimeoutMs: z.coerce.number().int().min(100).max(600000).parse(env.ENGINE_TIMEOUT_MS || 180000),
    maxAudioBytes: 64 * 1024 * 1024,
  };
}
