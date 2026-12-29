#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd -P)
target=${1:?请传入尚不存在的发布目录}
[[ ! -e $target && ! -L $target ]] || { echo '发布目录已存在，拒绝覆盖。' >&2; exit 1; }
cd "$repo"
bun install --frozen-lockfile
bun run build
mkdir -p -- "$target/apps/admin"
# 真实环境文件、业务文件、测试源码、压测产物和本机依赖不进入发布包。
tar --exclude='node_modules' --exclude='data' --exclude='.env' --exclude='.env.*' \
  --exclude='dist' --exclude='apps/api/tests' --exclude='apps/api/vitest.config.ts' \
  -cf - apps/api package.json bun.lock | tar -xf - -C "$target"
# config 子命令需要无凭据的公开模板；不要放宽上面的环境文件过滤规则。
install -m 0644 apps/api/.env.example "$target/apps/api/.env.example"
cp -a apps/admin/dist "$target/apps/admin/"
cp apps/admin/package.json "$target/apps/admin/"
tar --exclude='__pycache__' --exclude='*.pyc' --exclude='deploy/tests' --exclude='deploy/loadtest' \
  -cf - deploy | tar -xf - -C "$target"
install -m 0755 "$(command -v bun)" "$target/bun"
printf 'lateron-release-v2-bun-sync-v1\n' > "$target/.lateron-managed-release"
(cd "$target" && ./bun install --frozen-lockfile --production --filter @folinel/api)
printf '已构建发布目录：%s\n' "$target"
