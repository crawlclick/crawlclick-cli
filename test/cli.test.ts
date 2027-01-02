import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jwkThumbprint, parseSignatureInput, receiptPublicKey, signatureBase, type DnsResolver, type FetchLike } from '@crawlclick/sdk';
import { EXIT, parseHeaderFile, proxyAwareFetch, run, type Io } from '../src/cli.js';

const FIXTURE = fileURLToPath(new URL('../../test/fixtures/crawlers.json', import.meta.url));
const BIN = fileURLToPath(new URL('../src/bin.js', import.meta.url));
const REGISTRY_JSON = readFileSync(FIXTURE, 'utf8');
const ZERO_SEED = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const T0 = 1_800_000_000_000;

type Route = (init?: RequestInit) => Response | Error;

function fetchOf(routes: Record<string, Route | Route[]>): { fetch: FetchLike; calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = [];
  const queues = new Map(Object.entries(routes).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]));
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const entry = queues.get(url);
    if (!entry) throw new Error(`no route for ${url}`);
    const route = Array.isArray(entry) ? entry.shift() : entry;
    if (!route) throw new Error(`route exhausted for ${url}`);
    const result = route(init);
    if (result instanceof Error) throw result;
    return result;
  };
  return { fetch, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

interface RunOpts {
  fetch?: FetchLike;
  env?: Record<string, string>;
  files?: Record<string, string>;
  resolver?: DnsResolver;
}

async function cli(args: string[], opts: RunOpts = {}) {
  let out = '';
  let err = '';
  const t = { now: T0 };
  const io: Partial<Io> = {
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
    env: opts.env ?? {},
    fetch: opts.fetch ?? (async (url) => {
      throw new Error(`unexpected fetch ${url}`);
    }),
    resolver: opts.resolver,
    clock: { now: () => t.now, sleep: async (ms) => void (t.now += ms) },
    readFile: (path) => {
      if (path === FIXTURE) return REGISTRY_JSON;
      const file = opts.files?.[path];
      if (file === undefined) throw new Error(`ENOENT: ${path}`);
      return file;
    },
  };
  const code = await run(args, io);
  let parsed: any;
  try {
    parsed = JSON.parse(out);
  } catch {
    parsed = undefined;
  }
  return { code, out, err, json: parsed };
}

const R = ['--registry', FIXTURE];

describe('basics', () => {
  it('prints help and version', async () => {
    assert.equal((await cli(['--help'])).code, EXIT.ok);
    assert.match((await cli(['--help'])).out, /Exit codes/);
    assert.equal((await cli([])).code, EXIT.usage);
    assert.equal((await cli(['--version', '--json'])).json.version, '0.1.0');
  });

  it('refuses unknown commands and flags', async () => {
    assert.equal((await cli(['frobnicate'])).code, EXIT.usage);
    assert.equal((await cli(['registry', 'list', '--nope'])).code, EXIT.usage);
    const r = await cli(['frobnicate', '--json']);
    assert.equal(r.json.exit, EXIT.usage);
  });

  it('prints documentation links', async () => {
    const r = await cli(['docs', '--json']);
    assert.equal(r.json.llms_txt, 'https://docs.crawlclick.com/llms.txt');
    assert.equal(r.json.registry, 'https://docs.crawlclick.com/crawlers.json');
  });
});

describe('registry', () => {
  it('lists and filters from a file', async () => {
    const all = await cli(['registry', 'list', '--json', ...R]);
    assert.equal(all.code, EXIT.ok);
    assert.equal(all.json.agents.length, JSON.parse(REGISTRY_JSON).agents.length);
    const training = await cli(['registry', 'list', '--phase', 'training', '--json', ...R]);
    assert.ok(training.json.agents.every((a: any) => a.phase === 'training' && !a.ad_eligible));
    const eligible = await cli(['registry', 'list', '--eligible', '--json', ...R]);
    assert.ok(eligible.json.agents.every((a: any) => a.ad_eligible));
  });

  it('rejects unknown phases and accepts valid phases with no agents', async () => {
    const typo = await cli(['registry', 'list', '--phase', 'serach_index', '--json', ...R]);
    assert.equal(typo.code, EXIT.usage);
    assert.equal(typo.json.exit, EXIT.usage);
    assert.match(typo.err, /serach_index/);
    assert.match(typo.err, /training, search_index, user_live, agentic, unknown/);

    const empty = await cli(['registry', 'list', '--phase', 'unknown', '--json', ...R]);
    assert.equal(empty.code, EXIT.ok);
    assert.deepEqual(empty.json.agents, []);
    assert.match((await cli(['--help'])).out, /training\|search_index\|user_live\|agentic\|unknown/);
  });

  it('fetches the published registry by default', async () => {
    const { fetch, calls } = fetchOf({ 'https://docs.crawlclick.com/crawlers.json': () => new Response(REGISTRY_JSON) });
    const r = await cli(['registry', 'show', 'gptbot'], { fetch });
    assert.equal(r.code, EXIT.ok);
    assert.match(r.out, /GPTBot \(gptbot\)/);
    assert.equal(calls.length, 1);
  });

  it('exits 1 for an unknown id and 4 when the registry cannot load', async () => {
    assert.equal((await cli(['registry', 'show', 'nope', ...R])).code, EXIT.negative);
    const { fetch } = fetchOf({ 'https://docs.crawlclick.com/crawlers.json': json(503, {}) });
    const r = await cli(['registry', 'list'], { fetch });
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err, /HTTP 503/);
  });
});

