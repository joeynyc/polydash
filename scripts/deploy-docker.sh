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
NO_BUILD=0
ACTION="up"
LOG_FOLLOW=0
LOG_LINES=100

usage() {
  cat <<'EOF'
Usage: ./scripts/deploy-docker.sh [COMMAND] [OPTIONS]

Build and manage the polydash Docker container.

Commands:
  up                Build image (unless --no-build), replace container safely, and wait for /api/health (default)
  stop              Gracefully stop and remove the polydash container
  restart           Restart the existing polydash container and wait for /api/health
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
  --name <name>          Container name (default: polydash)
  --image <ref>          Image tag (default: polydash:latest)
  --no-build             Skip 'docker build' on 'up'
  -f, --follow           Follow output on 'logs'
  -n, --lines <N>        Number of log lines to show on 'logs' (default: 100)
  -h, --help             Show this help message

Examples:
  ./scripts/deploy-docker.sh
  ./scripts/deploy-docker.sh up --demo
  # Generate and retain tokens once (never overwrites an existing .env):
  (umask 077; [ -f .env ] || printf 'POLYDASH_TOKEN=%s\nPOLYDASH_READ_TOKEN=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .env)
  set -a && source .env && set +a
  ./scripts/deploy-docker.sh up --bind 0.0.0.0 --port 5555 --token "$POLYDASH_TOKEN" --read-token "$POLYDASH_READ_TOKEN" --auth-read
  ./scripts/deploy-docker.sh logs -f
  ./scripts/deploy-docker.sh status
  ./scripts/deploy-docker.sh stop
EOF
}

log() {
  printf '[deploy-docker] %s\n' "$*"
}

warn() {
  printf '[deploy-docker] WARNING: %s\n' "$*" >&2
}

die() {
  printf '[deploy-docker] ERROR: %s\n' "$*" >&2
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

require_docker() {
  command -v docker >/dev/null 2>&1 || die "docker CLI not found in PATH. Install Docker Desktop, OrbStack, or Docker Engine."
  docker info >/dev/null 2>&1 || die "Docker daemon is not reachable. Start Docker and retry."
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
    warn "Inside a Linux container, macOS host commands (ioreg/sysctl/mactop) cannot run locally."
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
  local max_attempts=30

  log "Waiting for ${url} ..."
  while [ "$attempt" -le "$max_attempts" ]; do
    if response="$(curl -fsS --max-time 2 "$url" 2>/dev/null)"; then
      log "Healthy: ${response}"
      return 0
    fi
    if ! docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -qx 'true'; then
      warn "Container '${CONTAINER_NAME}' is not running. Recent logs:"
      docker logs --tail 40 "$CONTAINER_NAME" 2>&1 || true
      return 1
    fi
    sleep 1
    attempt=$((attempt + 1))
  done

  warn "Timed out waiting for ${url}. Recent logs:"
  docker logs --tail 40 "$CONTAINER_NAME" 2>&1 || true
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

  require_docker

  case "$ACTION" in
    up)
      # Preflight mounts, flags, and image build BEFORE touching any running container
      preflight_up

      if [ "$NO_BUILD" -eq 0 ]; then
        log "Building image '${IMAGE}' from ${REPO_ROOT} ..."
        docker build -t "$IMAGE" "$REPO_ROOT"
      else
        log "Skipping build (--no-build); verifying existing image '${IMAGE}'."
        docker image inspect "$IMAGE" >/dev/null 2>&1 \
          || die "Image '${IMAGE}' not found locally. Omit --no-build to build it."
      fi

      publish_spec="$(format_publish_spec "$BIND_ADDR" "$HOST_PORT")"

      run_args=(
        run -d
        --name "$CONTAINER_NAME"
        --restart unless-stopped
        -p "$publish_spec"
        -e "NODE_ENV=production"
        -e "BIND_HOST=0.0.0.0"
        -e "PORT=5555"
        --add-host "host.docker.internal:host-gateway"
      )

      if [ -n "$TOKEN" ]; then
        run_args+=(-e "POLYDASH_TOKEN=${TOKEN}")
      fi
      if [ -n "$READ_TOKEN" ]; then
        run_args+=(-e "POLYDASH_READ_TOKEN=${READ_TOKEN}")
      fi
      if is_truthy "$AUTH_READ"; then
        run_args+=(-e "POLYDASH_AUTH_READ=1")
      fi
      if [ -n "$PUBLIC_URL" ]; then
        run_args+=(-e "POLYDASH_PUBLIC_URL=${PUBLIC_URL}")
      fi
      if [ -n "$ALLOWED_ORIGINS" ]; then
        run_args+=(-e "POLYDASH_ALLOWED_ORIGINS=${ALLOWED_ORIGINS}")
      fi
      if is_truthy "$TRUST_PROXY"; then
        run_args+=(-e "POLYDASH_TRUST_PROXY=1")
      fi
      if [ -n "$OPENROUTER_PRICING" ]; then
        run_args+=(-e "POLYDASH_OPENROUTER_PRICING=${OPENROUTER_PRICING}")
      fi

      if is_truthy "$DEMO_MODE"; then
        log "Demo mode enabled: skipping ~/.ssh, NVIDIA Sync, and ./config host mounts."
        run_args+=(-e "POLYDASH_DEMO=1")
      else
        run_args+=(
          --tmpfs "/run/polydash-ssh:rw,noexec,nosuid,nodev,size=16m,mode=0700"
          -e "POLYDASH_SSH_STAGE_ROOT=/run/polydash-ssh"
          -e "POLYDASH_REQUIRE_TMPFS_STAGING=1"
          -v "${CONFIG_DIR}:/app/config"
        )

        if [ -d "$SSH_DIR" ]; then
          run_args+=(-v "${SSH_DIR}:/mnt/ssh:ro")
        else
          warn "SSH directory '${SSH_DIR}' not found; container will start without mounted SSH keys."
        fi

        if nvsync_dir="$(detect_nvsync_dir "$SSH_DIR")"; then
          log "Detected NVIDIA Sync key in SSH config; mounting '${nvsync_dir}' read-only."
          run_args+=(-v "${nvsync_dir}:/mnt/nvsync:ro")
        fi
      fi

      # Preserve previous container for clean rollback until the new one passes /api/health
      backup_name=""
      prev_was_running=0
      if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
        if docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -qx 'true'; then
          prev_was_running=1
        fi
        backup_name="${CONTAINER_NAME}.prev.$$"
        log "Stopping existing container '${CONTAINER_NAME}' gracefully (10s timeout) ..."
        docker stop -t 10 "$CONTAINER_NAME" >/dev/null 2>&1 || true
        docker rename "$CONTAINER_NAME" "$backup_name"
      fi

      log "Starting container '${CONTAINER_NAME}' on ${publish_spec} ..."
      if ! docker "${run_args[@]}" "$IMAGE" >/dev/null || ! wait_for_health "$BIND_ADDR" "$HOST_PORT"; then
        warn "New container '${CONTAINER_NAME}' failed to become healthy."
        docker stop -t 5 "$CONTAINER_NAME" >/dev/null 2>&1 || true
        docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
        if [ -n "$backup_name" ]; then
          warn "Rolling back to previous container '${backup_name}' -> '${CONTAINER_NAME}' ..."
          docker rename "$backup_name" "$CONTAINER_NAME"
          if [ "$prev_was_running" -eq 1 ]; then
            docker start "$CONTAINER_NAME" >/dev/null || true
          fi
          warn "Rollback complete. Previous container '${CONTAINER_NAME}' has been restored."
        fi
        exit 1
      fi

      if [ -n "$backup_name" ]; then
        docker rm "$backup_name" >/dev/null 2>&1 || true
      fi

      probe_host="$(probe_host_for_bind "$BIND_ADDR")"
      log "polydash is running at http://${probe_host}:${HOST_PORT} (published on ${publish_spec})"
      if [ -z "$TOKEN" ]; then
        log "Note: POLYDASH_TOKEN is unset; /api/config and /api/nodes mutations are disabled inside the container."
      fi
      ;;

    stop)
      if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
        log "Gracefully stopping container '${CONTAINER_NAME}' (10s timeout) ..."
        docker stop -t 10 "$CONTAINER_NAME" >/dev/null 2>&1 || true
        docker rm "$CONTAINER_NAME" >/dev/null
        log "Stopped."
      else
        log "Container '${CONTAINER_NAME}' is not present."
      fi
      ;;

    restart)
      docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME" \
        || die "Container '${CONTAINER_NAME}' does not exist. Run 'up' first."
      log "Restarting container '${CONTAINER_NAME}' ..."
      docker restart -t 10 "$CONTAINER_NAME" >/dev/null
      wait_for_health "$BIND_ADDR" "$HOST_PORT"
      ;;

    logs)
      docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME" \
        || die "Container '${CONTAINER_NAME}' does not exist."
      if [ "$LOG_FOLLOW" -eq 1 ]; then
        exec docker logs -f --tail "$LOG_LINES" "$CONTAINER_NAME"
      else
        exec docker logs --tail "$LOG_LINES" "$CONTAINER_NAME"
      fi
      ;;

    status)
      docker ps -a --filter "name=^/${CONTAINER_NAME}$" \
        --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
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
