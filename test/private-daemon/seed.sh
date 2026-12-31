#!/usr/bin/env bash
# 建三仓系统：bare 远端、主书桌 work1，可选分身书桌。用法：PD_ROOT=<目录> bash seed.sh [--desk work2]
set -euo pipefail
source "$(dirname "$0")/env.sh" || exit $?

desk=
if [ "$#" -gt 0 ]; then
  if [ "$1" != --desk ] || [ -z "${2:-}" ]; then
    echo "用法：seed.sh [--desk <书桌名>]" >&2
    exit 2
  fi
  desk=$2
fi

pool=$PD_ROOT/pool
if [ -e "$pool" ]; then
  echo "$pool 已存在" >&2
  exit 1
fi
mkdir -p "$pool/.remotes" "$pool/work1"

for entry in frontend:main backend:master middleware:main; do
  repo=${entry%%:*}
  trunk=${entry##*:}
  remote=$pool/.remotes/$repo.git
  main=$pool/work1/$repo
  git init -q --bare -b "$trunk" "$remote"
  git init -q -b "$trunk" "$main"
  git -C "$main" remote add origin "$remote"
  printf '# %s\n' "$repo" >"$main/README.md"
  printf 'node_modules/\n.env.local\ndata/\n' >"$main/.gitignore"
  git -C "$main" add -A
  git -C "$main" commit -qm "init $repo"
  git -C "$main" push -q -u origin "$trunk"
  git -C "$main" remote set-head origin "$trunk" >/dev/null
  if [ -n "$desk" ]; then
    git -C "$main" worktree add -q --detach "$pool/$desk/$repo" "refs/remotes/origin/$trunk"
  fi
done

printf 'API_URL=http://127.0.0.1:3000\n' >"$pool/work1/frontend/.env.local"
printf '# 三仓系统\n' >"$pool/work1/AGENTS.md"
cat >"$pool/work1/paseo.json" <<'JSON'
{ "scripts": { "devsvc": { "type": "service", "command": "sleep 600" } } }
JSON

echo "POOL_ROOT=$pool"
