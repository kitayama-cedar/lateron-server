#!/usr/bin/env bash
# 在四仓库相邻的构建机执行；产物仅用于 whispera.ink 测试环境。
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd -P)
workspace=$(dirname "$repo")
target=${1:?用法：bash deploy/build-stack.sh /绝对路径/新发布包}
[[ $target == /* && ! -e $target && ! -L $target ]] || { echo '目标须为尚不存在的绝对路径。' >&2; exit 1; }
for command in bun node pnpm python3; do command -v "$command" >/dev/null; done
for project in lateron-web lateron-website lateron-extension; do
  [[ -f $workspace/$project/package.json ]] || { echo "缺少相邻项目：$project" >&2; exit 1; }
done
(
  cd "$workspace/lateron-website"
  bun install --frozen-lockfile
  bun run lint
  bun run test
  WEBSITE_APP_ORIGIN=https://read.whispera.ink bun run build
  bun run check:bundle
)
(
  cd "$workspace/lateron-web"
  bun install --frozen-lockfile
  bun run test
  VITE_WEBSITE_ORIGIN=https://whispera.ink bun run build
  bun run check:static
)
(
  cd "$workspace/lateron-extension"
  pnpm install --frozen-lockfile
  pnpm typecheck
  pnpm exec playwright test tests/services.spec.ts --workers=1
  pnpm build
)
(cd "$repo" && bun install --frozen-lockfile && bun run lint && bun run test)
bash "$repo/deploy/build-release.sh" "$target/server"
# 只复制静态客户端；SSR 服务、node_modules、环境文件不进入站点目录。
cp -a "$workspace/lateron-website/dist/client" "$target/website"
cp -a "$workspace/lateron-web/dist/client" "$target/web"
cp -a "$workspace/lateron-extension/.output/chrome-mv3" "$target/extension-chrome"
python3 - "$repo" "$target" <<'PY'
import importlib.util
from pathlib import Path
import sys
spec = importlib.util.spec_from_file_location('publish_static', Path(sys.argv[1]) / 'deploy/publish-static.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
for kind in ('website', 'web'):
    module.validate_source(Path(sys.argv[2]) / kind, kind)
PY
printf 'lateron-staging-stack-v1\n' > "$target/.lateron-stack"
printf '测试环境发布包：%s\nAPI首次部署用 new，后续用 existing；请按 README 配置 SMTP、DNS 和 Caddy。\n' "$target"
