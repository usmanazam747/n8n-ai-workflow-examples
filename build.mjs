// Builds the importable workflows from src/. `node build.mjs --check` fails if they are outdated.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const at = (path) => new URL(path, import.meta.url);
const rules = { triage: readFileSync(at('src/triage.js'), 'utf8'), listings: readFileSync(at('src/listings.js'), 'utf8') };

const node = (name, type, typeVersion, position, parameters, more = {}) => ({
  id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
  name,
  type: `n8n-nodes-base.${type}`,
  typeVersion,
  position,
  parameters,
  ...more,
});
const code = (name, position, file, last) => node(name, 'code', 2, position, { jsCode: `${rules[file]}\n${last}\n` });
const settings = (position, values) =>
  node('Settings', 'set', 3.4, position, {
    includeOtherFields: true,
    assignments: {
      assignments: Object.entries(values).map(([name, value]) => ({ id: name, name, value, type: 'string' })),
    },
    options: {},
  });
const when = (name, position, expression) =>
  node(name, 'if', 2.2, position, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      combinator: 'and',
      conditions: [
        { id: 'c1', leftValue: expression, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } },
      ],
    },
    options: {},
  });
const setting = (name) => `={{ $('Settings').first().json.${name} }}`;
const post = (name, position, url, body, more = {}) =>
  node(
    name,
    'httpRequest',
    4.2,
    position,
    { method: 'POST', url, sendBody: true, specifyBody: 'json', jsonBody: body, options: { timeout: 20000 } },
    { retryOnFail: true, maxTries: 3, waitBetweenTries: 1000, ...more },
  );
const get = (name, position, url) =>
  node(name, 'httpRequest', 4.2, position, { url, options: { timeout: 20000 } }, {
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 1000,
    onError: 'continueRegularOutput',
  });
const respond = (name, position, responseCode, responseBody) =>
  node(name, 'respondToWebhook', 1.1, position, { respondWith: 'json', responseBody, options: { responseCode } });
const wire = (pairs) => {
  const connections = {};
  for (const [from, to, output = 0, input = 0] of pairs) {
    const main = ((connections[from] ??= { main: [] }).main);
    while (main.length <= output) main.push([]);
    main[output].push({ node: to, type: 'main', index: input });
  }
  return connections;
};
const workflow = (id, name, nodes, pairs) => ({
  id,
  name,
  nodes,
  connections: wire(pairs),
  active: false,
  settings: { executionOrder: 'v1', timezone: 'Europe/Berlin' },
  pinData: {},
});

