# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Build React + Vite frontend (web/dist)
# ==============================================================================
FROM node:24-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY web/package.json web/package-lock.json ./web/

RUN npm ci && npm --prefix web ci

COPY tsconfig.json ./
COPY shared/ ./shared/
COPY web/ ./web/

RUN npm run build:web

# ==============================================================================
# Stage 2: Lean production runtime (Node 24 native TypeScript + OpenSSH client)
# ==============================================================================
FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/localarena/polydash" \
      org.opencontainers.image.authors="Devocracy srl" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      openssh-client \
      curl \
      ca-certificates \
      iputils-ping \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY tsconfig.json ./
COPY shared/ ./shared/
COPY server/ ./server/
COPY --from=builder /app/web/dist ./web/dist
COPY --chmod=755 scripts/stage-ssh.mjs /usr/local/lib/polydash/stage-ssh.mjs

RUN mkdir -p /app/config && mkdir -m 0700 -p /run/polydash-ssh

# OpenSSH wrapper so `ssh` automatically uses the per-run ephemeral staged config
# ($POLYDASH_SSH_CONFIG) without ever reading, writing, or wiping /root/.ssh.
COPY --chmod=755 <<'EOF' /usr/local/bin/ssh
#!/bin/sh
if [ -n "${POLYDASH_SSH_CONFIG:-}" ] && [ -f "${POLYDASH_SSH_CONFIG}" ]; then
  has_f=0
  for arg in "$@"; do
    case "$arg" in
      -F|-F*) has_f=1; break ;;
      --) break ;;
    esac
  done
  if [ "$has_f" -eq 0 ]; then
    exec /usr/bin/ssh -F "${POLYDASH_SSH_CONFIG}" "$@"
  fi
fi
exec /usr/bin/ssh "$@"
EOF

# Container entrypoint:
# - In demo mode (POLYDASH_DEMO=1|true|yes), skips SSH staging completely.
# - In live mode, installs EXIT/INT/TERM cleanup traps BEFORE creating a unique
#   per-run ephemeral directory via `mktemp -d` under $POLYDASH_SSH_STAGE_ROOT
#   (default: /run/polydash-ssh, backed by tmpfs in Docker), enforces tmpfs
#   backing when POLYDASH_REQUIRE_TMPFS_STAGING=1, runs stage-ssh.mjs into that
#   fresh directory (never touching or wiping /root/.ssh), confirms the resolved
#   staged path resides inside that tmpfs mount, exports HOME and
#   POLYDASH_SSH_CONFIG, and removes ONLY that ephemeral directory on exit
#   (including if staging or `ssh -G` validation fails).
COPY --chmod=755 <<'EOF' /usr/local/bin/polydash-entrypoint.sh
#!/bin/sh
set -eu

is_truthy() {
  val="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
  case "$val" in
    1|true|yes) return 0 ;;
    *) return 1 ;;
  esac
}

if is_truthy "${POLYDASH_DEMO:-}"; then
  exec "$@"
fi

STAGED_HOME=""
child_pid=""

cleanup_ssh() {
  if [ -n "$STAGED_HOME" ] && [ -d "$STAGED_HOME" ] && [ ! -L "$STAGED_HOME" ]; then
    rm -rf "$STAGED_HOME" 2>/dev/null || true
  fi
}

forward_signal() {
  sig="$1"
  if [ -n "$child_pid" ]; then
    kill "-${sig}" "$child_pid" 2>/dev/null || true
  else
    cleanup_ssh
    if [ "$sig" = "TERM" ]; then
      exit 143
    fi
    exit 130
  fi
}

resolve_path() {
  target="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath "$target" 2>/dev/null && return 0
  fi
  if command -v readlink >/dev/null 2>&1; then
    readlink -f "$target" 2>/dev/null && return 0
  fi
  printf '%s\n' "$target"
}

fs_type_for_path() {
  target="$1"
  if command -v stat >/dev/null 2>&1; then
    fstype="$(stat -f -c '%T' "$target" 2>/dev/null || true)"
    if [ -n "$fstype" ]; then
      printf '%s\n' "$fstype"
      return 0
    fi
  fi
  if command -v df >/dev/null 2>&1; then
    fstype="$(df -T "$target" 2>/dev/null | awk 'NR==2 {print $2}')"
    if [ -n "$fstype" ]; then
      printf '%s\n' "$fstype"
      return 0
    fi
  fi
  return 1
}

