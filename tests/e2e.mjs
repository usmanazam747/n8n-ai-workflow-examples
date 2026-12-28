// Runs the built workflows in a real n8n against stand-in servers. No AI key and no internet needed.
// N8N_BIN=/path/to/n8n node tests/e2e.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const N8N = process.env.N8N_BIN ?? 'n8n';
const PORT = 5699;
const home = mkdtempSync(join(tmpdir(), 'n8n-e2e-'));
const secret = () => randomBytes(16).toString('hex');
const keys = { portal: secret(), ai: secret(), login: secret() };
const env = {
  ...process.env,
  N8N_USER_FOLDER: home,
  N8N_PORT: String(PORT),
  N8N_LISTEN_ADDRESS: '127.0.0.1',
  N8N_RUNNERS_BROKER_PORT: '5698',
  N8N_ENCRYPTION_KEY: secret(),
  N8N_DIAGNOSTICS_ENABLED: 'false',
  N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
  N8N_TEMPLATES_ENABLED: 'false',
};
const run = (...args) => promisify(execFile)(N8N, args, { env, maxBuffer: 5e7 });

// --- stand-in for the AI, the team, on-call, the order system and the listing sources
const got = { ai: [], team: [], 'on-call': [], orders: [], store: [] };
let aiReply = null; // null: the AI is down
const answers = {
  '/a': { listings: [{ id: 1, street: 'Musterstraße 5a', zip: '28195', rooms: 3, sqm: 74.5, cold_rent: 850 }, { id: 2, street: 'Hafenweg 1', zip: '28217', rooms: 2, sqm: 51, cold_rent: 610 }] },
  '/b': { objekte: [{ objektnr: 'X9', strasse: 'Musterstr. 5 A', plz: '28195', zimmer: '3', wohnflaeche: '75 m²', kaltmiete: '890,00 €' }] },
};
const stub = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const name = req.url.slice(1);
  if (req.method === 'POST' && name in got) got[name].push({ body: JSON.parse(text), auth: req.headers.authorization });
  if (name === 'ai') {
    return aiReply ? send(200, { choices: [{ message: { content: JSON.stringify(aiReply) } }] }) : send(503, {});
  }
  if (name in got) return send(200, { ok: true });
  return answers[req.url] ? send(200, answers[req.url]) : send(503, {});
});
await new Promise((done) => stub.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${stub.address().port}`;

// --- only the settings differ from the published workflows
function prepare(file, values) {
  const flow = JSON.parse(readFileSync(new URL(`../workflows/${file}`, import.meta.url), 'utf8'));
  for (const item of flow.nodes.find((n) => n.name === 'Settings').parameters.assignments.assignments) {
    if (values[item.name]) item.value = values[item.name];
  }
  const path = join(home, file);
  writeFileSync(path, JSON.stringify([flow]));
  return path;
}
const until = async (what, check, seconds = 20) => {
  for (let i = 0; i < seconds * 4; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out: ${what}`);
};
const step = (text) => console.log(`ok - ${text}`);

