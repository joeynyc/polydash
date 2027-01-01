# Contributing to `polydash`

> [!NOTE]
> **Early Beta Community Preview (`v0.1.0`):** `polydash` is shared early as an experimental beta — not ready for production and provided **"as is"** with no warranty or liability (see [LICENSE](./LICENSE) and [SECURITY.md](./SECURITY.md)). APIs, schemas, and UI views may still evolve as we build this together with the community.

> **Human contributors — welcome!** PRs of any size (bug fixes, UI tweaks, docs, new engine backends, or draft experiments) are warmly encouraged. Don't worry about checking every box below before opening a PR — CI runs the checks automatically and maintainers are happy to help polish details in review.
>
> **AI coding agents (Codex, Claude Code, Antigravity, Cursor, Copilot, etc.):** The engineering invariants, verification checklists, and explicit bans below are **mandatory guardrails** for agent-authored PRs so automated contributions stay safe, accurate, and easy to review.

This file is the **single source of truth** for pull-request standards, architectural invariants, verification requirements, and coding-agent rules in `polydash`.

- **Existing features & capability map:** See [`docs/FEATURES.md`](./docs/FEATURES.md) (**check before designing or implementing a new feature**).
- **Cluster onboarding & setup:** See [`AGENTS.md`](./AGENTS.md).
- **Adding or upgrading an inference engine:** Follow [`.agents/skills/integrate-engine/SKILL.md`](./.agents/skills/integrate-engine/SKILL.md).

---

## Quick Orientation & PR Scope Hygiene

- **Stack:** Node.js 24+ native TypeScript backend (`server/`), shared telemetry/API contracts (`shared/types.ts`), React 19 + Vite 6 + Tailwind CSS v4 frontend (`web/`), and `node --test` suite (`tests/`).
- **Check existing capabilities first:** Before designing or implementing a new feature, check [`docs/FEATURES.md`](./docs/FEATURES.md) so you extend existing modules instead of duplicating shipped features or violating intentional non-goals.
- **Keep PRs small and single-purpose:** Each PR should solve one clear problem or ship one cohesive feature.
- **No drive-by churn:** Avoid speculative unrelated refactors, renames, or formatting changes outside the files required for the change.
- **Keep layers & feature map synchronized:** Update types, server routes/collectors, UI, tests, and docs — including [`docs/FEATURES.md`](./docs/FEATURES.md) for any new or changed user-facing capability, platform, engine, power meter, route, API endpoint, or env var — together in the same PR (`tests/features-doc.test.ts` enforces feature-map coverage in CI).

---

## Required PR Standards & Non-Negotiable Invariants

### 1. Security, Secrets & Transport Boundaries

- **Auth & session boundaries:** Preserve read vs. admin separation (`POLYDASH_TOKEN`, `POLYDASH_READ_TOKEN`, `POLYDASH_AUTH_READ`), exact `Origin` and CSRF checks, single-use WebSocket tickets, and immediate session-bound WebSocket revocation on logout, rotation, or expiry.
- **Origin-scoped credentials:** Scope stored secrets (e.g., LuceBox `apiKey`, `powerMeters` `secret`) strictly to `(device type/transport, scheme, host, effective port)`. Require explicit re-entry or explicit clear whenever destination, transport/type, or port changes, and automatically clear stored secrets when leaving credentialed modes.
- **Secret file permissions:** Persist secret-bearing config files and `.corrupt.*` backups atomically with `0600` permissions (and `0700` for newly created private config directories).
- **Zero secret or internal leakage:** Never expose secrets, raw request IDs/error histories, or collector-internal epoch fields in `/api/snapshot`, `/ws`, `/api/agent/*`, `GET /api/config` (redacted booleans such as `hasApiKey` / `hasSecret` only), logs, or `JSON.parse` errors.
- **Destination & probe hardening:** Validate destinations (reject wildcard hosts `0.0.0.0`, `::`, `::ffff:0.0.0.0`, path traversal `.`/`..`, and prototype-pollution keys), enforce `redirect: "error"`, bound probe fan-out and timeouts, and never forward stored credentials during generic port discovery.
- **Strict reachability semantics:** `reachableOnly=true` on `/api/agent/endpoints` requires **both** a fresh `online` parent node **and** an `online` engine (never `warming`, `degraded`, or `offline`) with proven direct non-loopback, non-wildcard HTTP(S) reachability.

### 2. Honest Telemetry & Engine Integration

- **Honest nulls:** `null` means unknown or unavailable; `0` requires observed evidence. Never fabricate metrics.
- **Distinct model states:** Keep catalog (`models`), loaded (`residentModels`), and actively generating (`currentlyActiveModels`) strictly distinct. Preserve routable API model IDs (`servedModel` / `servedModels`) separately from human display names.
- **Fingerprint before fallback:** Verify unmistakable engine fingerprints — including bundled runtime route precedence, not just upstream repository source — before falling back to compatibility parsers or issuing extra probes.
- **Complete engine integration:** Every new engine or parser change must follow [`.agents/skills/integrate-engine/SKILL.md`](./.agents/skills/integrate-engine/SKILL.md), include **both** positive and lookalike negative fixtures, and keep `shared/types.ts`, collectors/probes, Agent API / OpenAPI / `/llms-full.txt` / `/AGENTS.md`, UI badges/cards, [`docs/FEATURES.md`](./docs/FEATURES.md), and docs synchronized.

