import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ServiceError } from './engine.mjs';

export const speechSchema = z.object({
  text: z.string().trim().min(1).max(5000),
  voice: z.string().min(1).max(100),
  format: z.enum(['wav', 'mp3']).default('wav'),
  idempotency_key: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
}).strict();

export const jobIdSchema = z.string().uuid();

export class Jobs {
  constructor(config, engine) {
    this.config = config;
    this.engine = engine;
    this.items = new Map();
    this.active = false;
    this.closed = false;
  }

  async init() {
    await mkdir(this.config.dataDir, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.config.dataDir)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const job = JSON.parse(await readFile(join(this.config.dataDir, name), 'utf8'));
      jobIdSchema.parse(job.id);
      if (`${job.id}.json` !== name) throw new Error('Invalid persisted job');
      if (job.status === 'running') {
        job.status = 'failed';
        job.error = 'Service interrupted; generation outcome unknown. Review before submitting a new job.';
        job.updated_at = new Date().toISOString();
        await this.save(job);
      }
      this.items.set(job.id, job);
    }
    this.kick();
  }

  async save(job) {
    const dest = join(this.config.dataDir, `${job.id}.json`);
    const temp = `${dest}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(job), { mode: 0o600 });
      await rename(temp, dest);
    } finally { await rm(temp, { force: true }); }
  }

  view(job) {
    const { text, idempotency_key, fingerprint, ...visible } = job;
    return { ...visible, audio_url: job.status === 'completed' ? `${this.config.publicUrl}/api/v1/jobs/${job.id}/audio` : null };
  }

  get(subject, id) {
    if (!jobIdSchema.safeParse(id).success) throw new ServiceError(404, 'Job not found');
    const job = this.items.get(id);
    if (!job || job.subject !== subject) throw new ServiceError(404, 'Job not found');
    return job;
  }

  list(subject) {
    return [...this.items.values()].filter(j => j.subject === subject).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(j => this.view(j));
  }

  create(subject, raw) {
    const result = (this.acceptTail || Promise.resolve()).then(() => this.createLocked(subject, raw));
    this.acceptTail = result.catch(() => {});
    return result;
  }

  async createLocked(subject, raw) {
    if (this.closed) throw new ServiceError(503, 'Service shutting down');
    const input = speechSchema.parse(raw);
    const fingerprint = createHash('sha256').update(JSON.stringify([input.text, input.voice, input.format])).digest('hex');
    const previous = [...this.items.values()].find(j => j.subject === subject && j.idempotency_key === input.idempotency_key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ServiceError(409, 'Idempotency key already used for different input');
      return this.view(previous);
    }
    if (this.items.size >= this.config.maxJobs) throw new ServiceError(507, 'Job storage limit reached; remove old jobs');
    const pending = [...this.items.values()].filter(j => ['queued', 'running'].includes(j.status));
    if (pending.length >= this.config.maxPending || pending.filter(j => j.subject === subject).length >= 3) {
      throw new ServiceError(429, 'Generation queue full');
    }
    const now = new Date().toISOString();
    const job = { id: randomUUID(), subject, ...input, fingerprint, status: 'queued', created_at: now, updated_at: now };
    await this.save(job);
    this.items.set(job.id, job);
    this.kick();
    return this.view(job);
  }

  kick() {
    if (this.active || this.closed) return;
    this.active = true;
    this.running = this.drain().catch(() => {
      this.closed = true;
      console.error('Voice queue stopped after a storage error; operator intervention required');
    }).finally(() => {
      this.active = false;
      if (!this.closed && [...this.items.values()].some(j => j.status === 'queued')) this.kick();
    });
  }

  async drain() {
    while (!this.closed) {
      const job = [...this.items.values()].find(j => j.status === 'queued');
      if (!job) return;
      job.status = 'running';
      job.updated_at = new Date().toISOString();
      await this.save(job);
      try {
        const bytes = await this.engine.synthesize(job);
        const path = this.audioPath(job);
        await writeFile(`${path}.tmp`, bytes, { mode: 0o600 });
        await rename(`${path}.tmp`, path);
        job.status = 'completed';
        job.bytes = bytes.length;
      } catch (error) {
        job.status = 'failed';
        job.error = error instanceof ServiceError ? error.message : 'Generation failed; inspect service health before retrying';
        await rm(`${this.audioPath(job)}.tmp`, { force: true });
      }
      job.updated_at = new Date().toISOString();
      await this.save(job);
    }
  }

  audioPath(job) { return join(this.config.dataDir, `${job.id}.${job.format}`); }

  async delete(subject, id) {
    const job = this.get(subject, id);
    if (['queued', 'running'].includes(job.status)) throw new ServiceError(409, 'Cannot delete an active job');
    await rm(join(this.config.dataDir, `${id}.json`));
    this.items.delete(id);
    await rm(this.audioPath(job), { force: true });
  }

  async close() { this.closed = true; await this.running; }
}
