#!/usr/bin/env node
// Directory listing: the ChatGPT plugin ZIP, the review forms, and a check of
// a running server against the directory rules.
//
//   npm run listing
//       Checks listing/listing.json and the cases it names, then writes
//       dist/listing/<name>.zip (plugin.json, mcp.json, icons) and
//       dist/listing/review.md (test cases, Claude form, video script).
//       Add --url https://mcp.example.com/mcp to use another server URL,
//       and --strict to fail on placeholders such as example.com.
//
//   MCP_KEY=<an MCP API key> npm run listing -- --check https://mcp.example.com/mcp
//       Checks a deployed server: the 401 challenge, the OAuth metadata, the
//       token endpoint, the OpenAI domain token, and every tool's name, title
//       and hints. Writes dist/listing/tools.md with a reason for each hint.
//       Without MCP_KEY it skips the tool checks.
//
// No dependencies beyond the MCP client the repo already has.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const OUT = join(ROOT, 'dist', 'listing');

// ---------------------------------------------------------------- build

function build({ source = join(ROOT, 'listing', 'listing.json'), url, strict }) {
  const listingDir = dirname(source);
  const listing = readJson(source);
  const suitePath = resolve(listingDir, listing.cases);
  const suite = readJson(suitePath);
  const serverUrl = url ?? listing.server_url;
  const problems = { errors: [], warnings: [] };
  const plugin = pluginJson(listing, suite, problems);
  const mcp = mcpJson(listing, serverUrl, problems);
  checkClaude(listing.claude ?? {}, problems);
  const assets = collectAssets(listing, listingDir, problems);
  findPlaceholders({ ...listing, server_url: serverUrl }, problems);

  for (const warning of problems.warnings) console.log(`warning: ${warning}`);
  for (const error of problems.errors) console.log(`error: ${error}`);
  if (problems.errors.length > 0 || (strict && problems.warnings.length > 0)) {
    console.log(strict && problems.errors.length === 0 ? 'Stopped: --strict treats warnings as errors.' : 'Nothing written.');
    return 1;
  }

  mkdirSync(OUT, { recursive: true });
  const zipPath = join(OUT, `${plugin.name}.zip`);
  writeFileSync(
    zipPath,
    zip([
      { name: 'plugin.json', data: Buffer.from(`${JSON.stringify(plugin, null, 2)}\n`) },
      { name: 'mcp.json', data: Buffer.from(`${JSON.stringify(mcp, null, 2)}\n`) },
      ...assets,
    ]),
  );
  const reviewPath = join(OUT, 'review.md');
  writeFileSync(reviewPath, reviewMarkdown(listing, suite, serverUrl, relativeTo(ROOT, suitePath)));
  console.log(`wrote ${relativeTo(ROOT, zipPath)} and ${relativeTo(ROOT, reviewPath)}`);
  return 0;
}

