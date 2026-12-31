#!/usr/bin/env bash
# 启动私有 daemon，输出 PD_ROOT 与 PD_URL
# 新建：[PD_PORT=<端口>] bash start.sh；重启同一个 daemon：先 PD_KEEP=1 运行 stop.sh，再 PD_ROOT=<目录> bash start.sh
set -euo pipefail

port_busy() { [ -n "$(ss -ltnH "sport = :$1")" ]; }

if [ "${PD_PORT:-}" = 6767 ]; then
  echo "拒绝使用日常 daemon 的端口 6767" >&2
  exit 2
fi

if [ -n "${PD_ROOT:-}" ] && [ -f "$PD_ROOT/pd.env" ]; then
  reuse=1
else
  reuse=0
  paseo_bin=$(command -v paseo)
  sdk_root=$(npm root -g)/@getpaseo/cli/node_modules/@getpaseo
  port=
  for candidate in "${PD_PORT:-6791}" 6792 6793 6794 6795 6796 6797 6798 6799; do
    if ! port_busy "$candidate"; then
      port=$candidate
      break
    fi
  done
  if [ -z "$port" ]; then
    echo "端口 ${PD_PORT:-6791} 与 6792～6799 都已被占用" >&2
    exit 1
  fi
  PD_ROOT=$(mktemp -d /tmp/polydesk-pd.XXXXXX)
  mkdir -p "$PD_ROOT/paseo-home" "$PD_ROOT/home"
  mkdir -m 0700 "$PD_ROOT/run"
  printf '%s=%q\n' PD_PORT "$port" PASEO_BIN "$paseo_bin" PASEO_SDK_ROOT "$sdk_root" >"$PD_ROOT/pd.env"
fi

source "$(dirname "$0")/env.sh" || exit $?
if port_busy "$PD_PORT"; then
  echo "端口 $PD_PORT 已被占用，没有启动（PD_ROOT=$PD_ROOT）" >&2
  exit 1
fi
# 没有监听时 grep 返回 1，留下空文件
ss -ltnp | grep ':6767 ' >"$PD_ROOT/port6767.before" || true

if [ "$reuse" = 0 ]; then
  cat >"$PASEO_HOME/config.json" <<JSON
{
  "version": 1,
  "daemon": {
    "listen": "127.0.0.1:$PD_PORT",
    "cors": { "allowedOrigins": ["https://app.paseo.sh"] },
    "relay": { "enabled": false }
  },
  "app": { "baseUrl": "https://app.paseo.sh" },
  "pluginsEnabled": true,
  "agents": {
    "providers": {
      "claude": { "enabled": false },
      "codex": { "enabled": false },
      "copilot": { "enabled": false },
      "opencode": { "enabled": false },
      "pi": { "enabled": false },
      "omp": { "enabled": false }
    }
  },
  "features": {
    "dictation": { "enabled": false },
    "webUi": { "enabled": true }
  }
}
JSON
fi

# mock provider 只在 development 时可用
PASEO_NODE_ENV=development PASEO_RELAY_ENABLED=false \
  setsid "$PASEO_BIN" --home "$PASEO_HOME" daemon run >"$PD_ROOT/daemon.log" 2>&1 &
daemon_pid=$!
echo "$daemon_pid" >"$PD_ROOT/daemon.pid"

deadline=$((SECONDS + 60))
until port_busy "$PD_PORT"; do
  if ! kill -0 "$daemon_pid" 2>/dev/null || [ "$SECONDS" -ge "$deadline" ]; then
    echo "私有 daemon 没有启动成功；请运行 PD_ROOT=$PD_ROOT bash stop.sh 清理。daemon.log 末尾：" >&2
    tail -n 40 "$PD_ROOT/daemon.log" >&2
    exit 1
  fi
  sleep 0.2
done

echo "PD_ROOT=$PD_ROOT"
echo "PD_URL=http://127.0.0.1:$PD_PORT"
