#!/usr/bin/env bash
# 停止私有 daemon，确认没有遗留进程、端口已释放、6767 的监听进程不变，然后删除 PD_ROOT（PD_KEEP=1 时保留）
set -uo pipefail
source "$(dirname "$0")/env.sh" || exit $?

# 调用者的命令行可能含 PD_ROOT（bash -c "PD_ROOT=… bash stop.sh"），必须排除自身与全部祖先
ancestors=" "
pid=$$
while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
  ancestors+="$pid "
  pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
done

leftovers() {
  local candidate
  for candidate in $(pgrep -f -- "$PD_ROOT"); do
    case "$ancestors" in *" $candidate "*) ;; *) echo "$candidate" ;; esac
  done
}
port_open() { [ -n "$(ss -ltnH "sport = :$PD_PORT")" ]; }
# 去掉 Recv-Q：它是瞬时的排队连接数，与监听进程无关；列间空格的数量也随其他行变化
listener() { awk '{ $2 = ""; print }'; }

"$PASEO_BIN" --home "$PASEO_HOME" daemon stop || echo "daemon stop 退出码 $?，继续核对端口与进程" >&2

# terminal-worker 会比 daemon 晚几秒退出
deadline=$((SECONDS + 20))
while { port_open || [ -n "$(leftovers)" ]; } && [ "$SECONDS" -lt "$deadline" ]; do
  sleep 0.5
done

remaining=$(leftovers)
if [ -n "$remaining" ]; then
  for pid in $remaining; do
    # pid 可能已被复用，发信号前重读命令行
    args=$(ps -ww -o args= -p "$pid")
    case "$args" in
      *"$PD_ROOT"*)
        echo "遗留进程 $pid：$args，发送 SIGTERM"
        kill -TERM "$pid"
        ;;
    esac
  done
  sleep 5
  remaining=$(leftovers)
  if [ -n "$remaining" ]; then
    echo "仍有遗留进程：" >&2
    for pid in $remaining; do ps -ww -o pid=,args= -p "$pid" >&2; done
    exit 1
  fi
fi
if port_open; then
  echo "端口 $PD_PORT 仍在监听" >&2
  exit 1
fi
before=$(listener <"$PD_ROOT/port6767.before")
after=$(ss -ltnp | grep ':6767 ' | listener)
if [ "$before" != "$after" ]; then
  printf '6767 的监听进程有变化\n之前：%s\n之后：%s\n' "$before" "$after" >&2
  exit 1
fi

echo "已停止：没有遗留进程，端口 $PD_PORT 已释放，6767 的监听进程不变"
if [ "${PD_KEEP:-}" != 1 ] && [[ "$PD_ROOT" =~ ^/tmp/polydesk-pd\.[A-Za-z0-9]+$ ]]; then
  rm -rf -- "$PD_ROOT"
fi