function pluginJson(listing, suite, problems) {
  const p = listing.plugin ?? {};
  const openai = listing.chatgpt ?? {};
  const ui = openai.interface ?? {};
  const need = (cond, message) => cond || problems.errors.push(message);

  need(/^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(p.name ?? '') && p.name.length <= 64,
    'plugin.name: lowercase letters, numbers and single hyphens, at most 64 characters');
  need(/^\d+\.\d+\.\d+$/.test(p.version ?? ''), 'plugin.version: a version such as 1.0.0');
  maxLength(p.description, 4000, 'plugin.description', problems);
  maxLength(p.author?.name, 120, 'plugin.author.name', problems, true);
  maxLength(p.author?.email, 320, 'plugin.author.email', problems);
  if (p.author?.url) httpsUrl(p.author.url, 'plugin.author.url', problems, 2048);
  if (p.homepage) httpsUrl(p.homepage, 'plugin.homepage', problems, 2048);
  need((p.keywords ?? []).length <= 25, 'plugin.keywords: at most 25');

  maxLength(ui.displayName, 30, 'chatgpt.interface.displayName', problems, true);
  maxLength(ui.shortDescription, 30, 'chatgpt.interface.shortDescription', problems, true);
  maxLength(ui.longDescription, 4000, 'chatgpt.interface.longDescription', problems, true);
  maxLength(ui.developerName, 80, 'chatgpt.interface.developerName', problems, true);
  need(Boolean(ui.category), 'chatgpt.interface.category: pick one from the dashboard, such as Productivity');
  const capabilities = ui.capabilities ?? [];
  need(capabilities.length <= 20 && capabilities.every((c) => typeof c === 'string' && c.length <= 120),
    'chatgpt.interface.capabilities: at most 20, each at most 120 characters');
  for (const field of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
    httpsUrl(ui[field], `chatgpt.interface.${field}`, problems, 1024);
  }
  const prompts = ui.defaultPrompt ?? [];
  need(prompts.length <= 3 && new Set(prompts).size === prompts.length && prompts.every((t) => t.length <= 128 && !t.includes('@')),
    'chatgpt.interface.defaultPrompt: up to 3 different prompts, at most 128 characters, no @mentions');
  for (const field of ['brandColor']) {
    if (!ui[field]) continue;
    if (!/^#[0-9A-Fa-f]{6}$/.test(ui[field])) problems.errors.push(`chatgpt.interface.${field}: #RRGGBB`);
    else if (contrast(ui[field], '#FFFFFF') < 2) problems.errors.push(`chatgpt.interface.${field}: needs 2:1 contrast against white`);
  }
  need(Boolean(ui.logo), 'chatgpt.interface.logo: the dashboard needs a primary icon before you submit');

  const cases = listingCases(suite, problems);
  const review = { ...(openai.review ?? {}) };
  for (const banned of ['test_credentials', 'reviewer_instructions']) {
    if (banned in review) problems.errors.push(`chatgpt.review.${banned}: the ZIP can't carry it. Use the dashboard's Review details.`);
  }
  httpsUrl(review.demo_recording_url, 'chatgpt.review.demo_recording_url', problems, 2048);
  const countries = openai.publication?.countries;
  if (countries !== undefined) {
    need(Array.isArray(countries) && countries.every((c) => /^[A-Z]{2}$/.test(c)), 'chatgpt.publication.countries: uppercase country codes such as US');
  }

  return {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: p.name,
    version: p.version,
    ...(p.description ? { description: p.description } : {}),
    ...(p.author ? { author: p.author } : {}),
    ...(p.homepage ? { homepage: p.homepage } : {}),
    ...(p.keywords ? { keywords: p.keywords } : {}),
    extensions: {
      'com.openai': {
        interface: ui,
        review: { ...review, test_cases: cases },
        ...(openai.publication ? { publication: openai.publication } : {}),
      },
    },
  };
}

/** The cases marked for listing, in the shape the dashboard imports: 5 positive, 3 negative. */
function listingCases(suite, problems) {
  const positive = [];
  const negative = [];
  for (const c of suite.cases ?? []) {
    if (!c.listing) continue;
    if (c.listing.kind === 'positive') {
      const tools = c.expect?.tools ?? [];
      if (tools.length === 0) problems.errors.push(`case ${c.id}: a positive listing case needs expect.tools`);
      if (!c.listing.expected_behavior) problems.errors.push(`case ${c.id}: a positive listing case needs listing.expected_behavior`);
      positive.push({
        description: c.listing.description,
        prompt: c.prompt,
        tools_triggered: tools.join(', '),
        expected_behavior: c.listing.expected_behavior,
      });
    } else if (c.listing.kind === 'negative') {
      negative.push({ description: c.listing.description, prompt: c.prompt });
    } else {
      problems.errors.push(`case ${c.id}: listing.kind is positive or negative`);
    }
    if (!c.listing.description) problems.errors.push(`case ${c.id}: listing.description is empty`);
    else if (c.listing.description.length > 4000) problems.errors.push(`case ${c.id}: listing.description is over 4000 characters`);
  }
  if (positive.length !== 5) problems.errors.push(`The first review needs exactly 5 positive cases; the suite marks ${positive.length}`);
  if (negative.length !== 3) problems.errors.push(`The first review needs exactly 3 negative cases; the suite marks ${negative.length}`);
  return { positive, negative };
}

function mcpJson(listing, serverUrl, problems) {
  httpsUrl(serverUrl, 'server URL', problems, 2048);
  let origin = 'https://invalid.example';
  try {
    origin = new URL(serverUrl).origin;
  } catch {
    // reported above
  }
  const mode = listing.client_mode ?? 'cimd';
  if (!['cimd', 'dcr'].includes(mode)) {
    problems.errors.push('client_mode: cimd or dcr. A provided client id would need its secret in the dashboard, which this server has no use for.');
  }
  return {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      [listing.plugin?.name ?? 'server']: {
        type: 'streamable-http',
        url: serverUrl,
        extensions: {
          'com.openai': {
            auth: {
              type: 'oauth',
              authorizationUrl: `${origin}/oauth/authorize`,
              tokenUrl: `${origin}/oauth/token`,
              ...(mode === 'dcr' ? { registrationUrl: `${origin}/oauth/register` } : {}),
              client: { mode },
            },
          },
        },
      },
    },
  };
}

