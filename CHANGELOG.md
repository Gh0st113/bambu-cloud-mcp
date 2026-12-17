# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Pure Node.js ZIP/3MF parser (`src/zip-reader.ts`), removing the external `unzip` CLI dependency on Windows (#1).
- LAN credential and IP resolver (`src/lan-access.ts`) enabling FTPS SD-card file operations on cloud-mode printers via live MQTT LAN IP detection (#1).
- Automated Node.js test suite (`tests/hardening.test.mjs`) with `"pretest": "npm run build"`, portable directory test discovery (`node --test tests/`), and in-memory MCP protocol (`InMemoryTransport`) tool registration, JSON Schema, and Zod v4 validation coverage across all 10 tool groups (#1, #5, #7).
- `CLAUDE.md` importing `AGENTS.md` for Claude Code compatibility (#3).

### Changed

- Synchronized `AGENTS.md`, `CONTRIBUTING.md`, and `README.md` with the test suite (`npm test`), `BAMBU_MCP_FILES_DIR` path-boundary variable, `P3C` support, new `src/` modules, and fork `gh` CLI target guidance (#7).

### Fixed

- Updated Bambu Cloud HTTP headers (`bambu_network_agent/02.00.00.00`) and omitted `Content-Type` on `GET` requests to avoid Cloudflare `403` responses (#2).
- Hardened MQTT reconnection handling, multi-AMS tray mapping (indices `>= 4`), and P3C / H2D `ftp://` print URL scheme selection (#1).

### Security

- Resolved all 14 `npm audit` vulnerabilities (`2 critical`, `9 high`, `3 moderate`) by upgrading `@modelcontextprotocol/sdk` to `^1.32.3`, `basic-ftp` to `^6.2.6` (enabling default anti-FTP-bounce transfer-host enforcement), and `zod` to `^4.6.7` (#5).
- Enforced `BAMBU_MCP_FILES_DIR` local path boundaries (including Windows drive-relative and UNC path guards) and remote FTP path traversal / control-character sanitization (`src/path-safety.ts`) (#1).
- Hardened G-code validation against multi-line, comment-embedded, spaced/glued parameters, and unsafe temperatures (`src/gcode-guard.ts`) (#1).
- Enforced TLS certificate verification on Bambu Cloud MQTT brokers (`*.bambulab.com` / `*.bambulab.cn`, including trailing-dot FQDNs) (`src/mqtt-client.ts`) (#1).

## [2.0.0] - 2026-09-06

### Added

- Upstream `bambu-cloud-mcp` `2.0.0` baseline: Bambu Cloud passwordless login and MQTT control, LAN MQTT control, FTPS SD-card file management, LAN chamber-camera JPEG capture, multi-printer fleet management, and standalone `bambu-cli.js`.

[Unreleased]: https://github.com/Gh0st113/bambu-cloud-mcp/compare/958e3f0...HEAD
[2.0.0]: https://github.com/Gh0st113/bambu-cloud-mcp/commit/958e3f0
