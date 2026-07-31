#!/usr/bin/env bash
# Manage claude-slack-mirror as a macOS launchd LaunchAgent — install / uninstall /
# restart / status / logs. Generalized: nothing is hardcoded to a user or
# machine. Paths, the node binary, and the TLS CA are detected at install time.
#
#   ./scripts/service.sh install     # generate the plist and load it
#   ./scripts/service.sh uninstall   # unload and remove it
#   ./scripts/service.sh restart     # bounce it
#   ./scripts/service.sh status      # is it loaded / running?
#   ./scripts/service.sh logs        # tail its output
#
# Why a LaunchAgent (not a Daemon, not Docker): claude-slack-mirror tails the host's
# ~/.claude transcripts and spawns the host `claude` CLI, which needs your
# login keychain, env, and corp CA. A per-user LaunchAgent runs in your GUI
# session where all of that is available; it restarts on crash (KeepAlive) and
# at login (RunAtLoad).
set -euo pipefail

LABEL="${CSM_SERVICE_LABEL:-com.claude-slack-mirror}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UID_NUM="$(id -u)"
DOMAIN="gui/${UID_NUM}"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="${HOME}/Library/Logs"
OUT_LOG="${LOG_DIR}/csm.out.log"
ERR_LOG="${LOG_DIR}/csm.err.log"

die() { echo "error: $*" >&2; exit 1; }

resolve_node() {
  command -v node >/dev/null 2>&1 || die "node not found on PATH"
  command -v node
}

# Build a PATH the agent will actually work under: launchd hands processes a
# bare PATH, so node, claude, and the token helper must all be reachable.
build_path() {
  local dir p="" seen=":"
  # Prepend the dirs of node and claude, plus common tool locations, then the
  # system defaults — de-duplicated so PATH stays clean.
  for dir in \
    "$(dirname "$(resolve_node)")" \
    "$(command -v claude >/dev/null 2>&1 && dirname "$(command -v claude)" || true)" \
    "${HOME}/bin" "${HOME}/.bun/bin" \
    /opt/homebrew/bin /usr/local/bin /usr/bin /bin /usr/sbin /sbin; do
    [ -z "${dir}" ] && continue
    case "${seen}" in *":${dir}:"*) continue ;; esac
    p="${p:+${p}:}${dir}"
    seen="${seen}${dir}:"
  done
  echo "${p}"
}

# Emit <key>/<string> CA env entries only if a CA is configured, so this stays
# generic for anyone without a corporate TLS-intercepting proxy.
ca_env_block() {
  local ca="${CSM_CA_BUNDLE:-${NODE_EXTRA_CA_CERTS:-}}"
  [ -z "${ca}" ] && return 0
  [ -f "${ca}" ] || die "CA bundle ${ca} does not exist"
  # node reads NODE_EXTRA_CA_CERTS; curl-based subprocesses (the token helper)
  # read CURL_CA_BUNDLE / SSL_CERT_FILE. Set all so both trust the proxy.
  for key in NODE_EXTRA_CA_CERTS CURL_CA_BUNDLE SSL_CERT_FILE REQUESTS_CA_BUNDLE; do
    printf '        <key>%s</key>\n        <string>%s</string>\n' "${key}" "${ca}"
  done
}

write_plist() {
  [ -f "${REPO}/.env" ] || echo "warning: ${REPO}/.env not found — the agent will fail to start without it." >&2
  [ -f "${REPO}/dist/index.js" ] || die "${REPO}/dist/index.js missing — run 'npm run build' first."
  mkdir -p "${LOG_DIR}" "$(dirname "${PLIST}")"
  local node path_val
  node="$(resolve_node)"
  path_val="$(build_path)"
  cat > "${PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>

    <key>ProgramArguments</key>
    <array>
        <string>${node}</string>
        <string>${REPO}/dist/index.js</string>
    </array>

    <!-- .env is loaded relative to cwd, so the working dir must be the repo. -->
    <key>WorkingDirectory</key>
    <string>${REPO}</string>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${path_val}</string>
$(ca_env_block)    </dict>

    <!-- Start at login and keep it up; back off 10s between crash restarts. -->
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>

    <key>StandardOutPath</key>
    <string>${OUT_LOG}</string>
    <key>StandardErrorPath</key>
    <string>${ERR_LOG}</string>
</dict>
</plist>
PLIST
  echo "wrote ${PLIST}"
}

cmd_install() {
  write_plist
  # Drop any prior copy of this agent, and any stray hand-started instance
  # (e.g. an old `nohup npm start`, whose argv is the *relative* dist/index.js)
  # so only launchd owns the process and the control port is free.
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  pkill -f "node .*dist/index.js" 2>/dev/null || true
  sleep 1
  launchctl bootstrap "${DOMAIN}" "${PLIST}"
  launchctl kickstart -k "${DOMAIN}/${LABEL}"
  sleep 3
  cmd_status
}

cmd_uninstall() {
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  rm -f "${PLIST}"
  echo "removed ${LABEL}"
}

cmd_restart() { launchctl kickstart -k "${DOMAIN}/${LABEL}"; echo "restarted ${LABEL}"; }

cmd_status() {
  if launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
    local pid
    pid="$(launchctl print "${DOMAIN}/${LABEL}" 2>/dev/null | awk '/^\tpid = /{print $3}')"
    echo "${LABEL}: loaded${pid:+, pid ${pid}}"
  else
    echo "${LABEL}: not loaded"
  fi
  pgrep -fl "${REPO}/dist/index.js" || true
}

cmd_logs() { tail -n "${2:-40}" -f "${OUT_LOG}" "${ERR_LOG}"; }

case "${1:-}" in
  install)   cmd_install ;;
  uninstall) cmd_uninstall ;;
  restart)   cmd_restart ;;
  status)    cmd_status ;;
  logs)      cmd_logs "$@" ;;
  *) echo "usage: $0 {install|uninstall|restart|status|logs}"; exit 1 ;;
esac
