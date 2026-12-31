import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, readFile, access, rename, chmod } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientsSchema } from '../src/config.mjs';

const deploy = resolve(dirname(fileURLToPath(import.meta.url)), '../../deploy');
const secrets = resolve(deploy, 'secrets');
const token = () => randomBytes(32).toString('hex');
await mkdir(secrets, { recursive: true, mode: 0o700 });
await chmod(secrets, 0o700);
const [action, value] = process.argv.slice(2);
if (action === '--add-user') {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(value || '')) throw new Error('Provide an alphanumeric account ID');
  const path = resolve(secrets, 'clients.json');
  const clients = clientsSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  if (clients.some(client => client.subject === value)) throw new Error('Account already exists; rotate its token explicitly');
  clients.push({ subject: value, token: token() });
  clientsSchema.parse(clients);
  await writeFile(`${path}.tmp`, `${JSON.stringify(clients, null, 2)}\n`, { mode: 0o644 });
  await rename(`${path}.tmp`, path);
  console.log(`Added ${value}. Credential is stored in deploy/secrets/clients.json. Recreate gateway to apply.`);
} else {
  const publicUrl = new URL(action === '--local' ? 'http://localhost:3000' : action || 'https://voice.example.com');
  if (action !== '--local' && (publicUrl.protocol !== 'https:' || publicUrl.hostname.endsWith('example.com'))) {
    throw new Error('Usage: npm run setup -- --local OR npm run setup -- https://voice.your-domain.vn');
  }
  const envPath = resolve(deploy, '.env');
  try { await access(envPath); throw new Error('deploy/.env already exists; edit it explicitly instead of overwriting'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(resolve(secrets, 'engine-key'), `${token()}\n`, { flag: 'wx', mode: 0o644 });
  await writeFile(resolve(secrets, 'clients.json'), `${JSON.stringify([{ subject: 'operator', token: token() }], null, 2)}\n`, { flag: 'wx', mode: 0o644 });
  await writeFile(envPath, `PUBLIC_BASE_URL=${publicUrl.origin}\nVOICE_DOMAIN=${publicUrl.hostname}\nVIENEU_MODEL=q8\n`, { flag: 'wx', mode: 0o600 });
  console.log('Created deploy/.env and deploy/secrets/. No credentials were printed. See docs/KIENTRE-HOSTING.md.');
}