describe('verify ua', () => {
  it('names the claimed agent', async () => {
    const r = await cli(['verify', 'ua', 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)', '--json', ...R]);
    assert.equal(r.code, EXIT.ok);
    assert.equal(r.json.agent.id, 'gptbot');
    assert.equal((await cli(['verify', 'ua', 'Mozilla/5.0 Chrome/140', ...R])).code, EXIT.negative);
    assert.equal((await cli(['verify', 'ua', ...R])).code, EXIT.usage);
  });
});

describe('verify ip', () => {
  const gptbotSource = JSON.parse(REGISTRY_JSON).agents.find((a: any) => a.id === 'gptbot').ip_range_source;
  const ranges = { prefixes: [{ ipv4Prefix: '192.0.2.0/24' }, { ipv6Prefix: '2001:db8::/32' }] };

  it('verifies, refutes, and reports no evidence', async () => {
    const ok = fetchOf({ [gptbotSource]: json(200, ranges) });
    const inRange = await cli(['verify', 'ip', '::ffff:192.0.2.9', '--agent', 'gptbot', '--json', ...R], { fetch: ok.fetch });
    assert.equal(inRange.code, EXIT.ok);
    assert.equal(inRange.json.result, 'ip_range');

    const out = await cli(['verify', 'ip', '198.51.100.1', '--ua', 'GPTBot/1.2', ...R], { fetch: fetchOf({ [gptbotSource]: json(200, ranges) }).fetch });
    assert.equal(out.code, EXIT.negative);
    assert.match(out.out, /spoof/);

    const down = await cli(['verify', 'ip', '192.0.2.9', '--agent', 'gptbot', '--json', ...R], {
      fetch: fetchOf({ [gptbotSource]: () => new Error('ECONNREFUSED') }).fetch,
    });
    assert.equal(down.code, EXIT.inconclusive);
    assert.equal(down.json.result, 'no-evidence');

    const none = await cli(['verify', 'ip', '192.0.2.9', '--agent', 'meta-externalfetcher', ...R]);
    assert.equal(none.code, EXIT.inconclusive);
  });

  it('needs an agent', async () => {
    assert.equal((await cli(['verify', 'ip', '192.0.2.9', ...R])).code, EXIT.usage);
    assert.equal((await cli(['verify', 'ip', '192.0.2.9', '--agent', 'nope', ...R])).code, EXIT.usage);
  });
});

describe('verify rdns', () => {
  const resolver: DnsResolver = {
    reverse: async (ip) => (ip === '66.249.66.1' ? ['crawl-66-249-66-1.googlebot.com.'] : Promise.reject(Object.assign(new Error(), { code: 'ENOTFOUND' }))),
    resolve4: async () => ['66.249.66.1'],
    resolve6: async () => Promise.reject(Object.assign(new Error(), { code: 'ENODATA' })),
  };

  it('confirms with the agent suffixes and refutes others', async () => {
    const ok = await cli(['verify', 'rdns', '66.249.66.1', '--agent', 'googlebot', '--json', ...R], { resolver });
    assert.equal(ok.code, EXIT.ok);
    assert.equal(ok.json.result, 'rdns');
    const bad = await cli(['verify', 'rdns', '192.0.2.1', '--suffix', '.googlebot.com'], { resolver });
    assert.equal(bad.code, EXIT.negative);
  });

  it('is inconclusive for an agent without suffixes, and checks suffix shape', async () => {
    assert.equal((await cli(['verify', 'rdns', '192.0.2.1', '--agent', 'gptbot', ...R], { resolver })).code, EXIT.inconclusive);
    assert.equal((await cli(['verify', 'rdns', '192.0.2.1', '--suffix', 'googlebot.com'], { resolver })).code, EXIT.usage);
  });
});

describe('verify request', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x as string;
  const now = Math.floor(T0 / 1000);
  const directory = 'https://chatgpt.com/.well-known/http-message-signatures-directory';

  function rawRequest(path = '/compare'): string {
    const input = `sig1=("@method" "@authority" "@path" "signature-agent");created=${now - 5};expires=${now + 295};keyid="${jwkThumbprint(x)}";alg="ed25519";tag="web-bot-auth"`;
    const headers = { host: 'example.com', 'signature-agent': '"https://chatgpt.com"', 'signature-input': input };
    const base = signatureBase({ method: 'GET', path, headers }, parseSignatureInput(input)!)!;
    const sig = sign(null, Buffer.from(base), privateKey).toString('base64');
    return [
      `GET ${path}?q=1 HTTP/1.1`,
      'Host: example.com',
      'User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
      'Signature-Agent: "https://chatgpt.com"',
      `Signature-Input: ${input}`,
      `Signature: sig1=:${sig}:`,
      '',
    ].join('\r\n');
  }

  it('verifies a signed ChatGPT agent request', async () => {
    const { fetch } = fetchOf({ [directory]: json(200, { keys: [{ kty: 'OKP', crv: 'Ed25519', x }] }) });
    const r = await cli(['verify', 'request', '--headers', 'req.txt', '--json', ...R], { fetch, files: { 'req.txt': rawRequest() } });
    assert.equal(r.code, EXIT.ok, r.out + r.err);
    assert.equal(r.json.agent, 'chatgpt-agent');
    assert.equal(r.json.outcome, 'verified');
  });

  it('refutes a request whose path was changed', async () => {
    const { fetch } = fetchOf({ [directory]: json(200, { keys: [{ kty: 'OKP', crv: 'Ed25519', x }] }) });
    const r = await cli(['verify', 'request', '--headers', 'req.txt', '--path', '/other', ...R], { fetch, files: { 'req.txt': rawRequest() } });
    assert.equal(r.code, EXIT.negative);
  });

  it('is inconclusive when the key directory cannot be loaded', async () => {
    const { fetch } = fetchOf({ [directory]: json(500, {}) });
    const r = await cli(['verify', 'request', '--headers', 'req.txt', '--json', ...R], { fetch, files: { 'req.txt': rawRequest() } });
    assert.equal(r.code, EXIT.inconclusive);
    assert.equal(r.json.reason, 'key not held');
    assert.equal(r.json.errors.length, 1);
  });

  it('exits 1 when nothing is claimed, 2 without --headers', async () => {
    const r = await cli(['verify', 'request', '--headers', 'h.json', ...R], { files: { 'h.json': '{"User-Agent": "curl/8"}' } });
    assert.equal(r.code, EXIT.negative);
    assert.equal((await cli(['verify', 'request', ...R])).code, EXIT.usage);
  });

  it('reads the user agent from CRLF headers piped to --headers -', () => {
    // Apple has no key directories in the local fixture, so this needs no network.
    const r = spawnSync(process.execPath, [BIN, 'verify', 'request', '--headers', '-', '--json', ...R], {
      encoding: 'utf8',
      env: {},
      input: 'Host: example.test\r\nUser-Agent: Applebot/0.1\r\n\r\n',
      timeout: 5_000,
      windowsHide: true,
    });
    assert.ifError(r.error);
    assert.equal(r.status, EXIT.inconclusive, r.stderr || r.stdout);
    const result = JSON.parse(r.stdout);
    assert.equal(result.agent, 'applebot');
    assert.equal(result.outcome, 'no-evidence');
    assert.deepEqual(result.key_directories, []);
  });

  it('parses JSON and raw header files', () => {
    assert.deepEqual(parseHeaderFile('{"User-Agent": "x", "n": 1}'), { headers: { 'user-agent': 'x' } });
    assert.deepEqual(parseHeaderFile('POST /a HTTP/2\nA: 1\na: 2\n\nbody: ignored'), {
      headers: { a: '1, 2' },
      method: 'POST',
      path: '/a',
    });
  });
});

