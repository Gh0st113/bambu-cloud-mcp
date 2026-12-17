# AGENTS.md

Repo-specific notes for AI coding agents working on **bambu-cloud-mcp**, an MCP server that controls Bambu Lab 3D printers over MQTT (LAN + cloud).

## Build, test & run

- `npm install` then `npm run build` (TypeScript `strict` → `dist/`). `npm run dev` watches.
- `npm test` runs `pretest` (`npm run build`) followed by `node --test tests/` (`tests/hardening.test.mjs`). Passing unit and in-memory MCP tests does **not** prove physical printer behavior — always state explicitly whether live MQTT, LAN FTPS, or camera hardware was tested.
- Entry point is `dist/index.js`; the server speaks MCP over **stdio**. `bambu-cli.js` is a standalone shell CLI sharing the same local config store.
- `npm run login` is interactive and needs a real terminal + Bambu account; don't invoke it in CI or non-interactive contexts.

## Layout

- `src/index.ts` — registers all 10 tool groups and auto-connects configured printers on startup.
- `src/tools/*.ts` — one file per tool group; each exports a `registerXxxTools(server, fleet)` function.
- `src/fleet-manager.ts` — per-printer connection manager; branches on LAN vs cloud `mode`.
- `src/mqtt-client.ts` — Bambu MQTT protocol (status, commands, strict cloud broker TLS check, P3C/H2D `ftp://` print URL scheme).
- `src/bambu-cloud.ts` / `src/cloud-store.ts` / `src/login-cli.ts` — cloud login/API, `~/.bambu-mcp/cloud.json`, and interactive `npm run login`.
- `src/ftp-client.ts` / `src/lan-access.ts` — implicit FTPS (port 990) SD-card file operations and LAN IP/access-code resolution (including live MQTT IP lookup for cloud-mode printers on the same LAN).
- `src/camera-client.ts` / `src/camera-store.ts` — LAN-only chamber JPEG capture (TLS port 6000) and `~/.bambu-mcp/cameras.json`.
- `src/path-safety.ts` — enforces `BAMBU_MCP_FILES_DIR` local directory boundaries (default `~/Downloads`) and sanitizes remote FTP paths.
- `src/gcode-guard.ts` — blocks dangerous G-code commands and out-of-range temperatures across multi-line/commented inputs.
- `src/zip-reader.ts` — pure Node.js ZIP/3MF metadata reader (no external `unzip` binary required).
- `bambu-cli.js` — standalone CLI sharing `~/.bambu-mcp/` (or `BAMBU_MCP_CONFIG_DIR`).
- `tests/hardening.test.mjs` — automated unit and `InMemoryTransport` MCP schema/validation tests.
- `CLAUDE.md` — imports `@AGENTS.md` for Claude Code.

## Adding a tool

Register with `server.tool(name, description, zodSchema, handler)`, then wire the group into `src/index.ts`. Write descriptions and Zod `.describe()` text for a reader who is an AI assistant deciding when to call the tool — they are the tool's real UX.

## Style & conventions

- TypeScript, ES modules, 2-space indent, `strict` on. Match existing files.
- **Commit messages: Conventional Commits** (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`, `test:`).

## Gotchas

- **stdio transport:** never `console.log` to stdout — it corrupts the MCP JSON-RPC stream. Diagnostics go to `console.error` (stderr), as the existing code does.
- **One MQTT client per printer on LAN:** BambuStudio / OrcaSlicer / Home Assistant will block the connection (`connack timeout`). Cloud mode doesn't have this limit.
- **Camera & FTPS are LAN-reachable only:** camera capture needs "LAN Mode Liveview" on the printer (cloud video uses proprietary TUTK P2P). FTPS file tools (`port 990`, `basic-ftp` v6 with `allowSeparateTransferHost: false`) work for both LAN-mode and cloud-mode printers, provided the host can reach the printer's LAN IP directly.
- **Cloud vs LAN share command topics** (`device/<serial>/request`), so control tools should be mode-agnostic; only connection/auth differs.
- **Local file boundary (`BAMBU_MCP_FILES_DIR`):** `upload_file` and `download_file` only allow local files inside `BAMBU_MCP_FILES_DIR` (`path.delimiter`-separated list; defaults to `~/Downloads`), rejecting symlink escapes, Windows drive-relative paths, and `\\?\` UNC paths.
- **Secrets & config directory:** never log or commit credentials (`cloud.json`, `cameras.json`, `printers.json`). They live in `~/.bambu-mcp/` by default, overridable via `BAMBU_MCP_CONFIG_DIR` (export the same variable in your shell if using `npm run login` or `bambu-cli.js`). `BAMBU_APP_PRIVATE_KEY` and `BAMBU_APP_CERTIFICATE` override X.509 signing keys.
- **GitHub fork target (`gh` CLI):** this repository is a fork of `dylansantwani/bambu-cloud-mcp`. In any fresh clone or worktree, run `gh repo set-default Gh0st113/bambu-cloud-mcp` (or pass `--repo Gh0st113/bambu-cloud-mcp`) so `gh pr` / `gh issue` commands never target upstream by mistake.
