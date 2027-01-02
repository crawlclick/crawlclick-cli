/**
 * The `crawlclick` command. Every command prints a human summary, or with `--json` one JSON
 * document on stdout, so agents and scripts can parse it. Exit codes are stable:
 *
 *   0  positive: matched, verified, ready, filled, recorded, accepted
 *   1  negative: not claimed, refuted, not ready, no fill, refused, unknown click
 *   2  usage error
 *   3  inconclusive: no evidence either way, or gave up before a deadline
 *   4  could not complete: network failure, missing configuration, unexpected answer
 *
 * `run` takes its I/O as a parameter, so the whole CLI is tested without a network or a terminal.
 */
import { readFileSync } from 'node:fs';
import { EnvHttpProxyAgent } from 'undici';
import { parseArgs } from 'node:util';
import {
  ConversionNotDeliveredError,
  ConversionsClient,
  CrawlClickApiError,
  IntegrationCheckError,
  PARTNER_ENV,
  PartnerClient,
  REGISTRY_URL,
  addKeyDirectory,
  captureClickId,
  checkAgentIp,
  claimedAgent,
  findAgent,
  generateReceiptKey,
  integrationCheck,
  isClickId,
  isValidKeyId,
  loadRanges,
  matchUserAgent,
  normaliseHost,
  parseRegistry,
  receiptKeyFromSeed,
  receiptPublicKey,
  signReceipt,
  verifyReverseDns,
  verifySignedRequest,
  type Clock,
  type DnsResolver,
  type FetchLike,
  type KeyStore,
  type Registry,
  type RegistryAgent,
  type ServeLogEntry,
} from '@crawlclick/sdk';

export const EXIT = { ok: 0, negative: 1, usage: 2, inconclusive: 3, failed: 4 } as const;

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  fetch?: FetchLike;
  resolver?: DnsResolver;
  clock?: Clock;
  readFile: (path: string) => string;
}

const DOCS = 'https://docs.crawlclick.com';

const LINKS = {
  docs: `${DOCS}/`,
  llms_txt: `${DOCS}/llms.txt`,
  llms_full_txt: `${DOCS}/llms-full.txt`,
  registry: REGISTRY_URL,
  endpoints: `${DOCS}/reference/endpoints/`,
  status: `${DOCS}/start/status/`,
  sdks: `${DOCS}/reference/sdks/`,
  pricing: 'https://www.crawlclick.com/pricing/',
};

const REGISTRY_PHASES = ['training', 'search_index', 'user_live', 'agentic', 'unknown'] as const;

export const HELP = `crawlclick — CrawlClick integration CLI

Usage: crawlclick <command> [options]

Crawler registry and verification
  registry list [--phase P] [--eligible]       List agents (P: ${REGISTRY_PHASES.join('|')})
  registry show <id>                           Show one agent
  verify ua "<user-agent>"                     Which agent a User-Agent claims to be
  verify ip <ip> (--agent ID | --ua "<ua>")    Check an address against the vendor's published ranges
  verify rdns <ip> (--agent ID | --suffix .s)  Forward-confirmed reverse DNS
  verify request --headers FILE|-              Verify a Web Bot Auth signed request
        [--method GET] [--path /] [--now UNIX]  (FILE: raw HTTP request/header lines, or a JSON object)

Publishers
  publisher check <site> [--path /]            Reproduce the edge integration check

Partners (decision API; CRAWLCLICK_DECISION_URL, CRAWLCLICK_PARTNER_KEY,
          CRAWLCLICK_RECEIPT_KEY, CRAWLCLICK_RECEIPT_KEY_ID)
  partner keygen                               New Ed25519 receipt key: seed (secret) + public key
  partner pubkey                               Public key for CRAWLCLICK_RECEIPT_KEY
  partner sign <decision_id>                   Print the receipt body for a decision id
  partner decide "<query>" [--topic T]... [--url U] [--unsafe] [--timeout-ms 2000]
                                               Request a placement (a fill counts toward your daily cap)
  partner confirm <decision_id> [--expires-at UNIX]
                                               Confirm a placement you showed

Advertisers (CRAWLCLICK_CONVERSION_KEY)
  conversion send <click_id>                   Report a conversion for a cc_click id
                                               Also accepts a landing URL or cc_click query string

Other
  docs                                         Documentation links, llms.txt and the registry

Global options
  --json              One JSON document on stdout
  --registry URL|FILE Registry source (default ${REGISTRY_URL})
  --base-url URL      Override the API base URL for conversion send
  -h, --help          Show help;  -v, --version  Show version

Exit codes: 0 positive · 1 negative · 2 usage · 3 inconclusive · 4 could not complete
`;

