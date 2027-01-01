#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

IMAGE="polydash:latest"
CONTAINER_NAME="polydash"
HOST_PORT="${PORT:-5555}"
BIND_ADDR="${PUBLISH_HOST:-127.0.0.1}"
TOKEN="${POLYDASH_TOKEN:-}"
READ_TOKEN="${POLYDASH_READ_TOKEN:-}"
AUTH_READ="${POLYDASH_AUTH_READ:-}"
PUBLIC_URL="${POLYDASH_PUBLIC_URL:-}"
ALLOWED_ORIGINS="${POLYDASH_ALLOWED_ORIGINS:-}"
TRUST_PROXY="${POLYDASH_TRUST_PROXY:-}"
OPENROUTER_PRICING="${POLYDASH_OPENROUTER_PRICING:-}"
DEMO_MODE="${POLYDASH_DEMO:-}"
SSH_DIR="${SSH_DIR:-$HOME/.ssh}"
CONFIG_DIR="${REPO_ROOT}/config"
STATE_DIR="${POLYDASH_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/polydash}"
CPUS="2"
MEMORY="1G"
NO_BUILD=0
FORCE=0
ACTION="up"
LOG_FOLLOW=0
LOG_LINES=100

usage() {
  cat <<'EOF'
Usage: ./scripts/deploy-apple-container.sh [COMMAND] [OPTIONS]

Build and manage polydash using Apple's native 'container' CLI on macOS.

Commands:
  up                Build image (unless --no-build), replace container safely, and wait for /api/health (default)
  stop              Gracefully stop and delete the polydash container
  restart           Stop and start the existing polydash container, then wait for /api/health
  logs              Show container logs (use -f/--follow to stream)
  status            Show container status and live /api/health probe

Options:
  --port <N>             Host port to publish (default: 5555, or $PORT)
  --bind <ip>            Host IP to publish port on (default: 127.0.0.1; supports IPv4 & IPv6; pass 0.0.0.0 for LAN opt-in)
  --token <tok>          POLYDASH_TOKEN (admin token for /api/config, /api/nodes, and reads; default: $POLYDASH_TOKEN)
  --read-token <tok>     POLYDASH_READ_TOKEN (least-privilege read-only token; default: $POLYDASH_READ_TOKEN)
  --auth-read            Enable POLYDASH_AUTH_READ=1 (accepts 1/true/yes) to require auth on read APIs and /ws
  --public-url <url>     POLYDASH_PUBLIC_URL for reverse-proxy discovery links (default: $POLYDASH_PUBLIC_URL)
  --allowed-origins <v>  Comma-separated POLYDASH_ALLOWED_ORIGINS (default: $POLYDASH_ALLOWED_ORIGINS)
  --trust-proxy          Enable POLYDASH_TRUST_PROXY=1 to trust X-Forwarded-Proto from a reverse proxy (default: $POLYDASH_TRUST_PROXY)
  --no-openrouter-pricing Disable live OpenRouter pricing sync (sets POLYDASH_OPENROUTER_PRICING=0; default: $POLYDASH_OPENROUTER_PRICING)
  --demo                 Run with POLYDASH_DEMO=1 synthetic fleet fixture (skips ~/.ssh and ./config mounts)
  --ssh-dir <path>       Host SSH directory to mount read-only at /mnt/ssh (default: ~/.ssh; unused in --demo)
  --config-dir <path>    Host config directory to mount at /app/config (default: ./config; unused in --demo)
  --cpus <N>             CPUs allocated to the container VM (default: 2)
  --memory <size>        Memory allocated to the container VM, e.g. 512M, 1G, 2G (default: 1G)
  --name <name>          Container name/ID (default: polydash)
  --image <ref>          Image tag (default: polydash:latest)
  --no-build             Skip 'container build' on 'up'
  --force                Allow replacing a running container even when rollback cannot be guaranteed
  -f, --follow           Follow output on 'logs'
  -n, --lines <N>        Number of log lines to show on 'logs' (default: 100)
  -h, --help             Show this help message

Examples:
  ./scripts/deploy-apple-container.sh
  ./scripts/deploy-apple-container.sh up --demo
  # Generate and retain tokens once (never overwrites an existing .env):
  (umask 077; [ -f .env ] || printf 'POLYDASH_TOKEN=%s\nPOLYDASH_READ_TOKEN=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .env)
  set -a && source .env && set +a
  ./scripts/deploy-apple-container.sh up --bind 0.0.0.0 --port 5555 --cpus 2 --memory 1G --token "$POLYDASH_TOKEN" --read-token "$POLYDASH_READ_TOKEN" --auth-read
  ./scripts/deploy-apple-container.sh logs -f
  ./scripts/deploy-apple-container.sh status
  ./scripts/deploy-apple-container.sh stop
EOF
}

log() {
  printf '[deploy-apple-container] %s\n' "$*"
}

warn() {
  printf '[deploy-apple-container] WARNING: %s\n' "$*" >&2
}

die() {
  printf '[deploy-apple-container] ERROR: %s\n' "$*" >&2
  exit 1
}

is_truthy() {
  local val
  val="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
  case "$val" in
    1|true|yes) return 0 ;;
    *) return 1 ;;
  esac
}

expand_path() {
  local p="$1"
  case "$p" in
    "~") printf '%s\n' "$HOME" ;;
    "~/"*) printf '%s/%s\n' "$HOME" "${p#\~/}" ;;
    *) printf '%s\n' "$p" ;;
  esac
}

