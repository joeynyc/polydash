# CLAUDE.md

Read these repository guides before making changes to `polydash`:

- **[`CONTRIBUTING.md`](./CONTRIBUTING.md)** — **Single source of truth** for PR standards, security/telemetry/accounting/concurrency invariants, verification requirements, and explicit bans (**mandatory for coding agents**; human contributors are warmly welcome to open lightweight PRs anytime).
- **[`docs/FEATURES.md`](./docs/FEATURES.md)** — **Single source of truth** for existing features, UI routes, engines, APIs, env vars, owning files, and intentional non-goals. **Check it before designing or adding a feature** to avoid duplicating existing capabilities, and **update it in the same PR** whenever you add or change one (enforced by `tests/features-doc.test.ts`).
- **[`AGENTS.md`](./AGENTS.md)** — Cluster discovery, SSH/`mactop` prerequisites, and local setup playbook.
- **[`.agents/skills/integrate-engine/SKILL.md`](./.agents/skills/integrate-engine/SKILL.md)** — End-to-end checklist for integrating or updating an inference backend.

Do not duplicate rules or feature lists here — [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`docs/FEATURES.md`](./docs/FEATURES.md) are canonical so standards and capabilities never drift.
Default to synthetic fixtures (`POLYDASH_DEMO=1`, RFC 5737 IPs) for PR work, and never run unsolicited SSH/discovery/live completions or unrequested commits/pushes.
