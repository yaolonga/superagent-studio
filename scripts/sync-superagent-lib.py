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
REQUIRED = {'index.js', 'client.js', 'github-watch.js', 'feishu-watch.js', 'dingtalk-watch.js'}


def load_installer():
    spec = importlib.util.spec_from_file_location('studio_bundle_installer', HELPER)
    if spec is None or spec.loader is None:
        raise RuntimeError('无法加载 Studio 运行包安全检查')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sync(root: Path, source: Path):
    installer = load_installer()
    root = root.resolve(strict=True)
    installer.plain(source.absolute())
    source = source.resolve(strict=True)
    bundle = root / 'bundles' / 'dsh-superagent'
    target = bundle / 'lib'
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
        try:
            shutil.copytree(source, stage, symlinks=False)
            installer.require(REQUIRED <= {entry.name for entry in stage.iterdir()}, '暂存产物校验失败')
            if target.exists():
                installer.plain(target)
                installer.require(target.is_dir(), '运行包 lib 路径不是目录')
                os.replace(target, previous)
            try:
                os.replace(stage, target)
            except Exception:
                if previous.exists() and not target.exists():
                    os.replace(previous, target)
                raise
            if previous.exists():
                shutil.rmtree(previous)
            installer.fsync_directory(bundle)
        finally:
            if stage.exists():
                shutil.rmtree(stage)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--source', type=Path, required=True)
    args = parser.parse_args()
    sync(args.root, args.source)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
