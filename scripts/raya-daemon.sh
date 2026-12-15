#!/usr/bin/env bash
# Raya 3.0 Core 纯本地 macOS launchd 48h 常驻守护管理脚本（8790，已去 T3 化）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAYA_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TEMPLATE="$RAYA_ROOT/deploy/ai.raya.core.plist.template"
LABEL="ai.raya.core"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/${LABEL}.plist"
LOG_DIR="$HOME/.config/raya/logs"
DATA_DIR="$HOME/.config/raya/data"
OUT_LOG="$LOG_DIR/raya-core.out.log"
ERR_LOG="$LOG_DIR/raya-core.err.log"
RAYA_HOST="${RAYA_HOST:-127.0.0.1}"
RAYA_PORT="${RAYA_PORT:-8790}"
HEALTH_URL="http://${RAYA_HOST}:${RAYA_PORT}/api/v6/health"
UID_NUM="$(id -u)"

cmd="${1:-status}"

resolve_node_bin() {
  local node_bin=""
  node_bin="$(command -v node || true)"
  if [ -z "$node_bin" ]; then
    for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.nvm/current/bin/node"; do
      if [ -x "$candidate" ]; then
        node_bin="$candidate"
        break
      fi
    done
  fi
  if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
    echo "[raya-daemon] ERROR: 未找到可用的 node 可执行文件，请先安装 Node.js" >&2
    return 1
  fi
  echo "$node_bin"
}

rotate_logs() {
  mkdir -p "$LOG_DIR"
  for f in "$OUT_LOG" "$ERR_LOG"; do
    if [ -f "$f" ] && [ "$(stat -f%z "$f" 2>/dev/null || echo 0)" -gt 5242880 ]; then
      mv "$f" "${f}.$(date +%Y%m%d%H%M%S).bak"
      ls -t "${f}".*.bak 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true
    fi
  done
}

probe_health() {
  curl -sS --max-time 2 "$HEALTH_URL" 2>/dev/null
}

wait_for_health() {
  local retries="${1:-15}"
  local i=1
  while [ "$i" -le "$retries" ]; do
    local resp=""
    if resp="$(probe_health)" && [ -n "$resp" ]; then
      echo "[raya-daemon] HEALTHY ($HEALTH_URL): $(printf '%s' "$resp" | head -c 260)"
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  echo "[raya-daemon] WARN: $HEALTH_URL 在 ${retries}s 内未就绪，请检查日志 $ERR_LOG" >&2
  return 1
}

render_plist() {
  local node_bin
  node_bin="$(resolve_node_bin)"
  if [ ! -f "$TEMPLATE" ]; then
    echo "[raya-daemon] ERROR: 缺少 launchd 模板 $TEMPLATE" >&2
    return 1
  fi
  mkdir -p "$PLIST_DIR" "$LOG_DIR" "$DATA_DIR"
  sed \
    -e "s|__NODE_BIN__|$node_bin|g" \
    -e "s|__RAYA_ROOT__|$RAYA_ROOT|g" \
    -e "s|__HOME__|$HOME|g" \
    "$TEMPLATE" > "$PLIST_PATH"
}

is_loaded() {
  launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1
}

case "$cmd" in
  install)
    rotate_logs
    render_plist
    launchctl bootout "gui/$UID_NUM" "$PLIST_PATH" 2>/dev/null || true
    launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
    echo "[raya-daemon] 已安装并拉起 $LABEL (KeepAlive=true, 端口 $RAYA_PORT) -> $PLIST_PATH"
    wait_for_health 12 || true
    ;;
  start)
    rotate_logs
    if is_loaded; then
      launchctl kickstart -k "gui/$UID_NUM/$LABEL"
    elif [ -f "$PLIST_PATH" ]; then
      launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
    else
      echo "[raya-daemon] ERROR: 未找到 $PLIST_PATH，请先运行 '$0 install'" >&2
      exit 1
    fi
    echo "[raya-daemon] 已拉起 $LABEL ($RAYA_HOST:$RAYA_PORT)"
    wait_for_health 12 || true
    ;;
  stop)
    if [ -f "$PLIST_PATH" ]; then
      launchctl bootout "gui/$UID_NUM" "$PLIST_PATH" 2>/dev/null || true
    else
      launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    fi
    echo "[raya-daemon] 已停止 $LABEL"
    ;;
  restart)
    rotate_logs
    if is_loaded; then
      launchctl kickstart -k "gui/$UID_NUM/$LABEL"
    elif [ -f "$PLIST_PATH" ]; then
      launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
    else
      render_plist
      launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
    fi
    echo "[raya-daemon] 已重启 $LABEL ($RAYA_HOST:$RAYA_PORT)"
    wait_for_health 12 || true
    ;;
  uninstall)
    if [ -f "$PLIST_PATH" ]; then
      launchctl bootout "gui/$UID_NUM" "$PLIST_PATH" 2>/dev/null || true
    else
      launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    fi
    rm -f "$PLIST_PATH"
    echo "[raya-daemon] 已卸载 $LABEL（数据目录 $DATA_DIR 保留）"
    ;;
  status)
    echo "[raya-daemon] 服务标签: $LABEL | 端口: ${RAYA_HOST}:${RAYA_PORT}"
    if [ -f "$PLIST_PATH" ]; then
      echo "[raya-daemon] LaunchAgent: 已配置 ($PLIST_PATH)"
    else
      echo "[raya-daemon] LaunchAgent: 未安装 ($PLIST_PATH)"
    fi
    if is_loaded; then
      launchctl print "gui/$UID_NUM/$LABEL" 2>/dev/null | grep -E "state =|pid =|last exit|runs =" | sed 's/^[[:space:]]*/[raya-daemon]   /' || true
    else
      echo "[raya-daemon] launchd 状态: 未加载"
    fi
    health_resp=""
    if health_resp="$(probe_health)" && [ -n "$health_resp" ]; then
      echo "[raya-daemon] 健康探活 ($HEALTH_URL): ONLINE"
      echo "[raya-daemon]   $(printf '%s' "$health_resp" | head -c 300)"
    else
      echo "[raya-daemon] 健康探活 ($HEALTH_URL): OFFLINE"
    fi
    ;;
  rotate)
    rotate_logs
    echo "[raya-daemon] 日志轮转检查完成 ($LOG_DIR)"
    ;;
  *)
    echo "用法: $0 {install|start|stop|restart|uninstall|status|rotate}"
    exit 1
    ;;
esac