class UsageError extends Error {}
class Failure extends Error {}

interface Result {
  code: number;
  json: unknown;
  text: string;
}

const OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  registry: { type: 'string' },
  'base-url': { type: 'string' },
  agent: { type: 'string' },
  ua: { type: 'string' },
  suffix: { type: 'string', multiple: true },
  headers: { type: 'string' },
  method: { type: 'string' },
  path: { type: 'string' },
  now: { type: 'string' },
  phase: { type: 'string' },
  eligible: { type: 'boolean' },
  topic: { type: 'string', multiple: true },
  url: { type: 'string' },
  unsafe: { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  'expires-at': { type: 'string' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

export function version(): string {
  // dist/cli.js in a package; one level deeper when run from a test build.
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@crawlclick/cli' && pkg.version) return pkg.version;
    } catch {
      // try the next location
    }
  }
  return 'unknown';
}

function defaultIo(): Io {
  return {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    env: process.env,
    readFile: (path) => (path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8')),
  };
}

function nowMs(io: Io): number {
  return io.clock ? io.clock.now() : Date.now();
}

const proxyFetchCache = new WeakMap<object, FetchLike>();

/**
 * The default fetch, honouring HTTP_PROXY/HTTPS_PROXY/NO_PROXY (either case) from `env`.
 * Node's global fetch ignores those variables, so when one is set the request goes through
 * undici's EnvHttpProxyAgent as its dispatcher; without them the plain global fetch is
 * returned unchanged. An injected fetch (tests) is never wrapped.
 */
export function proxyAwareFetch(env: Record<string, string | undefined>): FetchLike {
  const httpProxy = env.HTTP_PROXY ?? env.http_proxy;
  const httpsProxy = env.HTTPS_PROXY ?? env.https_proxy;
  if (!httpProxy && !httpsProxy) return globalThis.fetch.bind(globalThis);
  let cached = proxyFetchCache.get(env);
  if (!cached) {
    const agent = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy: env.NO_PROXY ?? env.no_proxy });
    cached = (url, init) => globalThis.fetch(url, { ...init, dispatcher: agent } as unknown as RequestInit);
    proxyFetchCache.set(env, cached);
  }
  return cached;
}

function fetchOf(io: Io): FetchLike {
  return io.fetch ?? proxyAwareFetch(io.env);
}

function integer(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a whole number`);
  return Number(value);
}

function need(positionals: string[], index: number, what: string): string {
  const value = positionals[index];
  if (value === undefined || value === '') throw new UsageError(`missing ${what}`);
  return value;
}

function envOrFail(io: Io, name: string): string {
  const value = io.env[name]?.trim();
  if (!value) throw new Failure(`${name} is not set`);
  return value;
}

async function registryFrom(io: Io, source: string | undefined): Promise<Registry> {
  const from = source ?? REGISTRY_URL;
  try {
    if (/^https?:\/\//i.test(from)) {
      const response = await fetchOf(io)(from, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return parseRegistry(await response.json());
    }
    return parseRegistry(JSON.parse(io.readFile(from)));
  } catch (error) {
    throw new Failure(`could not load the registry from ${from}: ${message(error)}`);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function agentSummary(a: RegistryAgent): string {
  return `${a.id}\t${a.vendor}\t${a.product}\t${a.phase}\t${a.ad_eligible ? 'ad-eligible' : 'not-eligible'}`;
}

function agentDetail(a: RegistryAgent): string {
  const lines = [
    `${a.product} (${a.id})`,
    `  vendor            ${a.vendor}`,
    `  phase             ${a.phase}`,
    `  ad_eligible       ${a.ad_eligible}`,
    `  ua_match          ${a.ua_match.join(', ') || '(none: identified by Signature-Agent only)'}`,
    `  rdns_suffixes     ${a.rdns_suffixes.join(', ') || '(none)'}`,
    `  ip_range_source   ${a.ip_range_source ?? '(none)'}`,
    `  supports_signature ${a.supports_signature}`,
    `  signature_agent   ${a.signature_agent ?? '(none)'}`,
    `  key_directory     ${a.key_directory ?? '(none)'}`,
    `  docs              ${a.docs}`,
  ];
  return lines.join('\n');
}

async function resolveAgent(io: Io, values: Values, registry: Registry): Promise<RegistryAgent> {
  if (values.agent) {
    const agent = findAgent(registry, values.agent);
    if (!agent) throw new UsageError(`no agent with id ${values.agent}; see \`crawlclick registry list\``);
    return agent;
  }
  if (values.ua !== undefined) {
    const agent = matchUserAgent(registry, values.ua);
    if (!agent) throw new UsageError('that user agent claims no registry agent');
    return agent;
  }
  throw new UsageError('pass --agent ID or --ua "<user-agent>"');
}