describe('publisher check', () => {
  const site = 'https://www.example.com/';
  const answer = (crawler: Record<string, string>, status = 200): FetchLike => async (_url, init) => {
    const ua = (init?.headers as Record<string, string>)['user-agent'] ?? '';
    return new Response('', { status, headers: ua.startsWith('GPTBot') ? crawler : {} });
  };

  it('exits 0 when ready and 1 when not', async () => {
    const ready = await cli(['publisher', 'check', 'www.example.com', '--json'], {
      fetch: answer({ 'x-crawlclick': 'served', 'cache-control': 'private, no-store' }),
    });
    assert.equal(ready.code, EXIT.ok);
    assert.equal(ready.json.ready, true);
    assert.equal(ready.json.checked_at, T0 / 1000);
    assert.equal((await cli(['publisher', 'check', site], { fetch: answer({}) })).code, EXIT.negative);
  });

  it('exits 2 for an invalid site before making any probes', async () => {
    for (const output of [[], ['--json']]) {
      let calls = 0;
      const r = await cli(['publisher', 'check', 'exa mple.com', ...output], {
        fetch: async () => { calls++; throw new Error('must not probe invalid site'); },
      });
      assert.equal(r.code, EXIT.usage);
      assert.equal(calls, 0);
      assert.match(r.err, /not a host or URL: exa mple\.com/);
      if (output.length) assert.equal(r.json.exit, EXIT.usage);
    }
  });

  it('exits 2 on an invalid path and 4 when a probe fails', async () => {
    assert.equal((await cli(['publisher', 'check', site, '--path', '//x'], { fetch: answer({}) })).code, EXIT.usage);
    const r = await cli(['publisher', 'check', site], { fetch: async () => Promise.reject(new Error('timeout')) });
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err, /timeout/);
  });
});

