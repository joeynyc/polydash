# Deploying polydash

`polydash` can run natively on Node.js 24+, inside **Docker** (single container or **Docker Compose**), or inside **Apple's native `container` CLI** on macOS 26/27.

All deployment modes **bind/publish to `127.0.0.1` (loopback) by default** so private cluster telemetry is never accidentally exposed to a LAN. LAN or reverse-proxy exposure requires an explicit opt-in (`BIND_HOST=0.0.0.0`, `PUBLISH_HOST=0.0.0.0`, or `--bind 0.0.0.0`). Both deploy scripts also normalize IPv6 publish addresses (`--bind ::1`, `--bind fd00::1`, `--bind ::`) automatically.

| Method | Best For | Local Mac Polling (`connection: "local"`) | Image / Runtime |
| :--- | :--- | :--- | :--- |
| **Native Node.js 24+** | Running directly on a Mac or Linux host with zero virtualization | Supported directly | Host Node.js 24+ |
| **Docker / Docker Compose** | Linux servers, Docker Desktop, OrbStack, CI/homelab stacks | Use `connection: "ssh"` to the Mac's LAN/Tailscale IP | Multi-stage `node:24-bookworm-slim` (`arm64` / `amd64`) |
| **Apple Container (`container` CLI)** | Native lightweight Linux microVMs on Apple Silicon Macs without Docker Desktop | Use `connection: "ssh"` to the Mac's LAN/Tailscale IP | Multi-stage `node:24-bookworm-slim` (`arm64`) |

---

## 1. Native Node.js (Host Install)

Requires **Node.js 24+** (native TypeScript execution):

```bash
npm ci
npm --prefix web ci
npm run build

# Optional: copy example inventory without clobbering an existing config/nodes.json (gitignored)
[ -e config/nodes.json ] || cp config/nodes.example.json config/nodes.json

# Start locally on loopback (http://127.0.0.1:5555)
npm start
```

To try the UI immediately without configuring SSH nodes, launch the synthetic 6-node demo fleet:

```bash
POLYDASH_DEMO=1 npm start
```

