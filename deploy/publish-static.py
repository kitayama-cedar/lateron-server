#!/usr/bin/env python3
"""发布已构建的静态站点，不构建、不读取环境文件、不删除历史版本。"""
import argparse
import fcntl
import os
from pathlib import Path
import shutil
import tempfile
import uuid

ROUTES = {
    "website": ("", "download", "pricing", "support", "terms", "privacy", "refund"),
    "web": ("", "login", "register", "forgot-password", "extension-authorize", "account", "checkout"),
}


def validate_source(source, kind):
    source = Path(source).absolute()
    if source.is_symlink() or not source.is_dir():
        raise ValueError("源目录必须是普通目录，不能是符号链接")
    for item in source.rglob("*"):
        if item.is_symlink() or not (item.is_file() or item.is_dir()):
            raise ValueError("静态产物包含链接或特殊文件")
        if item.name.startswith(".") or item.name in {"node_modules", "bun", "package.json"} or item.suffix in {".sqlite", ".db", ".pem", ".key"}:
            raise ValueError("静态产物包含非公开配置、依赖或数据")
    for locale in ("", "zh", "en"):
        for route in ROUTES[kind]:
            page = source / locale / route / "index.html"
            if not page.is_file() or not page.stat().st_size:
                raise ValueError(f"缺少预渲染页面：{page.relative_to(source)}")
    if kind == "web" and not (source / "extension-authorize/index.html").is_file():
        raise ValueError("缺少扩展授权页面")
    if not (source / "assets").is_dir() or not any((source / "assets").glob("*.js")):
        raise ValueError("缺少构建后的 JavaScript 资源")
    return source.resolve()


def create_public_directory(path):
    """只修正本次创建的公共目录，不改已有目录的权限。"""
    if path.is_dir():
        return
    create_public_directory(path.parent)
    try:
        path.mkdir(mode=0o755)
    except FileExistsError:
        if not path.is_dir():
            raise
    else:
        path.chmod(0o755)


def publish(source, target, kind):
    source = validate_source(source, kind)
    raw_target = Path(target).absolute()
    target = raw_target.parent.resolve() / raw_target.name
    if source == target or source in target.parents:
        raise ValueError("目标不能位于源目录内部")
    if target.is_dir() and not target.is_symlink():
        raise ValueError("目标是既有目录，拒绝覆盖；请先将其移到保留目录")
    if target.exists() and not target.is_symlink():
        raise ValueError("目标必须不存在或为发布链接")
    create_public_directory(target.parent)
    releases = target.parent / f"{target.name}-releases"
    if releases.is_symlink():
        raise ValueError("发布目录不能是符号链接")
    create_public_directory(releases)
    with (target.parent / f".{target.name}.publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        release = Path(tempfile.mkdtemp(prefix="release-", dir=releases))
        link = target.parent / f".{target.name}-{uuid.uuid4().hex}"
        try:
            shutil.copytree(source, release, dirs_exist_ok=True)
            validate_source(release, kind)
            # 构建机 umask 不应导致 Caddy 无法读取。
            release.chmod(0o755)
            for item in release.rglob("*"):
                item.chmod(0o755 if item.is_dir() else 0o644)
            # 链接和目标位于同一文件系统；只替换入口，不触碰旧版本。
            link.symlink_to(release.relative_to(target.parent))
            os.replace(link, target)
        except BaseException:
            link.unlink(missing_ok=True)
            shutil.rmtree(release)
            raise
        return release


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=ROUTES)
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    try:
        release = publish(args.source, args.target, args.kind)
    except (OSError, ValueError) as error:
        parser.exit(1, f"静态发布失败：{error}\n")
    print(f"已发布：{args.target} -> {release}；旧版本保留，可切回原链接。")


if __name__ == "__main__":
    main()