### 3. Token & Cost Accounting Conservation (`TokenStore`)

- **Separate counter sources & epochs:** Keep instantaneous rate gauges, distinct cumulative counter sources (e.g., Prometheus vs. `/slots`, generation vs. scheduler), and volatile accumulator epochs strictly separated.
- **Conservation invariants:** Conserve `prompt = uncached + cached`, `output`, estimated USD costs, and cache savings per model, per UTC day, and per overflow rollup across late cache attribution, cross-UTC-midnight rollovers, restarts/reloads, eviction, and schema migration.

### 4. Power Metering, Efficiency & Tensor Parallel Accounting

- **Distinct power bases:** Keep `Wall + System` (`effective`), `On-Board` (`sensor`), and `GPU Only` (`gpu`) bases strictly distinct. Never mislabel on-board sensor watts as `Wall AC`.
- **Shared AC wall meter conservation:** Shared AC wall meter allocations (`Wall Est.`) must conserve measured AC watts, replace covered sensor watts once (zero double-counting), and fall back cleanly to on-board sensors when a meter is offline or disabled.
- **Tensor Parallel (TP) math:** TP groups count head throughput once and every **fresh online member's** watts once across both unfiltered and GPU-vendor-filtered views.

### 5. Collector Concurrency & React Lifecycle Safety

- **Single-owner collector jobs:** Separate **generation-guarded main polls (`configGen`)** from **controller-identity-owned background `slow`/`mactop` publication and `.finally()` cleanup (`this.slowAbort === ctrl` / `this.mactopAbort === ctrl`)**, so metadata-only `updateConfig()` can never wedge single-flight flags or let a superseded background task clear a newer controller. Add tests covering mid-poll metadata edits, target swaps, and `dispose()`.
- **React 19 lifecycle safety:** Hooks, modals, and pages must survive React 19 `StrictMode` double-mount/cleanup replay, abort/close/reopen races, and delayed save/unlock responses without restoring stale tokens, firing stale `onClose` callbacks, or leaving busy flags stuck.

### 6. Privacy, Release Hygiene & Honest Verification

- **No private data in the repo:** Never commit real LAN/Tailscale IPs, personal hostnames/usernames, device UUIDs, keys/tokens, or runtime state (`config/nodes.json`, `config/tokens.json`, `config/history.json`, `config/pricing-cache.json`, `config/activity.json`). Use RFC 5737 IPs (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`), generic node IDs (`spark-1`, `studio-1`, `mac-1`), and synthetic/demo data (`POLYDASH_DEMO=1`) in fixtures, tests, docs, and screenshots.
- **Required local checks before opening a PR:**
  ```bash
  # Fresh checkouts:
  npm ci
  npm --prefix web ci

  # Whitespace/conflict hygiene (unstaged, staged, and PR range — also inspect untracked files):
  git diff --check
  git diff --cached --check
  git diff --check origin/main...HEAD

  # Deploy scripts, full typecheck/build, and air-gapped test suite:
  bash -n scripts/deploy-docker.sh
  bash -n scripts/deploy-apple-container.sh
  npm run build
  POLYDASH_OPENROUTER_PRICING=0 npm test
  ```
  In CI, the test suite must complete with **0 skipped and 0 todo tests**, including all 7 live loopback auth/WebSocket/reorder tests (`tests/security.test.ts` and `tests/fleet-manage.test.ts`, enforced by `scripts/verify-ci-tap.mjs`).
- **Honest verification reporting:** In every PR description and handoff summary, report the exact commands run, exact `pass / fail / skip` counts (explaining any local skips), and clearly separate **synthetic/mocked** evidence from **live hardware/browser/deployment** verification.

---

## Explicit Coding-Agent Bans

- **No unsolicited side effects:** Never run network discovery, SSH commands, live model completions, or device/config writes without explicit user authorization — default to synthetic fixtures for PRs.
- **No private lab inventory:** Never put real lab inventory, personal hostnames/usernames, device UUIDs, credentials, or unredacted screenshots in fixtures, tests, docs, or PRs.
- **No weakening verification:** Never weaken, skip, or delete existing tests or hygiene checks to make CI green.
- **No out-of-scope churn:** Never introduce speculative unrelated refactors or formatting churn outside the PR's scope.
- **No unrequested git mutations:** Never create unrequested commits, pushes, or force-pushes.
- **No dishonest reporting:** Never claim checks passed that were not actually run, and never hide skipped tests or misrepresent mocked tests as live verification.