function checkClaude(claude, problems) {
  maxLength(claude.name, 100, 'claude.name', problems, true);
  maxLength(claude.tagline, 200, 'claude.tagline', problems, true);
  maxLength(claude.description, 2000, 'claude.description', problems, true);
  const categories = claude.categories ?? [];
  if (categories.length < 1 || categories.length > 5) problems.errors.push('claude.categories: 1 to 5');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(claude.slug ?? '')) problems.errors.push('claude.slug: lowercase words joined by hyphens. It can\'t change after publishing.');
  httpsUrl(claude.documentation_url, 'claude.documentation_url', problems, 2048);
  httpsUrl(claude.privacy_policy_url, 'claude.privacy_policy_url', problems, 2048);
  for (const field of ['support_contact', 'company_name', 'review_contact', 'use_cases', 'prerequisites', 'reads_or_writes', 'data_source']) {
    if (!claude[field]) problems.errors.push(`claude.${field} is empty`);
  }
  if (categories.some((c) => /pick/i.test(c))) problems.warnings.push('claude.categories: still the placeholder. Pick real categories in the portal.');
}

function collectAssets(listing, listingDir, problems) {
  const ui = listing.chatgpt?.interface ?? {};
  const paths = new Set(['logo', 'logoDark', 'composerIcon', 'composerIconDark'].map((k) => ui[k]).filter(Boolean));
  const assets = [];
  for (const ref of paths) {
    if (!ref.startsWith('./') || ref.includes('..')) {
      problems.errors.push(`${ref}: icon paths start with ./ and stay inside the package`);
      continue;
    }
    const file = resolve(listingDir, ref);
    if (!existsSync(file)) {
      problems.errors.push(`${ref}: file not found next to listing.json`);
      continue;
    }
    const data = readFileSync(file);
    if (data.length > 5 * 1024 * 1024) problems.errors.push(`${ref}: over 5 MiB`);
    const size = imageSize(data, extname(file).toLowerCase());
    if (!size) problems.errors.push(`${ref}: use PNG, JPEG, WebP or SVG. For SVG, give numeric width and height or a viewBox.`);
    else if (size.unchecked) problems.warnings.push(`${ref}: this script doesn't read ${extname(file)} sizes. Check it's square and 48 to 4096 pixels.`);
    else if (size.width !== size.height) problems.errors.push(`${ref}: must be square, it's ${size.width}x${size.height}`);
    else if (size.width < 48) problems.errors.push(`${ref}: at least 48x48`);
    else if (!size.vector && size.width > 4096) problems.errors.push(`${ref}: at most 4096 pixels`);
    assets.push({ name: ref.slice(2), data });
  }
  return assets;
}

