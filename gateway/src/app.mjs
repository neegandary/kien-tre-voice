import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ZodError } from 'zod';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { createMcp } from './mcp.mjs';
import { ServiceError } from './engine.mjs';

export function createApp(config, jobs, engine) {
  const app = express();
  app.disable('x-powered-by');
  const identities = config.clients.map(client => ({
    subject: client.subject,
    hash: createHash('sha256').update(client.token).digest(),
  }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.get('/healthz', (req, res) => res.status(jobs.closed ? 503 : 200).json({ status: jobs.closed ? 'stopping' : 'ok' }));
  app.use((req, res, next) => {
    if (req.get('host') !== new URL(config.publicUrl).host) return res.status(403).json({ error: 'Invalid host' });
    const origin = req.get('origin');
    if (origin && origin !== config.publicUrl) return res.status(403).json({ error: 'Invalid origin' });
    next();
  });
  app.use(rateLimit({ windowMs: 60000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false,
    validate: { xForwardedForHeader: false }, message: { error: 'Too many requests' } }));
  app.use((req, res, next) => {
    const auth = req.get('authorization') || '';
    const raw = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const hash = createHash('sha256').update(raw).digest();
    const matches = identities.filter(client => timingSafeEqual(client.hash, hash));
    if (!raw || matches.length !== 1) {
      res.set('WWW-Authenticate', 'Bearer realm="kien-tre-voice"');
      return res.status(401).json({ error: 'Invalid credential' });
    }
    req.subject = matches[0].subject;
    next();
  });
  app.use(rateLimit({ windowMs: 60000, limit: 120, keyGenerator: req => req.subject,
    standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Account request limit reached' } }));
  app.use(express.json({ limit: '64kb' }));
  app.get('/readyz', async (req, res) => {
    await engine.json('/health');
    res.json({ status: 'ok' });
  });
  app.get('/api/v1/voices', async (req, res) => res.json(await engine.json('/v1/voices')));
  app.get('/api/v1/jobs', (req, res) => res.json({ jobs: jobs.list(req.subject) }));
  app.post('/api/v1/jobs', async (req, res) => res.status(202).json(await jobs.create(req.subject, req.body)));
  app.get('/api/v1/jobs/:id', (req, res) => res.json(jobs.view(jobs.get(req.subject, req.params.id))));
  app.delete('/api/v1/jobs/:id', async (req, res) => {
    await jobs.delete(req.subject, req.params.id);
    res.status(204).end();
  });
  app.get('/api/v1/jobs/:id/audio', (req, res, next) => {
    const job = jobs.get(req.subject, req.params.id);
    if (job.status !== 'completed') throw new ServiceError(409, 'Audio not ready');
    res.type(job.format === 'wav' ? 'audio/wav' : 'audio/mpeg');
    res.download(jobs.audioPath(job), `${job.id}.${job.format}`, error => {
      if (error) next(error);
    });
  });
  app.post('/mcp', async (req, res) => {
    const server = createMcp(req.subject, jobs, engine);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (req, res) => res.set('Allow', 'POST').status(405).json({ error: 'Use Streamable HTTP POST' }));
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) { res.destroy(); return; }
    if (error instanceof ZodError) return res.status(400).json({ error: 'Invalid input', fields: error.issues.map(i => i.path.join('.')) });
    if (error instanceof ServiceError) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    console.error('Voice gateway request failed', { code: error.code || 'internal_error' });
    res.status(500).json({ error: 'Internal service error' });
  });
  return app;
}
