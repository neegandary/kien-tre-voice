import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { jobIdSchema, speechSchema } from './jobs.mjs';
import { ServiceError } from './engine.mjs';

export function createMcp(subject, jobs, engine) {
  const server = new McpServer({ name: 'kien-tre-voice', version: '0.1.0' });
  const result = async (action) => {
    try {
      const data = await action();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch (error) {
      const message = error instanceof ServiceError ? error.message : 'Voice operation failed';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  };
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool('list_voices', {
    description: 'List available Vietnamese voices. Use an actual returned voice ID for generation.',
    inputSchema: z.object({}).strict(),
    annotations: readOnly,
  }, () => result(() => engine.json('/v1/voices')));
  server.registerTool('generate_speech', {
    description: 'Queue Vietnamese speech and return a job ID immediately. Reuse idempotency_key when retrying the same request; use get_generation to poll. Audio downloads require the same Bearer credential. Never put credentials in a URL.',
    inputSchema: speechSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, input => result(() => jobs.create(subject, input)));
  server.registerTool('get_generation', {
    description: 'Get your speech job status and authenticated audio download URL. A failed job is never automatically regenerated.',
    inputSchema: z.object({ job_id: jobIdSchema }).strict(),
    annotations: readOnly,
  }, ({ job_id }) => result(() => jobs.view(jobs.get(subject, job_id))));
  server.registerTool('list_generations', {
    description: 'List your speech jobs, newest first. Does not include other accounts.',
    inputSchema: z.object({}).strict(),
    annotations: readOnly,
  }, () => result(() => ({ jobs: jobs.list(subject) })));
  return server;
}