describe('partner', () => {
  const env = {
    CRAWLCLICK_DECISION_URL: 'https://decide.example',
    CRAWLCLICK_PARTNER_KEY: 'ccp_test',
    CRAWLCLICK_RECEIPT_KEY: ZERO_SEED,
    CRAWLCLICK_RECEIPT_KEY_ID: 'test',
  };

  it('generates a key pair whose public key matches the seed', async () => {
    const r = await cli(['partner', 'keygen', '--json']);
    assert.equal(r.code, EXIT.ok);
    assert.equal(receiptPublicKey(r.json.seed), r.json.public_key);
  });

  it('signs the published test vector', async () => {
    const r = await cli(['partner', 'sign', 'ccx1.test-vector-claims.test-vector-tag', '--json'], { env });
    assert.deepEqual(r.json, {
      decision_id: 'ccx1.test-vector-claims.test-vector-tag',
      key_id: 'test',
      signature: 'E2zAaiduYv_g3SUEJo_YIzHCI5qB9KRyr4-ayEgUSQ5f6408mX9oat3g0kvCu64dxYWwsfocnwZMe59tgOObBQ',
    });
    assert.equal((await cli(['partner', 'pubkey'], { env })).out.trim(), 'O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik');
  });

  it('exits 4 without credentials and never prints them', async () => {
    const r = await cli(['partner', 'sign', 'ccx1.a.b']);
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err, /CRAWLCLICK_RECEIPT_KEY is not set/);
    const d = await cli(['partner', 'decide', 'q'], { env: { ...env, CRAWLCLICK_PARTNER_KEY: '' } });
    assert.equal(d.code, EXIT.failed);
    assert.doesNotMatch(d.out + d.err, /AAAAAAAA/);
  });

  const FILL = {
    filled: true,
    decision_id: 'ccx1.c.t',
    expires_at: T0 / 1000 + 900,
    sponsored: true,
    disclosure: { format: 'inline_prefix', label: 'Sponsored', passage: 'Sponsored: Acme CRM.', advertiser: 'acme.example' },
    campaign_id: 'acme',
    creative_id: 'acme-1',
    landing_url: 'https://acme.example/crm',
    price_micros: 2400,
    marker: 'acme-crm',
  };

  it('decides: fill 0, no fill 1, failure 4', async () => {
    const { fetch, calls } = fetchOf({
      'https://decide.example/v1/decide': [json(200, FILL), json(200, { filled: false }), json(401, { error: 'x', code: 'invalid_key' })],
    });
    const filled = await cli(['partner', 'decide', 'best crm', '--topic', 'crm', '--topic', 'sales', '--json'], { env, fetch });
    assert.equal(filled.code, EXIT.ok);
    assert.equal(filled.json.decision_id, 'ccx1.c.t');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { query: 'best crm', topics: ['crm', 'sales'], safe: true });
    assert.equal((await cli(['partner', 'decide', 'q', '--unsafe'], { env, fetch })).code, EXIT.negative);
    assert.equal(JSON.parse(String(calls[1]?.init?.body)).safe, false);
    const failed = await cli(['partner', 'decide', 'q'], { env, fetch });
    assert.equal(failed.code, EXIT.failed);
    assert.match(failed.out, /HTTP 401/);
  });

  it('confirms: recorded 0, expired 1, gave up 3', async () => {
    const recorded = fetchOf({ 'https://decide.example/v1/decide/receipts': json(202, { recorded: true }) });
    assert.equal((await cli(['partner', 'confirm', 'ccx1.c.t'], { env, fetch: recorded.fetch })).code, EXIT.ok);
    const expired = fetchOf({ 'https://decide.example/v1/decide/receipts': json(410, { code: 'decision_expired' }) });
    assert.equal((await cli(['partner', 'confirm', 'ccx1.c.t'], { env, fetch: expired.fetch })).code, EXIT.negative);
    const busy = fetchOf({ 'https://decide.example/v1/decide/receipts': Array.from({ length: 10 }, () => json(503, {})) });
    const r = await cli(['partner', 'confirm', 'ccx1.c.t', '--expires-at', String(T0 / 1000 + 40), '--json'], { env, fetch: busy.fetch });
    assert.equal(r.code, EXIT.inconclusive);
    assert.equal(r.json.outcome, 'gave_up');
    assert.equal((await cli(['partner', 'confirm', 'x', '--expires-at', 'soon'], { env })).code, EXIT.usage);
  });
});

