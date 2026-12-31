import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';
import { Engine } from './engine.mjs';
import { Jobs } from './jobs.mjs';
import { createApp } from './app.mjs';

const config = await loadConfig();
config.dataDir = resolve(config.dataDir);
const engine = new Engine(config);
const jobs = new Jobs(config, engine);
await jobs.init();
const server = createApp(config, jobs, engine).listen(config.port, config.host, () => {
  console.log(`Kiến Trẻ Voice listening on ${config.host}:${server.address().port}`);
});
server.requestTimeout = 30000;
server.headersTimeout = 15000;
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), config.engineTimeoutMs + 10000);
  deadline.unref();
  const closingJobs = jobs.close();
  await new Promise(resolveClose => server.close(resolveClose));
  await closingJobs;
  clearTimeout(deadline);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
