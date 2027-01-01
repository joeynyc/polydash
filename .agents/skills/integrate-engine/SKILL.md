---
name: integrate-engine
description: Integrate a new LLM or multimodal inference engine backend into polydash with automatic port/process discovery, live generation throughput (decode/prefill TPS), slots/queue, KV-cache, prefix-cache, speculative decoding (MTP/drafter), latency histograms, VRAM/memory, cumulative token & cost accounting, Web UI badges/cards, agent API docs, and unit tests. Use when adding support for a new inference server or debugging missing generation stats for an engine in polydash.
---

# Integrate a New Inference Engine into `polydash`

Use this guide whenever adding a new inference engine backend (or upgrading telemetry for an existing one) in `polydash`.

---

## 1. Audit the Target Engine First

Before editing code, inspect the engine's source code or a live instance and record the following facts:

1. **Identity & Discovery**
   - Default TCP port(s) (check whether already in `KNOWN_ENGINE_PORTS` in `server/collectors/engineProbe.ts`).
   - Executable / process name(s) shown by `ss -tlnp` (Linux) and `lsof -nP +c 0 -iTCP -sTCP:LISTEN` (macOS).
   - Container image/command keywords if commonly run in Docker.
2. **HTTP Endpoints & Content Negotiation**
   - Standard parallel probe paths already fetched by `EngineProbe.probePort()`:
     - `GET /health`
     - `GET /v1/models`
     - `GET /metrics`
   - Engine-specific extra endpoints (only fetched after fingerprinting matches, e.g. `/v1/status`, `/metrics.json`, `/props`, `/slots`, `/api/status`, `/api/ps`).
   - **Content-negotiation gotcha (`directHttpGet` vs `sshHttpGet`):**
     - `directHttpGet` sends `Accept: text/plain; version=0.0.4, text/plain, */*` on `/metrics` and `/metrics?*`.
     - `sshHttpGet` (used for loopback-only services or direct fallback) uses `curl` with default `Accept: */*`.
     - If the engine returns JSON by default on `/metrics` and Prometheus only when `Accept: text/plain` or `?format=prometheus` is sent (like Strata), handle **both** JSON and Prometheus payloads (or fetch `/metrics?format=prometheus` when `prom === null`).
   - **Auth-gated endpoints:** Check whether `/health` remains `200 OK` when an API key blocks `/v1/models` and `/metrics` with `401`. If so, skip redundant extra probes on `401` and still emit a clean snapshot from `/health` with `extra.authRequired = true`.
3. **Unmistakable Fingerprints & Precedence**
   - Identify at least 2–3 orthogonal fingerprints:
     - `/health` JSON key (e.g., `service === "<engine>"`, unique top-level field).
     - Prometheus metric prefix (e.g., `strata:`, `sushi:`, `mlx_serve:`, `hyperflare_`, `ds41_`, `tensorfold:`).
     - `/v1/models` `data[].owned_by` or model-specific metadata key.
     - Process name (`procLower`).
   - **CRITICAL PRECEDENCE RULE:** Many engines emit `vllm:*` or `llamacpp:*` compatibility metrics alongside their own prefix (e.g., Strata, Sushi, MLX-Serve). Always:
     1. Compute `looksLike<Engine>` **before** `looksLikeVllm` and `looksLikeLlamaCpp`.
     2. Exclude `!looksLike<Engine>` inside `looksLikeVllm` / `looksLikeLlamaCpp`.
     3. Dispatch `if (looksLike<Engine>)` **before** `looksLikeVllm`, `looksLikeLlamaCpp`, and `parseGenericOpenAi`.

---

## 2. Generation Stats, Counters & Accounting Invariants

Follow these invariants strictly so `/engines`, `/tokens`, `/fleet/*`, and `/api/agent/*` stay accurate and honest:

### A. Honest Nulls (Never Fabricate Zeros)
- Use `null` whenever a metric is unavailable or unexposed (e.g., auth-gated, `--metrics` disabled, or unsupported by the backend).
- Only emit `0` when telemetry actually confirms zero (e.g., `live.state === "idle"` or `running === 0`).

### B. Live Throughput (`decodeTps`, `prefillTps`, `cachedPrefillTps`)
- Always pass cumulative counters through `this.computeRates(engineId, now, outputTokens, promptTokens, cachedTokens, mtpDrafted, mtpAccepted)` to get poll-window delta rates (`decodeDeltaTps`, `prefillDeltaTps`, `cachedPrefillDeltaTps`, `mtpRecentAcceptPct`).
- If the engine only increments cumulative counters **when a request finishes**, real-time streaming TPS will look like `0` unless you read its live gauge! Prefer:
  - Live streaming gauge when `> 0` (e.g., `strata:live_tok_s`, `health.live.decode_tokens_per_second`, `decode_live.tokens_per_second`)
  - Fallback to `rates.decodeDeltaTps` / `rates.prefillDeltaTps`
