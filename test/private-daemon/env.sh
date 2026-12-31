# 私有 daemon 的隔离环境。用法：先设 PD_ROOT，再 source 本文件；所有 paseo 命令都要带 --home "$PASEO_HOME"
# 必须在读取 pd.env 之前检查调用者传入的端口，否则会被其中的值覆盖
if [ "${PD_PORT:-}" = 6767 ]; then
  echo "拒绝使用日常 daemon 的端口 6767" >&2
  return 2 2>/dev/null || exit 2
fi
if [ -z "${PD_ROOT:-}" ] || [ ! -f "$PD_ROOT/pd.env" ]; then
  echo "PD_ROOT 未设置，或其中没有 pd.env；请先运行 start.sh" >&2
  return 1 2>/dev/null || exit 1
fi
. "$PD_ROOT/pd.env"
PASEO_HOME=$PD_ROOT/paseo-home
if [ -z "${PD_PORT:-}" ] || [ "$PD_PORT" = 6767 ]; then
  echo "pd.env 中的 PD_PORT 为空或为日常 daemon 的端口 6767" >&2
  return 2 2>/dev/null || exit 2
fi
# 解析 symlink 后再比较，防止 paseo-home 指向真实的 PASEO_HOME
case "$(realpath -m -- "$PASEO_HOME")" in
  "$(realpath -m -- "$PD_ROOT")"/*) ;;
  *)
    echo "PASEO_HOME 不在 PD_ROOT 之内：$PASEO_HOME" >&2
    return 2 2>/dev/null || exit 2
    ;;
esac

export PD_ROOT PD_PORT PASEO_BIN PASEO_SDK_ROOT PASEO_HOME
export HOME="$PD_ROOT/home"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_RUNTIME_DIR="$PD_ROOT/run"
export CLAUDE_CONFIG_DIR="$HOME/.claude"
export CODEX_HOME="$HOME/.codex"
export GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=polydesk-test GIT_AUTHOR_EMAIL=polydesk-test@example.invalid
export GIT_COMMITTER_NAME=polydesk-test GIT_COMMITTER_EMAIL=polydesk-test@example.invalid
# 在日常 daemon 的 Agent 中运行时会继承这些变量：前者指向日常环境，后者是真实凭据
unset PASEO_HOST PASEO_PASSWORD PASEO_AGENT_ID PASEO_AGENT_CWD PASEO_WORKSPACE_ID
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL OPENAI_API_KEY
unset PASEO_LISTEN PASEO_RELAY_ENDPOINT
unset MAESTRO_HOME MAESTRO_PROJECT_ROOT MAESTRO_ROOT
