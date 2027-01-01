# Changelog

All notable changes to `polydash` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Much smaller periodic saves:** `history.json`, `energy.json`, and `comparisons.json` are no longer rewritten in full every 30 seconds. Changes are appended to `<file>.journal.<id>` and folded into the main file at least every 30 minutes and on a clean stop. Existing files load unchanged. To downgrade, stop the server cleanly first: after a crash, an older release reads the main file but not the journal, and so misses up to about the last 30 minutes. `history.json` is now created with `0600` permissions like the other state files.

## [0.1.0] - 2027-01-01

Initial **early-beta community preview** of **`polydash`** (`Copyright (c) 2026 Devocracy srl`, MIT License). Provided **"as is"** without warranty and not yet intended for production use; shared early to gather feedback and community contributions.

### Highlights

- **Heterogeneous Zero-Sudo Cluster Telemetry:** Multiplexed `BatchMode=yes` SSH, local host collection, and read-only HTTP appliance polling across **NVIDIA DGX Spark / Linux GPU** (multi-GPU `nvidia-smi`, `/sys/class/hwmon`, ConnectX RoCEv2), **Apple Silicon** (`mactop` with native macOS fallback, E/P/S CPU clusters, ANE rail, unified DRAM bandwidth, TB5 RDMA), and **LuceBox** inference appliances (HTTP `:8081`/`:7744` and SSH AMD `amdgpu`/`hwmon` dual-GPU telemetry), plus storage mounts and Docker readiness.
- **22 Inference Engine Backends:** Automatic port/process discovery and live generation throughput, slots, KV/prefix cache, speculative decoding (MTP/DFlash), latency histograms, and VRAM tracking across `ds41-fast`, `tensorfold`, `hyperflare`, `nemochonk`, `strata`, `splash`, `mtplx`, `kaillm`, `nativ`, `lucebox`, `vllm`, `sglang`, `llama.cpp`, `ollama`, `mlx-serve`, `omlx`, `sushi`, `anemll-forge`, `localcode`, `litellm`, `comfyui`, and `openai-compat`.
- **External Wall Power Meters & Learned Calibration Fallback (`/efficiency`):** Polls LAN smart plugs and meters (`meross-lan`, `shelly-gen2`, `tasmota`, `home-assistant`, `http-json`) with 2-poll outage/recovery hysteresis alerts, `scripts/meross-key.mjs`, and passive per-meter linear wall-vs-sensor calibration (`config/power-calibration.json`) with opaque SHA-256 `bindingHash`/`hardwareHash` invalidation and strictly additive `effective`-mode estimates.
- **Persisted UTC Energy Accounting & Historical AI Economics (`/energy`, `GET /api/energy`):** Bounded 7-day hourly and 90-day daily energy persistence (`config/energy.json`), cumulative counter deltas with quantization plateau handling, 4-ledger separation between measured totals and estimated shared-wall allocations, dated tariff schedules, aligned kWh/USD per 1M output tokens, and strictly separate hypothetical hosted API comparisons.
- **Passive Inference Performance Comparisons (`/compare`, `GET /api/comparisons`):** Bounded 90-day UTC daily cohort rollups (`config/comparisons.json`), active-only anti-replay gating across 22 backends, 3 separated throughput channels, non-averaged reported-window TTFT summaries, basis-separated aligned energy efficiency, compatibility & engine-version comparison without unqualified winners, and formula-safe RFC 4180 CSV & JSON exports.
- **Cluster Missions & Badges (`/missions`, `GET /api/achievements`):** 80 cluster milestones (10 per category across 8 categories), 8 rank tiers derived strictly from allowlisted badge IDs, silent retroactive bootstrap, anchored 90-day streak prefix rollover, compact collectible medallion UI with accessible detail dialog, and 0-byte steady-state WS v2 summary updates.
- **Collector Health Diagnostics (`/activity`) & WebSocket v2 Incremental History (`/ws?protocol=2`):** Zero-extra-probe collector diagnostics panel, persistent cluster activity feed, and versioned incremental history deltas reducing steady-state WebSocket traffic by >75% with strict sequence/streamId validation and automatic full-snapshot recovery.
- **Read-Only Agent & Placement API (`/api/agent/*`):** Token-efficient node availability, Docker readiness, single- and multi-node confirmed RDMA placement solver, live reachable endpoint discovery, and built-in `/llms.txt`, `/llms-full.txt`, `/AGENTS.md`, `/.well-known/agent.json`, and `/api/agent/openapi.json`.
- **Security & Container Deployment:** Loopback-by-default binding, optional `POLYDASH_AUTH_READ=1` with separated admin/read tokens, `HttpOnly; SameSite=Strict` cookies + single-use 30s WebSocket tickets with instant revocation, origin-scoped `0600` secret persistence, and Docker / Docker Compose / Apple Container deployment scripts with ephemeral `tmpfs` SSH staging and rollback protection.