let server;
let log = '';
try {
  const credentials = join(home, 'credentials.json');
  const header = (id, name, header, value) => ({ id, name, type: 'httpHeaderAuth', data: { name: header, value } });
  writeFileSync(credentials, JSON.stringify([
    header('tenantPortalKey1', 'Tenant portal key', 'X-Portal-Key', keys.portal),
    header('aiProviderKey001', 'AI provider key', 'Authorization', `Bearer ${keys.ai}`),
    { id: 'approvalLogin001', name: 'Approval form login', type: 'httpBasicAuth', data: { user: 'team', password: keys.login } },
  ]));
  await run('import:credentials', `--input=${credentials}`);
  await run('import:workflow', `--input=${prepare('tenant-message-triage.json', { modelUrl: `${base}/ai`, onCallUrl: `${base}/on-call`, teamUrl: `${base}/team`, ordersUrl: `${base}/orders` })}`);
  await run('import:workflow', `--input=${prepare('merge-listings.json', { sourceA: `${base}/a`, sourceB: `${base}/b`, storeUrl: `${base}/store` })}`);
  step('both workflows import into n8n');

  await run('execute', '--id=mergeListings001');
  assert.equal(got.store[0].body.listings.length, 2);
  assert.deepEqual(got.store[0].body.listings[0].rentBySource, { A: 85000, B: 89000 });
  step('listings: one flat from two sources is merged, the rent conflict is flagged');

  const saved = answers['/b'];
  delete answers['/b'];
  await run('execute', '--id=mergeListings001');
  assert.deepEqual([got.store[1].body.complete, got.store[1].body.unread], [false, ['B']]);
  step('listings: a source that is down is reported as missing, not as empty');
  delete answers['/a'];
  await run('execute', '--id=mergeListings001').catch(() => {}); // the workflow stops with an error on purpose
  assert.equal(got.store.length, 2);
  step('listings: nothing is saved when both sources are down');
  answers['/b'] = saved;

  await run('publish:workflow', '--id=tenantTriage0001');
  server = spawn(N8N, ['start'], { env });
  for (const out of [server.stdout, server.stderr]) out.on('data', (d) => (log += d));
  const url = `http://127.0.0.1:${PORT}/webhook/tenant-message`;
  const send = (body, key = keys.portal) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Portal-Key': key }, body: JSON.stringify(body) });
  await until('n8n start', async () => (await send({}).catch(() => null))?.status === 400, 60);
  step('triage: an empty message is refused');

  assert.equal((await send({ unit: 'WE 4', message: 'hi' }, 'wrong')).status, 403);
  assert.equal(got.ai.length, 0);
  step('triage: a wrong key is refused before the AI is asked');

  aiReply = { category: 'question', emergency: false, summary: 'All fine.' };
  let reply = await (await send({ unit: 'WE 4', message: 'Es riecht nach Gas im Flur' })).json();
  assert.deepEqual([reply.status, reply.onCallAlerted, got['on-call'].length], ['emergency', true, 1]);
  step('triage: a gas smell alerts on-call although the AI says all is fine');

  const authorization = `Basic ${Buffer.from(`team:${keys.login}`).toString('base64')}`;
  const local = (address) => {
    const { pathname, search } = new URL(address);
    return `http://127.0.0.1:${PORT}${pathname}${search}`;
  };
  // n8n answers with an empty page until the workflow has reached the waiting step.
  const formReady = (address) =>
    until('approval form', async () => {
      const page = await fetch(local(address));
      assert.ok(!(await page.text()).includes('WE '), 'the form leaked data without a login');
      return page.status === 401;
    });
  const answerForm = async (address, values, headers = { authorization }) => {
    const form = new FormData();
    values.forEach((value, i) => form.append(`field-${i}`, value));
    return (await fetch(local(address), { method: 'POST', headers, body: form })).status;
  };

  aiReply = { category: 'heating', emergency: false, summary: 'The radiator is cold.' };
  reply = await send({ unit: 'WE 4', message: 'Heizung kalt, bitte an lena@example.com' });
  assert.equal(reply.status, 202);
  assert.equal(got.orders.length, 0);
  const asked = got.ai.at(-1);
  assert.equal(asked.auth, `Bearer ${keys.ai}`);
  assert.ok(!JSON.stringify(asked.body).includes('lena@example.com'));
  step('triage: the tenant gets an answer, no order exists yet, the AI saw no email address');

  const { decideAt } = got.team.at(-1).body;
  const yes = ['Create repair order', 'keep suggestion', 'Max'];
  await formReady(decideAt);
  assert.equal(await answerForm(decideAt, yes, {}), 401);
  assert.equal(got.orders.length, 0);
  step('triage: the approval form needs a login, to open and to send');
  await answerForm(decideAt, yes);
  await until('order', () => got.orders.length === 1);
  assert.deepEqual(got.orders[0].body, { unit: 'WE 4', description: 'Heizung kalt, bitte an lena@example.com', category: 'heating', approvedBy: 'Max' });
  await answerForm(decideAt, yes);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(got.orders.length, 1);
  step('triage: one approval creates exactly one order, a second click does nothing');

  aiReply = null;
  assert.equal((await send({ unit: 'WE 5', message: 'Der Wasserhahn tropft' })).status, 202);
  const manual = got.team.at(-1).body;
  assert.deepEqual([manual.category, manual.reasons], ['unknown', ['no usable AI answer, please sort by hand']]);
  await formReady(manual.decideAt);
  await answerForm(manual.decideAt, ['No order', 'water', 'Max']);
  await until('report', () => got.team.at(-1).body.noOrder === 'declined');
  assert.equal(got.orders.length, 1);
  step('triage: without the AI a person sorts the message, and a no creates no order');
} catch (error) {
  console.error(error, error.stdout?.slice(-3000) ?? '', '\n--- n8n log\n', log.slice(-3000));
  process.exitCode = 1;
} finally {
  if (server) {
    server.kill('SIGTERM');
    await Promise.race([new Promise((r) => server.on('exit', r)), new Promise((r) => setTimeout(r, 8000))]);
    server.kill('SIGKILL');
  }
  stub.close();
  rmSync(home, { recursive: true, force: true });
}