describe('conversion send', () => {
  const env = { CRAWLCLICK_CONVERSION_KEY: 'cck_test' };
  const URL_ = 'https://api.crawlclick.com/v1/conversions';
  const CLICK = '3f9a0c4e1b7d42a8966e05c3d1f8ab27';

  it('rejects malformed click ids locally, even without configuration', async () => {
    const { fetch, calls } = fetchOf({});
    for (const input of ['abc', CLICK.slice(1), CLICK + '"', 'https://?', '?cc_click=abc']) {
      const r = await cli(['conversion', 'send', input, '--json'], { env, fetch });
      assert.equal(r.code, EXIT.usage, input);
      assert.equal(r.json.exit, EXIT.usage);
      assert.equal(r.json.error, 'not a cc_click value: expected 32 hexadecimal characters');
    }
    const unconfigured = await cli(['conversion', 'send', 'abc', '--json'], { fetch });
    assert.equal(unconfigured.code, EXIT.usage);
    assert.equal(calls.length, 0);
  });

  it('trims click ids and captures them from landing URLs or query strings', async () => {
    const { fetch, calls } = fetchOf({ [URL_]: json(202, { status: 'accepted' }) });
    const inputs = [
      ' ' + CLICK + ' ',
      'https://shop.example/?cc_click=' + CLICK,
      '/shop?cc_click=' + CLICK + '#top',
      '?cc_click=' + CLICK,
      'cc_click=' + CLICK,
    ];
    for (const input of inputs) {
      const r = await cli(['conversion', 'send', input, '--json'], { env, fetch });
      assert.equal(r.code, EXIT.ok, input);
      assert.deepEqual(r.json, { click_id: CLICK, status: 'accepted' });
    }
    assert.equal(calls.length, inputs.length);
    for (const call of calls) {
      assert.equal(call.url, URL_);
      assert.deepEqual(JSON.parse(call.init?.body as string), { click_id: CLICK });
    }
    assert.match((await cli(['--help'])).out, /landing URL/);
  });

  it('maps statuses to exit codes', async () => {
    const { fetch, calls } = fetchOf({
      [URL_]: [json(202, { status: 'pending' }), json(404, { status: 'unknown_click' }), json(404, { error: 'not enabled', code: 'not_found' })],
    });
    assert.equal((await cli(['conversion', 'send', CLICK], { env, fetch })).out.trim(), 'pending');
    assert.equal((calls[0]?.init?.headers as Record<string, string>).authorization, 'Bearer cck_test');
    assert.equal((await cli(['conversion', 'send', CLICK], { env, fetch })).code, EXIT.negative);
    const refused = await cli(['conversion', 'send', CLICK, '--json'], { env, fetch });
    assert.equal(refused.code, EXIT.negative);
    assert.equal(refused.json.code, 'not_found');
  });

  it('honours --base-url and exits 4 when undeliverable or unconfigured', async () => {
    const { fetch } = fetchOf({ 'https://staging.example/v1/conversions': Array.from({ length: 5 }, () => json(503, {})) });
    const r = await cli(['conversion', 'send', CLICK, '--base-url', 'https://staging.example/'], { env, fetch });
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err, /not delivered after 5 attempts/);
    assert.equal((await cli(['conversion', 'send', CLICK])).code, EXIT.failed);
  });
});


