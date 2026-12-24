#!/usr/bin/env python3
"""Safely replace only the built SuperAgent lib in a stopped Studio runtime."""
from __future__ import annotations

import argparse
import importlib.util
import os
from pathlib import Path
import shutil
import sys
import uuid

HELPER = Path(__file__).resolve().parent.parent / 'packages' / 'studio' / 'scripts' / 'install-bundled-superagent.py'
REQUIRED = {'index.js', 'client.js', 'github-watch.js', 'feishu-watch.js', 'dingtalk-watch.js', 'studio-watch.js'}
SYNC_META_FILES = ('package.json', 'cordis.patch.yml')


def load_installer():
    spec = importlib.util.spec_from_file_location('studio_bundle_installer', HELPER)
    if spec is None or spec.loader is None:
        raise RuntimeError('无法加载 Studio 运行包安全检查')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def discover_runtime_root() -> Path:
    candidates = []
    home_dir = Path('/home')
    if home_dir.is_dir():
        candidates.extend(sorted(home_dir.glob('*/.superagent-studio')))
    candidates.append(Path('/root/.superagent-studio'))
    matched = [
        p for p in candidates
        if p.is_dir() and not p.is_symlink() and (p / 'bundles' / 'dsh-superagent' / '.studio-bundle.json').is_file()
    ]
    if len(matched) == 1:
        return matched[0]
    if len(matched) > 1:
        raise RuntimeError('发现多个 Studio 运行目录，请通过 --root 指定：' + ', '.join(str(p) for p in matched))
    raise RuntimeError('未找到包含 dsh-superagent 运行包的 Studio 运行目录，请通过 --root 指定')


def apply_owner_and_mode(target: Path, uid: int, gid: int, is_dir: bool) -> None:
    os.chmod(target, 0o755 if is_dir else 0o644)
    if hasattr(os, 'chown') and os.geteuid() == 0:
        os.chown(target, uid, gid)


def sync(root: Path, source: Path):
    installer = load_installer()
    root = root.resolve(strict=True)
    installer.plain(source.absolute())
    source = source.resolve(strict=True)
    bundle = root / 'bundles' / 'dsh-superagent'
    target = bundle / 'lib'
    print(f'Target runtime root: {root}')
    installer.require(source.is_dir(), '构建产物 lib 目录不存在')
    names = {entry.name for entry in source.iterdir()}
    installer.require(REQUIRED <= names, '构建产物缺少必需的 JavaScript 入口')
    for path in source.rglob('*'):
        installer.require(not path.is_symlink() and (path.is_file() or path.is_dir()),
                          f'构建产物包含链接或特殊文件：{path.name}')

    transaction = uuid.uuid4().hex
    stage = bundle / f'.lib-{transaction}.staging'
    previous = bundle / f'.lib-{transaction}.previous'
    with installer.locked(root, exclusive=True, create=True):
        installer.plain(bundle)
        installer.require(installer.managed_bundle(bundle), '目标不是 Studio 管理的 SuperAgent 运行包')
        installer.assert_stopped(root, bundle)
        installer.require(not stage.exists() and not previous.exists(), '同步暂存路径已存在')
        package_root = source.parent
        manifest = installer.read_json(bundle / '.studio-bundle.json')
        meta_sources = {}
        for meta_name in SYNC_META_FILES:
            meta_src = package_root / meta_name
            if meta_src.exists():
                installer.plain(meta_src)
                installer.require(meta_src.is_file(), f'源文件不是普通文件：{meta_name}')
                if meta_name == 'package.json':
                    pkg = installer.read_json(meta_src)
                    installer.require(
                        pkg.get('name') == manifest.get('pluginName')
                        and pkg.get('version') == manifest.get('pluginVersion'),
                        f'package.json 版本（{pkg.get("version")}）与运行包清单（{manifest.get("pluginVersion")}）不一致，请改用完整打包更新',
                    )
                meta_sources[meta_name] = meta_src
        bundle_stat = bundle.stat()
        owner_uid, owner_gid = bundle_stat.st_uid, bundle_stat.st_gid
        meta_backups = {}
        try:
            shutil.copytree(source, stage, symlinks=False)
            apply_owner_and_mode(stage, owner_uid, owner_gid, is_dir=True)
            for item in stage.rglob('*'):
                apply_owner_and_mode(item, owner_uid, owner_gid, is_dir=item.is_dir())
            installer.require(REQUIRED <= {entry.name for entry in stage.iterdir()}, '暂存产物校验失败')
            if target.exists():
                installer.plain(target)
                installer.require(target.is_dir(), '运行包 lib 路径不是目录')
                os.replace(target, previous)
            try:
                os.replace(stage, target)
                for meta_name, meta_src in meta_sources.items():
                    meta_dst = bundle / meta_name
                    meta_stage = bundle / f'.{meta_name}-{transaction}.staging'
                    meta_prev = bundle / f'.{meta_name}-{transaction}.previous'
                    shutil.copyfile(meta_src, meta_stage)
                    apply_owner_and_mode(meta_stage, owner_uid, owner_gid, is_dir=False)
                    if meta_dst.exists():
                        installer.plain(meta_dst)
                        os.replace(meta_dst, meta_prev)
                        meta_backups[meta_name] = meta_prev
                    os.replace(meta_stage, meta_dst)
            except Exception:
                for meta_name, meta_prev in meta_backups.items():
                    if meta_prev.exists():
                        os.replace(meta_prev, bundle / meta_name)
                if previous.exists() and not target.exists():
                    os.replace(previous, target)
                raise
            for meta_prev in meta_backups.values():
                meta_prev.unlink(missing_ok=True)
            if previous.exists():
                shutil.rmtree(previous)
            installer.fsync_directory(bundle)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
            for meta_name in SYNC_META_FILES:
                (bundle / f'.{meta_name}-{transaction}.staging').unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path)
    parser.add_argument('--source', type=Path, required=True)
    args = parser.parse_args()
    root = args.root if args.root is not None else discover_runtime_root()
    sync(root, args.source)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
