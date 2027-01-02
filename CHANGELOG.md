# Changelog

All notable changes to `@crawlclick/cli`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the package follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Outbound requests honour `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`; README documents proxies and `NODE_EXTRA_CA_CERTS` (#6).

### Fixed

- `conversion send` checks the click id locally (exit 2 if malformed) and accepts a landing URL with `cc_click` (#17).
- `publisher check` exits 2 with a clear message for an invalid site instead of 4 (#18).

- Reject unknown `registry list --phase` values with a usage error and list the valid phases (#3).
- Build and test the CLI on Windows without requiring Unix commands in the npm shell (#4).

## [0.1.0] — 2026-12-13

First public release, built on `@crawlclick/sdk` 0.1.0.

### Added

- `registry list|show`, `verify ua|ip|rdns|request` for AI crawler identification and verification.
- `publisher check` for the edge integration check.
- `partner keygen|pubkey|sign|decide|confirm` for the decision API and Ed25519 receipts.
- `conversion send` for the conversion postback.
- `docs` for documentation links, `llms.txt` and the registry.
- `--json` output on every command and stable exit codes (0 positive, 1 negative, 2 usage,
  3 inconclusive, 4 could not complete).
