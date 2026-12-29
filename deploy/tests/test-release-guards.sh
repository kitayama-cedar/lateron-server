#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../release-guards.sh"
base=$(mktemp -d "${PI_SCRATCH_DIR:-${TMPDIR:-/tmp}}/folinel-guards.XXXXXX")
trap 'rm -rf -- "$base"' EXIT
database=$base/folinel.sqlite
reject() { if "$@"; then echo "不应通过：$*" >&2; exit 1; fi; }

# 新装绝不覆盖主库或任一旁文件；existing 缺失、空库、链接全部拒绝。
precheck_database new
reject precheck_database existing
touch "$database-wal"
reject precheck_database new
rm "$database-wal"
touch "$database"
reject check_files existing "$database"
echo account-and-browser-content > "$database"
reject precheck_database new
ln -s "$base/missing" "$database-journal"
reject check_files existing "$database"
rm "$database-journal"
check_files existing "$database"
unset FOLINEL_ALLOW_DATA_RESET
reject precheck_database reset
FOLINEL_ALLOW_DATA_RESET=0 reject precheck_database reset
FOLINEL_ALLOW_DATA_RESET=1 precheck_database reset

# 全部系统命令是替身，不执行 root、systemctl、网络或真实部署。
run_api() {
  echo "$*" >> "$base/api-events"
  case $1 in
    scripts/check-sqlite.ts) cat "$base/state" ;;
    scripts/upgrade-sqlite.ts) echo current > "$base/state" ;;
    scripts/init-sqlite.ts) echo new > "$database"; echo current > "$base/state" ;;
    *) return 1 ;;
  esac
}
run_api_at() {
  echo "$*" >> "$base/rollback-events"
  cat "$base/old-state"
}
systemctl() {
  echo "$*" >> "$base/events"
  if [[ $* == 'stop lateron-crdt.service' && $stop_legacy == fail ]]; then return 1; fi
  if [[ $* == 'is-active --quiet lateron.service' && $active == no ]]; then return 1; fi
  return 0
}
wait_healthy() { echo healthy >> "$base/events"; [[ $healthy == yes ]]; }
echo current > "$base/state"
[[ $(precheck_database existing) == current ]]
mkdir "$base/legacy-data"
echo untouched > "$base/legacy-data/library.sqlite"
cp "$database" "$base/before"
prepare_database existing current
cmp "$database" "$base/before"
reject grep -Eq '(init|upgrade)' "$base/api-events"
echo pending > "$base/state"
prepare_database existing pending
grep -q '^scripts/upgrade-sqlite.ts$' "$base/api-events"
echo pending > "$base/state"
reject prepare_database existing current
echo corrupt > "$base/state"
reject precheck_database existing
rm "$database"
prepare_database new
reject prepare_database new
rm "$database"
FOLINEL_ALLOW_DATA_RESET=1 precheck_database reset
prepare_database reset
[[ $(cat "$base/legacy-data/library.sqlite") == untouched ]]

make_release() {
  mkdir -p "$1/apps/api/src" "$1/apps/admin/dist" "$1/deploy"
  touch "$1/apps/api/src/index.ts" "$1/bun"
  chmod +x "$1/bun"
  echo html > "$1/apps/admin/dist/index.html"
  echo unit > "$1/deploy/lateron.service"
  echo "folinel-release-v2-bun-sync-v1" > "$1/.folinel-managed-release"
}
units=$base/units
previous=$base/previous
mkdir "$units"
make_release "$previous"
make_release "$base/next"
rm "$base/next/.folinel-managed-release"
echo "$LATERON_RELEASE_MARKER" > "$base/next/.lateron-managed-release"
echo previous-unit > "$units/lateron.service"
ln -s "$previous" "$base/current"
state=current
active=yes
healthy=yes
stop_legacy=ok
rollback=no
legacy_present=no
saved=$(mktemp -d "$base/saved.XXXXXX")
check_release "$base/next"
echo folinel-release-v1 > "$previous/.folinel-managed-release"
reject save_rollback_candidate
[[ $rollback == no ]]
echo "folinel-release-v2-bun-sync-v1" > "$previous/.folinel-managed-release"
state=pending
reject save_rollback_candidate
state=current
active=no
reject save_rollback_candidate
active=yes
save_rollback_candidate
[[ $rollback == yes && -f $saved/lateron.service && ! -e $saved/lateron-crdt.service ]]
rm "$saved/lateron.service"; rmdir "$saved"

# 旧 unit 先安全停止；失败不停止 API、不删 unit，不写任何库。
: > "$base/events"
echo legacy-unit > "$units/lateron-crdt.service"
stop_legacy=fail
reject stop_services
reject grep -q '^stop lateron.service$' "$base/events"
[[ -f $units/lateron-crdt.service ]]
stop_legacy=ok
: > "$base/events"
stop_services
[[ $legacy_present == yes ]]
[[ $(grep '^stop ' "$base/events") == $'stop lateron-crdt.service\nstop lateron.service' ]]
retire_legacy_service
[[ ! -e $units/lateron-crdt.service && $(cat "$base/legacy-data/library.sqlite") == untouched ]]
grep -q '^disable lateron-crdt.service$' "$base/events"

# 失败恢复只允许同协议、旧 Bun 自检 current 的版本，永远不启动旧独立服务。
stopping=yes
for reason in historic migrated missing old-check-failed health-failed compatible; do
  : > "$base/events"
  : > "$base/rollback-events"
  ln -sfnT "$base/next" "$base/current"
  echo "folinel-release-v2-bun-sync-v1" > "$previous/.folinel-managed-release"
  echo current > "$base/old-state"
  echo retained-content > "$database"
  saved=$(mktemp -d "$base/saved.XXXXXX")
  echo previous-unit > "$saved/lateron.service"
  rollback=yes
  healthy=yes
  case $reason in
    historic) echo folinel-release-v1 > "$previous/.folinel-managed-release" ;;
    migrated) rollback=no ;;
    missing) rm "$database" ;;
    old-check-failed) echo pending > "$base/old-state" ;;
    health-failed) healthy=no ;;
  esac
  if (trap finish_deploy EXIT; exit 9); then exit 1; else [[ $? == 9 ]]; fi
  reject grep -Eq '^start .*lateron-crdt|^enable .*lateron-crdt' "$base/events"
  if [[ $reason == compatible || $reason == health-failed ]]; then
    [[ $(readlink "$base/current") == "$previous" && -f $units/lateron.service ]]
    grep -q '^start lateron.service$' "$base/events"
    grep -q "$previous scripts/check-sqlite.ts" "$base/rollback-events"
  else
    [[ $(readlink "$base/current") == "$base/next" ]]
    reject grep -q '^start ' "$base/events"
  fi
  [[ ! -e $saved && $(cat "$base/legacy-data/library.sqlite") == untouched ]]
done
echo '单库 new/existing/reset 守卫、旧 unit 停服退役与同协议 Bun 失败恢复隔离测试通过。'