- When idle, populate `extra.lastDecodeTps` and `extra.lastPrefillTps` if available — `EngineDetailCard.tsx` automatically renders `last turn XX.X tok/s` beneath the `0.0 tok/s` readout.

### C. Cumulative Token Accounting (`TokenStore`) & `promptIncludesCached`
`server/store/tokenStore.ts` persists lifetime per-node/backend/model token totals and calculates hosted API cost equivalents & cache savings on `/tokens`.

- **`promptIncludesCached` (CRITICAL — verify in the engine's source!):**
  - Set `promptIncludesCached: true` if `promptTokensTotal` **includes** `cachedTokensTotal` (standard OpenAI/vLLM semantics: `uncached = prompt - cached`, e.g., vLLM, oMLX, Strata, Sushi, MLX-Serve).
  - Set `promptIncludesCached: false` if `promptTokensTotal` counts **only uncached/computed prefill tokens** and `cachedTokensTotal` is reported separately (`totalPrompt = uncached + cached`, e.g., Hyperflare).
- **Per-model counters (`perModelTokens`):**
  - If the engine serves multiple models and exposes per-model cumulative counters, populate `perModelTokens: PerModelTokenUsage[]` (`{ model, promptTokens, cachedTokens, outputTokens, active }`). `TokenStore` automatically uses per-model baselines and prevents double-counting if per-model metrics transiently drop out.
  - Otherwise, `TokenStore` tracks engine-wide baselines and attributes deltas to the single active/primary model (or `"unattributed (multi-model)"` if multiple models are simultaneously active).
- **Counter resets:** `TokenStore` and `computeRates()` handle engine restarts (monotonically decreasing counters) automatically — always pass raw cumulative counters, never manually zero-adjusted values.

### D. Model Lists (`models`, `residentModels`, `activeModels`, `currentlyActiveModels`)
- `models`: Canonical model IDs exposed by the engine (filter out aliases like `alias_of` so aliases don't duplicate the primary model).
- `residentModels`: **Only** models currently loaded in GPU/unified memory. If the engine reports `loaded === false` or `state === "unloaded"`, set `residentModels: []` — never fall back to the installed catalog.
- `currentlyActiveModels`: Models actively processing a request or generating tokens on this poll tick.
- `activeModels`: Currently active models (or recently active within `RECENT_ACTIVE_WINDOW_MS` for multi-model engines).

### E. Slots, KV Cache, Prefix Cache, Speculative Decoding & Latency
- **`slots`**: `{ total, running, waiting, prefilling, decoding, idle }` and `parallelSlots`, `activeRequests` (usually `running`).
- **`kvCachePct`**: Percentage in **`0..100`** (many engines like vLLM and Strata emit `0..1` ratios — normalize with `raw <= 1 ? raw * 100 : raw` and clamp `0..100`).
- **`kvCacheUsedBytes` / `kvCacheTotalBytes`** (or `kvPagesTotal` / `kvPagesFree` / `kvPagesCached`, or `extra.kvUsedTokens` / `extra.kvPoolTokens` — `EngineDetailCard.tsx` renders all three automatically!).
- **`prefixCacheHitPct`**: Percentage in `0..100` (`cached / totalPrompt * 100` or `hits / queries * 100`).
- **Speculative decoding (MTP / DFlash / Drafter)**: Set `mtpDraftedTotal`, `mtpAcceptedTotal`, `mtpAcceptPct` (prefer `rates.mtpRecentAcceptPct`, fallback to cumulative ratio), and `drafter: true`.
- **Latency histograms**: Use `prom.getHistogramQuantile("<metric>", 0.5)` / `0.95` for `ttftMedianSec`, `ttftP95Sec`, and `tpotMedianSec` (rounded with `round2`).
- **Memory & Uptime**: Populate `deviceMemBytes`, `deviceMemPeakBytes`, and `uptimeSec` whenever exposed.

### F. `extra` Fields Automatically Rendered by `EngineDetailCard.tsx`
Without modifying any React component, setting these keys on `snapshot.extra` enriches the UI automatically:
- `lastDecodeTps`, `lastPrefillTps` — shown as `last turn X.X tok/s` when idle
- `kvUsedTokens`, `kvPoolTokens` — shown under KV Cache bar when byte/page counts are absent
- `kvCacheDtype` — shown as a header pill (e.g. `Q8_0`, `FP8`)
- `backendSummary` — shown in card footer when not running inside a named Docker container

---

## 3. Complete File-by-File Integration Checklist

Make sure every layer below is updated for backend ID `<id>` (lowercase slug, e.g., `strata`):

| # | File | What to Update |
| :- | :--- | :--- |
| 1 | `shared/types.ts` | Add `"<id>"` to `EngineBackend` union type. |
| 2 | `server/collectors/engineProbe.ts` | 1. Add process hint(s) to `ENGINE_PROCESS_HINTS` (and default port to `KNOWN_ENGINE_PORTS` if missing).<br>2. Add container regex match in `matchContainerName()`.<br>3. Add `looksLike<Engine>` detection in `probePort()` (exclude from `looksLikeVllm`/`looksLikeLlamaCpp` if emitting compatible Prometheus metrics).<br>4. Fetch engine-specific extra endpoints when `looksLike<Engine>` is true; update `anyHttpReachable`, `anyHttp2xx`, and `hasParsedPayload`.<br>5. Add `<id>` to unreachable `hintedBackend` fallback, valid-inference guard, dispatch chain (`parse<Engine>`), and `parseGenericOpenAi()` process fallback.<br>6. Implement `private parse<Engine>(...)`. |
| 3 | `server/collectors/dgxCollector.ts` | (If engine runs on Linux/NVIDIA GPUs) Add process-name matching in `matchedProc` so native GPU VRAM (`deviceMemBytes`) and `uptimeSec` enrich snapshots when HTTP doesn't report them. |
| 4 | `server/routes/agentApi.ts` | Add `<id>` to the OpenAPI `backend` query parameter description and the `/llms-full.txt` endpoint docs string. |
| 5 | `web/src/lib/format.ts` | Add `case '<id>': return '<DisplayName>';` in `engineLabel()`. |
| 6 | `web/src/components/ui/Badges.tsx` | Add `<id>` color entry to `palette` in `EngineBadge` using existing theme CSS variables (`--accent*`, `--status-cyan*`, `--status-violet*`, `--status-info*`, `--status-warning*`, `--status-success*`). |
| 7 | `web/src/components/TopologyRingSvg.tsx` | Add `'<id>'` to `llmBackends` in `pickPrimaryEngine()`. |
| 8 | `docs/FEATURES.md`, `docs/agent-api.md`, `README.md`, `AGENTS.md` | Add `<id>` to the canonical feature map (`docs/FEATURES.md`) and supported backend lists, update the backend count, and add any launch/metrics tuning tip in `AGENTS.md` Step D. |
| 9 | `tests/collectors.test.ts` | Add unit tests exercising `parse<Engine>()` across: (a) live metrics (TPS, slots, KV/prefix cache, MTP/drafter, cumulative tokens, and exact `promptIncludesCached` semantics), (b) unloaded/idle state (`residentModels: []`, `currentlyActiveModels: []`), and (c) auth-gated or fallback payloads. |

> **Public-repo hygiene:** Never commit real LAN/Tailscale IPs, personal hostnames, or usernames in tests, docs, or comments. Use RFC 5737 IPs (`192.0.2.x`) and generic node IDs (`spark-1`, `studio-1`, `mac-1`). `tests/deploy-and-hygiene.test.ts` enforces this automatically.

---

## 4. Verification & Live Testing Checklist

1. **Typecheck, synthetic unit tests, and full production build (required baseline):**
   For PRs and default agent workflows, synthetic/captured HTTP fixtures in `tests/` — covering **both** positive and lookalike negative cases — are the default and required baseline (see [`CONTRIBUTING.md`](../../../CONTRIBUTING.md)):
   ```bash
   git diff --check
   npm run build
   POLYDASH_OPENROUTER_PRICING=0 npm test
   ```
2. **Test against a live running engine instance (optional — ONLY when explicitly authorized by the user):**
   Do **not** start live engines, query live nodes, or send live completion requests unless the user explicitly asks for live verification. When authorized:
   - Start the engine on a monitored node (bound to LAN or loopback) and start `polydash` (`npm start`).
   - Verify discovery and metadata via the Agent API:
     ```bash
     curl -s 'http://127.0.0.1:5555/api/agent/endpoints?backend=<id>' | jq .
     ```
   - Send a real completion request to the engine (e.g., `POST /v1/chat/completions` with `max_tokens: 128`) and poll `/api/snapshot` while generating AND after completion to confirm:
     - `backend === "<id>"`, `status === "online"`, `httpReachable === true`
     - `decodeTps` / `prefillTps` go non-zero during generation (and `extra.lastDecodeTps` populates when idle)
     - `promptTokensTotal`, `cachedTokensTotal`, `outputTokensTotal` increment cleanly and appear in `tokenTotals` on `/tokens` without double-counting
     - `slots`, `kvCachePct`, `prefixCacheHitPct`, `mtpAcceptPct`, `ttftMedianSec`, `deviceMemBytes`, and `uptimeSec` reflect real values
     - Second prompt with shared prefix exercises `cachedTokensTotal` and `prefixCacheHitPct`