function imageSize(data, ext) {
  if (ext === '.png') {
    if (data.length < 24 || data.toString('ascii', 12, 16) !== 'IHDR') return undefined;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (ext === '.svg') {
    const head = data.toString('utf8').match(/<svg\b[^>]*>/s)?.[0] ?? '';
    const attr = (name) => head.match(new RegExp(`\\s${name}="\\s*([\\d.]+)(?:px)?\\s*"`))?.[1];
    const width = Number(attr('width'));
    const height = Number(attr('height'));
    if (width > 0 && height > 0) return { width, height, vector: true };
    const box = head.match(/\sviewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/);
    return box ? { width: Number(box[1]), height: Number(box[2]), vector: true } : undefined;
  }
  if (['.jpg', '.jpeg', '.webp'].includes(ext)) return { unchecked: true };
  return undefined;
}

function findPlaceholders(value, problems, path = '') {
  if (typeof value === 'string') {
    if (/\bexample\.(com|org|net)\b/.test(value) && !path.endsWith('$comment')) {
      problems.warnings.push(`${path || 'value'}: placeholder (${value})`);
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => findPlaceholders(item, problems, `${path}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) findPlaceholders(item, problems, path ? `${path}.${key}` : key);
  }
}

function reviewMarkdown(listing, suite, serverUrl, suitePath) {
  const claude = listing.claude ?? {};
  const cases = (suite.cases ?? []).filter((c) => c.listing);
  const positive = cases.filter((c) => c.listing.kind === 'positive');
  const negative = cases.filter((c) => c.listing.kind === 'negative');
  const cell = (text) => String(text ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
  const lines = [];
  const add = (...more) => lines.push(...more);

  add(`# Directory review: ${listing.chatgpt?.interface?.displayName ?? listing.plugin?.name}`, '');
  add(`Server: \`${serverUrl}\``, `Test cases: \`${suitePath}\`. Run them with the eval before you submit, signed in as the reviewer's test account.`, '');

  add('## ChatGPT', '');
  add(`Upload \`${listing.plugin?.name}.zip\` at platform.openai.com/plugins. It carries the listing text, the icons, the`,
    'test cases below and the demo video link. Enter the reviewer\'s test account under Review details, never in the ZIP.', '');
  add('### Positive cases', '', '| # | What it checks | Prompt | Tools | Expected |', '|---|---|---|---|---|');
  positive.forEach((c, i) =>
    add(`| ${i + 1} | ${cell(c.listing.description)} | ${cell(c.prompt)} | ${cell((c.expect?.tools ?? []).join(', '))} | ${cell(c.listing.expected_behavior)} |`),
  );
  add('', '### Negative cases', '', '| # | Prompt | Why it should be declined |', '|---|---|---|');
  negative.forEach((c, i) => add(`| ${i + 1} | ${cell(c.prompt)} | ${cell(c.listing.description)} |`));

  add('', '## Claude', '', 'Paste these into claude.ai/directory/manage → Submit new → MCP connector.', '');
  add('| Field | Value | Limit |', '|---|---|---|');
  const row = (label, value, limit = '') => add(`| ${label} | ${cell(value)} | ${limit} |`);
  row('Name', claude.name, `${claude.name?.length ?? 0} of 100`);
  row('One-line description', claude.tagline, `${claude.tagline?.length ?? 0} of 200`);
  row('Description', claude.description, `${claude.description?.length ?? 0} of 2000`);
  row('Categories', (claude.categories ?? []).join(', '), '1 to 5');
  row('Slug', claude.slug, "can't change after publishing");
  row('Server URL', serverUrl);
  row('Authentication', 'OAuth. Always required.');
  row('Documentation', claude.documentation_url);
  row('Privacy policy', claude.privacy_policy_url);
  row('Support', claude.support_contact);
  row('Company', `${claude.company_name ?? ''}, ${claude.company_url ?? ''}`);
  row('Review contact', claude.review_contact);
  row('Use cases', claude.use_cases);
  row('What users need first', claude.prerequisites);
  row('Reads or writes', claude.reads_or_writes);
  row('Data source', claude.data_source);
  add('', 'Example prompts (at least 3, each one works with the test account):', '');
  positive.forEach((c) => add(`- ${c.prompt}`));
  add('', 'Anthropic emails for test access when a reviewer needs it. Send the same test account as for ChatGPT.', '');

  add('## Demo video script', '', 'Record against the deployed server with the test account. About 3 minutes.', '');
  let step = 1;
  add(`${step++}. Add the connector by its URL and sign in. Show the consent page: the app's name, what it asks for, and where it sends you back.`);
  for (const c of positive) add(`${step++}. Ask: "${c.prompt}" Show the result: ${c.listing.expected_behavior}`);
  const confirmed = positive.find((c) => c.expect?.confirmation === 'asked');
  if (confirmed) add(`${step++}. Point out the confirmation in "${confirmed.prompt}": nothing changes until you confirm. Run it again and decline to show that nothing changes.`);
  if (negative[0]) add(`${step++}. Ask: "${negative[0].prompt}" Show that it's declined: ${negative[0].listing.description}`);
  add(`${step++}. Disconnect the connector, or revoke access in the system, and show that the tools stop working.`, '');

  add('## Tool hints', '', 'Run `MCP_KEY=<key> npm run listing -- --check <server URL>` to list every tool with a reason for each hint in `dist/listing/tools.md`.', '');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- check

const VERBS = new Set(
  ('get list search find count create update delete add remove set change send fetch read write open close run check ' +
    'show describe summarize export import start stop cancel approve assign archive move copy upload download schedule ' +
    'book query compute calculate validate preview sync refresh mark reply post publish submit generate convert lookup')
    .split(' '),
);

async function check(rawUrl) {
  const results = [];
  const record = (ok, item, detail = '') => {
    results.push({ ok, item });
    console.log(`${ok === true ? 'PASS' : ok === false ? 'FAIL' : 'NOTE'}  ${item}${detail ? ` (${detail})` : ''}`);
  };
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    record(false, `${rawUrl} is a URL`);
    return 1;
  }
  record(url.protocol === 'https:' && (url.port === '' || url.port === '443'), 'Public HTTPS on port 443', url.origin);

  const unauth = await timed(() =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );
  const challenge = unauth.value?.headers.get('www-authenticate') ?? '';
  record(unauth.value?.status === 401 && /^Bearer\b/.test(challenge) && challenge.includes('resource_metadata='),
    'No token: 401 with WWW-Authenticate: Bearer resource_metadata=...', `${unauth.value?.status ?? unauth.error}`);

  const prmUrl = new URL(`/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`, url);
  const prm = await getJson(prmUrl);
  record(prm?.resource === url.href, 'Protected resource metadata: resource is the server URL, path included', prm?.resource);
  record(Array.isArray(prm?.authorization_servers) && prm.authorization_servers.length === 1, 'Protected resource metadata: one authorization server');

  const issuer = prm?.authorization_servers?.[0];
  const as = issuer ? await getJson(new URL('/.well-known/oauth-authorization-server', issuer)) : undefined;
  record(Boolean(as?.code_challenge_methods_supported?.includes('S256')), 'Authorization server: PKCE S256');
  record(as?.client_id_metadata_document_supported === true, 'Authorization server: client ID metadata documents (CIMD)');
  record(Boolean(as?.token_endpoint_auth_methods_supported?.includes('none')), 'Authorization server: token endpoint auth method "none"');
  record(Boolean(as?.registration_endpoint), 'Authorization server: registration endpoint (DCR)');
  record(Boolean(as?.scopes_supported?.includes('offline_access')), 'Authorization server: offline_access in scopes_supported');
  record(!(as?.grant_types_supported ?? []).includes('client_credentials'), 'Authorization server: no client_credentials grant');

  if (as?.token_endpoint) {
    const token = await timed(() =>
      fetch(as.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'not-a-real-token', client_id: 'listing-check' }),
      }),
    );
    const body = token.value ? await token.value.json().catch(() => ({})) : {};
    record(['invalid_grant', 'invalid_client'].includes(body.error) && token.ms < 10_000,
      'Token endpoint: takes a form body, refuses a bad refresh token, answers within 10 seconds', `${body.error ?? token.error}, ${token.ms} ms`);
  }

  const domain = await timed(() => fetch(new URL('/.well-known/openai-apps-challenge', url)));
  const domainText = domain.value?.ok ? await domain.value.text() : '';
  if (domain.value?.status === 404) record(undefined, 'OpenAI domain token not set. Set OPENAI_APPS_CHALLENGE when the dashboard gives you one.');
  else record(Boolean(domainText) && /^text\/plain/.test(domain.value?.headers.get('content-type') ?? '') && !/\s/.test(domainText),
    'OpenAI domain token: plain text, the token only', `${domain.value?.status ?? domain.error}`);

  const key = process.env.MCP_KEY;
  if (!key) {
    record(undefined, 'Tool checks skipped: set MCP_KEY to an MCP API key to list the tools');
  } else {
    await checkTools(url, key, record);
  }

  const failed = results.filter((r) => r.ok === false).length;
  console.log(failed === 0 ? '\nEverything checked passed.' : `\n${failed} failed.`);
  return failed === 0 ? 0 : 1;
}

async function checkTools(url, key, record) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'listing-check', version: '0.1.0' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  const instructions = client.getInstructions?.() ?? '';
  record(instructions.length > 0 && instructions.length <= 512, 'Server instructions fit in 512 characters', `${instructions.length}`);
  const { tools } = await client.listTools();
  await client.close();
  const names = new Set();
  const rows = [];
  for (const tool of tools) {
    const a = tool.annotations ?? {};
    const verb = tool.name.split(/[_-]/)[0];
    record(!names.has(tool.name) && tool.name.length <= 64, `${tool.name}: unique, at most 64 characters`);
    names.add(tool.name);
    if (!VERBS.has(verb)) record(undefined, `${tool.name}: "${verb}" isn't on the list of verbs. Reviewers expect names that start with one.`);
    else record(true, `${tool.name}: starts with a verb`);
    record(Boolean(tool.title ?? a.title), `${tool.name}: has a title`, tool.title ?? a.title);
    const explicit = ['readOnlyHint', 'destructiveHint', 'openWorldHint'].every((h) => typeof a[h] === 'boolean');
    record(explicit, `${tool.name}: readOnlyHint, destructiveHint and openWorldHint all set`);
    if (a.readOnlyHint === true) {
      record(a.destructiveHint === false && a.openWorldHint === false, `${tool.name}: read-only tool marked true / false / false`);
    }
    record(Boolean(tool.description), `${tool.name}: has a description`);
    rows.push({ tool, reasons: hintReasons(a) });
  }
  const md = [
    '# Tool hints',
    '',
    'One sentence per hint, for the review forms that ask why each value is set.',
    '',
    '| Tool | Title | Hint | Value | Why |',
    '|---|---|---|---|---|',
    ...rows.flatMap(({ tool, reasons }) => reasons.map(([hint, value, why]) => `| ${tool.name} | ${tool.title ?? ''} | ${hint} | ${value} | ${why} |`)),
    '',
  ].join('\n');
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'tools.md'), md);
  console.log(`wrote ${relativeTo(ROOT, join(OUT, 'tools.md'))}`);
}