/** Raw HTTP (request line optional, then `Name: value` lines) or a JSON object of headers. */
export function parseHeaderFile(text: string): { headers: Record<string, string>; method?: string; path?: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    const doc: unknown = JSON.parse(trimmed);
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) throw new UsageError('headers JSON must be an object');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(doc)) if (typeof v === 'string') headers[k.toLowerCase()] = v;
    return { headers };
  }
  const headers: Record<string, string> = {};
  let method: string | undefined;
  let path: string | undefined;
  const lines = trimmed.split(/\r?\n/);
  const request = /^([A-Z]+)\s+(\S+)(?:\s+HTTP\/[\d.]+)?$/.exec(lines[0] ?? '');
  if (request) {
    method = request[1];
    path = request[2];
    lines.shift();
  }
  for (const line of lines) {
    if (!line.trim()) break; // end of headers
    const at = line.indexOf(':');
    if (at <= 0) throw new UsageError(`not a header line: ${line}`);
    const name = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  return { headers, method, path };
}

async function cmdRegistry(io: Io, sub: string | undefined, positionals: string[], values: Values): Promise<Result> {
  if (sub === 'list' && values.phase !== undefined && !REGISTRY_PHASES.some((phase) => phase === values.phase)) {
    throw new UsageError(`invalid --phase ${JSON.stringify(values.phase)}; valid phases: ${REGISTRY_PHASES.join(', ')}`);
  }
  const registry = await registryFrom(io, values.registry);
  if (sub === 'list') {
    let agents = registry.agents;
    if (values.phase !== undefined) agents = agents.filter((a) => a.phase === values.phase);
    if (values.eligible) agents = agents.filter((a) => a.ad_eligible);
    return {
      code: EXIT.ok,
      json: { last_reviewed: registry.last_reviewed, agents },
      text: [`# ${agents.length} agents, registry last reviewed ${registry.last_reviewed}`, ...agents.map(agentSummary)].join('\n'),
    };
  }
  if (sub === 'show') {
    const id = need(positionals, 2, 'agent id');
    const agent = findAgent(registry, id);
    if (!agent) return { code: EXIT.negative, json: { agent: null }, text: `no agent with id ${id}` };
    return { code: EXIT.ok, json: { agent }, text: agentDetail(agent) };
  }
  throw new UsageError('usage: crawlclick registry list|show <id>');
}

