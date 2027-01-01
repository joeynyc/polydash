> *Welcome! If you're a human contributor, just fill out a short summary — feel free to skip any section that doesn't apply or open a draft PR early.*
>
> *If you're an **AI coding agent**, please complete every section below honestly (including exact commands and `pass / fail / skip` counts).*

## Summary & Scope

<!-- Concise summary of what this PR changes and why. Keep scope single-purpose. -->

## Before / After (or Reproducer)

<!-- Describe previous vs. new behavior, or provide a minimal reproducer for bug fixes. -->

## Affected Invariants & Feature Map

Check all invariants from [`CONTRIBUTING.md`](../CONTRIBUTING.md) touched by this PR, and confirm [`docs/FEATURES.md`](../docs/FEATURES.md) stays synchronized:

- [ ] Checked [`docs/FEATURES.md`](../docs/FEATURES.md) before building and updated it for any added/changed/removed feature, platform, engine, power meter, route, API, or env var (or N/A — internal bugfix/refactor only)
- [ ] Security, Secrets, Auth & SSRF Boundaries
- [ ] Honest `null` Telemetry & Engine Fingerprinting
- [ ] `TokenStore` Conservation & Epoch Separation
- [ ] Power Metering, Efficiency & Tensor Parallel Math
- [ ] Collector Concurrency, React 19 `StrictMode` & Cancellation Safety
- [ ] Privacy & Release Hygiene (RFC 5737 IPs / synthetic data only)

## Migration & Rollback

<!-- Required if config schema, persisted stores, or deploy scripts changed; otherwise write N/A. -->

N/A

## Verification

<!-- Check ONLY the commands you actually ran and report exact pass / fail / skip counts; explain any skips or untested paths. -->

- [ ] `npm ci` && `npm --prefix web ci` (fresh checkout)
- [ ] `git diff --check` && `git diff --cached --check` && `git diff --check origin/main...HEAD` (plus inspected untracked files)
- [ ] `bash -n scripts/deploy-docker.sh`
- [ ] `bash -n scripts/deploy-apple-container.sh`
- [ ] `npm run build`
- [ ] `POLYDASH_OPENROUTER_PRICING=0 npm test`
- Test counts: `pass: __ / fail: __ / skip: __` (reason for any skips: `N/A`)
- **Synthetic / Mocked coverage:**
- **Live Hardware / Browser / Deploy verification:** (or `None — synthetic only`)

## Screenshots (UI changes)

<!-- Use POLYDASH_DEMO=1 or sanitized synthetic data only — never include real lab IPs, personal hostnames, or credentials. -->
