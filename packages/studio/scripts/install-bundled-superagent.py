#!/usr/bin/env python3
"""Install the Studio-bundled POSIX runtime with a recoverable directory swap."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tarfile
import tempfile
from datetime import datetime

PLUGIN = 'dsh-superagent'
MAX_ARCHIVE = 64 * 1024 * 1024
MAX_EXPANDED = 256 * 1024 * 1024
MAX_MEMBERS = 10_000
JOURNAL = '.dsh-superagent-bundle.transaction.json'
LOCK = '.dsh-superagent-bundle.lock'
MANIFEST_FIELDS = {'schema', 'studioVersion', 'pluginName', 'pluginVersion', 'commit',
                   'archiveSha256', 'archiveBytes', 'createdAt'}
REQUIRED = {'package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js', 'lib/github-watch.js',
            'lib/feishu-watch.js', 'lib/dingtalk-watch.js', 'scripts/dsh-superagent',
            'agent-host/package.json', 'agent-host/lib/cli.js', 'agent-host/lib/agent-host.js'}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def plain(path):
    require(not path.is_symlink(), f'不允许符号链接：{path}')
    return path


def read_json(path):
    obj = json.loads(plain(path).read_text(encoding='utf-8'))
    require(isinstance(obj, dict), f'无效的 JSON 记录：{path}')
    return obj


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_json(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as out:
        temp = Path(out.name)
        try:
            json.dump(data, out, ensure_ascii=False, sort_keys=True)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
            os.replace(temp, path)
            fsync_directory(path.parent)
        finally:
            temp.unlink(missing_ok=True)


def valid_manifest(manifest):
    if not isinstance(manifest, dict) or set(manifest) != MANIFEST_FIELDS:
        return False
    if (type(manifest.get('schema')) is not int or manifest['schema'] != 1
            or manifest.get('pluginName') != PLUGIN):
        return False
    for field in ('studioVersion', 'pluginVersion'):
        if not isinstance(manifest.get(field), str) or not manifest[field].strip():
            return False
    commit = manifest.get('commit')
    if commit is not None and (not isinstance(commit, str) or not re.fullmatch(r'(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})', commit)):
        return False
    if not isinstance(manifest.get('archiveSha256'), str) or not re.fullmatch(r'[0-9a-fA-F]{64}', manifest['archiveSha256']):
        return False
    if type(manifest.get('archiveBytes')) is not int or not 0 < manifest['archiveBytes'] <= MAX_ARCHIVE:
        return False
    timestamp = manifest.get('createdAt')
    if not isinstance(timestamp, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', timestamp):
        return False
    try:
        datetime.strptime(timestamp, '%Y-%m-%dT%H:%M:%S.%fZ')
    except ValueError:
        return False
    return True


def normalized_archive_name(item):
    name = item.name
    require(isinstance(name, str) and name, '随包归档含空路径')
    if name.startswith('./'):
        name = name[2:]
    if item.isdir() and name.endswith('/'):
        name = name[:-1]
    if item.isdir() and name in ('', '.'):
        return ''
    return name


def safe_archive_parts(name):
    parts = name.split('/')
    require(all(part not in ('', '.', '..') and part.casefold() != '.git'
                and not re.search(r'[\x00-\x1f\x7f\\:*?"<>|]|[. ]$', part)
                and not re.match(r'^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)', part, re.IGNORECASE)
                for part in parts), f'归档路径越界、保留或不规范：{name}')
    require(parts[0].casefold() not in ('.artifacts', '.studio-bundle.json'),
            f'归档路径覆盖 Studio 数据：{name}')
    return parts


def archive_files(package):
    require(package is not None, '缺少 --package')
    package = plain(package.absolute())
    runtime = plain(package / 'runtime')
    manifest = read_json(runtime / f'{PLUGIN}.manifest.json')
    studio = read_json(package / 'package.json')
    archive = plain(runtime / f'{PLUGIN}.tar.gz')
    require(valid_manifest(manifest)
            and studio.get('name') == 'superagent-studio'
            and isinstance(studio.get('version'), str) and bool(studio['version'])
            and manifest['studioVersion'] == studio['version'], 'Studio 与随包清单不匹配')
    size = manifest['archiveBytes']
    require(archive.is_file() and archive.stat().st_size == size, '随包归档大小不匹配或超过 64 MiB')
    with archive.open('rb') as source:
        data = source.read(size + 1)
    require(len(data) == size and hashlib.sha256(data).hexdigest() == manifest['archiveSha256'].lower(),
            '随包归档 SHA-256 不匹配')
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
        raw = gz.read(MAX_EXPANDED + 1)
    require(len(raw) <= MAX_EXPANDED, '随包归档展开超过 256 MiB')

    files, seen, kinds = {}, set(), {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as tar:
        for count, item in enumerate(tar, 1):
            require(count <= MAX_MEMBERS, '随包归档条目过多')
            require(item.type in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE)
                    and not item.issparse() and item.size >= 0 and not (item.isdir() and item.size),
                    f'不允许链接或特殊文件：{item.name}')
            name = normalized_archive_name(item)
            key = name.casefold()
            require(key not in seen, f'归档路径重复：{name}')
            seen.add(key)
            if not name:
                require(item.isdir(), '归档根条目必须是目录')
                continue
            parts = safe_archive_parts(name)
            kind = 'dir' if item.isdir() else 'file'
            require(key not in kinds or (kinds[key] == 'dir' and kind == 'dir'), '归档文件与目录冲突')
            for index in range(1, len(parts)):
                parent = '/'.join(parts[:index]).casefold()
                require(kinds.setdefault(parent, 'dir') == 'dir', '归档父路径不是目录')
            kinds[key] = kind
            if not item.isdir():
                source = tar.extractfile(item)
                require(source is not None, f'无法读取归档文件：{name}')
                with source:
                    content = source.read()
                require(len(content) == item.size, f'归档文件长度不匹配：{name}')
                files[name] = (content, bool(item.mode & 0o111))
        require(len(raw) >= tar.offset + 1024 and not any(raw[tar.offset:]), '随包归档结束记录损坏')

    for name in REQUIRED:
        require(name in files and files[name][0], f'随包归档缺少或未填充：{name}')
    try:
        pkg = json.loads(files['package.json'][0].decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError('随包 SuperAgent package.json 无效') from exc
    require(isinstance(pkg, dict) and pkg.get('name') == PLUGIN
            and pkg.get('version') == manifest['pluginVersion'], '插件版本与清单不符')
    return manifest, files


def _walk_installed_files(bundle):
    actual = {}

    def walk(directory, prefix=''):
        with os.scandir(directory) as entries:
            for entry in entries:
                name = f'{prefix}/{entry.name}' if prefix else entry.name
                path = Path(entry.path)
                info = entry.stat(follow_symlinks=False)
                if not prefix and entry.name == '.artifacts':
                    require(stat.S_ISDIR(info.st_mode), '运行目录 .artifacts 必须是普通目录')
                    continue
                if not prefix and entry.name == '.studio-bundle.json':
                    require(stat.S_ISREG(info.st_mode), '运行包清单必须是普通文件')
                    continue
                require(not stat.S_ISLNK(info.st_mode), f'运行包包含符号链接：{name}')
                if stat.S_ISDIR(info.st_mode):
                    walk(path, name)
                else:
                    require(stat.S_ISREG(info.st_mode), f'运行包包含特殊文件：{name}')
                    actual[name] = (path.read_bytes(), bool(info.st_mode & 0o111))

    walk(bundle)
    return actual


def matches(bundle, manifest, files):
    try:
        bundle = plain(bundle)
        if not bundle.is_dir() or read_json(bundle / '.studio-bundle.json') != manifest:
            return False
        actual = _walk_installed_files(bundle)
        return actual.keys() == files.keys() and all(actual[name] == expected for name, expected in files.items())
    except (OSError, ValueError, RuntimeError, tarfile.TarError):
        return False


def manifest_files(files):
    return {name: {'sha256': hashlib.sha256(content).hexdigest(), 'bytes': len(content), 'executable': executable}
            for name, (content, executable) in files.items()}


def matches_records(bundle, target, records):
    try:
        bundle = plain(bundle)
        if not bundle.is_dir() or read_json(bundle / '.studio-bundle.json') != target:
            return False
        actual = _walk_installed_files(bundle)
        if actual.keys() != records.keys():
            return False
        for name, (content, executable) in actual.items():
            record = records[name]
            if (len(content) != record['bytes'] or executable is not record['executable']
                    or hashlib.sha256(content).hexdigest() != record['sha256']):
                return False
        return True
    except (OSError, ValueError, RuntimeError, tarfile.TarError):
        return False


def managed_bundle(bundle):
    """Only replace a directory carrying a valid Studio marker and a usable runtime."""
    try:
        bundle = plain(bundle)
        if not bundle.is_dir():
            return False
        manifest = read_json(bundle / '.studio-bundle.json')
        if not valid_manifest(manifest):
            return False
        pkg = read_json(bundle / 'package.json')
        if pkg.get('name') != PLUGIN or pkg.get('version') != manifest['pluginVersion']:
            return False
        for name in REQUIRED:
            path = bundle
            for part in name.split('/'):
                path = plain(path / part)
            if not path.is_file() or path.stat().st_size == 0:
                return False
        artifacts = plain(bundle / '.artifacts')
        if artifacts.exists() and not artifacts.is_dir():
            return False
        return True
    except (OSError, ValueError, RuntimeError):
        return False


def assert_no_transaction_sidecars(root, allowed=()):
    bundles = plain(root / 'bundles')
    allowed = set(allowed)
    pattern = re.compile(r'^\.' + re.escape(PLUGIN) + r'-[a-zA-Z0-9-]{1,80}\.(?:previous|staging)$')
    for entry in bundles.iterdir() if bundles.is_dir() else ():
        if pattern.fullmatch(entry.name):
            require(entry.name in allowed, f'存在不属于本次的事务目录：{entry.name}')


def trees_equal(left, right):
    """Compare a copied user-data tree without following any symbolic links."""
    try:
        left, right = Path(left), Path(right)
        a, b = left.lstat(), right.lstat()
        if stat.S_ISLNK(a.st_mode) or stat.S_ISLNK(b.st_mode):
            return stat.S_ISLNK(a.st_mode) and stat.S_ISLNK(b.st_mode) and os.readlink(left) == os.readlink(right)
        if stat.S_IMODE(a.st_mode) != stat.S_IMODE(b.st_mode) or stat.S_IFMT(a.st_mode) != stat.S_IFMT(b.st_mode):
            return False
        if stat.S_ISDIR(a.st_mode):
            a_names, b_names = sorted(os.listdir(left)), sorted(os.listdir(right))
            return a_names == b_names and all(trees_equal(left / name, right / name) for name in a_names)
        return stat.S_ISREG(a.st_mode) and left.read_bytes() == right.read_bytes()
    except OSError:
        return False


def directory_identity(path):
    info = plain(path).stat()
    require(stat.S_ISDIR(info.st_mode), f'运行路径不是目录：{path}')
    return [info.st_dev, info.st_ino]


def artifact_inventory(path):
    """Record path types, not mutable contents; never traverse user-data symlinks."""
    require(plain(path).is_dir(), '运行包 .artifacts 必须是普通目录')
    records = {'': 'dir'}

    def walk(directory, prefix=''):
        with os.scandir(directory) as entries:
            for entry in entries:
                name = f'{prefix}/{entry.name}' if prefix else entry.name
                mode = entry.stat(follow_symlinks=False).st_mode
                if stat.S_ISDIR(mode):
                    records[name] = 'dir'
                    walk(Path(entry.path), name)
                elif stat.S_ISREG(mode) or stat.S_ISLNK(mode):
                    records[name] = 'file' if stat.S_ISREG(mode) else 'link'
                else:
                    raise RuntimeError(f'.artifacts 包含无法安全复制的特殊文件：{name}')

    walk(path)
    return records


def assert_mergeable_artifacts(source, destination):
    """Preflight the entire overlay before changing either data tree."""
    require(plain(source).is_dir(), '候选运行包 .artifacts 不是普通目录')
    plain(destination)
    require(not destination.exists() or destination.is_dir(), '旧运行包 .artifacts 不是普通目录')
    for entry in source.iterdir():
        dest = destination / entry.name
        mode = entry.lstat().st_mode
        if stat.S_ISDIR(mode):
            require(not dest.is_symlink() and (not dest.exists() or dest.is_dir()),
                    f'.artifacts 文件与目录冲突，已保留两份数据：{entry.name}')
            assert_mergeable_artifacts(entry, dest)
        else:
            require(stat.S_ISREG(mode) or stat.S_ISLNK(mode), f'.artifacts 包含特殊文件：{entry.name}')
            require(dest.is_symlink() or not dest.is_dir(),
                    f'.artifacts 文件与目录冲突，已保留两份数据：{entry.name}')


def merge_artifacts(source, destination):
    """Keep newer candidate records and old-only records when restoring a runtime.

    Repeated calls resume safely: each leaf is replaced atomically, symlinks are
    copied rather than followed, and file/directory conflicts preserve both trees.
    """
    require(plain(source).is_dir(), '候选运行包 .artifacts 不是普通目录')
    plain(destination)
    if not destination.exists():
        destination.mkdir(mode=stat.S_IMODE(source.stat().st_mode))
        fsync_directory(destination.parent)
    require(destination.is_dir(), '旧运行包 .artifacts 不是普通目录')
    for entry in source.iterdir():
        dest = destination / entry.name
        mode = entry.lstat().st_mode
        if stat.S_ISDIR(mode):
            require(not dest.is_symlink() and (not dest.exists() or dest.is_dir()),
                    f'.artifacts 文件与目录冲突，已保留两份数据：{entry.name}')
            merge_artifacts(entry, dest)
        else:
            require(stat.S_ISREG(mode) or stat.S_ISLNK(mode), f'.artifacts 包含特殊文件：{entry.name}')
            require(dest.is_symlink() or not dest.is_dir(),
                    f'.artifacts 文件与目录冲突，已保留两份数据：{entry.name}')
            with tempfile.NamedTemporaryFile(dir=destination, delete=False) as out:
                temp = Path(out.name)
            try:
                if stat.S_ISLNK(mode):
                    temp.unlink()
                    os.symlink(os.readlink(entry), temp)
                else:
                    shutil.copy2(entry, temp, follow_symlinks=False)
                    with temp.open('rb') as copied:
                        os.fsync(copied.fileno())
                os.replace(temp, dest)
                fsync_directory(destination)
            finally:
                temp.unlink(missing_ok=True)
    fsync_directory(destination)


def sync_tree(path):
    """Make an extracted/copied tree durable before journaling its next phase."""
    for directory, _, files in os.walk(path, followlinks=False):
        for name in files:
            file = Path(directory) / name
            if not file.is_symlink():
                with file.open('rb') as source:
                    os.fsync(source.fileno())
    for directory, _, _ in os.walk(path, topdown=False, followlinks=False):
        fsync_directory(directory)
    fsync_directory(path.parent)


def assert_stopped(root, bundle):
    running = set()
    lifecycle = plain(root / 'state/profile-lifecycle.json')
    if lifecycle.exists():
        profiles = read_json(lifecycle).get('profiles')
        require(isinstance(profiles, dict), 'Profile 生命周期记录无效，拒绝更新')
        for name, record in profiles.items():
            require(isinstance(record, dict) and record.get('desired') in ('running', 'stopped'),
                    f'Profile {name} 的生命周期状态无效，拒绝更新')
            if record['desired'] == 'running' or record.get('lastError'):
                running.add(str(name))

    control = plain(plain(plain(bundle / '.artifacts') / 'control') / 'profiles')
    for directory in control.iterdir() if control.is_dir() else ():
        plain(directory)
        require(directory.is_dir(), f'Profile 控制路径不是目录：{directory.name}')
        pid_file = plain(directory / 'service.pid')
        if not pid_file.exists():
            continue
        require(pid_file.is_file(), f'Profile PID 路径不是普通文件：{directory.name}')
        try:
            pid = int(pid_file.read_text(encoding='utf-8').strip())
        except (ValueError, OSError) as exc:
            raise RuntimeError(f'Profile {directory.name} 的 PID 无效') from exc
        require(pid > 0, f'Profile {directory.name} 的 PID 无效')
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            continue
        except OSError:
            pass  # 权限不足也不能证明进程已经停止。
        running.add(directory.name)
    require(not running, f'请先停止运行中或已启用自动恢复的 Profile：{", ".join(sorted(running))}')


@contextmanager
def locked(root, exclusive, create):
    lock_path = plain(root / 'state' / LOCK)
    flags = os.O_RDWR if create else os.O_RDONLY
    if create:
        flags |= os.O_CREAT
    flags |= getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(lock_path, flags, 0o600)
    except FileNotFoundError:
        if create:
            raise
        yield False
        return
    with os.fdopen(fd, 'r+' if create else 'r') as handle:
        try:
            fcntl.flock(handle, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError('Profile 正在运行或 Studio 正在更新，请先停止 Profile') from exc
        yield True


class Transaction:
    def __init__(self, root, tx):
        require(isinstance(tx, str) and re.fullmatch(r'[a-zA-Z0-9-]{1,80}', tx), '安装事务标识无效')
        self.root, self.tx = root, tx
        self.path = plain(root / 'state' / JOURNAL)
        bundles = plain(root / 'bundles')
        self.bundle = plain(bundles / PLUGIN)
        # 事务路径由 ID 确定，绝不信任 journal 中提供的路径。
        self.backup = plain(bundles / f'.{PLUGIN}-{tx}.previous')
        self.stage = plain(bundles / f'.{PLUGIN}-{tx}.staging')
        for directory in (self.bundle, self.backup, self.stage):
            require(not directory.exists() or directory.is_dir(), f'无效的运行目录：{directory}')
        self.data = read_json(self.path) if self.path.exists() else None
        if self.data is not None:
            valid = (type(self.data.get('schema')) is int and self.data.get('schema') == 1
                     and self.data.get('id') == tx
                     and self.data.get('phase') in ('preparing', 'prepared', 'activated', 'committing', 'restoring')
                     and type(self.data.get('oldExists')) is bool
                     and isinstance(self.data.get('target'), dict)
                     and set(self.data).issubset({'schema', 'id', 'phase', 'oldExists', 'target', 'files', 'preserveArtifacts',
                                                 'oldIdentity', 'candidateIdentity', 'artifactEntries'})
                     and ('preserveArtifacts' not in self.data or type(self.data['preserveArtifacts']) is bool))
            require(valid, '存在其他或损坏的安装事务，请使用原 Studio 事务标识恢复')
            for key in ('oldIdentity', 'candidateIdentity'):
                identity = self.data.get(key)
                require(identity is None or (isinstance(identity, list) and len(identity) == 2
                        and all(type(value) is int and value >= 0 for value in identity)), '安装事务目录身份无效')
            inventory = self.data.get('artifactEntries')
            require(inventory is None or (isinstance(inventory, dict) and inventory.get('') == 'dir'
                    and all(isinstance(name, str) and kind in ('dir', 'file', 'link') for name, kind in inventory.items())),
                    '安装事务用户数据记录无效')
            assert_no_transaction_sidecars(root, (self.backup.name, self.stage.name))
        else:
            assert_no_transaction_sidecars(root)
            if self.backup.exists() or self.stage.exists():
                raise RuntimeError('存在没有事务清单的暂存或备份目录，拒绝覆盖')

    @staticmethod
    def valid_file_records(records):
        if not isinstance(records, dict) or not REQUIRED.issubset(records):
            return False
        try:
            for name, record in records.items():
                parts = safe_archive_parts(name)
                if '/'.join(parts) != name or not isinstance(record, dict) or set(record) != {'sha256', 'bytes', 'executable'}:
                    return False
                if (not isinstance(record.get('sha256'), str) or not re.fullmatch(r'[0-9a-f]{64}', record['sha256'])
                        or type(record.get('bytes')) is not int or record['bytes'] < 0
                        or type(record.get('executable')) is not bool):
                    return False
            return True
        except (RuntimeError, TypeError):
            return False

    def require_owned(self, path, candidate):
        identity = self.data.get('candidateIdentity' if candidate else 'oldIdentity')
        if identity is not None:
            owned = directory_identity(path) == identity
        elif candidate and self.data['phase'] == 'preparing' and path == self.stage:
            # mkdir can precede its identity journal by one crash window. Only an
            # empty directory is disposable here, never an unrecorded partial tree.
            owned = path.is_dir() and not any(path.iterdir())
        else:
            owned = managed_bundle(path)
            if owned and candidate:
                owned = read_json(path / '.studio-bundle.json') == self.data['target']
        require(owned, f'运行目录已被替换或不属于本次 Studio 事务，拒绝修改：{path}')

    def phase(self, value):
        self.data['phase'] = value
        atomic_json(self.path, self.data)

    def prepare(self, manifest, files):
        require(not self.data and not self.stage.exists() and not self.backup.exists(), '存在未完成的安装事务')
        if self.bundle.exists():
            require(managed_bundle(self.bundle), '已有运行目录不是受 Studio 管理的 SuperAgent，拒绝覆盖')
            artifacts = plain(self.bundle / '.artifacts')
            require(not artifacts.exists() or artifacts.is_dir(), '旧运行包 .artifacts 不是目录，拒绝覆盖')
        assert_stopped(self.root, self.bundle)
        preserve = bool(self.bundle.exists() and (self.bundle / '.artifacts').exists())
        self.data = {'schema': 1, 'id': self.tx, 'phase': 'preparing', 'oldExists': self.bundle.exists(),
                     'target': manifest, 'files': manifest_files(files), 'preserveArtifacts': preserve,
                     'oldIdentity': directory_identity(self.bundle) if self.bundle.exists() else None,
                     'candidateIdentity': None,
                     'artifactEntries': artifact_inventory(self.bundle / '.artifacts') if preserve else None}
        self.phase('preparing')
        self.stage.mkdir(mode=0o700)
        fsync_directory(self.stage.parent)
        self.data['candidateIdentity'] = directory_identity(self.stage)
        self.phase('preparing')
        for name, (content, executable) in files.items():
            dest = self.stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as out:
                out.write(content)
                out.flush()
            dest.chmod(0o700 if executable else 0o600)
        atomic_json(self.stage / '.studio-bundle.json', manifest)
        require(matches(self.stage, manifest, files), '暂存运行包与随包归档不匹配')
        sync_tree(self.stage)
        self.phase('prepared')

    def activate(self, manifest, files):
        require(self.data and self.data['phase'] == 'prepared' and self.stage.is_dir(),
                '尚未准备好切换；--activate 必须使用先前 --prepare 创建的事务')
        require(self.data['target'] == manifest and self.data.get('files') == manifest_files(files)
                and matches(self.stage, manifest, files), '激活候选与已准备事务不匹配')
        require(not self.backup.exists() and self.bundle.exists() == self.data['oldExists'], '旧运行目录已变化')
        self.require_owned(self.stage, candidate=True)
        if self.data['oldExists']:
            self.require_owned(self.bundle, candidate=False)
            require(managed_bundle(self.bundle), '旧运行目录已变化或不再由 Studio 管理')
        assert_stopped(self.root, self.bundle)
        staged_artifacts = plain(self.stage / '.artifacts')
        if self.bundle.exists():
            artifacts = plain(self.bundle / '.artifacts')
            require(artifacts.exists() == self.data.get('preserveArtifacts', artifacts.exists()),
                    '旧运行包 .artifacts 状态已变化')
            if artifacts.exists():
                require(artifacts.is_dir(), '旧运行包 .artifacts 不是目录，拒绝覆盖')
                self.data['artifactEntries'] = artifact_inventory(artifacts)
                self.phase('prepared')
                if staged_artifacts.exists():
                    require(staged_artifacts.is_dir() and trees_equal(artifacts, staged_artifacts),
                            '暂存目录中的 .artifacts 与旧数据不一致')
                else:
                    shutil.copytree(artifacts, staged_artifacts, symlinks=True)
                    require(trees_equal(artifacts, staged_artifacts), '旧运行包 .artifacts 复制不完整')
                sync_tree(staged_artifacts)
            else:
                require(not staged_artifacts.exists(), '暂存目录包含未授权的 .artifacts 数据')
            os.replace(self.bundle, self.backup)
            fsync_directory(self.bundle.parent)
        else:
            require(not staged_artifacts.exists(), '初装暂存目录包含未授权的 .artifacts 数据')
        os.replace(self.stage, self.bundle)
        fsync_directory(self.bundle.parent)
        require(matches(self.bundle, manifest, files), '激活后的运行包与随包归档不匹配')
        self.phase('activated')

    def rollback(self):
        if not self.data:
            return
        require(self.data['phase'] != 'committing', '事务提交已开始，不能再回滚')
        old_exists = self.data['oldExists']
        merge_candidate_data = self.data['phase'] in ('activated', 'restoring')
        if self.stage.exists():
            self.require_owned(self.stage, candidate=True)
        if old_exists and not self.backup.exists():
            # A crash before moving the old bundle, or after restoring it, is safe to finish.
            require(self.bundle.is_dir() and self.data['phase'] != 'activated', '旧运行包备份缺失，拒绝删除当前运行包')
            self.require_owned(self.bundle, candidate=False)
            if self.stage.exists():
                artifacts = plain(self.stage / '.artifacts')
                if artifacts.exists() and merge_candidate_data:
                    require(artifacts.is_dir(), '候选运行包 .artifacts 不是普通目录')
                    assert_mergeable_artifacts(artifacts, self.bundle / '.artifacts')
                    merge_artifacts(artifacts, self.bundle / '.artifacts')
        else:
            require(old_exists == self.backup.exists(), '安装事务备份状态不一致')
            if self.backup.exists():
                self.require_owned(self.backup, candidate=False)
            if self.bundle.exists():
                self.require_owned(self.bundle, candidate=True)
                require(not self.stage.exists(), '运行包和暂存目录同时存在，拒绝覆盖')
            candidate = self.bundle if self.bundle.exists() else self.stage
            artifacts = plain(candidate / '.artifacts')
            if artifacts.exists():
                require(artifacts.is_dir(), '候选运行包 .artifacts 不是普通目录')
                if old_exists and merge_candidate_data:
                    assert_mergeable_artifacts(artifacts, self.backup / '.artifacts')
                elif not old_exists:
                    require(not any(artifacts.iterdir()), '初装候选包含 .artifacts 数据，请先备份数据再回滚；未删除任何数据')
            self.phase('restoring')
            if self.bundle.exists():
                os.replace(self.bundle, self.stage)
                fsync_directory(self.bundle.parent)
            if self.backup.exists():
                artifacts = plain(self.stage / '.artifacts')
                if artifacts.exists() and merge_candidate_data:
                    merge_artifacts(artifacts, self.backup / '.artifacts')
                os.replace(self.backup, self.bundle)
                fsync_directory(self.bundle.parent)
        if self.stage.exists():
            if self.data.get('candidateIdentity') is None and not managed_bundle(self.stage):
                self.stage.rmdir()  # Never recursively delete an unidentified tree.
            else:
                shutil.rmtree(self.stage)
            fsync_directory(self.bundle.parent)
        self.path.unlink()
        fsync_directory(self.path.parent)

    def artifacts_preserved(self):
        expected = self.data.get('preserveArtifacts')
        if expected is None:
            expected = self.backup.exists() and (self.backup / '.artifacts').exists()
        if not expected:
            return True
        try:
            actual = artifact_inventory(self.bundle / '.artifacts')
            required = self.data.get('artifactEntries')
            if required is None:
                required = artifact_inventory(self.backup / '.artifacts')
            # Payload data is mutable after startup. Preserve old path types while
            # allowing new entries and edits, rather than demanding a frozen copy.
            return all(actual.get(name) == kind for name, kind in required.items())
        except (OSError, RuntimeError):
            return False

    def commit(self, package=None):
        if not self.data:
            return
        phase = self.data['phase']
        require(phase in ('activated', 'committing') and self.bundle.is_dir() and not self.stage.exists(),
                '未完成激活，不能提交')
        require(valid_manifest(self.data['target']), '安装事务候选清单无效，不能提交')
        self.require_owned(self.bundle, candidate=True)
        if self.backup.exists():
            self.require_owned(self.backup, candidate=False)
        if phase == 'activated':
            require(self.backup.exists() == self.data['oldExists'], '旧运行包备份缺失，不能提交')
        records = self.data.get('files')
        if records is not None:
            require(self.valid_file_records(records)
                    and matches_records(self.bundle, self.data['target'], records),
                    '已激活运行包摘要损坏或文件已变化，不能提交')
        else:
            require(phase == 'activated' and package is not None,
                    '旧事务需要提供 --package 验证后提交')
            manifest, files = archive_files(package)
            require(manifest == self.data['target'] and matches(self.bundle, manifest, files),
                    '已激活运行包与候选归档不匹配，不能提交')
        require(self.artifacts_preserved(), '旧运行包 .artifacts 条目未完整保留，不能提交')
        if phase == 'activated':
            self.phase('committing')
        # 先持久化提交意图，再清理备份；中断后可用同一 ID 安全续完。
        if self.backup.exists():
            shutil.rmtree(self.backup)
            fsync_directory(self.bundle.parent)
        self.path.unlink()
        fsync_directory(self.path.parent)


def ensure_mutation_directories(root):
    if not root.exists():
        root.mkdir(parents=True)
    for directory in (root / 'state', root / 'bundles'):
        plain(directory)
        if not directory.exists():
            directory.mkdir()
        require(directory.is_dir(), f'运行目录不是普通目录：{directory}')


def check_candidate(root, package, transaction):
    require(package is not None, '缺少 --package')
    manifest, files = archive_files(package)
    journal = plain(root / 'state' / JOURNAL)
    if transaction is None:
        require(not journal.exists(), 'Studio 存在未决更新事务，请使用原事务标识检查或恢复')
        assert_no_transaction_sidecars(root)
        bundle = plain(root / 'bundles' / PLUGIN)
        require(matches(bundle, manifest, files), '运行包缺失、损坏或不匹配')
        return
    require(journal.exists(), '指定的 Studio 更新事务不存在')
    tx = Transaction(root, transaction)
    require(tx.data and tx.data['phase'] == 'activated' and tx.data['target'] == manifest
            and matches(tx.bundle, manifest, files), '指定事务尚未激活，或已安装清单/文件与候选归档不匹配')
    require(tx.artifacts_preserved(), '候选运行包未保留旧运行包 .artifacts')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path)
    parser.add_argument('--package', type=Path)
    parser.add_argument('--transaction')
    mode = parser.add_mutually_exclusive_group()
    for name in ('check', 'verify', 'prepare', 'activate', 'commit', 'rollback', 'idle'):
        mode.add_argument('--' + name, action='store_true')
    args = parser.parse_args()
    if args.verify:
        archive_files(args.package)
        return
    require(args.root is not None, '缺少运行根')
    root = plain(args.root.absolute())
    txid = args.transaction if args.transaction is not None else 'initial'

    if args.idle:
        state = plain(root / 'state')
        journal = plain(state / JOURNAL)
        with locked(root, exclusive=True, create=state.is_dir()):
            if journal.exists():
                require(args.transaction is not None, 'Studio 存在未决事务，请提供原事务标识检查 Profile 状态')
                tx = Transaction(root, args.transaction)
                require(tx.data and tx.data['phase'] in ('preparing', 'prepared', 'activated', 'committing', 'restoring'),
                        '指定事务不是可检查 Profile 的有效 Studio 事务状态')
            else:
                assert_no_transaction_sidecars(root)
            assert_stopped(root, plain(root / 'bundles' / PLUGIN))
        return

    if args.check:
        require(root.is_dir(), f'运行根不存在：{root}')
        state = plain(root / 'state')
        bundles = plain(root / 'bundles')
        require(state.is_dir() and bundles.is_dir(), 'Studio 运行目录不存在')
        with locked(root, exclusive=False, create=True):
            check_candidate(root, args.package, args.transaction)
        return

    ensure_mutation_directories(root)
    bundle = plain(root / 'bundles' / PLUGIN)
    journal = plain(root / 'state' / JOURNAL)
    initial = not (args.commit or args.rollback or args.prepare or args.activate)
    with locked(root, exclusive=True, create=True):
        if initial:
            # Ordinary install invocation owns no pending transaction. Never guess which
            # interrupted update it should recover, even if its ID resembles "initial".
            require(not journal.exists(), 'Studio 存在未决更新事务，请使用原事务标识恢复')
            assert_no_transaction_sidecars(root)
            if bundle.exists():
                manifest, files = archive_files(args.package)
                require(matches(bundle, manifest, files),
                        '已有运行包与 Studio 不符，请停止 Profile 后通过 Studio 整包更新')
                return

        tx = Transaction(root, txid)
        if args.commit:
            tx.commit(args.package)
            return
        if args.rollback:
            tx.rollback()
            return
        if args.activate:
            manifest, files = archive_files(args.package)
            tx.activate(manifest, files)
            return

        manifest, files = archive_files(args.package)
        had_transaction = tx.data is not None
        try:
            tx.prepare(manifest, files)
            if initial:
                tx.activate(manifest, files)
                tx.commit()
        except Exception:
            if not had_transaction and tx.path.exists():
                recovery = Transaction(root, txid)
                if recovery.data['phase'] != 'committing':
                    recovery.rollback()
            raise


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