resolve_abs_path() {
  local p
  p="$(expand_path "$1")"
  case "$p" in
    /*) ;;
    *) p="${PWD}/${p}" ;;
  esac
  if [ -d "$p" ]; then
    (cd "$p" && pwd -P)
    return 0
  fi
  local parent base
  parent="$(dirname "$p")"
  base="$(basename "$p")"
  if [ -d "$parent" ]; then
    printf '%s/%s\n' "$(cd "$parent" && pwd -P)" "$base"
  else
    printf '%s\n' "$p"
  fi
}

require_container_cli() {
  command -v container >/dev/null 2>&1 \
    || die "Apple 'container' CLI not found in PATH. Install it via Homebrew (brew install container) or https://github.com/apple/container."

  if ! container system status >/dev/null 2>&1; then
    die "Apple container system services are not running. Start them with: container system start"
  fi
}

is_loopback_bind() {
  case "$1" in
    127.0.0.1|localhost|"::1"|"[::1]") return 0 ;;
    *) return 1 ;;
  esac
}

format_publish_host() {
  local addr="$1"
  case "$addr" in
    \[*\]) printf '%s\n' "$addr" ;;
    *:*) printf '[%s]\n' "$addr" ;;
    *) printf '%s\n' "$addr" ;;
  esac
}

format_publish_spec() {
  local host_part
  host_part="$(format_publish_host "$1")"
  printf '%s:%s:5555\n' "$host_part" "$2"
}

probe_host_for_bind() {
  local addr="${1:-$BIND_ADDR}"
  case "$addr" in
    0.0.0.0|""|"::"|"[::]") printf '127.0.0.1\n' ;;
    "::1"|"[::1]") printf '[::1]\n' ;;
    \[*\]) printf '%s\n' "$addr" ;;
    *:*) printf '[%s]\n' "$addr" ;;
    *) printf '%s\n' "$addr" ;;
  esac
}

container_exists() {
  container list --all --quiet 2>/dev/null | grep -qx "$CONTAINER_NAME"
}

container_is_running() {
  container list --quiet 2>/dev/null | grep -qx "$CONTAINER_NAME"
}

rollback_state_file() {
  local safe_name
  safe_name="$(printf '%s' "$CONTAINER_NAME" | tr -c 'A-Za-z0-9._-' '_')"
  printf '%s/apple-container-%s.json\n' "$STATE_DIR" "$safe_name"
}

save_rollback_state() {
  local state_file="$1"
  local image_ref="$2"
  local bind_addr="$3"
  local host_port="$4"
  shift 4

  command -v node >/dev/null 2>&1 || return 0
  mkdir -p "$(dirname "$state_file")"
  chmod 700 "$(dirname "$state_file")" 2>/dev/null || true

  local inspect_json=""
  inspect_json="$(container inspect "$CONTAINER_NAME" 2>/dev/null || true)"
  local image_inspect_json=""
  image_inspect_json="$(container image inspect "$image_ref" 2>/dev/null || true)"

  node -e '
    const fs = require("node:fs");
    const [filePath, image, bindAddr, hostPort, inspectRaw, imageInspectRaw, ...runArgs] = process.argv.slice(1);
    const extractRefDigest = (ref) => {
      if (typeof ref !== "string") return null;
      const m = ref.trim().match(/@(sha256:[a-f0-9]{12,})$/i);
      return m ? m[1].toLowerCase() : null;
    };
    const extractDigest = (raw) => {
      if (!raw || !raw.trim()) return null;
      try {
        const parsed = JSON.parse(raw);
        const item = Array.isArray(parsed) ? parsed[0] : parsed;
        const cfg = item?.configuration ?? item ?? {};
        const candidates = [
          cfg?.image?.descriptor?.digest,
          cfg?.image?.digest,
          cfg?.image?.id,
          item?.image?.descriptor?.digest,
          item?.image?.digest,
          item?.image?.id,
          item?.imageDigest,
          item?.imageId,
          item?.descriptor?.digest,
          item?.digest,
        ];
        for (const c of candidates) {
          if (typeof c === "string" && c.trim()) return c.trim().toLowerCase();
        }
      } catch {}
      return null;
    };
    let containerId = null;
    try {
      if (inspectRaw && inspectRaw.trim()) {
        const parsed = JSON.parse(inspectRaw);
        const item = Array.isArray(parsed) ? parsed[0] : parsed;
        const id = item?.id ?? item?.configuration?.id ?? null;
        if (typeof id === "string" && id.trim()) containerId = id.trim();
      }
    } catch {}
    const imageDigest = extractDigest(inspectRaw) || extractRefDigest(image) || extractDigest(imageInspectRaw);
    const payload = JSON.stringify(
      { containerId, image, imageDigest, bindAddr, hostPort, runArgs, savedAt: new Date().toISOString() },
      null,
      2,
    ) + "\n";
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    fs.chmodSync(filePath, 0o600);
  ' "$state_file" "$image_ref" "$bind_addr" "$host_port" "$inspect_json" "$image_inspect_json" "$@" 2>/dev/null || true
}

# Inspect existing container and validate saved rollback state against the actual
# live container before replacing it. Requires complete launch settings (pinned
# image identity, resources, publish ports, mounts with explicit rw/ro mode, and
# environment) and rejects any discrepancy via structured equality.
inspect_image_digest() {
  local ref="$1"
  local raw=""
  raw="$(container image inspect "$ref" 2>/dev/null)" || return 1
  node -e '
    try {
      const parsed = JSON.parse(process.argv[1]);
      const item = Array.isArray(parsed) ? parsed[0] : parsed;
      const cands = [item?.descriptor?.digest, item?.digest, item?.id, item?.imageDigest];
      for (const c of cands) {
        if (typeof c === "string" && c.trim()) {
          process.stdout.write(c.trim().toLowerCase());
          process.exit(0);
        }
      }
    } catch {}
    process.exit(1);
  ' "$raw" 2>/dev/null
}

read_previous_container_spec() {
  local state_file="$1"
  local inspect_json=""
  inspect_json="$(container inspect "$CONTAINER_NAME" 2>/dev/null || true)"

  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi

  node -e '
    const fs = require("node:fs");
    const [stateFile, containerName, inspectRaw] = process.argv.slice(1);

    const normalizeAddr = (a) => {
      if (typeof a !== "string" || !a.trim()) return "127.0.0.1";
      const s = a.trim();
      return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
    };

    const extractRefDigest = (ref) => {
      if (typeof ref !== "string") return "";
      const m = ref.trim().match(/@(sha256:[a-f0-9]{12,})$/i);
      return m ? m[1].toLowerCase() : "";
    };

    const parseMemoryMiB = (raw) => {
      if (typeof raw !== "string") return null;
      const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kmg]i?b?)?$/i);
      if (!m) return null;
      const num = Number(m[1]);
      if (!Number.isFinite(num) || num <= 0) return null;
      const unit = (m[2] || "m").toLowerCase();
      if (unit.startsWith("g")) return Math.round(num * 1024);
      if (unit.startsWith("k")) return Math.round(num / 1024);
      return Math.round(num);
    };

    const parsePublishSpec = (sp) => {
      if (typeof sp !== "string") return null;
      const m = sp.trim().match(/^(\[[^\]]+\]|[^:]+):(\d+):(\d+)$/);
      if (!m) return null;
      return {
        hostAddress: normalizeAddr(m[1]),
        hostPort: String(Number(m[2])),
        containerPort: String(Number(m[3])),
      };
    };

    const parseMountSpec = (spec) => {
      if (typeof spec !== "string" || !spec.trim()) return null;
      let type = "virtiofs";
      let source = "";
      let target = "";
      let readonly = false;
      for (const rawPart of spec.split(",")) {
        const part = rawPart.trim();
        if (!part) continue;
        const eq = part.indexOf("=");
        if (eq === -1) {
          const flag = part.toLowerCase();
          if (flag === "ro" || flag === "readonly") readonly = true;
          else if (flag === "rw" || flag === "readwrite") readonly = false;
        } else {
          const k = part.slice(0, eq).trim().toLowerCase();
          const v = part.slice(eq + 1).trim();
          if (k === "type") type = v;
          else if (k === "source" || k === "src") source = v;
          else if (k === "target" || k === "dst" || k === "destination") target = v;
          else if (k === "readonly" || k === "ro") {
            readonly = v === "" || v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes";
          }
        }
      }
      if (!source || !target) return null;
      return { type, source, target, readonly };
    };

    const getFlagValues = (args, flag) => {
      const vals = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === flag && i + 1 < args.length) {
          vals.push(String(args[i + 1]));
          i++;
        } else if (typeof args[i] === "string" && args[i].startsWith(flag + "=")) {
          vals.push(args[i].slice(flag.length + 1));
        }
      }
      return vals;
    };

    let saved = null;
    try {
      if (fs.existsSync(stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.runArgs)) {
          saved = parsed;
        }
      }
    } catch {}

    let inspected = null;
    try {
      if (inspectRaw && inspectRaw.trim()) {
        const parsed = JSON.parse(inspectRaw);
        inspected = Array.isArray(parsed) ? parsed[0] : parsed;
      }
    } catch {}

    const reasons = [];
    const mismatchReasons = [];

    if (!inspected || typeof inspected !== "object") {
      reasons.push(`Could not inspect existing container "${containerName}" to verify rollback settings`);
      process.stdout.write(JSON.stringify({
        verified: false,
        source: saved ? "saved-unverified" : "none",
        image: typeof saved?.image === "string" ? saved.image : "",
        imageDigest: typeof saved?.imageDigest === "string" ? saved.imageDigest : "",
        bindAddr: typeof saved?.bindAddr === "string" ? saved.bindAddr : "127.0.0.1",
        hostPort: typeof saved?.hostPort === "string" ? saved.hostPort : "5555",
        runArgs: Array.isArray(saved?.runArgs) ? saved.runArgs.map(String) : [],
        mismatchReasons,
        reasons,
      }));
      process.exit(0);
    }

    const cfg = inspected?.configuration ?? inspected ?? {};
    const inspectedId =
      typeof inspected?.id === "string" && inspected.id.trim()
        ? inspected.id.trim()
        : (typeof cfg?.id === "string" && cfg.id.trim() ? cfg.id.trim() : null);

    let inspectedImage = "";
    if (typeof cfg?.image?.reference === "string" && cfg.image.reference.trim()) {
      inspectedImage = cfg.image.reference.trim();
    } else if (typeof cfg?.image === "string" && cfg.image.trim()) {
      inspectedImage = cfg.image.trim();
    }

    let inspectedImageDigest = "";
    const digestCandidates = [
      cfg?.image?.descriptor?.digest,
      cfg?.image?.digest,
      cfg?.image?.id,
      inspected?.image?.descriptor?.digest,
      inspected?.image?.digest,
      inspected?.image?.id,
      inspected?.imageDigest,
      inspected?.imageId,
      extractRefDigest(inspectedImage),
    ];
    for (const c of digestCandidates) {
      if (typeof c === "string" && c.trim()) {
        inspectedImageDigest = c.trim().toLowerCase();
        break;
      }
    }

    if (!inspectedImage) {
      reasons.push(`Could not determine prior image reference from "container inspect ${containerName}"`);
    }
    if (!inspectedImageDigest) {
      reasons.push(
        `Prior container image "${inspectedImage || "(missing)"}" lacks an immutable digest/ID or pinned @sha256 reference in "container inspect ${containerName}"`,
      );
    }

    const rebuilt = ["run", "--detach", "--name", containerName];
    let inspectedBindAddr = "127.0.0.1";
    let inspectedHostPort = "5555";

    const cpus = cfg?.resources?.cpus;
    if (typeof cpus === "number" && Number.isFinite(cpus) && cpus > 0) {
      rebuilt.push("--cpus", String(cpus));
    } else {
      reasons.push(`Incomplete resources in "container inspect ${containerName}": missing cpus`);
    }

    const memBytes = cfg?.resources?.memoryInBytes;
    let inspectedMemMiB = null;
    if (typeof memBytes === "number" && Number.isFinite(memBytes) && memBytes > 0) {
      inspectedMemMiB = Math.max(128, Math.round(memBytes / (1024 * 1024)));
      rebuilt.push("--memory", `${inspectedMemMiB}M`);
    } else {
      reasons.push(`Incomplete resources in "container inspect ${containerName}": missing memoryInBytes`);
    }

    const hasPublishedPorts = Array.isArray(cfg?.publishedPorts);
    const pubs = hasPublishedPorts ? cfg.publishedPorts : [];
    const inspectedPubSpecs = [];
    for (const p of pubs) {
      if (!p || typeof p !== "object") continue;
      if (p.hostPort === undefined || p.hostPort === null || p.containerPort === undefined || p.containerPort === null) {
        reasons.push(`Incomplete publishedPorts entry in "container inspect ${containerName}"`);
        continue;
      }
      const hAddr = typeof p.hostAddress === "string" && p.hostAddress ? p.hostAddress : "127.0.0.1";
      const hPort = String(Number(p.hostPort));
      const cPort = String(Number(p.containerPort));
      const fmtHost = hAddr.includes(":") && !hAddr.startsWith("[") ? `[${hAddr}]` : hAddr;
      const spec = `${fmtHost}:${hPort}:${cPort}`;
      rebuilt.push("--publish", spec);
      inspectedPubSpecs.push({ hostAddress: normalizeAddr(hAddr), hostPort: hPort, containerPort: cPort, spec });
      inspectedBindAddr = hAddr;
      inspectedHostPort = hPort;
    }
    if (!hasPublishedPorts || inspectedPubSpecs.length === 0) {
      reasons.push(`Incomplete publish settings in "container inspect ${containerName}": missing publishedPorts`);
    }

    const hasEnvArray = Array.isArray(cfg?.initProcess?.environment);
    const envList = hasEnvArray ? cfg.initProcess.environment : [];
    const inspectedEnv = [];
    for (const kv of envList) {
      if (typeof kv === "string" && kv.includes("=")) {
        rebuilt.push("--env", kv);
        inspectedEnv.push(kv);
      }
    }
    if (!hasEnvArray || inspectedEnv.length === 0) {
      reasons.push(`Incomplete environment in "container inspect ${containerName}": missing initProcess.environment`);
    }

    const isDemoEnv = inspectedEnv.some((kv) => /^POLYDASH_DEMO=(?:1|true|yes)$/i.test(kv.trim()));

    const hasMountsArray = Array.isArray(cfg?.mounts);
    const mounts = hasMountsArray ? cfg.mounts : [];
    const inspectedMounts = [];
    if (!hasMountsArray) {
      reasons.push(`Incomplete mount settings in "container inspect ${containerName}": missing mounts`);
    } else {
      for (const m of mounts) {
        if (!m || typeof m !== "object") {
          reasons.push(`Incomplete mount entry in "container inspect ${containerName}"`);
          continue;
        }
        const src = m.source ?? m.hostPath;
        const dst = m.destination ?? m.target;
        if (typeof src !== "string" || typeof dst !== "string" || !src || !dst) {
          reasons.push(`Incomplete mount entry in "container inspect ${containerName}": missing source or target`);
          continue;
        }
        const hasExplicitMode =
          Array.isArray(m.options) || typeof m.readonly === "boolean" || typeof m.readOnly === "boolean";
        if (!hasExplicitMode) {
          reasons.push(`Incomplete mount entry (${src} -> ${dst}) in "container inspect ${containerName}": missing readonly/rw mode`);
          continue;
        }
        const ro =
          (Array.isArray(m.options) &&
            m.options.some((opt) => typeof opt === "string" && (opt.toLowerCase() === "ro" || opt.toLowerCase() === "readonly"))) ||
          m.readonly === true ||
          m.readOnly === true;
        rebuilt.push("--mount", `type=virtiofs,source=${src},target=${dst}${ro ? ",readonly" : ""}`);
        inspectedMounts.push({ source: src, target: dst, readonly: Boolean(ro) });
      }
      if (!isDemoEnv && inspectedMounts.length === 0) {
        reasons.push(`Incomplete mount settings in "container inspect ${containerName}": live container has no mounts`);
      }
    }

    // Validate saved rollback state against the actual inspected container using structured equality
    let savedMatchesInspected = false;
    if (saved) {
      const savedArgs = saved.runArgs.map(String);
      if (saved.containerId && inspectedId && saved.containerId !== inspectedId) {
        mismatchReasons.push(`saved container ID (${saved.containerId}) differs from running container (${inspectedId})`);
      }
      if (saved.image && inspectedImage && saved.image !== inspectedImage) {
        mismatchReasons.push(`saved image (${saved.image}) differs from running container image (${inspectedImage})`);
      }
      if (saved.imageDigest && inspectedImageDigest && String(saved.imageDigest).toLowerCase() !== inspectedImageDigest) {
        mismatchReasons.push(`saved image digest (${saved.imageDigest}) differs from running container digest (${inspectedImageDigest})`);
      }
      if (typeof cpus === "number" && cpus > 0) {
        const savedCpus = getFlagValues(savedArgs, "--cpus");
        if (savedCpus.length === 0 || savedCpus[savedCpus.length - 1] !== String(cpus)) {
          mismatchReasons.push(`saved --cpus (${savedCpus[savedCpus.length - 1] ?? "unset"}) differs from running container (${cpus})`);
        }
      }
      if (inspectedMemMiB !== null) {
        const savedMems = getFlagValues(savedArgs, "--memory");
        const savedMemMiB = savedMems.length > 0 ? parseMemoryMiB(savedMems[savedMems.length - 1]) : null;
        if (savedMemMiB === null || savedMemMiB !== inspectedMemMiB) {
          mismatchReasons.push(`saved --memory (${savedMems[savedMems.length - 1] ?? "unset"}) differs from running container (${inspectedMemMiB}M)`);
        }
      }

      // Structured bi-directional publish port comparison
      const savedParsedPubs = getFlagValues(savedArgs, "--publish").map(parsePublishSpec);
      if (savedParsedPubs.some((p) => p === null)) {
        mismatchReasons.push("saved --publish contains an unparseable port specification");
      } else {
        const validSavedPubs = savedParsedPubs;
        if (validSavedPubs.length !== inspectedPubSpecs.length) {
          mismatchReasons.push(`saved --publish count (${validSavedPubs.length}) differs from running container (${inspectedPubSpecs.length})`);
        }
        for (const pub of inspectedPubSpecs) {
          const matched = validSavedPubs.some(
            (sp) => sp.hostAddress === pub.hostAddress && sp.hostPort === pub.hostPort && sp.containerPort === pub.containerPort,
          );
          if (!matched) {
            mismatchReasons.push(`saved --publish args do not match running container publish (${pub.spec})`);
          }
        }
        for (const sp of validSavedPubs) {
          const matched = inspectedPubSpecs.some(
            (pub) => sp.hostAddress === pub.hostAddress && sp.hostPort === pub.hostPort && sp.containerPort === pub.containerPort,
          );
          if (!matched) {
            mismatchReasons.push(`saved --publish (${sp.hostAddress}:${sp.hostPort}:${sp.containerPort}) not present on running container`);
          }
        }
      }

      // Structured bi-directional mount comparison (exact source, target, AND readonly/rw mode — no substring matching)
      const savedRawMounts = getFlagValues(savedArgs, "--mount");
      const savedParsedMounts = savedRawMounts.map(parseMountSpec);
      if (savedParsedMounts.some((m) => m === null)) {
        mismatchReasons.push("saved --mount contains an unparseable mount specification");
      } else {
        if (savedParsedMounts.length !== inspectedMounts.length) {
          mismatchReasons.push(`saved --mount count (${savedParsedMounts.length}) differs from running container (${inspectedMounts.length})`);
        }
        for (const mnt of inspectedMounts) {
          const exactMatch = savedParsedMounts.some(
            (sm) => sm.source === mnt.source && sm.target === mnt.target && sm.readonly === mnt.readonly,
          );
          if (!exactMatch) {
            const pathMatch = savedParsedMounts.find((sm) => sm.source === mnt.source && sm.target === mnt.target);
            if (pathMatch) {
              mismatchReasons.push(
                `saved --mount (${mnt.source} -> ${mnt.target}) readonly=${pathMatch.readonly} differs from running container readonly=${mnt.readonly}`,
              );
            } else {
              mismatchReasons.push(
                `saved --mount args do not match running container mount (${mnt.source} -> ${mnt.target}, readonly=${mnt.readonly})`,
              );
            }
          }
        }
        for (const sm of savedParsedMounts) {
          const exactMatch = inspectedMounts.some(
            (mnt) => sm.source === mnt.source && sm.target === mnt.target && sm.readonly === mnt.readonly,
          );
          if (!exactMatch) {
            const pathMatch = inspectedMounts.find((mnt) => sm.source === mnt.source && sm.target === mnt.target);
            if (!pathMatch) {
              mismatchReasons.push(
                `saved --mount (${sm.source} -> ${sm.target}, readonly=${sm.readonly}) not present on running container`,
              );
            }
          }
        }
      }

      // Structured bi-directional POLYDASH_* env comparison
      const savedEnvList = getFlagValues(savedArgs, "--env");
      const savedEnvs = new Set(savedEnvList);
      const inspectedEnvSet = new Set(inspectedEnv);
      for (const kv of inspectedEnv) {
        if (kv.startsWith("POLYDASH_") && !savedEnvs.has(kv)) {
          const key = kv.split("=")[0];
          mismatchReasons.push(`saved --env args differ from running container for ${key}`);
        }
      }
      for (const kv of savedEnvList) {
        if (kv.startsWith("POLYDASH_") && !inspectedEnvSet.has(kv)) {
          const key = kv.split("=")[0];
          mismatchReasons.push(`running container --env differs from saved rollback state for ${key}`);
        }
      }

      savedMatchesInspected = mismatchReasons.length === 0 && savedArgs.length > 4;
    }

    const inspectComplete = Boolean(inspectedImage) && Boolean(inspectedImageDigest) && reasons.length === 0;

    let finalRunArgs = [];
    let finalBindAddr = inspectedBindAddr;
    let finalHostPort = inspectedHostPort;
    let source = "none";

    if (saved) {
      if (savedMatchesInspected && inspectComplete) {
        finalRunArgs = saved.runArgs.map(String);
        finalBindAddr = typeof saved.bindAddr === "string" ? saved.bindAddr : inspectedBindAddr;
        finalHostPort = typeof saved.hostPort === "string" ? saved.hostPort : inspectedHostPort;
        source = "saved+inspected";
      } else if (mismatchReasons.length > 0) {
        source = "mismatch";
        for (const m of mismatchReasons) {
          reasons.push(`Saved rollback state mismatch: ${m}`);
        }
      } else {
        source = "saved-incomplete";
      }
    } else if (inspectComplete && rebuilt.length > 4) {
      finalRunArgs = rebuilt;
      source = "inspected";
    } else if (reasons.length === 0) {
      reasons.push(`Could not reconstruct complete runnable container arguments from "container inspect ${containerName}"`);
    }

    const verified = inspectComplete && finalRunArgs.length > 4 && reasons.length === 0;
    process.stdout.write(JSON.stringify({
      verified,
      source,
      image: inspectedImage,
      imageDigest: inspectedImageDigest,
      bindAddr: finalBindAddr,
      hostPort: finalHostPort,
      runArgs: finalRunArgs,
      mismatchReasons,
      reasons,
    }));
  ' "$state_file" "$CONTAINER_NAME" "$inspect_json"
}

check_local_apple_silicon_nodes() {
  local nodes_file="${CONFIG_DIR}/nodes.json"
  [ -f "$nodes_file" ] || return 0

  local local_mac_ids=""
  if command -v node >/dev/null 2>&1; then
    local_mac_ids="$(node -e '
      const fs = require("node:fs");
      try {
        const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const matches = (cfg.nodes || [])
          .filter((n) => n && n.enabled !== false && n.platform === "apple-silicon" && (n.isLocal === true || n.connection === "local"))
          .map((n) => n.id || n.name || "unknown");
        if (matches.length) console.log(matches.join(", "));
      } catch {}
    ' "$nodes_file" 2>/dev/null || true)"
  elif command -v python3 >/dev/null 2>&1; then
    local_mac_ids="$(python3 -c '
import json, sys
try:
    cfg = json.load(open(sys.argv[1]))
    matches = [
        n.get("id") or n.get("name") or "unknown"
        for n in cfg.get("nodes", [])
        if isinstance(n, dict)
        and n.get("enabled", True) is not False
        and n.get("platform") == "apple-silicon"
        and (n.get("isLocal") is True or n.get("connection") == "local")
    ]
    if matches:
        print(", ".join(matches))
except Exception:
    pass
' "$nodes_file" 2>/dev/null || true)"
  fi

  if [ -n "$local_mac_ids" ]; then
    warn "config/nodes.json contains local Apple Silicon node(s): ${local_mac_ids}"
    warn "Inside an Apple Container Linux VM, macOS host telemetry (ioreg/sysctl/mactop) cannot execute locally."
    warn "Update those node(s) to \"connection\": \"ssh\" targeting their LAN or Tailscale IP (and enable macOS Remote Login)."
  fi
}

detect_nvsync_dir() {
  local ssh_dir="$1"
  local nvsync_dir="$HOME/Library/Application Support/NVIDIA/Sync/config"
  local nvsync_key="${nvsync_dir}/nvsync.key"

  [ -f "$nvsync_key" ] && [ ! -L "$nvsync_key" ] || return 1

  if [ -f "${ssh_dir}/config" ] && grep -qi 'nvsync\.key' "${ssh_dir}/config" 2>/dev/null; then
    printf '%s\n' "$nvsync_dir"
    return 0
  fi

  if [ -d "${ssh_dir}/config.d" ] && grep -rqi 'nvsync\.key' "${ssh_dir}/config.d" 2>/dev/null; then
    printf '%s\n' "$nvsync_dir"
    return 0
  fi

  return 1
}

wait_for_health() {
  local probe_host
  probe_host="$(probe_host_for_bind "${1:-$BIND_ADDR}")"
  local probe_port="${2:-$HOST_PORT}"
  local url="http://${probe_host}:${probe_port}/api/health"
  local attempt=1
  local max_attempts=35

  log "Waiting for ${url} ..."
  while [ "$attempt" -le "$max_attempts" ]; do
    if response="$(curl -fsS --max-time 2 "$url" 2>/dev/null)"; then
      log "Healthy: ${response}"
      return 0
    fi
    if ! container_is_running; then
      warn "Container '${CONTAINER_NAME}' is not running. Recent logs:"
      container logs -n 40 "$CONTAINER_NAME" 2>&1 || true
      return 1
    fi
    sleep 1
    attempt=$((attempt + 1))
  done

  warn "Timed out waiting for ${url}. Recent logs:"
  container logs -n 40 "$CONTAINER_NAME" 2>&1 || true
  return 1
}

preflight_up() {
  if ! is_truthy "$DEMO_MODE"; then
    if [ -e "$CONFIG_DIR" ] && [ ! -d "$CONFIG_DIR" ]; then
      die "--config-dir '${CONFIG_DIR}' exists and is not a directory."
    fi
    mkdir -p "$CONFIG_DIR"
    CONFIG_DIR="$(resolve_abs_path "$CONFIG_DIR")"
    if [ ! -w "$CONFIG_DIR" ]; then
      die "--config-dir '${CONFIG_DIR}' is not writable."
    fi

    if [ -e "$SSH_DIR" ] && [ ! -d "$SSH_DIR" ]; then
      die "--ssh-dir '${SSH_DIR}' exists and is not a directory."
    fi
  fi

  if is_truthy "$AUTH_READ" && [ -z "$TOKEN" ] && [ -z "$READ_TOKEN" ]; then
    die "POLYDASH_AUTH_READ requires --token (POLYDASH_TOKEN) or --read-token (POLYDASH_READ_TOKEN) to be set."
  fi

  if ! is_loopback_bind "$BIND_ADDR"; then
    local pub_host
    pub_host="$(format_publish_host "$BIND_ADDR")"
    warn "Publishing container port on non-loopback interface '${pub_host}:${HOST_PORT}'."
    if [ -z "$TOKEN" ] && [ -z "$READ_TOKEN" ]; then
      warn "POLYDASH_TOKEN is unset: /api/config and /api/nodes mutations are blocked, while read APIs & /ws remain accessible without authentication."
    elif ! is_truthy "$AUTH_READ"; then
      warn "POLYDASH_AUTH_READ is unset: read APIs (/api/snapshot, /api/agent/*, /ws) are accessible without a token on ${pub_host}. Pass --auth-read to require authentication for reads too."
    fi
    if is_truthy "$TRUST_PROXY"; then
      warn "POLYDASH_TRUST_PROXY=1 is enabled on non-loopback bind '${pub_host}:${HOST_PORT}': isolate this port so only your trusted TLS-terminating reverse proxy can reach polydash and strip untrusted X-Forwarded-Proto headers."
    fi
  fi

  if ! is_truthy "$DEMO_MODE"; then
    check_local_apple_silicon_nodes
  fi
}

main() {
  # Parse arguments
  while [ $# -gt 0 ]; do
    case "$1" in
      up|stop|restart|logs|status)
        ACTION="$1"
        shift
        ;;
      --port)
        [ $# -ge 2 ] || die "--port requires a value"
        HOST_PORT="$2"
        shift 2
        ;;
      --bind)
        [ $# -ge 2 ] || die "--bind requires a value"
        BIND_ADDR="$2"
        shift 2
        ;;
      --token)
        [ $# -ge 2 ] || die "--token requires a value"
        TOKEN="$2"
        shift 2
        ;;
      --read-token)
        [ $# -ge 2 ] || die "--read-token requires a value"
        READ_TOKEN="$2"
        shift 2
        ;;
      --auth-read)
        AUTH_READ="1"
        shift
        ;;
      --public-url)
        [ $# -ge 2 ] || die "--public-url requires a value"
        PUBLIC_URL="$2"
        shift 2
        ;;
      --allowed-origins)
        [ $# -ge 2 ] || die "--allowed-origins requires a value"
        ALLOWED_ORIGINS="$2"
        shift 2
        ;;
      --trust-proxy)
        TRUST_PROXY="1"
        shift
        ;;
      --no-openrouter-pricing)
        OPENROUTER_PRICING="0"
        shift
        ;;
      --demo)
        DEMO_MODE="1"
        shift
        ;;
      --ssh-dir)
        [ $# -ge 2 ] || die "--ssh-dir requires a value"
        SSH_DIR="$2"
        shift 2
        ;;
      --config-dir)
        [ $# -ge 2 ] || die "--config-dir requires a value"
        CONFIG_DIR="$2"
        shift 2
        ;;
      --cpus)
        [ $# -ge 2 ] || die "--cpus requires a value"
        CPUS="$2"
        shift 2
        ;;
      --memory)
        [ $# -ge 2 ] || die "--memory requires a value"
        MEMORY="$2"
        shift 2
        ;;
      --name)
        [ $# -ge 2 ] || die "--name requires a value"
        CONTAINER_NAME="$2"
        shift 2
        ;;
      --image)
        [ $# -ge 2 ] || die "--image requires a value"
        IMAGE="$2"
        shift 2
        ;;
      --no-build)
        NO_BUILD=1
        shift
        ;;
      --force)
        FORCE=1
        shift
        ;;
      -f|--follow)
        LOG_FOLLOW=1
        shift
        ;;
      -n|--lines)
        [ $# -ge 2 ] || die "--lines requires a value"
        LOG_LINES="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown argument: $1 (run with --help for usage)"
        ;;
    esac
  done

  case "$HOST_PORT" in
    ''|*[!0-9]*) die "Invalid --port: ${HOST_PORT}" ;;
  esac
  if [ "$HOST_PORT" -lt 1 ] || [ "$HOST_PORT" -gt 65535 ]; then
    die "Port out of range (1-65535): ${HOST_PORT}"
  fi

  SSH_DIR="$(resolve_abs_path "$SSH_DIR")"
  CONFIG_DIR="$(resolve_abs_path "$CONFIG_DIR")"

  require_container_cli

  case "$ACTION" in
    up)
      # Preflight mounts, flags, and image build BEFORE touching any running container
      preflight_up

      state_file="$(rollback_state_file)"
      had_previous=0
      prev_was_running=0
      prev_verified="false"
      prev_tag=""
      prev_image_ref=""
      prev_image_digest=""
      prev_bind_addr=""
      prev_host_port=""
      prev_run_args=()
      prev_reasons=()

      # Capture and verify prior container image (pinned digest/ID) AND complete
      # prior run arguments/env/mounts against `container inspect` BEFORE building
      # or replacing a running container.
      if container_exists; then
        had_previous=1
        if container_is_running; then
          prev_was_running=1
        fi
        prev_spec_json=""
        if prev_spec_json="$(read_previous_container_spec "$state_file" 2>/dev/null || true)" && [ -n "$prev_spec_json" ]; then
          prev_verified="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.verified === true ? "true" : "false");' "$prev_spec_json" 2>/dev/null || echo "false")"
          prev_image_ref="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.image || "");' "$prev_spec_json" 2>/dev/null || true)"
          prev_image_digest="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.imageDigest || "");' "$prev_spec_json" 2>/dev/null || true)"
          prev_bind_addr="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.bindAddr || "");' "$prev_spec_json" 2>/dev/null || true)"
          prev_host_port="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.hostPort || "");' "$prev_spec_json" 2>/dev/null || true)"
          while IFS= read -r -d '' arg; do
            prev_run_args+=("$arg")
          done < <(node -e 'const d = JSON.parse(process.argv[1]); for (const a of d.runArgs || []) process.stdout.write(String(a) + "\0");' "$prev_spec_json" 2>/dev/null || true)
          while IFS= read -r -d '' mismatch; do
            warn "Saved rollback state differed from live container '${CONTAINER_NAME}': ${mismatch}"
          done < <(node -e 'const d = JSON.parse(process.argv[1]); for (const m of d.mismatchReasons || []) process.stdout.write(String(m) + "\0");' "$prev_spec_json" 2>/dev/null || true)
          while IFS= read -r -d '' reason; do
            prev_reasons+=("$reason")
          done < <(node -e 'const d = JSON.parse(process.argv[1]); for (const r of d.reasons || []) process.stdout.write(String(r) + "\0");' "$prev_spec_json" 2>/dev/null || true)
        else
          prev_reasons+=("Could not inspect existing container '${CONTAINER_NAME}' (node/inspect unavailable)")
        fi

        if [ -n "$prev_image_ref" ] && [ -n "$prev_image_digest" ]; then
          tag_repo="${IMAGE%@*}"
          tag_repo="${tag_repo%:*}"
          prev_repo="${prev_image_ref%@*}"
          prev_repo="${prev_repo%:*}"
          candidate_tag="${tag_repo}:prev-$$"
          pin_source=""
          local_img_digest=""

          if local_img_digest="$(inspect_image_digest "$prev_image_ref")"; then
            if [ -n "$local_img_digest" ] && [ "$local_img_digest" = "$prev_image_digest" ]; then
              pin_source="$prev_image_ref"
            else
              warn "Local image tag '${prev_image_ref}' digest (${local_img_digest}) drifted from running container digest (${prev_image_digest})."
            fi
          elif container image inspect "$prev_image_ref" >/dev/null 2>&1; then
            warn "Local image tag '${prev_image_ref}' returned no verifiable digest in 'container image inspect'."
          fi

          if [ -z "$pin_source" ]; then
            for immutable_ref in "${prev_repo}@${prev_image_digest}" "$prev_image_digest"; do
              immutable_digest=""
              if immutable_digest="$(inspect_image_digest "$immutable_ref")" && [ -n "$immutable_digest" ] && [ "$immutable_digest" = "$prev_image_digest" ]; then
                pin_source="$immutable_ref"
                break
              fi
            done
          fi

          if [ -n "$pin_source" ]; then
            if container image tag "$pin_source" "$candidate_tag" >/dev/null 2>&1; then
              candidate_digest=""
              if candidate_digest="$(inspect_image_digest "$candidate_tag")" && [ -n "$candidate_digest" ] && [ "$candidate_digest" = "$prev_image_digest" ]; then
                prev_tag="$candidate_tag"
              else
                container image delete "$candidate_tag" >/dev/null 2>&1 || true
                prev_reasons+=("Rollback tag '${candidate_tag}' did not resolve to a verifiable prior digest '${prev_image_digest}'")
              fi
            else
              prev_reasons+=("Could not preserve recoverable rollback tag from pinned prior image '${pin_source}'")
            fi
          else
            prev_reasons+=("Pinned prior image '${prev_image_ref}' (${prev_image_digest}) is not present locally, lacks a verifiable digest, or its mutable tag drifted and cannot be tagged for rollback")
          fi
        elif [ -z "$prev_image_ref" ]; then
          prev_reasons+=("Running container '${CONTAINER_NAME}' does not expose a recoverable prior image reference")
        fi

        if [ "$prev_was_running" -eq 1 ]; then
          if [ "$prev_verified" != "true" ] || [ -z "$prev_tag" ] || [ -z "$prev_image_digest" ] || [ "${#prev_run_args[@]}" -eq 0 ]; then
            if [ "$FORCE" -ne 1 ]; then
              if [ -n "$prev_tag" ]; then
                container image delete "$prev_tag" >/dev/null 2>&1 || true
              fi
              warn "Refusing to stop/delete running container '${CONTAINER_NAME}' because automatic rollback cannot be guaranteed:"
              if [ "${#prev_reasons[@]}" -gt 0 ]; then
                for r in "${prev_reasons[@]}"; do
                  warn "  - ${r}"
                done
              else
                warn "  - Verified complete prior launch settings and recoverable pinned image identity are both required."
              fi
              warn "Remediation:"
              warn "  1. Inspect the running container ('container inspect ${CONTAINER_NAME}') and confirm its pinned image digest, ports, mounts, and env."
              warn "  2. Stop and delete it manually first ('./scripts/deploy-apple-container.sh stop --name ${CONTAINER_NAME}'), OR"
              warn "  3. Re-run with '--force' to replace without guaranteed automatic rollback."
              die "Aborted replacement of running container '${CONTAINER_NAME}' (pass --force to override)."
            fi
            warn "--force specified: replacing running container '${CONTAINER_NAME}' WITHOUT guaranteed automatic rollback."
          fi
        fi
      fi

      if [ "$NO_BUILD" -eq 0 ]; then
        log "Building image '${IMAGE}' with Apple container CLI ..."
        if ! container build -t "$IMAGE" -f "${REPO_ROOT}/Dockerfile" "$REPO_ROOT"; then
          if [ -n "$prev_tag" ]; then
            container image delete "$prev_tag" >/dev/null 2>&1 || true
          fi
          die "Image build failed for '${IMAGE}'."
        fi
      else
        log "Skipping build (--no-build); verifying existing image '${IMAGE}'."
        if ! container image inspect "$IMAGE" >/dev/null 2>&1; then
          if [ -n "$prev_tag" ]; then
            container image delete "$prev_tag" >/dev/null 2>&1 || true
          fi
          die "Image '${IMAGE}' not found locally. Omit --no-build to build it."
        fi
      fi

      publish_spec="$(format_publish_spec "$BIND_ADDR" "$HOST_PORT")"

      run_args=(
        run --detach
        --name "$CONTAINER_NAME"
        --cpus "$CPUS"
        --memory "$MEMORY"
        --publish "$publish_spec"
        --env "NODE_ENV=production"
        --env "BIND_HOST=0.0.0.0"
        --env "PORT=5555"
      )

      if [ -n "$TOKEN" ]; then
        run_args+=(--env "POLYDASH_TOKEN=${TOKEN}")
      fi
      if [ -n "$READ_TOKEN" ]; then
        run_args+=(--env "POLYDASH_READ_TOKEN=${READ_TOKEN}")
      fi
      if is_truthy "$AUTH_READ"; then
        run_args+=(--env "POLYDASH_AUTH_READ=1")
      fi
      if [ -n "$PUBLIC_URL" ]; then
        run_args+=(--env "POLYDASH_PUBLIC_URL=${PUBLIC_URL}")
      fi
      if [ -n "$ALLOWED_ORIGINS" ]; then
        run_args+=(--env "POLYDASH_ALLOWED_ORIGINS=${ALLOWED_ORIGINS}")
      fi
      if is_truthy "$TRUST_PROXY"; then
        run_args+=(--env "POLYDASH_TRUST_PROXY=1")
      fi
      if [ -n "$OPENROUTER_PRICING" ]; then
        run_args+=(--env "POLYDASH_OPENROUTER_PRICING=${OPENROUTER_PRICING}")
      fi

      if is_truthy "$DEMO_MODE"; then
        log "Demo mode enabled: skipping ~/.ssh, NVIDIA Sync, and ./config host mounts."
        run_args+=(--env "POLYDASH_DEMO=1")
      else
        run_args+=(--mount "type=virtiofs,source=${CONFIG_DIR},target=/app/config")

        # Live SSH credentials are mounted read-only at /mnt/ssh and staged by
        # the container entrypoint into a unique per-run ephemeral mktemp dir
        # ($STAGED_HOME/.ssh, cleaned up on exit via trap; /root/.ssh is never touched).
        if [ -d "$SSH_DIR" ]; then
          run_args+=(--mount "type=virtiofs,source=${SSH_DIR},target=/mnt/ssh,readonly")
        else
          warn "SSH directory '${SSH_DIR}' not found; container will start without mounted SSH keys."
        fi

        if nvsync_dir="$(detect_nvsync_dir "$SSH_DIR")"; then
          log "Detected NVIDIA Sync key in SSH config; mounting '${nvsync_dir}' read-only via VirtioFS."
          run_args+=(--mount "type=virtiofs,source=${nvsync_dir},target=/mnt/nvsync,readonly")
        fi
      fi

      if [ "$had_previous" -eq 1 ]; then
        if [ "$prev_was_running" -eq 1 ] && [ "$FORCE" -ne 1 ]; then
          verified_rollback_digest=""
          if [ -z "$prev_tag" ] || ! verified_rollback_digest="$(inspect_image_digest "$prev_tag")" || [ -z "$verified_rollback_digest" ] || [ "$verified_rollback_digest" != "$prev_image_digest" ]; then
            if [ -n "$prev_tag" ]; then
              container image delete "$prev_tag" >/dev/null 2>&1 || true
            fi
            die "Aborted replacement of running container '${CONTAINER_NAME}': rollback tag '${prev_tag:-<none>}' does not resolve to a verifiable prior digest (${prev_image_digest:-<none>}) (pass --force to override)."
          fi
        fi
        log "Gracefully stopping existing container '${CONTAINER_NAME}' ..."
        container stop "$CONTAINER_NAME" >/dev/null 2>&1 || true
        container delete "$CONTAINER_NAME" >/dev/null 2>&1 || container delete --force "$CONTAINER_NAME" >/dev/null 2>&1 || true
      fi

      log "Starting container '${CONTAINER_NAME}' (${CPUS} CPUs, ${MEMORY} RAM, publish ${publish_spec}) ..."
      if ! container "${run_args[@]}" "$IMAGE" >/dev/null || ! wait_for_health "$BIND_ADDR" "$HOST_PORT"; then
        warn "New container '${CONTAINER_NAME}' failed to become healthy."
        container stop "$CONTAINER_NAME" >/dev/null 2>&1 || true
        container delete --force "$CONTAINER_NAME" >/dev/null 2>&1 || true
        if [ "$had_previous" -eq 1 ] && [ "$prev_verified" = "true" ] && [ -n "$prev_tag" ] && [ "${#prev_run_args[@]}" -gt 0 ]; then
          warn "Attempting automatic rollback to previous image '${prev_tag}' with verified previous run settings ..."
          if container "${prev_run_args[@]}" "$prev_tag" >/dev/null && wait_for_health "${prev_bind_addr:-127.0.0.1}" "${prev_host_port:-5555}"; then
            warn "Rollback succeeded: container '${CONTAINER_NAME}' restored using '${prev_tag}' and prior settings."
          else
            warn "Automatic rollback failed. Inspect logs and re-run with '--no-build --image ${prev_tag}' once resolved."
          fi
        elif [ "$had_previous" -eq 1 ] && [ -n "$prev_tag" ]; then
          warn "Previous run settings could not be verified; preserved previous image as '${prev_tag}'."
          warn "Re-run with your known-good flags and '--no-build --image ${prev_tag}'."
        elif [ "$had_previous" -eq 1 ]; then
          warn "Previous container was stopped. Fix the error above and re-run './scripts/deploy-apple-container.sh up'."
        fi
        exit 1
      fi

      save_rollback_state "$state_file" "$IMAGE" "$BIND_ADDR" "$HOST_PORT" "${run_args[@]}"

      if [ -n "$prev_tag" ]; then
        container image delete "$prev_tag" >/dev/null 2>&1 || true
      fi

      probe_host="$(probe_host_for_bind "$BIND_ADDR")"
      log "polydash is running at http://${probe_host}:${HOST_PORT} (published on ${publish_spec})"
      if [ -z "$TOKEN" ]; then
        log "Note: POLYDASH_TOKEN is unset; /api/config and /api/nodes mutations are disabled inside the container."
      fi
      ;;

    stop)
      if container_exists; then
        log "Gracefully stopping and deleting container '${CONTAINER_NAME}' ..."
        container stop "$CONTAINER_NAME" >/dev/null 2>&1 || true
        container delete "$CONTAINER_NAME" >/dev/null 2>&1 || container delete --force "$CONTAINER_NAME" >/dev/null
        log "Stopped."
      else
        log "Container '${CONTAINER_NAME}' is not present."
      fi
      ;;

    restart)
      container_exists \
        || die "Container '${CONTAINER_NAME}' does not exist. Run 'up' first."
      log "Restarting container '${CONTAINER_NAME}' ..."
      container stop "$CONTAINER_NAME" >/dev/null 2>&1 || true
      container start "$CONTAINER_NAME" >/dev/null
      wait_for_health "$BIND_ADDR" "$HOST_PORT"
      ;;

    logs)
      container_exists \
        || die "Container '${CONTAINER_NAME}' does not exist."
      if [ "$LOG_FOLLOW" -eq 1 ]; then
        exec container logs --follow -n "$LOG_LINES" "$CONTAINER_NAME"
      else
        exec container logs -n "$LOG_LINES" "$CONTAINER_NAME"
      fi
      ;;

    status)
      container list --all
      probe_host="$(probe_host_for_bind "$BIND_ADDR")"
      if response="$(curl -fsS --max-time 2 "http://${probe_host}:${HOST_PORT}/api/health" 2>/dev/null)"; then
        log "Health (http://${probe_host}:${HOST_PORT}/api/health): ${response}"
      else
        warn "Health endpoint http://${probe_host}:${HOST_PORT}/api/health is not responding."
      fi
      ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