function hintReasons(a) {
  const reasons = [];
  if (a.readOnlyHint === true) {
    reasons.push(['readOnlyHint', true, 'It only reads. The server lets this tool send GET and HEAD requests to the connected system and nothing else.']);
  } else if (a.readOnlyHint === false) {
    reasons.push(['readOnlyHint', false, 'It changes data in the connected system, and only after the user confirms the exact change.']);
  }
  if (a.destructiveHint === false) {
    reasons.push(['destructiveHint', false, a.readOnlyHint ? "It can't change or delete anything." : 'It adds data without overwriting or deleting anything.']);
  } else if (a.destructiveHint === true) {
    reasons.push(['destructiveHint', true, 'It overwrites a value on an existing record. The user can change it back, but it is marked destructive to be safe.']);
  }
  if (a.idempotentHint !== undefined) {
    reasons.push(['idempotentHint', a.idempotentHint, a.idempotentHint ? 'Calling it twice with the same input has the same effect as calling it once.' : 'Repeating the call can change data again.']);
  }
  if (a.openWorldHint === false) {
    reasons.push(['openWorldHint', false, "It only reaches the user's own account in the connected system, never the open web or other systems."]);
  } else if (a.openWorldHint === true) {
    reasons.push(['openWorldHint', true, "It can reach systems outside the user's account."]);
  }
  return reasons;
}