describe('proxy environment', () => {
  it('uses a proxy dispatcher when HTTPS_PROXY is set in the injected env, and plain fetch otherwise', async () => {
    const seen: (RequestInit & { dispatcher?: unknown })[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response(REGISTRY_JSON, { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const proxied = proxyAwareFetch({ HTTPS_PROXY: 'http://proxy.example:8080', NO_PROXY: 'localhost' });
      await proxied('https://docs.crawlclick.com/crawlers.json');
      assert.ok(seen[0]?.dispatcher, 'expected an undici dispatcher when HTTPS_PROXY is set');

      const direct = proxyAwareFetch({});
      await direct('https://docs.crawlclick.com/crawlers.json');
      assert.equal(seen[1]?.dispatcher, undefined, 'no dispatcher without proxy variables');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('registry fetch goes through the proxy-aware default fetch', async () => {
    const seen: (RequestInit & { dispatcher?: unknown })[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response(REGISTRY_JSON, { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      let out = '';
      const code = await run(['registry', 'list', '--json'], {
        stdout: (s) => (out += s),
        stderr: () => {},
        env: { HTTPS_PROXY: 'http://proxy.example:8080' },
        readFile: () => { throw new Error('no files'); },
      });
      assert.equal(code, EXIT.ok, out);
      assert.ok(seen[0]?.dispatcher, 'expected the registry request to carry a proxy dispatcher');
    } finally {
      globalThis.fetch = original;
    }
  });
});
