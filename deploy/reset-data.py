"""仅供已授权的停服重建：清空统一 SQLite 库与指定备份目录，保留旧独立服务数据。"""
import os
import pathlib
import shutil


def reset_data(database, backup_directory):
    files = [pathlib.Path(str(database) + suffix) for suffix in ('', '-wal', '-shm', '-journal')]
    directories = [pathlib.Path(backup_directory)]
    # 所有目标先检查，拒绝通过符号链接触碰其它项目；不访问旧内容目录。
    for target in files + directories:
        if any(parent.is_symlink() for parent in [target, *target.parents]):
            raise ValueError(f'拒绝符号链接：{target}')
    for target in files:
        if target.exists() and not target.is_file():
            raise ValueError(f'不是普通文件：{target}')
    for target in directories:
        if target.exists() and not target.is_dir():
            raise ValueError(f'不是目录：{target}')
    for target in files:
        if target.exists():
            target.unlink()
    for target in directories:
        if target.exists():
            shutil.rmtree(target)


def main():
    if os.environ.get('FOLINEL_ALLOW_DATA_RESET') != '1' or os.geteuid() != 0:
        raise SystemExit('未授权清空 Folinel 数据。')
    try:
        reset_data('/var/lib/folinel/folinel.sqlite', '/var/backups/folinel')
    except ValueError as error:
        raise SystemExit(str(error)) from error
    print('已删除 Folinel 统一账号与内容库及指定备份目录；旧独立同步数据保持不变。')


if __name__ == '__main__':
    main()
