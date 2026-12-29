#!/usr/bin/env bash
set -euo pipefail
umask 022
fail() { printf '%s\n' "$*" >&2; exit 1; }
case ${1:-} in config|new|existing|reset) mode=$1 ;; *) fail '用法：bash deploy/systemd.sh config|new|existing|reset' ;; esac
[[ $EUID == 0 ]] || fail '请以 root 执行。'
repo=$(cd "$(dirname "$0")/.." && pwd -P)
config=/etc/folinel/api.env
data=/var/lib/folinel
database=$data/folinel.sqlite
base=/opt/lateron
units=/etc/systemd/system
source "$repo/deploy/release-guards.sh"
getent group folinel >/dev/null || groupadd --system folinel
id -u folinel >/dev/null 2>&1 || useradd --system --gid folinel --home-dir "$data" --no-create-home --shell /usr/sbin/nologin folinel
if [[ $mode == config ]]; then
  install -d -m 0750 -o root -g folinel /etc/folinel
  if [[ ! -e $config ]]; then
    secret=$(openssl rand -hex 32)
    sed -e "s|^SQLITE_DATABASE_PATH=.*|SQLITE_DATABASE_PATH=$database|" -e "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$secret|" "$repo/apps/api/.env.example" > "$config"
  fi
  [[ -f $config && ! -L $config ]] || fail '配置必须是普通文件。'
  chown root:folinel "$config"; chmod 0640 "$config"
  echo '请核对 /etc/folinel/api.env 中的域名、SMTP 和数据库路径。'
  exit 0
fi
[[ -f $config && ! -L $config ]] || fail '请先执行 config。'
[[ ! -L $data ]] || fail '数据目录不能是符号链接。'
if [[ $mode == reset ]]; then
  precheck_database reset || fail 'reset 会删除全部账号和统一阅读数据；显式设置 FOLINEL_ALLOW_DATA_RESET=1 才可执行。'
fi
install -d -m 0755 "$base" "$base/releases"
exec 9>"$base/deploy.lock"
flock -n 9 || fail '另一次部署正在运行。'
release=${LATERON_RELEASE_DIR:-${FOLINEL_RELEASE_DIR:-}}
if [[ -z $release ]]; then
  release=$base/releases/lateron-server-$(date -u +%Y%m%d%H%M%S)-$$
  bash "$repo/deploy/build-release.sh" "$release"
fi
check_release "$release" || fail '发布产物不完整或不是统一 Bun sync v1 版本，未停服。'
run_api_at() {
  local directory=$1
  shift
  (cd "$directory/apps/api" && runuser -u folinel -- env -i HOME="$data" PATH=/usr/bin:/bin NODE_ENV=production "$directory/bun" --env-file="$config" "$@")
}
run_api() { run_api_at "$release" "$@"; }
run_api -e 'if(process.env.SQLITE_DATABASE_PATH!=="/var/lib/folinel/folinel.sqlite")process.exit(1)' || fail '数据库路径必须是 /var/lib/folinel/folinel.sqlite。'
run_api -e 'if((process.env.BETTER_AUTH_SECRET?.length??0)<32)process.exit(1)' || fail '认证密钥无效。'
state=$(precheck_database "$mode") || fail '统一数据库或旁文件预检失败，未停服；new 不覆盖已有库，existing 不创建缺失库。'
rollback=no
stopping=no
legacy_present=no
previous=$(readlink -e "$base/current" || true)
saved=$(mktemp -d)
trap finish_deploy EXIT
trap 'exit 1' INT TERM HUP
if [[ $mode == existing ]]; then save_rollback_candidate || true; fi
stopping=yes
stop_services || fail '无法安全停止现有服务；未改动数据库。'
if [[ $mode == reset ]]; then
  # 仅在显式授权后清空统一库；旧 /var/lib/folinel-crdt 数据永远不自动删除或迁入。
  python3 "$repo/deploy/reset-data.py"
fi
install -d -m 0700 -o folinel -g folinel "$data"
prepare_database "$mode" "$state" || fail '停服后数据库状态变化、初始化或显式升级失败。'
ln -sfnT "$release" "$base/current"
install -m 0644 "$release/deploy/lateron.service" "$units/"
# 若已安装运维监控/备份/清理 unit，随主发布同步刷新，防止与当前 release 版本漂移。
for ops_unit in lateron-maintenance.service lateron-maintenance.timer lateron-monitor.service lateron-monitor.timer lateron-backup.service lateron-backup.timer lateron-backup-trigger.path; do
  if [[ -f $units/$ops_unit && -f $release/deploy/$ops_unit ]]; then
    install -m 0644 "$release/deploy/$ops_unit" "$units/"
  fi
done
systemctl daemon-reload
systemctl enable --now lateron.service
wait_healthy || fail '统一 API 健康检查失败。'
retire_legacy_service || fail '统一 API 已健康，但旧同步 unit 退役失败。'
stopping=no
echo 'Lateron Bun API / HTTP 同步 / SSE 已启动；旧独立同步 unit 已退役，旧数据保留。请同步发布 Caddy 配置。'