For explicit LAN / Tailscale access, generate and retain separated admin and read tokens (see [Section 7](#7-security-lan-exposure--token-management)):

```bash
BIND_HOST=0.0.0.0 POLYDASH_TOKEN="$POLYDASH_TOKEN" npm start

# Recommended: also require authentication on all read APIs and /ws with a separate least-privilege read token:
BIND_HOST=0.0.0.0 \
  POLYDASH_TOKEN="$POLYDASH_TOKEN" \
  POLYDASH_READ_TOKEN="$POLYDASH_READ_TOKEN" \
  POLYDASH_AUTH_READ=1 \
  npm start
```

---

## 2. Docker (`./scripts/deploy-docker.sh`)

The helper script preflights mounts and builds the multi-stage image **before** touching any running container, stops the previous container gracefully (`docker stop -t 10` so persistent stores flush cleanly), stages read-only mounted SSH credentials into a dedicated `tmpfs` mount at `/run/polydash-ssh` (unique per-run `mktemp -d` subdir, enforced via `POLYDASH_REQUIRE_TMPFS_STAGING=1`, cleaned up on exit without touching `/root/.ssh`), waits for `GET /api/health` to return `200 OK`, and automatically rolls back to the previous container if the replacement fails health verification.

```bash
# Default: build and publish on loopback only (127.0.0.1:5555)
./scripts/deploy-docker.sh

# Explicit LAN opt-in with separated admin + read tokens and authenticated read APIs
./scripts/deploy-docker.sh up \
  --bind 0.0.0.0 \
  --port 5555 \
  --token "$POLYDASH_TOKEN" \
  --read-token "$POLYDASH_READ_TOKEN" \
  --auth-read

# Synthetic demo fleet inside Docker (skips ~/.ssh and ./config host mounts completely)
./scripts/deploy-docker.sh up --demo

# Operational commands
./scripts/deploy-docker.sh status
./scripts/deploy-docker.sh logs -f
./scripts/deploy-docker.sh restart
./scripts/deploy-docker.sh stop
```

Key flags:
- `--port <N>` — Host port to publish (default: `5555`, or `$PORT`).
- `--bind <ip>` — Host interface IP (default: `127.0.0.1`; supports IPv4 and IPv6 like `::1` or `fd00::1`; pass `0.0.0.0` for explicit LAN opt-in).
- `--token <tok>` — Sets `POLYDASH_TOKEN` (admin token for `GET /api/config`, `/api/nodes` mutations, and reads).
- `--read-token <tok>` — Sets `POLYDASH_READ_TOKEN` (least-privilege read-only token for read APIs, root discovery docs, `/ws`, and `/api/auth/ws-ticket`; rejected on `/api/config` and `/api/nodes` mutations).
- `--auth-read` — Sets `POLYDASH_AUTH_READ=1` (env var also accepts `true` or `yes`, case-insensitive; requires `--token` and/or `--read-token`), requiring authentication on `/api/*` (except `/api/health` and `/api/auth/{status,session,logout}`), root discovery docs (`/llms.txt`, `/llms-full.txt`, `/AGENTS.md`, `/.well-known/agent.json`), and `/ws`.
- `--public-url <url>` — Sets `POLYDASH_PUBLIC_URL` for reverse-proxy discovery links (`/llms.txt`, `/AGENTS.md`, `/.well-known/agent.json`).
- `--allowed-origins <v>` — Sets `POLYDASH_ALLOWED_ORIGINS`.
- `--trust-proxy` — Sets `POLYDASH_TRUST_PROXY=1` so `X-Forwarded-Proto: https` from a non-loopback trusted reverse proxy marks `polydash_session` cookies `Secure` (only enable when `polydash` is isolated behind that proxy).
- `--no-openrouter-pricing` — Sets `POLYDASH_OPENROUTER_PRICING=0` to disable outbound OpenRouter model pricing sync for air-gapped deployments (also forwarded automatically when `POLYDASH_OPENROUTER_PRICING` is set in the environment).
- `--demo` — Sets `POLYDASH_DEMO=1` to run the synthetic 6-node fleet fixture **without mounting `~/.ssh`, NVIDIA Sync keys, or `./config`**.
- `--ssh-dir <path>` — Host SSH directory mounted read-only at `/mnt/ssh` in live mode (default: `~/.ssh`; `~/` and relative paths are resolved to absolute paths).
- `--config-dir <path>` — Host config directory mounted at `/app/config` in live mode (default: `./config`).
- `--no-build` — Reuse an already-built `polydash:latest` image.

---

## 3. Docker Compose

```bash
# Live deployment (default: publishes on 127.0.0.1:5555 only, mounts ./config and ~/.ssh:ro, stages SSH in tmpfs)
docker compose up -d --build

# Explicit LAN opt-in with separated admin + read tokens and read authentication
PUBLISH_HOST=0.0.0.0 PORT=5555 \
  POLYDASH_TOKEN="$POLYDASH_TOKEN" \
  POLYDASH_READ_TOKEN="$POLYDASH_READ_TOKEN" \
  POLYDASH_AUTH_READ=1 \
  docker compose up -d --build

# Air-gapped deployment (disable outbound OpenRouter pricing sync)
POLYDASH_OPENROUTER_PRICING=0 docker compose up -d --build

# Isolated synthetic demo deployment (zero private ./config or ~/.ssh mounts!)
docker compose --profile demo up -d --build polydash-demo

# Inspect logs or stop gracefully
docker compose logs -f
docker compose down
```

`docker-compose.yml` separates live and demo services cleanly:
- **`polydash`** (live cluster): mounts `./config:/app/config`, `${SSH_DIR:-~/.ssh}:/mnt/ssh:ro` (prefer a dedicated minimal monitoring directory like `SSH_DIR=~/.ssh-polydash` rather than mounting your full default `~/.ssh`), and a dedicated in-memory `tmpfs` at `/run/polydash-ssh` (`rw,noexec,nosuid,nodev,size=16m,mode=0700`) with `POLYDASH_SSH_STAGE_ROOT=/run/polydash-ssh` and `POLYDASH_REQUIRE_TMPFS_STAGING=1`.
- **`polydash-demo`** (`profiles: ["demo"]`): sets `POLYDASH_DEMO=1` with **no** `./config` or `~/.ssh` volume mounts.

If your `~/.ssh/config` on macOS references NVIDIA Sync's key (`~/Library/Application Support/NVIDIA/Sync/config/nvsync.key`), uncomment the optional `/mnt/nvsync:ro` volume line in `docker-compose.yml` (the `deploy-*.sh` scripts auto-detect and mount it automatically in live mode).

---

## 4. Apple Container (`./scripts/deploy-apple-container.sh`)

On macOS 26/27 with Apple's native [`container`](https://github.com/apple/container) CLI:

```bash
# One-time setup (if not already installed/started)
brew install container
container system start

# Default: build and publish on loopback only (127.0.0.1:5555)
./scripts/deploy-apple-container.sh

# Explicit LAN opt-in with custom VM resources, separated tokens, and read auth
./scripts/deploy-apple-container.sh up \
  --bind 0.0.0.0 \
  --port 5555 \
  --cpus 2 \
  --memory 1G \
  --token "$POLYDASH_TOKEN" \
  --read-token "$POLYDASH_READ_TOKEN" \
  --auth-read

# Synthetic demo fleet (skips ~/.ssh and ./config host mounts)
./scripts/deploy-apple-container.sh up --demo

# Operational commands
./scripts/deploy-apple-container.sh status
./scripts/deploy-apple-container.sh logs -f
./scripts/deploy-apple-container.sh restart
./scripts/deploy-apple-container.sh stop
```

The script preflights mounts, validates **complete** launch settings (pinned image digest/ID, CPUs, memory, published ports, mounts with exact `readonly`/`rw` mode, and environment — including air-gap opt-out `POLYDASH_OPENROUTER_PRICING=0` / `--no-openrouter-pricing`) against the live container (`container inspect`) and requires a recoverable pinned prior image identity before replacing a running container (failing closed with clear remediation steps unless `--force` is passed), builds the new image before stopping the existing container, mounts `./config` and `~/.ssh` (read-only) over VirtioFS in live mode (skipping both in `--demo` mode), publishes on `127.0.0.1` by default (with IPv6 normalization), supports `--trust-proxy` for non-loopback reverse proxies, and automatically rolls back to the **prior pinned image and verified prior settings** if the replacement fails `/api/health`.

---

## 5. SSH Keys & Path Normalization in Containers

OpenSSH on Linux refuses private keys or `~/.ssh/config` files owned by a non-matching macOS UID (such as `501`) or with permissive VirtioFS/Docker Desktop modes (`Bad owner or permissions`).

To make host `~/.ssh` work safely without modifying your host files, the container entrypoint (`/usr/local/bin/polydash-entrypoint.sh`) invokes `/usr/local/lib/polydash/stage-ssh.mjs` (Node 24):

1. **Demo isolation:** When `POLYDASH_DEMO` is truthy (`1`, `true`, `yes`), SSH staging is skipped completely and mounted SSH credentials are never read.
2. **Non-destructive per-run ephemeral `tmpfs` staging & trap cleanup:** The entrypoint registers `EXIT`/`INT`/`TERM` cleanup traps **before** creating any files, allocates a unique per-run ephemeral directory via `mktemp -d` under `$POLYDASH_SSH_STAGE_ROOT` (default `/run/polydash-ssh`, mode `0700`), and when `POLYDASH_REQUIRE_TMPFS_STAGING=1` (enabled in `docker-compose.yml` and `deploy-docker.sh` live mode) verifies via `/proc/mounts` (with `stat`/`df` fallback) that both the staging root and the resolved staged SSH directory/config live on `tmpfs` — failing closed if not. Neither the entrypoint nor `stage-ssh.mjs` ever writes to or wipes `/root/.ssh`:
   - `stage-ssh.mjs` validates CLI arguments strictly (`--help`/`-h` prints usage and exits `0` without touching disk; unknown flags, positional args, or missing `--target` exit `2` without touching disk) and rejects overlapping `source`/`target` directories (equal or nested paths, resolving symlinks/realpaths) before creating any files.
   - It validates `/mnt/ssh` and requires `--target` to be newly created or completely empty (refusing to touch any pre-existing non-empty directory), writes a run-specific `.polydash-staged` sentinel, and automatically cleans up staged files on validation failure so zero keys leak even on non-tmpfs storage (such as Apple Container).
   - The entrypoint exports `HOME="$STAGED_HOME"` and `POLYDASH_SSH_CONFIG="$STAGED_HOME/.ssh/config"`, an installed `/usr/local/bin/ssh` wrapper passes `-F "$POLYDASH_SSH_CONFIG"`, and `cleanup_ssh` deletes **only** `"$STAGED_HOME"` on exit after forwarding `SIGTERM`/`SIGINT` cleanly to `polydash`.
3. **Unlimited-depth regular-file staging with strict symlink rejection:** Recursively copies regular files from read-only `/mnt/ssh` into `"$STAGED_HOME/.ssh"` (cycle-safe, no depth-4 truncation, skipping control sockets and `.DS_Store`), rejects all symlinks with a visible warning, and fails fast if any mounted file is unreadable.
4. **Strict OpenSSH ownership & permissions:** Sets `root:root`, `0700` on directories, `0600` on config/private keys, and `0644` on `*.pub`, `known_hosts*`, and `authorized_keys`.
5. **Cycle-safe recursive normalization with quoted-path & outside-root safety:**
   - Parses directives with a real SSH argument tokenizer supporting quoted paths containing spaces (no shell word-splitting).
   - Recursively follows `Include` directives to arbitrary depth without looping on cycles.
   - Comments out macOS-only `UseKeychain` directives.
   - Rewrites `/Users/<user>/.ssh/...`, `/home/<user>/.ssh/...`, and `~/.ssh/...` paths into `"$STAGED_HOME/.ssh/..."`, stages optional `/mnt/nvsync/nvsync.key` (rejecting symlinks), and appends a scoped `Host *` fallback pointing `UserKnownHostsFile` and staged default keys strictly inside `"$STAGED_HOME/.ssh"`.
   - Rejects and comments out any `Include`, `IdentityFile`, `CertificateFile`, or `UserKnownHostsFile` directive pointing outside `"$STAGED_HOME/.ssh/"`.
6. **Real alias validation:** Validates `localhost` plus concrete host aliases parsed from staged SSH configs and `/app/config/nodes.json` using `ssh -F "$STAGED_HOME/.ssh/config" -G <alias>` before launching `polydash`.

> **Security tip:** Consider creating a dedicated, read-only monitoring SSH directory (e.g., `~/.ssh-polydash` containing only a dedicated ed25519 key, `known_hosts`, and minimal `config`) and passing `--ssh-dir ~/.ssh-polydash` rather than mounting your entire personal `~/.ssh` directory. Make sure `known_hosts` already includes host keys for your nodes (`ssh -o BatchMode=yes <host> uname -a`), because `polydash` uses `BatchMode=yes` SSH multiplexing.

---

## 6. Monitoring the Host Mac (`isLocal: true` Caveat)

When `polydash` runs inside Docker or Apple Container, it runs inside a **Linux container/VM** — it cannot execute macOS host telemetry commands (`ioreg`, `sysctl`, `vm_stat`, `mactop`) locally.

If `config/nodes.json` contains an `apple-silicon` node with `"connection": "local"` / `"isLocal": true`, both deploy scripts print a warning (in live mode). To monitor the host Mac from inside a container:

1. Enable **System Settings → General → Sharing → Remote Login** on the Mac.
2. Ensure your SSH key is authorized in `~/.ssh/authorized_keys` on the Mac.
3. Update that node in `config/nodes.json` to use `"connection": "ssh"` with the Mac's LAN or Tailscale IP (and remove `"isLocal": true`).

---

## 7. Security, LAN Exposure & Token Management

### Generating and Retaining Tokens (Safe Non-Clobbering `.env`)

Never overwrite an existing `.env` file when generating tokens, and prefer separate admin (`POLYDASH_TOKEN`) and least-privilege read (`POLYDASH_READ_TOKEN`) tokens so browser viewers and read-only automation agents never hold admin privileges:

```bash
# Generate once without ever overwriting an existing .env file (mode 0600)
if [ -e .env ]; then
  echo ".env already exists — keeping existing tokens"
else
  (
    umask 077
    printf 'POLYDASH_TOKEN=%s\nPOLYDASH_READ_TOKEN=%s\n' \
      "$(openssl rand -hex 24)" \
      "$(openssl rand -hex 24)" > .env
  )
fi

# Load into your shell when deploying
set -a && source .env && set +a
```

`.env` and `.env.*` are excluded in both `.gitignore` and `.dockerignore`. Store a copy in your password manager or secrets vault if multiple operators manage the cluster.

### Browser Sessions & Short-Lived WebSocket Tickets

When `POLYDASH_AUTH_READ=1` (or `true`/`yes`) is enabled:
- **Protected read & discovery surfaces:** Every `/api/*` endpoint (except `/api/health` and `/api/auth/{status,session,logout}`), all root discovery docs (`/llms.txt`, `/llms-full.txt`, `/AGENTS.md`, `/.well-known/agent.json`), and `/ws` require authentication (`Authorization: Bearer <token>` or a valid `polydash_session` cookie). Static SPA shell assets remain public so the browser Sign In gate can load.
- **Browser UI authentication:** Sign in through the Web UI gate (`POST /api/auth/session` with `{ "token": "<read-or-admin-token>" }`), which sets an `HttpOnly; SameSite=Strict` `polydash_session` cookie (plus `Secure` when served over HTTPS / `X-Forwarded-Proto: https`) and clears the token from client memory. `GET /api/auth/status` reports `{ authReadRequired, authenticated, role, adminEnabled, hasReadToken }`, and `POST /api/auth/logout` revokes the session. Cookie-authenticated node mutations and `/ws` upgrades enforce strict **scheme + host + port** `Origin`/`Referer` checks (arbitrary loopback ports like `http://127.0.0.1:9999` are rejected unless explicitly listed in `POLYDASH_ALLOWED_ORIGINS`).
- **WebSocket authentication (`/ws`) & immediate revocation:** Browser clients call `POST /api/auth/ws-ticket` to mint a **single-use 30-second ticket** bound to their session and connect via `/ws?ticket=<ticket>` (never putting long-lived tokens in `?token=` URLs or `Sec-WebSocket-Protocol` headers). On logout, session rotation, or session expiry, all cookie-derived WebSocket connections are immediately closed (`4001`) and outstanding session tickets are revoked; programmatic Bearer-authenticated `/ws` connections and tickets remain independent.
- **Programmatic API / Agent clients:** Pass `Authorization: Bearer <POLYDASH_READ_TOKEN>` (read-only) or `Authorization: Bearer <POLYDASH_TOKEN>` (admin):

```bash
# Authenticated discovery doc & read API calls when POLYDASH_AUTH_READ=1
curl -s -H "Authorization: Bearer $POLYDASH_READ_TOKEN" http://127.0.0.1:5555/llms.txt
curl -s -H "Authorization: Bearer $POLYDASH_READ_TOKEN" http://127.0.0.1:5555/api/agent/nodes | jq '.nodes[].id'
curl -s -H "Authorization: Bearer $POLYDASH_READ_TOKEN" http://127.0.0.1:5555/api/nodes/spark-1/history?range=2h | jq '.points | length'
```

### Access Control Matrix

| Endpoint / Surface | Loopback Default (`127.0.0.1`, no tokens) | Non-Loopback (`0.0.0.0`) without tokens | Non-Loopback with `POLYDASH_TOKEN` only (`AUTH_READ` off) | Non-Loopback with `POLYDASH_AUTH_READ=1` + `POLYDASH_READ_TOKEN` & `POLYDASH_TOKEN` |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/health`, `/api/auth/status`, `POST /api/auth/session`, `POST /api/auth/logout` | Open | Open | Open | Open |
| Read APIs (`/api/snapshot`, `/api/nodes/:id/history`, `/api/energy`, `/api/comparisons`, `/api/achievements`, `/api/pricing`, `/api/agent/*`) & root discovery docs (`/llms.txt`, `/llms-full.txt`, `/AGENTS.md`, `/.well-known/agent.json`) | Open | Open (**anonymous read exposure**) | Open (**anonymous read exposure**) | **Requires read/admin session cookie or Bearer token** (`POLYDASH_READ_TOKEN` or `POLYDASH_TOKEN`) |
| `POST /api/auth/ws-ticket` & `/ws` | Open | Open (**anonymous read exposure**) | Open (**anonymous read exposure**) | **Requires read/admin session cookie, Bearer token, or single-use `?ticket=`** |
| `GET /api/config` (redacted nodes & power meters) | Open | **Blocked (`403`)** | **Requires `POLYDASH_TOKEN` (admin)** | **Requires `POLYDASH_TOKEN` (admin; `POLYDASH_READ_TOKEN` rejected with `403`)** |
| Admin mutations (`POST`/`PATCH`/`DELETE /api/nodes`, `/api/nodes/reorder`, `/api/power-meters*`, `POST /api/pricing/refresh`) | Open | **Blocked (`403`)** | **Requires `POLYDASH_TOKEN` (admin)** | **Requires `POLYDASH_TOKEN` (admin; `POLYDASH_READ_TOKEN` rejected with `403`; cookie mutations require exact allowed `Origin`/`Referer`)** |

> [!IMPORTANT]
> **Recommended LAN hardening:** Whenever exposing `polydash` beyond `127.0.0.1`, enable **`POLYDASH_AUTH_READ=1`** with separated `POLYDASH_READ_TOKEN` and `POLYDASH_TOKEN` behind a TLS-terminating reverse proxy, and mount a dedicated minimal `SSH_DIR` (such as `~/.ssh-polydash` containing only a dedicated monitoring key, `known_hosts`, and minimal `config`) rather than your entire default `~/.ssh` directory.
>
> **What is visible in anonymous read mode (when `POLYDASH_AUTH_READ` is unset):** Callers on the reachable network can view the Web UI, live `/ws` stream, `/api/snapshot`, `/api/nodes/:id/history`, `/api/energy`, `/api/comparisons`, `/api/achievements`, `/api/pricing`, `/api/agent/*`, and root discovery docs (`/llms.txt`, `/llms-full.txt`, `/AGENTS.md`, `/.well-known/agent.json`) — including node display names, GPU/CPU/memory telemetry, listening ports, discovered process names, container names, and inference endpoint URLs. Sensitive configuration (`GET /api/config`) and admin mutations (`/api/nodes*`, `/api/power-meters*`, `POST /api/pricing/refresh`) are always protected on non-loopback binds.

### Reverse Proxy Settings

- Set `POLYDASH_ALLOWED_ORIGINS=https://dash.example.com` so WebSocket and cookie-authenticated CSRF origin checks permit your proxy origin.
- Set `POLYDASH_PUBLIC_URL=https://dash.example.com` so `/llms.txt`, `/llms-full.txt`, `/AGENTS.md`, `/.well-known/agent.json`, and `/api/agent` emit your public HTTPS base URL instead of the container's internal host header.
- Forward `X-Forwarded-Proto: https` from your TLS-terminating proxy so `polydash_session` cookies include the `Secure` attribute.
  - Requests arriving from a loopback proxy (`127.0.0.1` or `::1`) already trust `X-Forwarded-Proto` automatically.
  - When your TLS-terminating reverse proxy runs on a **non-loopback** address (for example, another container on a Docker bridge network, Traefik/Caddy/Nginx on a separate host, or a LAN load balancer), explicitly opt in with **`POLYDASH_TRUST_PROXY=1`** (or pass `--trust-proxy` to `./scripts/deploy-docker.sh` / `./scripts/deploy-apple-container.sh`, or set `POLYDASH_TRUST_PROXY=1` in your `docker compose` environment).
  - **Trusted reverse-proxy isolation guidance:** Only enable `POLYDASH_TRUST_PROXY=1` when `polydash` is network-isolated behind your trusted reverse proxy (e.g., private Docker network, loopback bind, or host firewall restricting port `5555` exclusively to the proxy) AND your proxy overwrites/strips any client-supplied `X-Forwarded-Proto` header. Never expose a `POLYDASH_TRUST_PROXY=1` port directly to untrusted clients, as direct callers could otherwise spoof `X-Forwarded-Proto`.
- Never bake `config/nodes.json` into container images (`.dockerignore` excludes it automatically); always mount `./config:/app/config` at runtime.
