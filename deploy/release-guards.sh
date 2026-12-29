#!/usr/bin/env bash
# 由 systemd.sh 加载；只接受明确标记为 Bun / HTTP sync v1 的发布，历史双服务包不能回滚到统一内容库。
LATERON_RELEASE_MARKER=lateron-release-v2-bun-sync-v1

check_release() {
  local directory=$1 marker=$1/.lateron-managed-release expected=$LATERON_RELEASE_MARKER
  if [[ ! -e $marker && ! -L $marker ]]; then
    marker=$directory/.folinel-managed-release
    expected=folinel-release-v2-bun-sync-v1
  fi
  [[ -f $marker && ! -L $marker && $(<"$marker") == "$expected" &&
     -x $directory/bun && -f $directory/apps/api/src/index.ts &&
     -s $directory/apps/admin/dist/index.html && -s $directory/deploy/lateron.service &&
     ! -e $directory/apps/crdt_sync && ! -e $directory/deploy/lateron-crdt.service ]]
}

check_files() {
  local mode=$1 file suffix
  shift
  for file in "$@"; do
    for suffix in '' -shm -wal -journal; do
      [[ ! -L $file$suffix ]] || return 1
      if [[ $mode == new ]]; then
        [[ ! -e $file$suffix ]] || return 1
      elif [[ -z $suffix ]]; then
        [[ -f $file && -s $file ]] || return 1
      elif [[ -e $file$suffix ]]; then
        [[ -f $file$suffix ]] || return 1
      fi
    done
  done
}

check_existing() {
  check_files existing "$database" || return 1
  run_api scripts/check-sqlite.ts
}

precheck_database() {
  local mode=$1 state
  case $mode in
    new) check_files new "$database" ;;
    existing)
      state=$(check_existing) || return 1
      [[ $state == pending || $state == current ]] || return 1
      printf '%s\n' "$state"
      ;;
    reset) [[ ${FOLINEL_ALLOW_DATA_RESET:-} == 1 ]] ;;
    *) return 1 ;;
  esac
}

prepare_database() {
  local mode=$1 state=${2:-}
  if [[ $mode == existing ]]; then
    [[ $(check_existing) == "$state" ]] || return 1
    if [[ $state == pending ]]; then run_api scripts/upgrade-sqlite.ts || return 1; fi
  else
    check_files new "$database" || return 1
    run_api scripts/init-sqlite.ts || return 1
  fi
  [[ $(check_existing) == current ]]
}

save_rollback_candidate() {
  # 只恢复无迁移、原本运行、同协议的旧 Bun 版本；v1 历史包没有这种确认。
  [[ $state == current && -L $base/current ]] || return 1
  check_release "$previous" || return 1
  [[ -f $units/lateron.service && ! -L $units/lateron.service ]] || return 1
  systemctl is-active --quiet lateron.service || return 1
  cp "$units/lateron.service" "$saved/" || return 1
  rollback=yes
}

stop_services() {
  # 必须先停旧独立同步进程；不检查、创建、迁入或删除 /var/lib/folinel-crdt。
  local unit
  for unit in lateron-crdt.service lateron.service; do
    if systemctl cat "$unit" >/dev/null 2>&1; then
      systemctl stop "$unit" || return 1
      if [[ $unit == lateron-crdt.service ]]; then legacy_present=yes; fi
    fi
  done
}

retire_legacy_service() {
  [[ $legacy_present == yes ]] || return 0
  # 新 API 健康后才退役旧 unit；保留全部旧数据与非本项目的配置。
  systemctl disable lateron-crdt.service || return 1
  rm -f -- "$units/lateron-crdt.service" || return 1
  systemctl daemon-reload
}

wait_healthy() {
  local attempt
  for ((attempt=0; attempt<20; attempt++)); do
    if systemctl is-active --quiet lateron.service &&
      curl -fsS --max-time 2 http://127.0.0.1:8787/health >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

restore_previous() {
  [[ $rollback == yes ]] || return 1
  check_release "$previous" || return 1
  check_files existing "$database" || return 1
  # 用旧 Bun 自己的只读检查确认数据库仍兼容，绝不执行旧初始化或启动旧同步服务。
  [[ $(run_api_at "$previous" scripts/check-sqlite.ts) == current ]] || return 1
  ln -sfnT "$previous" "$base/current" || return 1
  install -m 0644 "$saved/lateron.service" "$units/" || return 1
  systemctl daemon-reload || return 1
  systemctl start lateron.service || return 1
  wait_healthy
}

finish_deploy() {
  local status=$?
  trap - EXIT INT TERM HUP
  if ((status != 0)) && [[ $stopping == yes ]]; then
    if stop_services && restore_previous; then
      echo '发布失败，已恢复同协议的旧 Bun 版本并通过 API 健康检查；旧独立同步服务保持停止。' >&2
    else
      echo '发布失败，未确认旧 Bun 版本兼容或恢复失败；服务保持停止，请人工检查账号与统一内容库，勿执行 reset。' >&2
    fi
  fi
  rm -f -- "$saved/lateron.service"
  rmdir -- "$saved"
  exit "$status"
}
