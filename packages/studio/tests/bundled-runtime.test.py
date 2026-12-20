#!/usr/bin/env python3
"""隔离测试 Studio 随包 SuperAgent 的安装、校验与事务恢复。"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'install-bundled-superagent.py'
SYNC_SCRIPT = Path(__file__).resolve().parents[3] / 'scripts' / 'sync-superagent-lib.py'
PLUGIN = 'dsh-superagent'
REQUIRED = {
    'package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js', 'lib/github-watch.js',
    'lib/feishu-watch.js', 'lib/dingtalk-watch.js', 'scripts/dsh-superagent',
    'agent-host/package.json', 'agent-host/lib/cli.js', 'agent-host/lib/agent-host.js',
}
JOURNAL = '.dsh-superagent-bundle.transaction.json'
LOCK = '.dsh-superagent-bundle.lock'


def make_tar(files, extra_members=(), omit=()):
    """Make a deterministic, ordinary GNU tar.gz, including directory entries."""
    entries = {name: (content, executable) for name, (content, executable) in files.items() if name not in omit}
    dirs = set()
    for name in entries:
        parts = name.split('/')
        for index in range(1, len(parts)):
            dirs.add('/'.join(parts[:index]))
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w:gz', format=tarfile.GNU_FORMAT) as archive:
        root = tarfile.TarInfo('./')
        root.type = tarfile.DIRTYPE
        archive.addfile(root)
        for name in sorted(dirs):
            info = tarfile.TarInfo(f'./{name}/')
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            archive.addfile(info)
        for name, (content, executable) in entries.items():
            info = tarfile.TarInfo(f'./{name}')
            info.size = len(content)
            info.mode = 0o755 if executable else 0o644
            archive.addfile(info, io.BytesIO(content))
        for item in extra_members:
            archive.addfile(item[0], io.BytesIO(item[1]) if len(item) > 1 and item[1] is not None else None)
    return raw.getvalue()


def base_files(plugin_version='9.8.7', marker=b'payload-A'):
    files = {
        'package.json': (json.dumps({'name': PLUGIN, 'version': plugin_version}).encode(), False),
        'cordis.patch.yml': (b'cordis: true\n', False),
        'lib/index.js': (b'export const payload = "' + marker + b'"\n', False),
        'lib/client.js': (b'export const client = true\n', False),
        'lib/github-watch.js': (b'export const github = true\n', False),
        'lib/feishu-watch.js': (b'export const feishu = true\n', False),
        'lib/dingtalk-watch.js': (b'export const dingtalk = true\n', False),
        'scripts/dsh-superagent': (b'#!/usr/bin/env python3\nprint("ok")\n', True),
        'agent-host/package.json': (json.dumps({'name': '@superagent-studio/agent-host', 'version': '1.2.3'}).encode(), False),
        'agent-host/lib/cli.js': (b'export const cli = true\n', False),
        'agent-host/lib/agent-host.js': (b'export const agentHost = true\n', False),
    }
    assert set(files) == REQUIRED
    return files


def write_package(package, files=None, *, plugin_version='9.8.7', extra_members=(), omit=(), manifest_overrides=None):
    package.mkdir(parents=True, exist_ok=True)
    (package / 'runtime').mkdir(exist_ok=True)
    files = files if files is not None else base_files(plugin_version)
    (package / 'package.json').write_text(json.dumps({'name': 'superagent-studio', 'version': '1.2.3'}), encoding='utf-8')
    archive = make_tar(files, extra_members=extra_members, omit=omit)
    (package / 'runtime' / f'{PLUGIN}.tar.gz').write_bytes(archive)
    manifest = {
        'schema': 1,
        'studioVersion': '1.2.3',
        'pluginName': PLUGIN,
        'pluginVersion': plugin_version,
        'commit': None,
        'archiveSha256': hashlib.sha256(archive).hexdigest(),
        'archiveBytes': len(archive),
        'createdAt': '2026-12-19T12:34:56.789Z',
    }
    if manifest_overrides:
        manifest.update(manifest_overrides)
    (package / 'runtime' / f'{PLUGIN}.manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
    return package


class BundledRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='studio-bundled-runtime-')
        self.base = Path(self.temp.name)
        self.package1 = write_package(self.base / 'package-1')
        self.package2 = write_package(self.base / 'package-2', base_files(marker=b'payload-B'))
        self.root = self.base / 'runtime-root'

    def tearDown(self):
        self.temp.cleanup()

    def run_installer(self, *args, ok=True):
        result = subprocess.run(
            [sys.executable, '-B', str(SCRIPT), *map(str, args)],
            cwd=self.base,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )
        if ok:
            self.assertEqual(result.returncode, 0, f'命令失败：{result.stderr}\n{result.stdout}')
        else:
            self.assertNotEqual(result.returncode, 0, f'命令意外成功：{result.stdout}')
        return result

    def install(self, package=None):
        return self.run_installer('--root', self.root, '--package', package or self.package1)

    def command(self, mode, package=None, tx='tx-1', ok=True):
        args = ['--root', self.root]
        if package is not None:
            args += ['--package', package]
        if tx is not None:
            args += ['--transaction', tx]
        args.append(mode)
        return self.run_installer(*args, ok=ok)

    @property
    def bundle(self):
        return self.root / 'bundles' / PLUGIN

    @property
    def journal(self):
        return self.root / 'state' / JOURNAL

    def journal_data(self):
        return json.loads(self.journal.read_text(encoding='utf-8'))

    def set_phase(self, phase):
        data = self.journal_data()
        data['phase'] = phase
        self.journal.write_text(json.dumps(data), encoding='utf-8')

    def test_verify_initial_install_check_and_idempotence(self):
        self.run_installer('--verify', '--package', self.package1)
        self.install()
        self.assertTrue((self.bundle / 'agent-host/lib/agent-host.js').is_file())
        self.assertTrue(os.access(self.bundle / 'scripts/dsh-superagent', os.X_OK))
        self.assertFalse(self.journal.exists())
        self.run_installer('--root', self.root, '--package', self.package1, '--check')
        self.install()
        self.command('--commit', tx='no-such-transaction')
        self.command('--rollback', tx='no-such-transaction')
        self.assertTrue((self.bundle / 'lib/index.js').is_file())

    def test_sync_replaces_only_superagent_lib_and_rejects_running_profiles(self):
        self.install()
        artifacts = self.bundle / '.artifacts'
        artifacts.mkdir()
        (artifacts / 'user-data').write_text('keep', encoding='utf-8')
        source = self.base / 'built-lib'
        source.mkdir()
        for name in ('index.js', 'client.js', 'github-watch.js', 'feishu-watch.js', 'dingtalk-watch.js', 'new-chunk.js'):
            (source / name).write_text('built-' + name, encoding='utf-8')

        result = subprocess.run(
            [sys.executable, '-B', str(SYNC_SCRIPT), '--root', str(self.root), '--source', str(source)],
            cwd=self.base, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
        )
        self.assertEqual(result.returncode, 0, f'同步失败：{result.stderr}\n{result.stdout}')
        self.assertEqual((self.bundle / 'lib/index.js').read_text(encoding='utf-8'), 'built-index.js')
        self.assertTrue((self.bundle / 'lib/new-chunk.js').is_file())
        self.assertEqual((artifacts / 'user-data').read_text(encoding='utf-8'), 'keep')

        (self.root / 'state/profile-lifecycle.json').write_text(
            json.dumps({'profiles': {'active': {'desired': 'running'}}}), encoding='utf-8')
        (source / 'index.js').write_text('should-not-sync', encoding='utf-8')
        result = subprocess.run(
            [sys.executable, '-B', str(SYNC_SCRIPT), '--root', str(self.root), '--source', str(source)],
            cwd=self.base, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
        )
        self.assertNotEqual(result.returncode, 0, '同步不应覆盖正在运行的 Profile')
        self.assertEqual((self.bundle / 'lib/index.js').read_text(encoding='utf-8'), 'built-index.js')

    def test_build_manifest_shape_and_nullable_commit(self):
        self.run_installer('--verify', '--package', self.package1)
        manifest_path = self.package1 / 'runtime' / f'{PLUGIN}.manifest.json'
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        self.assertIsNone(manifest['commit'])
        for invalid in (
            {'commit': 'not-a-git-hash'},
            {'createdAt': 'not-a-timestamp'},
            {'archiveBytes': True},
            {'missing': None},
        ):
            changed = dict(manifest)
            changed.update(invalid)
            manifest_path.write_text(json.dumps(changed), encoding='utf-8')
            self.run_installer('--verify', '--package', self.package1, ok=False)
        manifest['commit'] = 'a' * 40
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        self.run_installer('--verify', '--package', self.package1)
        manifest['extra'] = 'not emitted by the build'
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        self.run_installer('--verify', '--package', self.package1, ok=False)

    def test_archive_size_digest_and_termination_are_verified(self):
        archive_path = self.package1 / 'runtime' / f'{PLUGIN}.tar.gz'
        original = archive_path.read_bytes()
        archive_path.write_bytes(original[:-1])
        self.run_installer('--verify', '--package', self.package1, ok=False)
        archive_path.write_bytes(original)
        manifest_path = self.package1 / 'runtime' / f'{PLUGIN}.manifest.json'
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        manifest['archiveBytes'] += 1
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        self.run_installer('--verify', '--package', self.package1, ok=False)

        manifest['archiveBytes'] = len(original)
        raw = gzip.decompress(original)
        truncated = gzip.compress(raw.rstrip(b'\0'), mtime=0)
        archive_path.write_bytes(truncated)
        manifest['archiveBytes'] = len(truncated)
        manifest['archiveSha256'] = hashlib.sha256(truncated).hexdigest()
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        self.run_installer('--verify', '--package', self.package1, ok=False)

        # A tar needs the complete two-block end marker, not one zero block.
        raw = gzip.decompress(original)
        with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as archive:
            members = list(archive)
        data_end = max(item.offset_data + ((item.size + 511) // 512) * 512 for item in members)
        one_block = gzip.compress(raw[:data_end] + bytes(512), mtime=0)
        archive_path.write_bytes(one_block)
        manifest['archiveBytes'] = len(one_block)
        manifest['archiveSha256'] = hashlib.sha256(one_block).hexdigest()
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        self.run_installer('--verify', '--package', self.package1, ok=False)
        for missing in sorted(REQUIRED):
            with self.subTest(missing=missing):
                pkg = write_package(self.base / f'missing-{missing.replace("/", "-")}', omit={missing})
                self.run_installer('--verify', '--package', pkg, ok=False)
        files = base_files()
        files['agent-host/lib/agent-host.js'] = (b'', False)
        pkg = write_package(self.base / 'empty-required', files)
        self.run_installer('--verify', '--package', pkg, ok=False)

    def test_rejects_illegal_archive_paths_and_entry_types(self):
        invalid_names = ('../escape', '/absolute', r'folder\escape', '.artifacts/user.json',
                         '.studio-bundle.json', 'CON.txt', 'bad.', 'bad ')
        for index, name in enumerate(invalid_names):
            with self.subTest(name=name):
                item = tarfile.TarInfo(name)
                item.size = 1
                pkg = write_package(self.base / f'bad-path-{index}', extra_members=[(item, b'x')])
                self.run_installer('--verify', '--package', pkg, ok=False)

        for index, kind in enumerate((tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE, tarfile.CHRTYPE)):
            with self.subTest(kind=kind):
                item = tarfile.TarInfo(f'bad-type-{index}')
                item.type = kind
                item.linkname = 'outside'
                if kind == tarfile.CHRTYPE:
                    item.devmajor = item.devminor = 1
                pkg = write_package(self.base / f'bad-type-{index}', extra_members=[(item, None)])
                self.run_installer('--verify', '--package', pkg, ok=False)

    def test_rejects_duplicate_casefold_and_file_directory_conflicts(self):
        duplicate = tarfile.TarInfo('./lib/index.js')
        duplicate.size = 1
        upper = tarfile.TarInfo('./LIB/index.js')
        upper.size = 1
        conflict = tarfile.TarInfo('./lib')
        conflict.size = 1
        for index, item in enumerate((duplicate, upper, conflict)):
            with self.subTest(item=item.name):
                pkg = write_package(self.base / f'collision-{index}', extra_members=[(item, b'x')])
                self.run_installer('--verify', '--package', pkg, ok=False)

    def test_same_version_different_contents_are_not_a_match(self):
        self.install()
        self.run_installer('--root', self.root, '--package', self.package2, '--check', ok=False)
        self.run_installer('--root', self.root, '--package', self.package2, ok=False)
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), base_files()['lib/index.js'][0])
        self.assertFalse(self.journal.exists())

    def test_prepare_and_activate_are_separate_and_candidate_is_bound_to_transaction(self):
        self.install()
        self.command('--prepare', self.package2)
        self.assertEqual(self.journal_data()['phase'], 'prepared')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), base_files()['lib/index.js'][0])
        self.run_installer('--root', self.root, '--package', self.package2, '--activate', '--transaction', 'wrong-tx', ok=False)
        self.run_installer('--root', self.root, '--package', self.package1, '--activate', '--transaction', 'tx-1', ok=False)
        self.assertEqual(self.journal_data()['phase'], 'prepared')
        self.command('--activate', self.package2)
        self.assertEqual(self.journal_data()['phase'], 'activated')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), base_files(marker=b'payload-B')['lib/index.js'][0])
        self.command('--rollback')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), base_files()['lib/index.js'][0])

    def test_activate_without_prepare_never_creates_a_transaction(self):
        self.install()
        self.command('--activate', self.package2, ok=False)
        self.assertFalse(self.journal.exists())
        self.assertFalse((self.root / 'bundles' / f'.{PLUGIN}-tx-1.staging').exists())

    def test_check_requires_matching_activated_transaction_and_exact_candidate_files(self):
        self.install()
        self.command('--prepare', self.package2)
        self.run_installer('--root', self.root, '--package', self.package2, '--check', ok=False)
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'tx-1', ok=False)
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'wrong-tx', ok=False)
        self.command('--activate', self.package2)
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'tx-1')
        self.run_installer('--root', self.root, '--package', self.package1, '--check', '--transaction', 'tx-1', ok=False)
        (self.bundle / 'lib/index.js').write_bytes(b'changed after activation')
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'tx-1', ok=False)
        self.command('--commit', tx='tx-1', ok=False)
        self.command('--rollback')
        self.run_installer('--root', self.root, '--package', self.package1, '--check')

    def test_check_rejects_extra_files_symlinks_and_wrong_modes(self):
        self.install()
        (self.bundle / 'extra.txt').write_text('unbundled', encoding='utf-8')
        self.run_installer('--root', self.root, '--package', self.package1, '--check', ok=False)
        (self.bundle / 'extra.txt').unlink()
        target = self.base / 'outside.txt'
        target.write_text('outside', encoding='utf-8')
        source = self.bundle / 'lib/client.js'
        source.unlink()
        source.symlink_to(target)
        self.run_installer('--root', self.root, '--package', self.package1, '--check', ok=False)
        source.unlink()
        source.write_bytes(base_files()['lib/client.js'][0])
        source.chmod(0o700)
        self.run_installer('--root', self.root, '--package', self.package1, '--check', ok=False)

    def test_commit_and_rollback_are_idempotent_without_a_transaction(self):
        self.install()
        self.command('--commit', tx='initial')
        self.command('--rollback', tx='initial')
        self.run_installer('--root', self.root, '--package', self.package1, '--check')

    def test_commit_requires_fully_matching_activated_files(self):
        self.install()
        self.command('--prepare', self.package2)
        self.command('--commit', tx='tx-1', ok=False)
        self.command('--activate', self.package2)
        (self.bundle / 'extra').write_text('unexpected', encoding='utf-8')
        self.command('--commit', tx='tx-1', ok=False)
        self.assertTrue(self.journal.exists())
        self.command('--rollback')
        self.assertFalse((self.bundle / 'extra').exists())

    def test_committing_phase_resumes_cleanup_idempotently(self):
        self.install()
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        backup = self.root / 'bundles' / f'.{PLUGIN}-tx-1.previous'
        self.assertTrue(backup.is_dir())
        self.set_phase('committing')
        self.command('--rollback', ok=False)
        self.command('--commit', tx='tx-1')
        self.assertFalse(self.journal.exists())
        self.assertFalse(backup.exists())
        self.command('--commit', tx='tx-1')
        self.run_installer('--root', self.root, '--package', self.package2, '--check')

    def test_commit_refuses_to_drop_backup_when_artifacts_were_lost(self):
        self.install()
        artifacts = self.bundle / '.artifacts'
        artifacts.mkdir()
        (artifacts / 'important.json').write_text('{"important":true}', encoding='utf-8')
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        shutil.rmtree(self.bundle / '.artifacts')
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'tx-1', ok=False)
        self.command('--commit', tx='tx-1', ok=False)
        self.command('--rollback', tx='tx-1')
        self.assertEqual((self.bundle / '.artifacts' / 'important.json').read_text(encoding='utf-8'), '{"important":true}')

    def test_rollback_and_commit_refuse_a_replaced_unmanaged_bundle(self):
        self.install()
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        saved = self.root / 'bundles' / 'saved-candidate'
        self.bundle.rename(saved)
        self.bundle.mkdir()
        sentinel = self.bundle / 'not-studio-data'
        sentinel.write_text('keep', encoding='utf-8')
        for mode in ('--rollback', '--commit'):
            self.command(mode, ok=False)
            self.assertEqual(sentinel.read_text(encoding='utf-8'), 'keep')
        shutil.rmtree(self.bundle)
        saved.rename(self.bundle)
        self.command('--rollback')

    def test_replaced_transaction_directories_are_never_deleted(self):
        self.install()
        for role in ('staging', 'previous'):
            with self.subTest(role=role):
                self.command('--prepare', self.package2)
                if role == 'previous':
                    self.command('--activate', self.package2)
                owned = self.root / 'bundles' / f'.{PLUGIN}-tx-1.{role}'
                saved = self.root / 'bundles' / f'saved-{role}'
                owned.rename(saved)
                owned.mkdir()
                (owned / 'unmanaged').write_text('keep', encoding='utf-8')
                self.command('--rollback', ok=False)
                if role == 'previous':
                    self.command('--commit', ok=False)
                self.assertEqual((owned / 'unmanaged').read_text(encoding='utf-8'), 'keep')
                shutil.rmtree(owned)
                saved.rename(owned)
                self.command('--rollback')

    def test_prepared_rollback_never_overlays_a_partial_artifacts_copy(self):
        self.install()
        artifacts = self.bundle / '.artifacts'
        artifacts.mkdir()
        (artifacts / 'important.json').write_text('complete old data', encoding='utf-8')
        self.command('--prepare', self.package2)
        partial = self.root / 'bundles' / f'.{PLUGIN}-tx-1.staging' / '.artifacts'
        partial.mkdir()
        (partial / 'important.json').write_text('truncated copy', encoding='utf-8')
        self.command('--rollback')
        self.assertEqual((artifacts / 'important.json').read_text(encoding='utf-8'), 'complete old data')
        self.assertFalse(self.journal.exists())

    def test_rollback_resumes_after_old_bundle_was_restored_but_candidate_remains(self):

        self.install()
        (self.bundle / '.artifacts').mkdir()
        (self.bundle / '.artifacts' / 'before.json').write_text('old', encoding='utf-8')
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        (self.bundle / '.artifacts' / 'after.json').write_text('new', encoding='utf-8')
        stage = self.root / 'bundles' / f'.{PLUGIN}-tx-1.staging'
        backup = self.root / 'bundles' / f'.{PLUGIN}-tx-1.previous'
        self.set_phase('restoring')
        self.bundle.rename(stage)
        backup.rename(self.bundle)
        self.command('--rollback')
        self.assertEqual((self.bundle / '.artifacts' / 'after.json').read_text(encoding='utf-8'), 'new')
        self.assertEqual((self.bundle / '.artifacts' / 'before.json').read_text(encoding='utf-8'), 'old')
        self.assertFalse(stage.exists())
        self.assertFalse(self.journal.exists())

    def test_commit_preserves_old_artifact_paths_through_retries(self):
        self.install()
        artifacts = self.bundle / '.artifacts'
        artifacts.mkdir()
        (artifacts / 'keep.json').write_text('keep', encoding='utf-8')
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        (self.bundle / '.artifacts' / 'keep.json').unlink()
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'tx-1', ok=False)
        self.command('--commit', ok=False)
        self.set_phase('committing')
        self.command('--commit', ok=False)
        (self.bundle / '.artifacts' / 'keep.json').write_text('restored', encoding='utf-8')
        self.command('--commit')
        self.assertFalse(self.journal.exists())

    def test_commit_requires_valid_target_and_the_old_backup_before_commit_intent(self):
        self.install()
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        backup = self.root / 'bundles' / f'.{PLUGIN}-tx-1.previous'
        saved = self.root / 'bundles' / 'saved-backup'
        backup.rename(saved)
        self.command('--commit', ok=False)
        saved.rename(backup)
        original = self.journal_data()
        damaged = dict(original)
        damaged['target'] = {'invalid': True}
        self.journal.write_text(json.dumps(damaged), encoding='utf-8')
        marker = self.bundle / '.studio-bundle.json'
        original_marker = marker.read_bytes()
        marker.write_text(json.dumps(damaged['target']), encoding='utf-8')
        self.command('--commit', ok=False)
        self.assertTrue(backup.exists())
        self.journal.write_text(json.dumps(original), encoding='utf-8')
        marker.write_bytes(original_marker)
        self.command('--rollback')

    def test_commit_can_resume_after_backup_was_completely_removed(self):
        self.install()
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        self.set_phase('committing')
        shutil.rmtree(self.root / 'bundles' / f'.{PLUGIN}-tx-1.previous')
        self.command('--commit')
        self.assertFalse(self.journal.exists())
        self.run_installer('--root', self.root, '--package', self.package2, '--check')

    def test_rollback_keeps_candidate_user_data_and_never_follows_old_data_symlinks(self):
        self.install()
        artifacts = self.bundle / '.artifacts'
        artifacts.mkdir()
        (artifacts / 'changed.json').write_text('before', encoding='utf-8')
        (artifacts / 'old-only.json').write_text('retain', encoding='utf-8')
        outside = self.base / 'outside-user-data'
        outside.write_text('outside', encoding='utf-8')
        (artifacts / 'link').symlink_to(outside)
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        (artifacts / 'changed.json').write_text('after', encoding='utf-8')
        (artifacts / 'old-only.json').unlink()
        (artifacts / 'new.json').write_text('new', encoding='utf-8')
        (artifacts / 'link').unlink()
        (artifacts / 'link').write_text('local replacement', encoding='utf-8')
        (artifacts / 'new-link').symlink_to(outside)
        # Interrupted after moving the candidate aside: merging can be repeated safely.
        self.set_phase('restoring')
        self.bundle.rename(self.root / 'bundles' / f'.{PLUGIN}-tx-1.staging')
        self.command('--rollback')
        self.assertEqual((artifacts / 'changed.json').read_text(encoding='utf-8'), 'after')
        self.assertEqual((artifacts / 'old-only.json').read_text(encoding='utf-8'), 'retain')
        self.assertEqual((artifacts / 'new.json').read_text(encoding='utf-8'), 'new')
        self.assertEqual((artifacts / 'link').read_text(encoding='utf-8'), 'local replacement')
        self.assertTrue((artifacts / 'new-link').is_symlink())
        self.assertEqual(outside.read_text(encoding='utf-8'), 'outside')
        self.run_installer('--root', self.root, '--package', self.package1, '--check')

    def test_first_install_rollback_refuses_to_silently_delete_new_user_data(self):
        self.command('--prepare', self.package1)
        self.command('--activate', self.package1)
        artifacts = self.bundle / '.artifacts'
        artifacts.mkdir()
        (artifacts / 'new-user-data').write_text('keep', encoding='utf-8')
        self.command('--rollback', ok=False)
        self.assertEqual((artifacts / 'new-user-data').read_text(encoding='utf-8'), 'keep')
        self.assertTrue(self.journal.exists())

    def test_commit_removes_backup_only_after_activation_is_verified(self):
        self.install()
        (self.bundle / '.artifacts').mkdir()
        (self.bundle / '.artifacts' / 'user.json').write_text('{"keep":true}', encoding='utf-8')
        self.command('--prepare', self.package2)
        backup = self.root / 'bundles' / f'.{PLUGIN}-tx-1.previous'
        self.command('--activate', self.package2)
        self.assertTrue(backup.is_dir())
        self.command('--commit', tx='tx-1')
        self.assertFalse(self.journal.exists())
        self.assertFalse(backup.exists())
        self.run_installer('--root', self.root, '--package', self.package2, '--check')

    def test_unmanaged_old_directory_and_artifacts_symlink_are_protected(self):
        (self.root / 'bundles' / PLUGIN).mkdir(parents=True)
        sentinel = self.bundle / 'important-user-file'
        sentinel.write_text('do not replace', encoding='utf-8')
        self.command('--prepare', self.package2, ok=False)
        self.assertEqual(sentinel.read_text(encoding='utf-8'), 'do not replace')
        self.assertFalse(self.journal.exists())

        shutil.rmtree(self.root / 'bundles' / PLUGIN)
        self.install()
        external = self.base / 'external-user-data'
        external.mkdir()
        outside = external / 'keep'
        outside.write_text('safe', encoding='utf-8')
        (self.bundle / '.artifacts').symlink_to(external, target_is_directory=True)
        self.command('--prepare', self.package2, ok=False)
        self.assertEqual(outside.read_text(encoding='utf-8'), 'safe')
        self.assertTrue((self.bundle / '.artifacts').is_symlink())
        self.assertFalse(self.journal.exists())

    def test_artifacts_and_nested_symlinks_survive_successful_update(self):
        self.install()
        artifacts = self.bundle / '.artifacts'
        (artifacts / 'control' / 'profiles' / 'demo').mkdir(parents=True)
        (artifacts / 'user-data').mkdir()
        (artifacts / 'user-data' / 'keep.json').write_text('{"keep":true}', encoding='utf-8')
        outside = self.base / 'external-sentinel'
        outside.write_text('outside remains unchanged', encoding='utf-8')
        (artifacts / 'user-data' / 'external-link').symlink_to(outside)

        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        copied = self.bundle / '.artifacts'
        self.assertEqual((copied / 'user-data' / 'keep.json').read_text(encoding='utf-8'), '{"keep":true}')
        self.assertTrue((copied / 'user-data' / 'external-link').is_symlink())
        self.assertEqual(os.readlink(copied / 'user-data' / 'external-link'), str(outside))
        self.assertEqual(outside.read_text(encoding='utf-8'), 'outside remains unchanged')
        self.command('--commit', tx='tx-1')
        self.assertTrue((self.bundle / '.artifacts' / 'user-data' / 'keep.json').exists())

    def test_profile_lifecycle_intent_and_live_pid_block_prepare_without_stopping(self):
        self.install()
        lifecycle = self.root / 'state' / 'profile-lifecycle.json'
        lifecycle.write_text(json.dumps({'profiles': {'auto': {'desired': 'running'}}}), encoding='utf-8')
        self.command('--prepare', self.package2, ok=False)
        self.assertFalse(self.journal.exists())
        lifecycle.write_text(json.dumps({'profiles': {'auto': {'desired': 'stopped'}}}), encoding='utf-8')
        pid_file = self.bundle / '.artifacts' / 'control' / 'profiles' / 'live' / 'service.pid'
        pid_file.parent.mkdir(parents=True)
        pid_file.write_text(f'{os.getpid()}\n', encoding='utf-8')
        self.command('--prepare', self.package2, ok=False)
        self.assertTrue(pid_file.exists())
        self.assertFalse(self.journal.exists())

    def test_activation_rechecks_profile_intent_and_invalid_states_fail_closed(self):
        self.install()
        lifecycle = self.root / 'state' / 'profile-lifecycle.json'
        for state in ({'profiles': []}, {'profiles': {'p': {'desired': 'unknown'}}},
                      {'profiles': {'p': {'desired': 'stopped', 'lastError': 'restart pending'}}}):
            with self.subTest(state=state):
                lifecycle.write_text(json.dumps(state), encoding='utf-8')
                self.command('--prepare', self.package2, ok=False)
                self.assertFalse(self.journal.exists())
        lifecycle.unlink()
        self.command('--prepare', self.package2)
        lifecycle.write_text(json.dumps({'profiles': {'p': {'desired': 'running'}}}), encoding='utf-8')
        self.command('--activate', self.package2, ok=False)
        self.assertEqual(self.journal_data()['phase'], 'prepared')
        lifecycle.unlink()
        self.command('--rollback')

    def test_profile_bundle_lock_blocks_updates(self):
        self.install()
        lock = self.root / 'state' / LOCK
        code = 'import fcntl,sys; f=open(sys.argv[1],"r+"); fcntl.flock(f,fcntl.LOCK_SH); print("locked",flush=True); sys.stdin.readline()'
        process = subprocess.Popen([sys.executable, '-B', '-c', code, str(lock)], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertEqual(process.stdout.readline().strip(), 'locked')
            self.command('--prepare', self.package2, ok=False)
        finally:
            process.stdin.write('\n')
            process.stdin.flush()
            process.wait(timeout=10)
            self.assertEqual(process.returncode, 0, process.stderr.read())
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()

    def test_idle_checks_the_owned_prepared_transaction_only(self):
        self.install()
        self.run_installer('--root', self.root, '--idle')
        self.run_installer('--root', self.root, '--idle', '--transaction', 'ignored-without-journal')
        self.command('--prepare', self.package2, tx='idle-owner')
        self.run_installer('--root', self.root, '--idle', ok=False)
        self.run_installer('--root', self.root, '--idle', '--transaction', 'different-owner', ok=False)
        self.run_installer('--root', self.root, '--idle', '--transaction', 'idle-owner')
        (self.root / 'state' / 'profile-lifecycle.json').write_text(
            json.dumps({'profiles': {'auto': {'desired': 'running'}}}), encoding='utf-8')
        self.run_installer('--root', self.root, '--idle', '--transaction', 'idle-owner', ok=False)
        (self.root / 'state' / 'profile-lifecycle.json').unlink()
        self.command('--activate', self.package2, tx='idle-owner')
        self.run_installer('--root', self.root, '--idle', '--transaction', 'idle-owner')
        (self.root / 'state' / 'profile-lifecycle.json').write_text(
            json.dumps({'profiles': {'active': {'desired': 'running'}}}), encoding='utf-8')
        self.run_installer('--root', self.root, '--idle', '--transaction', 'idle-owner', ok=False)
        (self.root / 'state' / 'profile-lifecycle.json').unlink()
        self.command('--rollback', tx='idle-owner')

    def test_rollback_recovers_each_interrupted_directory_swap(self):
        self.install()
        original = (self.bundle / 'lib/index.js').read_bytes()
        backup = self.root / 'bundles' / f'.{PLUGIN}-tx-1.previous'
        stage = self.root / 'bundles' / f'.{PLUGIN}-tx-1.staging'

        # Interrupted while extracting: the journal and partial stage are safely discarded.
        self.command('--prepare', self.package2)
        self.set_phase('preparing')
        (stage / 'partial').write_text('partial', encoding='utf-8')
        self.command('--rollback')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), original)
        self.assertFalse(stage.exists())

        # Crash after old -> backup, before stage -> bundle.
        self.command('--prepare', self.package2)
        self.bundle.rename(backup)
        self.command('--rollback')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), original)
        self.assertFalse(backup.exists())
        self.assertFalse(stage.exists())

        # Crash after stage -> bundle but before the activated phase is journaled.
        self.command('--prepare', self.package2)
        self.bundle.rename(backup)
        stage.rename(self.bundle)
        self.command('--rollback')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), original)
        self.assertFalse(backup.exists())

        # Crash during rollback after the new directory was moved back to staging.
        self.command('--prepare', self.package2)
        self.command('--activate', self.package2)
        self.set_phase('restoring')
        self.bundle.rename(stage)
        self.command('--rollback')
        self.assertEqual((self.bundle / 'lib/index.js').read_bytes(), original)
        self.assertFalse(stage.exists())
        self.assertFalse(self.journal.exists())

    def test_rollback_of_first_install_and_repeated_rollback(self):
        self.command('--prepare', self.package1, tx='initial')
        self.command('--activate', self.package1, tx='initial')
        self.assertTrue(self.bundle.exists())
        self.command('--rollback', tx='initial')
        self.command('--rollback', tx='initial')
        self.assertFalse(self.bundle.exists())
        self.assertFalse(self.journal.exists())

    def test_unrelated_transaction_cannot_check_commit_or_rollback(self):
        self.install()
        self.command('--prepare', self.package2, tx='owner-1')
        snapshot = self.journal.read_bytes()
        for mode in ('--rollback', '--commit'):
            self.command(mode, tx='other-2', ok=False)
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'other-2', ok=False)
        self.assertEqual(self.journal.read_bytes(), snapshot)
        self.assertEqual(self.journal_data()['id'], 'owner-1')
        self.command('--rollback', tx='owner-1')

    def test_default_check_refuses_any_pending_transaction(self):
        self.install()
        self.command('--prepare', self.package2)
        self.run_installer('--root', self.root, '--package', self.package1, '--check', ok=False)
        self.run_installer('--root', self.root, '--package', self.package2, '--check', '--transaction', 'tx-1', ok=False)
        self.command('--rollback')

    def test_orphaned_stage_or_backup_without_journal_is_never_overwritten(self):
        self.install()
        orphan = self.root / 'bundles' / f'.{PLUGIN}-other.staging'
        orphan.mkdir()
        (orphan / 'keep').write_text('user data', encoding='utf-8')
        self.command('--prepare', self.package2, tx='other', ok=False)
        self.assertEqual((orphan / 'keep').read_text(encoding='utf-8'), 'user data')

    def test_orphaned_transaction_from_another_id_is_never_overwritten(self):
        self.install()
        orphan = self.root / 'bundles' / f'.{PLUGIN}-someone-else.staging'
        orphan.mkdir()
        (orphan / 'keep').write_text('untouched', encoding='utf-8')
        self.command('--prepare', self.package2, tx='my-transaction', ok=False)
        self.run_installer('--root', self.root, '--package', self.package1, '--check', ok=False)
        self.assertEqual((orphan / 'keep').read_text(encoding='utf-8'), 'untouched')

    def test_symlinked_transaction_journal_is_not_followed(self):
        self.install()
        self.command('--prepare', self.package2)
        saved = self.root / 'state' / 'transaction-copy.json'
        self.journal.rename(saved)
        self.journal.symlink_to(saved)
        self.command('--rollback', ok=False)
        self.journal.unlink()
        saved.rename(self.journal)
        self.command('--rollback')
        self.assertFalse(self.journal.exists())

    def test_invalid_or_symlinked_transaction_journal_is_rejected_but_rollback_recovers(self):
        self.install()
        self.command('--prepare', self.package2)
        data = self.journal_data()
        data['id'] = 'other-owner'
        self.journal.write_text(json.dumps(data), encoding='utf-8')
        self.command('--rollback', tx='tx-1', ok=False)
        data['id'] = 'tx-1'
        data['target']['pluginVersion'] = 'damaged-but-not-needed-for-rollback'
        self.journal.write_text(json.dumps(data), encoding='utf-8')
        self.command('--rollback', tx='tx-1')
        self.assertFalse(self.journal.exists())
        self.assertTrue((self.bundle / 'lib/index.js').is_file())


if __name__ == '__main__':
    unittest.main(verbosity=2)