const triage = workflow(
  'tenantTriage0001',
  'Tenant message triage',
  [
    node('Tenant message', 'webhook', 2, [0, 0], {
      httpMethod: 'POST',
      path: 'tenant-message',
      authentication: 'headerAuth',
      responseMode: 'responseNode',
      options: {},
    }, {
      webhookId: 'tenant-message',
      credentials: { httpHeaderAuth: { id: 'tenantPortalKey1', name: 'Tenant portal key' } },
    }),
    settings([220, 0], {
      modelUrl: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      onCallUrl: 'https://example.invalid/on-call',
      teamUrl: 'https://example.invalid/team',
      ordersUrl: 'https://example.invalid/repair-orders',
    }),
    code('Check input', [440, 0], 'triage',
      `const input = checkInput($json.body);
const settings = $('Settings').first().json;
return [{ json: { ...input, request: input.valid ? modelRequest(settings.model, input.message) : null } }];`),
    when('Input valid?', [660, 0], '={{ $json.valid }}'),
    respond('Refuse', [880, 220], 400, "={{ JSON.stringify({ status: 'refused', errors: $json.errors }) }}"),
    node('Ask the AI', 'httpRequest', 4.2, [880, 0], {
      method: 'POST',
      url: setting('modelUrl'),
      authentication: 'genericCredentialType',
      genericAuthType: 'httpHeaderAuth',
      sendBody: true,
      specifyBody: 'json',
      jsonBody: '={{ JSON.stringify($json.request) }}',
      options: { timeout: 15000 },
    }, {
      onError: 'continueRegularOutput',
      credentials: { httpHeaderAuth: { id: 'aiProviderKey001', name: 'AI provider key' } },
    }),
    code('Apply the rules', [1100, 0], 'triage',
      `const { unit, message } = $('Check input').first().json;
return [{ json: { unit, message, ...decide(message, $json) } }];`),
    when('Emergency?', [1320, 0], '={{ $json.emergency }}'),
    post('Alert on-call', [1540, -160], setting('onCallUrl'),
      '={{ JSON.stringify({ unit: $json.unit, message: $json.message, reasons: $json.reasons }) }}',
      { onError: 'continueRegularOutput' }),
    respond('Answer emergency', [1760, -160], 200,
      "={{ JSON.stringify({ status: 'emergency', onCallAlerted: !$json.error, advice: 'If anyone is in danger, leave the building and call 112 now. Do not wait for us.' }) }}"),
    post('Ask the team', [1540, 100], setting('teamUrl'),
      "={{ JSON.stringify({ unit: $json.unit, message: $json.message, category: $json.category, summary: $json.summary, reasons: $json.reasons, decideAt: $execution.resumeFormUrl }) }}"),
    respond('Answer tenant', [1760, 100], 202,
      "={{ JSON.stringify({ status: 'received', next: 'A person will read your message and decide.' }) }}"),
    node('Wait for a decision', 'wait', 1.1, [1980, 100], {
      resume: 'form',
      incomingAuthentication: 'basicAuth',
      formTitle: 'Repair order',
      formDescription: "={{ $('Apply the rules').first().json.unit }}: {{ $('Apply the rules').first().json.message }}",
      formFields: {
        values: [
          { fieldLabel: 'Decision', fieldType: 'dropdown', fieldOptions: { values: [{ option: 'Create repair order' }, { option: 'No order' }] }, requiredField: true },
          { fieldLabel: 'Category', fieldType: 'dropdown', fieldOptions: { values: ['keep suggestion', 'heating', 'water', 'electricity', 'door_or_lock', 'other_repair'].map((option) => ({ option })) }, requiredField: true },
          { fieldLabel: 'Your name', requiredField: true },
        ],
      },
      limitWaitTime: true,
      resumeAmount: 3,
      resumeUnit: 'days',
      options: {},
    }, {
      webhookId: 'repair-decision',
      credentials: { httpBasicAuth: { id: 'approvalLogin001', name: 'Approval form login' } },
    }),
    code('Check decision', [2200, 100], 'triage',
      `const ticket = $('Apply the rules').first().json;
return [{ json: { unit: ticket.unit, message: ticket.message, ...readDecision($json, ticket.category) } }];`),
    when('Approved?', [2420, 100], '={{ $json.approved }}'),
    post('Create repair order', [2640, 0], setting('ordersUrl'),
      '={{ JSON.stringify({ unit: $json.unit, description: $json.message, category: $json.category, approvedBy: $json.by }) }}',
      { retryOnFail: false }), // a repeated request could create a second order
    post('Report: no order', [2640, 220], setting('teamUrl'),
      '={{ JSON.stringify({ unit: $json.unit, message: $json.message, noOrder: $json.reason, by: $json.by }) }}'),
  ],
  [
    ['Tenant message', 'Settings'],
    ['Settings', 'Check input'],
    ['Check input', 'Input valid?'],
    ['Input valid?', 'Ask the AI', 0],
    ['Input valid?', 'Refuse', 1],
    ['Ask the AI', 'Apply the rules'],
    ['Apply the rules', 'Emergency?'],
    ['Emergency?', 'Alert on-call', 0],
    ['Alert on-call', 'Answer emergency'],
    ['Emergency?', 'Ask the team', 1],
    ['Ask the team', 'Answer tenant'],
    ['Answer tenant', 'Wait for a decision'],
    ['Wait for a decision', 'Check decision'],
    ['Check decision', 'Approved?'],
    ['Approved?', 'Create repair order', 0],
    ['Approved?', 'Report: no order', 1],
  ],
);

const listings = workflow(
  'mergeListings001',
  'Merge property listings',
  [
    node('Every morning', 'scheduleTrigger', 1.2, [0, 0], { rule: { interval: [{ field: 'days', triggerAtHour: 6 }] } }),
    node('Run by hand', 'manualTrigger', 1, [0, 180], {}),
    settings([220, 0], {
      sourceA: 'https://example.invalid/source-a',
      sourceB: 'https://example.invalid/source-b',
      storeUrl: 'https://example.invalid/listings',
    }),
    get('Source A', [440, -100], setting('sourceA')),
    get('Source B', [440, 100], setting('sourceB')),
    node('Wait for both', 'merge', 3, [660, 0], { mode: 'append' }),
    code('Merge and check', [880, 0], 'listings',
      `const rows = (name, key) => {
  const reply = $(name).first()?.json;
  return Array.isArray(reply?.[key]) ? reply[key] : null; // null: source down or unknown format
};
return [{ json: mergeListings(rows('Source A', 'listings'), rows('Source B', 'objekte')) }];`),
    when('Any source read?', [1100, 0], '={{ $json.unread.length < 2 }}'),
    post('Save listings', [1320, -100], setting('storeUrl'), '={{ JSON.stringify($json) }}'),
    node('Stop: no data', 'stopAndError', 1, [1320, 100], { errorMessage: 'Both sources failed. Nothing was saved.' }),
  ],
  [
    ['Every morning', 'Settings'],
    ['Run by hand', 'Settings'],
    ['Settings', 'Source A'],
    ['Settings', 'Source B'],
    ['Source A', 'Wait for both', 0, 0],
    ['Source B', 'Wait for both', 0, 1],
    ['Wait for both', 'Merge and check'],
    ['Merge and check', 'Any source read?'],
    ['Any source read?', 'Save listings', 0],
    ['Any source read?', 'Stop: no data', 1],
  ],
);

let outdated = false;
mkdirSync(at('workflows'), { recursive: true });
for (const [file, content] of [['workflows/tenant-message-triage.json', triage], ['workflows/merge-listings.json', listings]]) {
  const json = `${JSON.stringify(content, null, 2)}\n`;
  if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(at(file), 'utf8'); } catch {}
    if (current !== json) { outdated = true; console.error(`${file} is outdated, run: node build.mjs`); }
  } else {
    writeFileSync(at(file), json);
  }
}
process.exitCode = outdated ? 1 : 0;
