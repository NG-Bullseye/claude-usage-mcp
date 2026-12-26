# ARCHITECTURE — claude-usage-mcp

## Deep Modules — OAuth-Usage → Forecast → Velocity

> Stand 2026-12-18 · geprüft gegen 3ed6bee + claude-usage-mcp#7 (Worktree batch/261218-1135)

Der Hauptflow liest die Claude-Code-OAuth-Credentials, fragt `GET /api/oauth/usage` ab (fetch, Fallback curl) — jeder Abruf läuft über den prozessübergreifenden Datei-Cache `src/usage-cache.ts` (höchstens ein Upstream-Treffer je TTL-Fenster, 429 respektiert `retry-after`), rechnet je Fenster (5h, weekly, weekly_opus) Forecast und Velocity-Empfehlung und löst optional einen Threshold-Webhook aus. Zwei Einstiege auf denselben Kern: `src/index.ts` (MCP stdio) und `src/cli.ts`. Jede Innenleben-Zelle ist datei:zeile und muss per grep -n treffen.

## Flow

> Stand 2026-12-24 · Zeilen zu Usage-Cache und Upstream-Log geprüft gegen b36eadf (maintenance#16), übrige gegen 3ed6bee + claude-usage-mcp#7

**Sequenz** (`src/index.ts:35 buildReport(usage)`)

| # | Modul | Eingang | Ausgang | Bedingung | Stellschraube | Innenleben |
|---|---|---|---|---|---|---|
| 1 | Credentials | `~/.claude/.credentials.json` / Keychain | gültiges Token | kein eigener Refresh, schreibt nie: abgelaufen → einmal neu lesen, sonst `UsageUnavailableError` (#6) | — | `src/client.ts:110 private async getValidCredentials` |
| 2 | Usage-Abruf | Token | `five_hour`, `seven_day`, `seven_day_opus` | (a) `now − fetchedAt < TTL_S` (330 s) → Cache-Body; (b) `now < blockedUntil` → letzter guter Body (≤ `MAX_STALE_S` 3600 s) sonst `UsageUnavailableError`; (c) Lock `usage.lock` belegt → letzter guter Body, sonst ≤ 15 s warten (250 ms); (d) unter Lock Cache erneut lesen, dann Abruf; 200 → Cache schreiben; 429 → `blockedUntil = now + max(retry-after ?? DEFAULT_BLOCK_S 900, TTL_S)`, anderer Status → `now + TTL_S`, jeweils letzter guter Body oder Fehler | `USAGE_URL`, `TTL_S`/`MAX_STALE_S`/`DEFAULT_BLOCK_S` (`src/usage-cache.ts:15`) | `src/client.ts:171 async fetchUsage`, `src/client.ts:198 private async fetchUpstream` |
| 2a | Usage-Cache | Zustand | `usage-cache.json`, `upstream.log`, `upstream-archive.log`, Lock | Datei-Cache in `~/.cache/claude-usage-mcp/`, tmp+rename, Lock `wx` (älter 30 s = stale); `stats()` für `node dist/cli.js --stats` | Konstruktor `(dir, now)` | `src/usage-cache.ts:52 export class UsageCache` |
| 3 | HTTP | URL + Header | Response | fetch 403 → curl; `retry-after` (Sekunden oder HTTP-Date, `src/http.ts:32 parseRetryAfter`) und `transport` in `HttpResponse`; `onAttempt` je HTTP-Versuch → `upstream.log` | `CLAUDE_USAGE_FORCE_CURL`; `preferCurl` kommt aus `usage-cache.json` | `src/http.ts:108 export async function request` |
| 4 | Forecast | Fenster | utilization, forecast, exhaustAt, velocity | Rate-Boden 3 min (`MIN_ELAPSED_MINUTES`) | `VELOCITY_CAP` (120) | `src/forecast.ts:54 export function computeForecast` |
| 5 | Report | Usage | alle Fenster + `modelLimits` (modellgebundene Limits) | — | — | `src/forecast.ts:175 export function buildReport` |
| 6 | Webhook | Report | POST JSON | URL gesetzt, ≥ Schwelle, Cooldown | `CLAUDE_USAGE_WEBHOOK_THRESHOLD_PCT` | `src/webhook.ts:72 export async function maybeNotifyThreshold` |

**Parallel**

| Modul | Eingang | Ausgang | Bedingung | Stellschraube | Innenleben |
|---|---|---|---|---|---|
| Tool `get_velocity` | window | Forecast eines Fensters | — | — | `src/index.ts:60 "get_velocity"` |
| CLI (`dist/cli.js`, Aufrufer `~/repos/voxterm/bin/voxterm-verbrauch`) | — | Report-JSON auf stdout, Fehler `{"error"}` + Exit 1 | — | — | `src/cli.ts:19 async function main` |
| CLI `--raw` | — | unveränderte Endpoint-Antwort (alle Fenster) als eine JSON-Zeile, Fehler `{"error"}` + Exit 1; gleicher Cache, kein Webhook | — | — | `src/cli.ts:19 async function main` |
| CLI `--stats` | — | `{"lastHour":n,"maxWindow1h":n,"status429_24h":n}`, Exit 0, kein Abruf | — | — | `src/cli.ts:38 --stats`, `src/usage-cache.ts:127 stats` |

## Schnittstellen

> Stand 2026-12-24 · Zeilen zu Usage-Cache und Upstream-Log geprüft gegen b36eadf (maintenance#16), übrige gegen 3ed6bee + claude-usage-mcp#7

- MCP stdio, Build `dist/` (gitignored, `npm run build`).
- Kommando `claude-usage` (`package.json` `bin` auf `dist/cli.js`; Stand 2026-12-26): Report-JSON wie in § Flow, Felder in `README.md`. `npm run build` setzt das Ausführungsrecht; Vertragstest `tests/build-executable.test.mjs`. `claude-usage --raw` liefert die unveränderte Antwort von `fetchUsage()` (Fehler `{"error"}`, rc 1); Vertragstest `tests/cli-raw.test.mjs`.
- Webhook-Zustand `~/.cache/claude-usage-mcp/webhook-state.json` (`src/webhook.ts:33 STATE_FILE`).
- Usage-Cache `~/.cache/claude-usage-mcp/usage-cache.json` (`src/usage-cache.ts:52 UsageCache`), Vertrag für Leser (z. B. cortex): `{"fetchedAt": <ms epoch des letzten guten Abrufs, 0 = keiner>, "body": "<roher Upstream-Body von /api/oauth/usage, \"\" = kein guter Wert>", "blockedUntil": <ms epoch, 0 = nicht gesperrt>, "preferCurl": <bool>}`. Frisch = `now − fetchedAt < 330 s`; gesperrt = `now < blockedUntil`.
- Upstream-Log `~/.cache/claude-usage-mcp/upstream.log`, eine Zeile je HTTP-Versuch (auch fetch→403 vor curl): `<ISO-8601 mit Offset> status=<n> transport=<fetch|curl> caller=<basename(argv[1])>`, z. B. `2026-12-18T11:35:12+01:00 status=429 transport=curl caller=cli.js`; keine Zeile wird gelöscht (maintenance#16): ab 50 KB (`LOG_ARCHIVE_BYTES`) wandern undatierte und über 24 h alte Zeilen nach `upstream-archive.log` (erst anhängen, dann `upstream.log` per tmp + rename; nur wenn `usage.lock` die eigene PID trägt). So bleibt die Datei unter den 100 KB, ab denen Prozesse mit dem alten `pruneLog` kürzen. Die Rotation des Archivs liegt außerhalb dieses Repos; `stats` liest nur `upstream.log`. Lock `usage.lock` im selben Ordner.

## Standard: Deep Modules + Flow

> Stand 2026-12-18 · geprüft gegen 3ed6bee + claude-usage-mcp#7 (Worktree batch/261218-1135)

Kanon: `~/repos/speech-engine/ARCHITECTURE.md` § Standard (R1–R5).


<!-- services:begin -->
## Aktive Services

> Stand 2026-12-22 00:11 · generiert von `~/repos/maintenance/bin/repo_inventory.py` (Skill `repo-inventar`), nicht von Hand editieren

| Art | Name | Wofür | Zustand | Zuletzt benutzt |
|---|---|---|---|---|
| mcp | `claude-usage` | MCP-Server `claude-usage` (stdio) | Prozess läuft | — |

<!-- services:end -->
