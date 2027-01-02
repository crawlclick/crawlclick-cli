# crawlclick CLI

[![CI](https://github.com/crawlclick/crawlclick-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/crawlclick/crawlclick-cli/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/crawlclick/crawlclick-cli)](LICENSE)

`crawlclick` is the command-line tool for CrawlClick integrations. Use it to identify and verify AI
crawlers, check a publisher's edge integration, generate and test partner receipt keys, and send
conversion postbacks. Every command prints a short human summary, or one JSON document with
`--json`. Exit codes are stable, so agents and shell scripts can branch on them.

It is a thin layer over [`@crawlclick/sdk`](https://github.com/crawlclick/crawlclick-js).

## Install

The CLI supports Windows, macOS and Linux with Node.js 22 or later. On Windows, the npm
build scripts work with the default shell.

The package is not on npm yet; publishing is pending. Until it is, install it from GitHub:

```bash
npm install -g github:crawlclick/crawlclick-cli
crawlclick --help
```

If a global install on Windows reports that `tsc` is not recognized during Git
preparation, install into a local folder instead. In PowerShell:

```powershell
npm install --prefix .\crawlclick-tools github:crawlclick/crawlclick-cli
.\crawlclick-tools\node_modules\.bin\crawlclick.cmd --help
```

Do not run `npx crawlclick`: no package by that name on npm is ours. When `@crawlclick/cli` is
published, it will be linked from this README and from
[docs.crawlclick.com/reference/sdks/](https://docs.crawlclick.com/reference/sdks/).

## Commands

```text
registry list [--phase P] [--eligible]       List agents in the crawler registry
registry show <id>                           Show one agent
verify ua "<user-agent>"                     Which agent a User-Agent claims to be
verify ip <ip> (--agent ID | --ua "<ua>")    Check an address against the vendor's published ranges
verify rdns <ip> (--agent ID | --suffix .s)  Forward-confirmed reverse DNS
verify request --headers FILE|-              Verify a Web Bot Auth signed request
publisher check <site> [--path /]            Reproduce the edge integration check
partner keygen                               New Ed25519 receipt key pair
partner pubkey                               Public key for CRAWLCLICK_RECEIPT_KEY
partner sign <decision_id>                   Print the receipt body for a decision id
partner decide "<query>" [--topic T]...      Request a placement
partner confirm <decision_id> [--expires-at UNIX]
conversion send <click_id>                   Report a conversion for a cc_click id
docs                                         Documentation links, llms.txt and the registry
```

Global options: `--json`, `--registry URL|FILE` (default
`https://docs.crawlclick.com/crawlers.json`), `--base-url URL` (conversion send), `--help`,
`--version`.

### Exit codes

| Code | Meaning | Examples |
| --- | --- | --- |
| 0 | Positive | agent matched, `ip_range`/`rdns`/signature verified, integration ready, filled, `recorded`, `accepted` |
| 1 | Negative | no agent claimed, refuted (treat as a spoof), not ready, no fill, refused, `unknown_click` |
| 2 | Usage error | unknown command or flag, missing argument, invalid path |
| 3 | Inconclusive | no evidence either way (no range file, key not held, DNS failure), receipt `gave_up` |
| 4 | Could not complete | network failure, missing environment variable, registry unreachable |

## Examples

Is this request really GPTBot?

```bash
crawlclick verify ip 192.0.2.10 --ua "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)"
```

Verify a signed agent request captured from your logs. The file holds raw HTTP header lines (with
an optional request line), or a JSON object of headers:

```bash
crawlclick verify request --headers request.txt --json
```

Is my site routed through the CrawlClick edge?

```bash
crawlclick publisher check www.example.com --path /pricing
```

`X-Crawlclick: served` shows routing only. Your machine is not on any vendor's published ranges, so
the proxy relays your page unchanged and bills nothing.

Make a receipt key and check your own signer against it:

```bash
crawlclick partner keygen          # keep the seed secret; send CrawlClick the public key
export CRAWLCLICK_RECEIPT_KEY=…  CRAWLCLICK_RECEIPT_KEY_ID=acme-receipts-2026-12
crawlclick partner sign ccx1.test-vector-claims.test-vector-tag
```

With the all-zero test seed (`AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`) this prints the signature
from the [published test vector](https://docs.crawlclick.com/partners/receipts/).

## Credentials

The CLI reads credentials only from environment variables, never from flags, so they do not end up
in shell history or process lists:

| Variable | Used by |
| --- | --- |
| `CRAWLCLICK_DECISION_URL`, `CRAWLCLICK_PARTNER_KEY`, `CRAWLCLICK_RECEIPT_KEY`, `CRAWLCLICK_RECEIPT_KEY_ID` | `partner …` |
| `CRAWLCLICK_CONVERSION_KEY` | `conversion send` |

The partner decision API and the conversion postback are built and tested but not yet open; see
the [status page](https://docs.crawlclick.com/start/status/). `partner decide` returns a real
decision once it is: a fill counts toward your daily cap, and you should confirm only placements
you actually showed, with their disclosure.

## Proxies and private CAs

The CLI's outbound requests (registry, vendor IP ranges, key directories, and the partner and
conversion APIs) honour the standard proxy variables: set `HTTPS_PROXY` and/or `HTTP_PROXY`
(lowercase `https_proxy`/`http_proxy` also work) and requests go through that proxy, with
`NO_PROXY` listing hosts that bypass it. With none of them set, requests go direct as before.

For a corporate CA that Node does not trust by default, point `NODE_EXTRA_CA_CERTS` at the CA
bundle before starting the CLI, e.g. `NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem crawlclick ...`.
Node reads it at startup, so it cannot be set from inside a running process.

## Development

`@crawlclick/sdk` is a GitHub dependency (`github:crawlclick/crawlclick-js`) until it is on npm. To
work against a local checkout of the SDK next to this one:

```bash
(cd ../crawlclick-js && npm install && npm run build)
npm pkg set dependencies.@crawlclick/sdk=file:../crawlclick-js
npm install --no-package-lock
git checkout package.json   # keep the committed GitHub spec
npm run typecheck && npm test && npm run build
```

Tests are hermetic: `run(argv, io)` takes its fetch, DNS resolver, clock, files and output streams
as parameters.

## Releasing

1. Record changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
2. To release, rename that section to `## [X.Y.Z] - YYYY-MM-DD` and merge it.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The release workflow publishes a GitHub Release with that changelog section as its notes, and fails if the section is missing.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