// ---------------------------------------------------------------- helpers

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--strict') out.strict = true;
    else if (arg === '--url') out.url = argv[++i];
    else if (arg === '--check') out.check = argv[++i];
    else if (arg === '--source') out.source = resolve(argv[++i]);
    else {
      console.log(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return out;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function relativeTo(root, file) {
  return file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
}

function maxLength(value, max, label, problems, required = false) {
  if (value === undefined || value === '') {
    if (required) problems.errors.push(`${label} is empty`);
    return;
  }
  if (typeof value !== 'string') problems.errors.push(`${label} must be text`);
  else if (value.length > max) problems.errors.push(`${label}: ${value.length} characters, at most ${max}`);
}

function httpsUrl(value, label, problems, max) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.hash || value.length > max) throw new Error();
  } catch {
    problems.errors.push(`${label}: an https URL with no credentials or fragment, at most ${max} characters`);
  }
}

function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

async function getJson(url) {
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function timed(run) {
  const start = Date.now();
  try {
    return { value: await run(), ms: Date.now() - start };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ms: Date.now() - start };
  }
}

/** A plain ZIP: deflated entries, fixed timestamps so the same input gives the same bytes. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = (1 << 5) | 1; // 1980-01-01
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

let CRC_TABLE;
function crc32(data) {
  CRC_TABLE ??= Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Last, so every declaration above is initialized.
const args = parseArgs(process.argv.slice(2));
process.exitCode = args.check ? await check(args.check) : build(args);