async function cmdVerify(io: Io, sub: string | undefined, positionals: string[], values: Values): Promise<Result> {
  if (sub === 'ua') {
    const ua = need(positionals, 2, 'user agent');
    const registry = await registryFrom(io, values.registry);
    const agent = matchUserAgent(registry, ua) ?? null;
    return {
      code: agent ? EXIT.ok : EXIT.negative,
      json: { claimed: agent !== null, agent },
      text: agent
        ? `claims ${agent.product} (${agent.id}), ${agent.vendor}, phase ${agent.phase}. A claim, not an identity: verify it with \`crawlclick verify ip\`.`
        : 'claims no registry agent',
    };
  }

  if (sub === 'ip') {
    const ip = need(positionals, 2, 'IP address');
    const registry = await registryFrom(io, values.registry);
    const agent = await resolveAgent(io, values, registry);
    const errors: string[] = [];
    const state = await loadRanges(
      { last_reviewed: registry.last_reviewed, agents: [agent] },
      { fetch: fetchOf(io), onError: (url, e) => errors.push(`${url}: ${e.message}`) },
    );
    const result = checkAgentIp(state, agent, ip);
    const code = result === 'ip_range' ? EXIT.ok : result === 'refuted' ? EXIT.negative : EXIT.inconclusive;
    const why =
      result === 'ip_range'
        ? `in ${agent.vendor}'s published ranges: verified`
        : result === 'refuted'
          ? `not in ${agent.vendor}'s published ranges: treat as a spoof`
          : agent.ip_range_source
            ? `could not load the range file: no evidence (${errors.join('; ')})`
            : `${agent.product} publishes no range file: no evidence either way`;
    return {
      code,
      json: { ip, agent: agent.id, result, source: agent.ip_range_source, errors },
      text: `${ip} for ${agent.product} (${agent.id}): ${result}; ${why}`,
    };
  }

  if (sub === 'rdns') {
    const ip = need(positionals, 2, 'IP address');
    let suffixes = values.suffix ?? [];
    let agentId: string | null = null;
    if (suffixes.length === 0) {
      const registry = await registryFrom(io, values.registry);
      const agent = await resolveAgent(io, values, registry);
      agentId = agent.id;
      suffixes = agent.rdns_suffixes;
      if (suffixes.length === 0) {
        return {
          code: EXIT.inconclusive,
          json: { ip, agent: agent.id, result: 'no-evidence', detail: 'the agent publishes no hostname suffixes', suffixes },
          text: `${agent.product} publishes no reverse-DNS hostname suffixes: no evidence either way`,
        };
      }
    }
    for (const s of suffixes) if (!s.startsWith('.')) throw new UsageError(`suffix ${s} must start with a dot`);
    const verdict = await verifyReverseDns(ip, suffixes, io.resolver);
    const code = verdict.result === 'rdns' ? EXIT.ok : verdict.result === 'refuted' ? EXIT.negative : EXIT.inconclusive;
    return {
      code,
      json: { ip, agent: agentId, suffixes, ...verdict },
      text: `${ip}: ${verdict.result} (${verdict.detail})`,
    };
  }

  if (sub === 'request') {
    if (!values.headers) throw new UsageError('pass --headers FILE (or - for stdin)');
    const parsed = parseHeaderFile(io.readFile(values.headers));
    const method = (values.method ?? parsed.method ?? 'GET').toUpperCase();
    const path = (values.path ?? parsed.path ?? '/').split('?')[0] ?? '/';
    const now = integer(values.now, 'now') ?? Math.floor(nowMs(io) / 1000);
    const registry = await registryFrom(io, values.registry);
    const agent = claimedAgent(registry, parsed.headers) ?? null;
    if (!agent) {
      return {
        code: EXIT.negative,
        json: { agent: null, outcome: 'no-evidence', reason: 'no registry agent claimed' },
        text: 'the request claims no registry agent',
      };
    }
    // Keys are bound to a vendor: load every directory the vendor's entries name.
    const keys: KeyStore = new Map();
    const errors: string[] = [];
    const dirs = [
      ...new Set(
        registry.agents
          .filter((a) => a.vendor.toLowerCase() === agent.vendor.toLowerCase() && a.key_directory)
          .map((a) => a.key_directory as string),
      ),
    ];
    for (const dir of dirs) {
      try {
        const response = await fetchOf(io)(dir, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        addKeyDirectory(await response.json(), agent.vendor, keys);
      } catch (error) {
        errors.push(`${dir}: ${message(error)}`);
      }
    }
    const verdict = verifySignedRequest({ method, path, headers: parsed.headers }, keys, agent.vendor, now);
    const code = verdict.outcome === 'verified' ? EXIT.ok : verdict.outcome === 'refuted' ? EXIT.negative : EXIT.inconclusive;
    return {
      code,
      json: { agent: agent.id, ...verdict, key_directories: dirs, errors },
      text: `${agent.product} (${agent.id}): ${verdict.outcome}; ${verdict.reason}${errors.length ? ` [${errors.join('; ')}]` : ''}`,
    };
  }

  throw new UsageError('usage: crawlclick verify ua|ip|rdns|request …');
}

async function cmdPublisher(io: Io, sub: string | undefined, positionals: string[], values: Values): Promise<Result> {
  if (sub !== 'check') throw new UsageError('usage: crawlclick publisher check <site> [--path /]');
  const site = need(positionals, 2, 'site');
  try {
    normaliseHost(site);
  } catch {
    throw new UsageError(`not a host or URL: ${site}`);
  }
  try {
    const result = await integrationCheck(site, { path: values.path ?? '/', fetch: fetchOf(io), now: () => nowMs(io) });
    const probe = (name: string, p: typeof result.crawler) =>
      `  ${name.padEnd(8)} status ${p.status}  routed ${p.crawlclick_routed}  cache_safe ${p.cache_safe}`;
    return {
      code: result.ready ? EXIT.ok : EXIT.negative,
      json: result,
      text: [
        `${result.ready ? 'ready' : 'not ready'}: https://${result.host}${result.path}`,
        probe('crawler', result.crawler),
        probe('human', result.human),
        result.message,
      ].join('\n'),
    };
  } catch (error) {
    if (error instanceof IntegrationCheckError && /^invalid path/.test(error.message)) throw new UsageError(error.message);
    throw new Failure(message(error));
  }
}

async function cmdPartner(io: Io, sub: string | undefined, positionals: string[], values: Values): Promise<Result> {
  if (sub === 'keygen') {
    const { seed, publicKey } = generateReceiptKey();
    return {
      code: EXIT.ok,
      json: { seed, public_key: publicKey },
      text: [
        `private seed (secret; store as ${PARTNER_ENV.receiptKey}): ${seed}`,
        `public key (send to CrawlClick with your key id):     ${publicKey}`,
      ].join('\n'),
    };
  }

  if (sub === 'pubkey') {
    const seed = envOrFail(io, PARTNER_ENV.receiptKey);
    const publicKey = receiptPublicKey(seed);
    return { code: EXIT.ok, json: { public_key: publicKey }, text: publicKey };
  }

  if (sub === 'sign') {
    const decisionId = need(positionals, 2, 'decision_id');
    const seed = envOrFail(io, PARTNER_ENV.receiptKey);
    const keyId = envOrFail(io, PARTNER_ENV.receiptKeyId);
    if (!isValidKeyId(keyId)) throw new Failure(`${PARTNER_ENV.receiptKeyId} must be 1-64 of A-Z a-z 0-9 . _ -`);
    let signature: string;
    try {
      signature = signReceipt(receiptKeyFromSeed(seed), decisionId);
    } catch (error) {
      throw new Failure(`${PARTNER_ENV.receiptKey}: ${message(error)}`);
    }
    const body = { decision_id: decisionId, key_id: keyId, signature };
    return { code: EXIT.ok, json: body, text: JSON.stringify(body) };
  }

  if (sub === 'decide' || sub === 'confirm') {
    const failures: ServeLogEntry[] = [];
    let client: PartnerClient;
    try {
      client = PartnerClient.fromEnv(
        {
          fetch: fetchOf(io),
          clock: io.clock,
          decideTimeoutMs: integer(values['timeout-ms'], 'timeout-ms') ?? 2_000,
          onServeLog: (e) => {
            if (e.event === 'decide_failed') failures.push(e);
          },
        },
        io.env,
      );
    } catch (error) {
      throw new Failure(message(error));
    }

    if (sub === 'decide') {
      const query = need(positionals, 2, 'query');
      const fill = await client.decide({
        query,
        ...(values.topic ? { topics: values.topic } : {}),
        ...(values.url ? { url: values.url } : {}),
        safe: !values.unsafe,
      });
      const failure = failures[0];
      if (failure && failure.event === 'decide_failed') {
        const detail = failure.status ? `HTTP ${failure.status} ${failure.body ?? ''}` : failure.error ?? 'error';
        return { code: EXIT.failed, json: { filled: false, failure }, text: `decide failed: ${detail.trim()}` };
      }
      if (!fill) return { code: EXIT.negative, json: { filled: false }, text: 'no fill' };
      return {
        code: EXIT.ok,
        json: fill,
        text: [
          fill.disclosure.passage,
          `decision_id ${fill.decision_id}`,
          `expires_at  ${fill.expires_at}`,
          `campaign    ${fill.campaign_id} / ${fill.creative_id}  price_micros ${fill.price_micros}`,
          'Confirm only if you showed it: crawlclick partner confirm <decision_id> --expires-at <expires_at>',
        ].join('\n'),
      };
    }

    const decisionId = need(positionals, 2, 'decision_id');
    const expiresAt = integer(values['expires-at'], 'expires-at') ?? Math.floor(nowMs(io) / 1000) + 900;
    const outcome = await client.confirm({ decision_id: decisionId, expires_at: expiresAt });
    const code =
      outcome === 'recorded' || outcome === 'duplicate' ? EXIT.ok : outcome === 'gave_up' ? EXIT.inconclusive : EXIT.negative;
    return { code, json: { decision_id: decisionId, outcome }, text: outcome };
  }

  throw new UsageError('usage: crawlclick partner keygen|pubkey|sign|decide|confirm …');
}

async function cmdConversion(io: Io, sub: string | undefined, positionals: string[], values: Values): Promise<Result> {
  if (sub !== 'send') throw new UsageError('usage: crawlclick conversion send <click_id>');
  const input = need(positionals, 2, 'click_id').trim();
  let clickId: string | null = input;
  if (!isClickId(input)) {
    try {
      clickId = captureClickId(input);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      clickId = null;
    }
  }
  if (clickId === null) throw new UsageError('not a cc_click value: expected 32 hexadecimal characters');
  let client: ConversionsClient;
  try {
    client = ConversionsClient.fromEnv({ fetch: fetchOf(io), clock: io.clock, baseUrl: values['base-url'] }, io.env);
  } catch (error) {
    throw new Failure(message(error));
  }
  try {
    const status = await client.report(clickId);
    return {
      code: status === 'unknown_click' ? EXIT.negative : EXIT.ok,
      json: { click_id: clickId, status },
      text: status,
    };
  } catch (error) {
    if (error instanceof CrawlClickApiError) {
      return {
        code: EXIT.negative,
        json: { click_id: clickId, error: error.message, code: error.code ?? null, http_status: error.status },
        text: `refused: ${error.status} ${error.code ?? ''} ${error.message}`.replace(/\s+/g, ' ').trim(),
      };
    }
    if (error instanceof ConversionNotDeliveredError) throw new Failure(error.message);
    throw error;
  }
}

/** Run the CLI. Returns the exit code. */
export async function run(argv: string[], ioOverrides: Partial<Io> = {}): Promise<number> {
  const io: Io = { ...defaultIo(), ...ioOverrides };
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }));
  } catch (error) {
    io.stderr(`crawlclick: ${message(error)}\n\n${HELP}`);
    return EXIT.usage;
  }
  const json = values.json === true;
  if (values.version) {
    io.stdout(json ? JSON.stringify({ version: version() }) + '\n' : `${version()}\n`);
    return EXIT.ok;
  }
  const [command, sub] = positionals;
  if (values.help || !command || command === 'help') {
    io.stdout(HELP);
    return command || values.help ? EXIT.ok : EXIT.usage;
  }

  try {
    let result: Result;
    switch (command) {
      case 'registry':
        result = await cmdRegistry(io, sub, positionals, values);
        break;
      case 'verify':
        result = await cmdVerify(io, sub, positionals, values);
        break;
      case 'publisher':
        result = await cmdPublisher(io, sub, positionals, values);
        break;
      case 'partner':
        result = await cmdPartner(io, sub, positionals, values);
        break;
      case 'conversion':
        result = await cmdConversion(io, sub, positionals, values);
        break;
      case 'docs':
        result = {
          code: EXIT.ok,
          json: LINKS,
          text: Object.entries(LINKS)
            .map(([k, v]) => `${k.padEnd(14)} ${v}`)
            .join('\n'),
        };
        break;
      default:
        throw new UsageError(`unknown command: ${command}`);
    }
    io.stdout((json ? JSON.stringify(result.json, null, 2) : result.text) + '\n');
    return result.code;
  } catch (error) {
    if (error instanceof UsageError) {
      if (json) io.stdout(JSON.stringify({ error: error.message, exit: EXIT.usage }) + '\n');
      io.stderr(`crawlclick: ${error.message}\n`);
      return EXIT.usage;
    }
    if (json) io.stdout(JSON.stringify({ error: message(error), exit: EXIT.failed }) + '\n');
    io.stderr(`crawlclick: ${message(error)}\n`);
    return EXIT.failed;
  }
}