verify_tmpfs_mount() {
  check_path="$1"
  resolved="$(resolve_path "$check_path")"
  if [ -r /proc/mounts ]; then
    mount_info="$(awk -v p="$resolved" '
      BEGIN { best_len = 0; best_mp = ""; best_fs = ""; }
      {
        mp = $2; fs = $3;
        gsub(/\\040/, " ", mp);
        if (p == mp || (mp == "/" && substr(p, 1, 1) == "/") || (substr(p, 1, length(mp) + 1) == mp "/")) {
          if (length(mp) > best_len) {
            best_len = length(mp);
            best_mp = mp;
            best_fs = fs;
          }
        }
      }
      END { if (best_len > 0) printf "%s\t%s\n", best_fs, best_mp; }
    ' /proc/mounts)"
    mount_fs="$(printf '%s' "$mount_info" | cut -f1)"
    mount_mp="$(printf '%s' "$mount_info" | cut -f2)"
    if [ "$mount_fs" != "tmpfs" ]; then
      printf '[polydash-entrypoint] ERROR: Refusing to stage SSH credentials outside tmpfs (%s resolves to %s on %s mounted at %s)\n' \
        "$check_path" "$resolved" "${mount_fs:-unknown}" "${mount_mp:-unknown}" >&2
      return 1
    fi
    case "$resolved" in
      "$mount_mp"|"$mount_mp"/*) ;;
      *)
        printf '[polydash-entrypoint] ERROR: Resolved SSH staging path %s is outside tmpfs mount %s\n' \
          "$resolved" "$mount_mp" >&2
        return 1
        ;;
    esac
    return 0
  fi

  fstype="$(fs_type_for_path "$resolved" || true)"
  if [ "$fstype" != "tmpfs" ]; then
    printf '[polydash-entrypoint] ERROR: Refusing to stage SSH credentials outside tmpfs (%s resolves to %s on %s)\n' \
      "$check_path" "$resolved" "${fstype:-unknown}" >&2
    return 1
  fi
  return 0
}

# Register cleanup and signal traps BEFORE creating or staging anything
trap 'cleanup_ssh' EXIT
trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT

stage_root="${POLYDASH_SSH_STAGE_ROOT:-/run/polydash-ssh}"
if [ -L "$stage_root" ]; then
  printf '[polydash-entrypoint] ERROR: Symlink rejected for SSH staging root: %s\n' "$stage_root" >&2
  exit 1
fi
mkdir -p -m 0700 "$stage_root"
chmod 0700 "$stage_root"
resolved_stage_root="$(resolve_path "$stage_root")"

if is_truthy "${POLYDASH_REQUIRE_TMPFS_STAGING:-}"; then
  verify_tmpfs_mount "$resolved_stage_root"
fi

STAGED_HOME="$(mktemp -d "${resolved_stage_root}/run.XXXXXX")"
chmod 0700 "$STAGED_HOME"
mkdir -m 0700 "${STAGED_HOME}/.ssh"
resolved_ssh_dir="$(resolve_path "${STAGED_HOME}/.ssh")"

case "$resolved_ssh_dir" in
  "${resolved_stage_root}"/*) ;;
  *)
    printf '[polydash-entrypoint] ERROR: Resolved SSH staging directory %s is outside %s\n' \
      "$resolved_ssh_dir" "$resolved_stage_root" >&2
    exit 1
    ;;
esac

if is_truthy "${POLYDASH_REQUIRE_TMPFS_STAGING:-}"; then
  verify_tmpfs_mount "$resolved_ssh_dir"
fi

node /usr/local/lib/polydash/stage-ssh.mjs \
  --source /mnt/ssh \
  --target "${resolved_ssh_dir}"

resolved_ssh_config="$(resolve_path "${resolved_ssh_dir}/config")"
case "$resolved_ssh_config" in
  "${resolved_stage_root}"/*) ;;
  *)
    printf '[polydash-entrypoint] ERROR: Resolved staged SSH config %s is outside %s\n' \
      "$resolved_ssh_config" "$resolved_stage_root" >&2
    exit 1
    ;;
esac

if is_truthy "${POLYDASH_REQUIRE_TMPFS_STAGING:-}"; then
  verify_tmpfs_mount "$resolved_ssh_config"
fi

export HOME="${STAGED_HOME}"
export POLYDASH_SSH_DIR="${resolved_ssh_dir}"
export POLYDASH_SSH_CONFIG="${resolved_ssh_config}"

"$@" &
child_pid="$!"

set +e
wait "$child_pid"
status="$?"
while kill -0 "$child_pid" 2>/dev/null; do
  wait "$child_pid"
  status="$?"
done
set -e

exit "$status"
EOF

ENV NODE_ENV=production \
    PORT=5555 \
    BIND_HOST=0.0.0.0 \
    POLYDASH_SSH_STAGE_ROOT=/run/polydash-ssh

EXPOSE 5555

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-5555}/api/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/polydash-entrypoint.sh"]
CMD ["node", "server/index.ts"]
