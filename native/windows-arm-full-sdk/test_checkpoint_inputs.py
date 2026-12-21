"""Actual local file sidecar tests; no source checkout, compiler or Job actor."""
import contextlib
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checkpoint_inputs as subject


class CheckpointInputTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = Path(self.temp.name).resolve()
        self.identity = dict(image='20261213.340.1', sourceId=subject.SOURCES['20261213.340.1'],
                             producerSha256='a' * 64, sourceDateEpoch=dict(present=True, value='1700000000'))
        self.root = self.repo / '.artifacts' / subject.root_name(self.identity['image'], self.identity['sourceId'])
        self.root.mkdir(parents=True)
        self.patch = patch.object(subject, 'REPO', self.repo)
        self.patch.start()
        self.calls = 0
        self.clock = types.SimpleNamespace(remaining=lambda: 600)
        def fence():
            self.calls += 1
        self.fence = fence
        for name in subject.NAMESPACES:
            (self.root / name).mkdir()
        (self.root / 'source-checkout/src').mkdir()
        (self.root / 'source-checkout/src/out').mkdir()
        (self.root / 'source-checkout/.git').mkdir()
        (self.root / 'source-checkout/src/input.cc').write_bytes(b'fixed source\n')
        (self.root / 'llvm/tool.exe').write_bytes(b'fixed tool\n')
        (self.root / 'runtime/empty').write_bytes(b'')
        self.files = [self.root / name for name in ('source-checkout/src/input.cc', 'llvm/tool.exe', 'runtime/empty')]
        self.ns = 1700000000123456700
        for file in self.files:
            os.utime(file, ns=(self.ns, self.ns))

    def tearDown(self):
        self.patch.stop()
        self.temp.cleanup()

    def record(self):
        return subject.record_inputs(self.root, self.identity, self.clock, self.fence)['sidecar']

    def fresh_times(self):
        for file in self.files:
            os.utime(file, ns=(self.ns + 1000000000, self.ns + 1000000000))

    def apply(self, pin):
        return subject.apply_inputs(self.root, self.identity, pin, self.clock, self.fence)

    def tamper_sidecar(self, transform):
        file = self.root / subject.SIDECAR
        rows = [json.loads(line) for line in file.read_bytes().splitlines()]
        raw = b''.join(subject._line(row) for row in transform(rows))
        file.write_bytes(raw)
        return dict(bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())

    def test_real_windows_same_handle_timestamp_restore_and_excluded_outputs(self):
        pin = self.record()
        # Output transport owns these; they must neither be hashed nor retimed.
        (self.root / 'source-checkout/src/out/compiled.obj').write_bytes(b'changed output')
        (self.root / 'source-checkout/.git/private').write_bytes(b'changed git')
        self.fresh_times()
        result = self.apply(pin)
        self.assertTrue(result['dataOnly'])
        self.assertTrue(result['timestampsApplied'])
        self.assertFalse(result['executionAdmitted'])
        self.assertFalse(result['checkpointAdmission'])
        self.assertEqual(result['files'], 3)
        self.assertTrue(all(file.stat().st_mtime_ns == self.ns for file in self.files))
        self.assertGreater(self.calls, 20)

    def test_entire_fresh_tree_denied_before_any_timestamp_for_changed_extra_missing(self):
        for case in ('bytes', 'extra', 'missing'):
            with self.subTest(case=case):
                # Recreate each case without touching other production paths.
                if (self.root / subject.SIDECAR).exists():
                    (self.root / subject.SIDECAR).unlink()
                for file, raw in zip(self.files, (b'fixed source\n', b'fixed tool\n', b'')):
                    file.write_bytes(raw)
                    os.utime(file, ns=(self.ns, self.ns))
                extra = self.root / 'siso/extra'
                if extra.exists():
                    extra.unlink()
                pin = self.record()
                self.fresh_times()
                if case == 'bytes':
                    self.files[0].write_bytes(b'wrong bytes!\n')
                elif case == 'extra':
                    extra.write_bytes(b'extra')
                else:
                    self.files[0].unlink()
                with patch.object(subject, '_set_mtime', side_effect=AssertionError('mutation before full validation')):
                    with self.assertRaisesRegex(ValueError, 'BYTES|NAME_SET|END'):
                        self.apply(pin)

    def test_sidecar_identity_pin_path_type_and_duplicate_equivalent_are_strict(self):
        pin = self.record()
        for key, value in (('image', 'foreign'), ('sourceId', 'b' * 64), ('producerSha256', 'b' * 64),
                           ('sourceDateEpoch', dict(present=False, value=None))):
            identity = copy.deepcopy(self.identity)
            identity[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                subject.apply_inputs(self.root, identity, pin, self.clock, self.fence)
        with self.assertRaisesRegex(ValueError, 'SIDECAR_CHANGED'):
            self.apply(dict(pin, sha256='b' * 64))
        for raw in (b'{"a":1,"a":2}\n', b'{"a":1,"\\u0061":2}\n', b'{"a":1}', b'{"a":NaN}\n'):
            with self.assertRaises((ValueError, UnicodeError)):
                subject._parse(raw)
        for name in ('../escape', 'llvm/../escape', 'llvm\\escape', 'llvm/CON', 'llvm/name.', 'external/tool',
                     'source-checkout/src/out/object', 'source-checkout/.git/config'):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'PATH|NAMESPACE'):
                subject._name(name)
        changed = self.tamper_sidecar(lambda rows: [dict(rows[0], schemaVersion=True), *rows[1:]])
        with self.assertRaisesRegex(ValueError, 'HEADER'):
            self.apply(changed)

    def test_case_alias_hardlink_and_symlink_are_denied(self):
        link = self.root / 'llvm/alias'
        os.link(self.files[0], link)
        with self.assertRaisesRegex(ValueError, 'REGULAR'):
            self.record()
        link.unlink()
        # The metadata pre-pass denies before any sidecar byte is written.
        self.assertFalse((self.root / subject.SIDECAR).exists())
        self.assertEqual(subject._name('llvm/Name'), subject._name('llvm/name'))
        try:
            link.symlink_to(self.files[0])
        except OSError:
            return  # Windows without symlink privilege still tests real hardlinks.
        with self.assertRaisesRegex(ValueError, 'REGULAR'):
            self.record()

    def test_actual_unicode_normalization_aliases_are_denied(self):
        # NTFS stores distinct Unicode spellings; the sidecar rejects names that
        # would alias under its strict canonical namespace comparison.
        (self.root / 'llvm/caf\u00e9').write_bytes(b'one')
        (self.root / 'llvm/cafe\u0301').write_bytes(b'two')
        self.assertEqual(len(list((self.root / 'llvm').iterdir())), 3)
        with self.assertRaisesRegex(ValueError, 'CASE_ALIAS'):
            self.record()

    def test_falsy_first_deadline_rollback_and_owner_retirement_prevent_mutation(self):
        pin = self.record()
        self.fresh_times()
        class FalsyError(Exception):
            def __bool__(self): return False
        error = FalsyError('original lease denied')
        def expired(): raise error
        with patch.object(subject, '_set_mtime', side_effect=AssertionError('late mutation')):
            with self.assertRaises(FalsyError) as caught:
                subject.apply_inputs(self.root, self.identity, pin, types.SimpleNamespace(remaining=expired), self.fence)
        self.assertIs(caught.exception, error)
        for remaining in (False, 0, float('nan'), float('inf')):
            with self.subTest(remaining=remaining), self.assertRaisesRegex(ValueError, 'DEADLINE'):
                subject.apply_inputs(self.root, self.identity, pin, types.SimpleNamespace(remaining=lambda: remaining), self.fence)
        guard = subject._Guard(self.root, subject._identity(self.identity), self.clock, self.fence)
        with patch.object(subject.time, 'time', return_value=guard.wall - 1):
            with self.assertRaisesRegex(ValueError, 'CLOCK_ROLLBACK') as denied:
                guard.check()
        with self.assertRaises(ValueError) as again:
            guard.check()
        self.assertIs(again.exception, denied.exception)
        with self.assertRaisesRegex(RuntimeError, 'retired'):
            subject.apply_inputs(self.root, self.identity, pin, self.clock, lambda: (_ for _ in ()).throw(RuntimeError('retired')))
        left = {'seconds': 600}
        def late_fence(): left['seconds'] = 0
        with self.assertRaisesRegex(ValueError, 'DEADLINE'):
            subject.apply_inputs(self.root, self.identity, pin,
                                 types.SimpleNamespace(remaining=lambda: left['seconds']), late_fence)

    def test_original_fixed_root_epoch_and_policy_bounds(self):
        self.assertEqual(self.root.name, 'windows-arm-full-sdk-98d8464d-b632-4dd4-ab5f-26f2af2464ad')
        self.assertEqual(subject.root_name('20261021.278.1', subject.SOURCES['20261021.278.1']),
                         'windows-arm-full-sdk-adaa4b45-ea3f-4a01-b88f-10a988c6b0ac')
        self.assertEqual((subject.MAX_ENTRIES, subject.MAX_FILE, subject.MAX_RAW, subject.MAX_SIDECAR),
                         (3000000, 8 * 1024**3, 256 * 1024**3, 1536 * 1024**2))
        self.assertFalse(subject.EXECUTION_ADMITTED)
        changed = copy.deepcopy(self.identity)
        changed['sourceDateEpoch'] = dict(present=False, value='0')
        with self.assertRaisesRegex(ValueError, 'EPOCH'):
            subject._identity(changed)

    def test_owned_file_close_uncertainty_preserves_falsy_first_failure(self):
        class FalsyError(Exception):
            def __bool__(self): return False
        original, close_error = FalsyError('first'), RuntimeError('close uncertain')
        fdopen, closed = subject.os.fdopen, []
        class Wrapped:
            def __init__(self, stream): self.stream = stream
            def __getattr__(self, name): return getattr(self.stream, name)
            def close(self):
                self.stream.close()
                closed.append(True)
                raise close_error
        guard = subject._Guard(self.root, subject._identity(self.identity), self.clock, self.fence)
        with patch.object(subject.os, 'fdopen', side_effect=lambda *a, **k: Wrapped(fdopen(*a, **k))):
            with self.assertRaises(FalsyError) as caught:
                with subject._file(self.files[0], guard):
                    raise original
            self.assertIs(caught.exception, original)
            with self.assertRaises(RuntimeError) as caught:
                with subject._file(self.files[0], guard):
                    pass
            self.assertIs(caught.exception, close_error)
        self.assertEqual(len(closed), 2)

    def test_change_after_complete_validation_reheld_before_first_mutation(self):
        pin = self.record()
        self.fresh_times()
        verify = subject._verify
        def raced(*args, **kwargs):
            result = verify(*args, **kwargs)
            # Sorted namespace llvm is the first file; retain its bytes but
            # replace the physical file after the complete initial verification.
            file = self.files[1]
            raw = file.read_bytes()
            file.unlink()
            file.write_bytes(raw)
            return result
        with patch.object(subject, '_verify', side_effect=raced), patch.object(subject, '_set_mtime', side_effect=AssertionError('mutated replaced file')):
            with self.assertRaisesRegex(ValueError, 'CHANGED'):
                self.apply(pin)

    def test_actual_excluded_gitfile_old_directory_red_new_restore_green_and_unsafe_deny(self):
        gitfile = self.root / 'source-checkout/.git'
        gitfile.rmdir()  # The fixture created this empty physical directory.
        gitfile.write_bytes(b'gitdir: Z:/target-that-must-never-be-opened\n')
        # Replay only the exact former exclusion check against the actual file.
        with patch.object(subject, '_git_metadata', side_effect=lambda p: subject._directory(p.lstat())):
            with self.assertRaisesRegex(ValueError, 'DIRECTORY'):
                self.record()
        (self.root / subject.SIDECAR).unlink()
        pin = self.record()
        self.fresh_times()
        self.assertTrue(self.apply(pin)['timestampsApplied'])
        self.assertEqual(gitfile.read_bytes(), b'gitdir: Z:/target-that-must-never-be-opened\n')
        gitfile.unlink()
        os.link(self.files[0], gitfile)
        with self.assertRaisesRegex(ValueError, 'REGULAR'):
            self.apply(pin)
        gitfile.unlink()
        gitfile.write_bytes(b'x' * 65537)
        with self.assertRaisesRegex(ValueError, 'GIT_METADATA_BOUND'):
            self.apply(pin)
        # Model an actual Windows reparse attribute without requiring symlink
        # privilege; it must deny before any metadata target read can occur.
        info = gitfile.lstat()
        reparse = types.SimpleNamespace(st_mode=info.st_mode, st_nlink=1, st_file_attributes=0x400)
        with patch.object(Path, 'lstat', return_value=reparse):
            with self.assertRaisesRegex(ValueError, 'REGULAR'):
                subject._git_metadata(gitfile)


    def test_audit_reports_every_violation_with_path_check_nlink_and_namespace(self):
        os.link(self.files[0], self.root / 'llvm/alias')
        os.link(self.files[1], self.root / 'source-checkout/src/hard.exe')
        clean = subject.audit_links(self.root)
        self.assertEqual(clean['violationCount'], 4)
        rows = {row['path']: row for row in clean['violations']}
        self.assertEqual(sorted(rows), ['llvm/alias', 'llvm/tool.exe', 'source-checkout/src/hard.exe', 'source-checkout/src/input.cc'])
        for row in rows.values():
            self.assertEqual(row['checks'], ['nlink>1'])
            self.assertEqual(row['nlink'], 2)
            self.assertEqual(row['code'], 'REGULAR')
        self.assertEqual(rows['llvm/alias']['namespace'], 'llvm')
        self.assertEqual(rows['source-checkout/src/input.cc']['namespace'], 'source-checkout')
        self.assertEqual(clean['byCheck'], {'nlink>1': 4})
        self.assertEqual(clean['byNamespace'], {'llvm': 2, 'source-checkout': 2})
        self.assertEqual(clean['firstCode'], 'REGULAR')
        self.assertEqual(clean['firstPath'], 'llvm/alias')

    def test_audit_is_clean_for_a_valid_tree_and_ignores_excluded_outputs(self):
        (self.root / 'source-checkout/src/out/compiled.obj').write_bytes(b'x')
        os.link(self.root / 'source-checkout/src/out/compiled.obj', self.root / 'source-checkout/src/out/alias.obj')
        (self.root / 'source-checkout/.git/private').write_bytes(b'x')
        report = subject.audit_links(self.root)
        self.assertEqual((report['violationCount'], report['violations'], report['firstCode'], report['firstPath']), (0, [], None, None))
        self.assertEqual(report['missingNamespaces'], [])
        self.assertGreater(report['entries'], 8)

    def test_audit_caps_the_listing_but_counts_every_violation(self):
        for index in range(7):
            os.link(self.files[0], self.root / ('llvm/h%d' % index))
        report = subject.audit_links(self.root, cap=3)
        self.assertEqual((report['violationCount'], report['listed'], report['capped'], len(report['violations'])), (8, 3, True, 3))

    def test_audit_symlink_and_reparse_attribute_are_named_without_following(self):
        link = self.root / 'rust/link'
        try:
            link.symlink_to(self.files[0])
        except OSError:
            link = None  # Windows without symlink privilege: the attribute model below still runs.
        if link is not None:
            report = subject.audit_links(self.root)
            self.assertEqual(report['violations'][0]['path'], 'rust/link')
            self.assertIn('symlink', report['violations'][0]['checks'])
            link.unlink()
        real = Path.lstat
        target = self.root / 'gn'
        def fake(path, *args, **kwargs):
            info = real(path, *args, **kwargs)
            if path == target:
                return types.SimpleNamespace(st_mode=info.st_mode, st_nlink=1, st_size=0, st_file_attributes=0x410)
            if path == self.files[2]:
                return types.SimpleNamespace(st_mode=info.st_mode, st_nlink=1, st_size=0, st_file_attributes=0x420)
            return info
        with patch.object(Path, 'lstat', fake):
            report = subject.audit_links(self.root)
        rows = {row['path']: row for row in report['violations']}
        self.assertEqual(rows['gn']['checks'], ['reparse-point'])
        self.assertEqual(rows['gn']['code'], 'DIRECTORY')
        self.assertEqual(rows['runtime/empty']['checks'], ['reparse-point'])
        self.assertEqual(rows['runtime/empty']['attributes'], '0x420')

    def test_audit_names_and_missing_namespaces_and_excluded_git_identity(self):
        (self.root / 'llvm/caf\u00e9').write_bytes(b'one')
        (self.root / 'llvm/cafe\u0301').write_bytes(b'two')
        (self.root / 'llvm/aux.h').write_bytes(b'x')
        (self.root / 'custom-vs').rmdir()
        (self.root / 'source-checkout/nested').mkdir()
        os.link(self.files[0], self.root / 'source-checkout/nested/.git')
        report = subject.audit_links(self.root)
        self.assertEqual(report['missingNamespaces'], ['custom-vs'])
        checks = {row['path']: row['checks'] for row in report['violations']}
        self.assertEqual(checks['llvm/aux.h'], ['name:path'])
        self.assertEqual(checks['source-checkout/nested/.git'], ['nlink>1'])
        self.assertIn(['name:case_alias'], checks.values())

    def test_record_inputs_denial_names_the_offender_writes_the_records_file_and_no_sidecar(self):
        os.link(self.files[0], self.root / 'llvm/alias')
        os.link(self.files[1], self.root / 'runtime/alias2')
        with self.assertRaises(ValueError) as caught:
            self.record()
        self.assertEqual(str(caught.exception), 'CHECKPOINT_INPUTS_REGULAR')
        context = caught.exception.checkpoint_context
        self.assertEqual((context['stage'], context['code']), ('sidecar-record', 'SIDECAR_REGULAR'))
        self.assertEqual(context['paths'], 4)
        self.assertEqual(context['relativeName'], 'llvm/alias')
        self.assertEqual(context['relativeNameSha256'], hashlib.sha256(b'llvm/alias').hexdigest())
        self.assertFalse((self.root / subject.SIDECAR).exists())
        written = self.root / 'full-sdk-engine-checkpoint-seal-link-violations.json'
        report = json.loads(written.read_text())
        self.assertEqual(report['violationCount'], 4)
        self.assertIn('llvm/alias', [row['path'] for row in report['violations']])
        # The workflow's always() records upload must already cover this exact name.
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/windows-arm-full-sdk.yml').read_text()
        self.assertIn('.artifacts/windows-arm-full-sdk-*/full-sdk-engine-*.json', workflow)
        self.assertRegex(written.name, r'^full-sdk-engine-[a-z0-9-]+\.json$')
        # The stage wrapper's failure_context keeps the offender in the printed result.
        import compiled_checkpoint as sealed
        with self.assertRaises(ValueError) as wrapped:
            with sealed.stage('sidecar-record'):
                raise caught.exception
        shown = sealed.failure_context(wrapped.exception)
        self.assertEqual((shown['stage'], shown['code'], shown['relativeName'], shown['paths']),
                         ('sidecar-record', 'SIDECAR_REGULAR', 'llvm/alias', 4))

    def test_host_bytecode_is_seal_only_and_source_is_still_verified(self):
        cache = self.root / subject.HOST_PYTHON_LIB / 'encodings/__pycache__'
        cache.mkdir(parents=True)
        module = cache.parent / '__init__.py'
        module.write_bytes(b'original')
        bytecode = cache / '__init__.cpython-311.pyc'
        bytecode.write_bytes(b'generated')
        pin = self.record()
        self.assertNotIn(b'__pycache__', (self.root / subject.SIDECAR).read_bytes())
        with self.assertRaisesRegex(ValueError, 'HOST_CACHE'):
            self.apply(pin)
        bytecode.unlink()
        cache.rmdir()
        self.assertTrue(self.apply(pin)['timestampsApplied'])
        module.write_bytes(b'modified')
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            self.apply(pin)

    def test_host_cache_rejects_unexpected_payloads_and_missing_module(self):
        cache = self.root / subject.HOST_PYTHON_LIB / '__pycache__'
        cache.mkdir(parents=True)
        for name in ('os.exe', 'os.cpython-311.pyc', 'nested'):
            with self.subTest(name=name):
                item = cache / name
                item.write_bytes(b'payload')
                with self.assertRaisesRegex(ValueError, 'HOST_CACHE'):
                    self.record()
                item.unlink()
                (self.root / subject.SIDECAR).unlink(missing_ok=True)

    def test_chromium_bidi_npm_bin_shims_are_excluded_but_everything_else_stays_strict(self):
        bin_dir = self.root / subject.BIDI_BIN
        bin_dir.mkdir(parents=True)
        package = bin_dir.parent / 'tsc-pkg'
        package.mkdir()
        (package / 'tsc.js').write_bytes(b'kept package file'+bytes([10]))
        (bin_dir / 'tsc').write_bytes(b'shim')
        os.link(bin_dir / 'tsc', bin_dir / 'tsserver')  # stands in for the tarball symlinks
        self.assertEqual(subject.audit_links(self.root)['violationCount'], 0)
        before = self.record()
        rows = [json.loads(line) for line in (self.root / subject.SIDECAR).read_bytes().splitlines()]
        paths = [row.get('path') for row in rows]
        self.assertIn('source-checkout/src/third_party/chromium-bidi/node_modules/tsc-pkg/tsc.js', paths)
        self.assertFalse([item for item in paths if item and '/.bin' in item])
        self.assertIn(subject.BIDI_BIN, subject._identity(self.identity)['exclusions'])
        with self.assertRaisesRegex(ValueError, 'NAMESPACE'):
            subject._name(subject.BIDI_BIN + '/tsc')
        self.assertIsNotNone(before)
        # A sibling that is not the exact excluded directory is still audited.
        other = self.root / 'source-checkout/src/third_party/chromium-bidi/node_modules/pkg/.bin'
        other.mkdir(parents=True)
        (other / 'a').write_bytes(b'a')
        os.link(other / 'a', other / 'b')
        report = subject.audit_links(self.root)
        self.assertEqual((report['violationCount'], report['firstCode']), (2, 'REGULAR'))
        self.assertTrue(all('/pkg/.bin/' in row['path'] for row in report['violations']))
        # The excluded directory itself must still be a plain directory.
        import shutil
        shutil.rmtree(other.parent)
        shutil.rmtree(bin_dir)
        (self.root / subject.BIDI_BIN).write_bytes(b'not a directory')
        self.assertEqual(subject.audit_links(self.root)['violations'][0]['checks'], ['not-directory'])

    def stderr_of(self, action):
        import contextlib
        import io
        buffer = io.StringIO()
        with contextlib.redirect_stderr(buffer):
            try:
                action()
            except ValueError as error:
                return str(error), buffer.getvalue()
        return None, buffer.getvalue()

    def test_continuation_tree_missing_post_source_names_is_reported_by_name_and_mutates_nothing(self):
        # Run 44633550604: the source-phase restore ran before the post-source jobs had re-created the llvm, rust,
        # runtime and other namespaces, so the sealed sidecar named files the fresh tree did not have yet.
        extra = self.root / 'rust/lib.rlib'
        extra.write_bytes(b'rust data')
        pin = self.record()
        self.fresh_times()
        extra.unlink()
        self.files[1].unlink()
        with patch.object(subject, '_set_mtime', side_effect=AssertionError('mutation before the tree was complete')):
            code, err = self.stderr_of(lambda: self.apply(pin))
        self.assertEqual(code, 'CHECKPOINT_INPUTS_NAME_SET')
        self.assertIn('first mismatch at entry', err)
        self.assertIn('0 names only in the tree, 2 only in the sidecar', err)
        self.assertIn('only in sidecar: file rust/lib.rlib', err)
        self.assertIn('only in sidecar: file llvm/tool.exe', err)

    def test_extra_tree_name_is_reported_as_only_in_the_tree(self):
        pin = self.record()
        self.fresh_times()
        (self.root / 'siso/extra.bin').write_bytes(b'x')
        code, err = self.stderr_of(lambda: self.apply(pin))
        self.assertEqual(code, 'CHECKPOINT_INPUTS_NAME_SET')
        self.assertIn('1 names only in the tree, 0 only in the sidecar', err)
        self.assertIn('only in tree: file siso/extra.bin', err)

    def test_restore_verify_reports_every_changed_file_before_denying_and_never_retimes(self):
        pin = self.record()
        self.fresh_times()
        self.files[0].write_bytes(b'regenerated A\n')
        self.files[1].write_bytes(b'regenerated B\n')
        with patch.object(subject, '_set_mtime', side_effect=AssertionError('mutation before full validation')):
            code, err = self.stderr_of(lambda: self.apply(pin))
        self.assertEqual(code, 'CHECKPOINT_INPUTS_BYTES')
        self.assertIn('2 files differ from the sidecar', err)
        self.assertIn('changed: llvm/tool.exe', err)
        self.assertIn('changed: source-checkout/src/input.cc', err)

    def test_acquisition_logs_are_name_checked_but_not_byte_checked_or_retimed_on_restore(self):
        logs = self.root / 'source-checkout/acquisition-logs'
        logs.mkdir()
        log = logs / 'chromium-4.stderr.log'
        log.write_bytes(b'Resolving deltas: 100% (104140/104140)\n')
        os.utime(log, ns=(self.ns, self.ns))
        pin = self.record()
        self.fresh_times()
        # A new run writes different progress text with a different size and a newer time.
        log.write_bytes(b'Resolving deltas: 100% (98205/98205), done.\n')
        stamp = log.stat().st_mtime_ns
        result = self.apply(pin)
        self.assertEqual(result['files'], 3)  # retimed files; the exempt log is neither hashed nor retimed
        self.assertEqual(log.read_bytes(), b'Resolving deltas: 100% (98205/98205), done.\n')
        self.assertEqual(log.stat().st_mtime_ns, stamp)
        self.assertTrue(all(file.stat().st_mtime_ns == self.ns for file in self.files))
        # The exemption is names only: a missing or extra log is still a NAME_SET denial,
        # and nothing outside the log directory gets the exemption.
        (logs / 'chromium-5.stderr.log').write_bytes(b'new step')
        with self.assertRaisesRegex(ValueError, 'NAME_SET'):
            self.apply(pin)
        (logs / 'chromium-5.stderr.log').unlink()
        self.files[0].write_bytes(b'regenerated A\n')
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            self.apply(pin)
        # The seal-side verification never uses the exemption.
        header = subject._identity(self.identity)
        guard = subject._Guard(self.root, header, self.clock, self.fence)
        self.files[0].write_bytes(b'fixed source\n')
        os.utime(self.files[0], ns=(self.ns, self.ns))
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            subject._verify(guard, header, pin)

    def test_restore_keeps_fresh_cache_and_only_authenticates_cef_comment_date_changes(self):
        cache = self.root / subject.POWERSHELL_CACHE
        cef_api = self.root / subject.CEF_API_UNTRACKED
        cache.parent.mkdir(parents=True)
        cef_api.parent.mkdir(parents=True)
        prior = (b'{"hashes":{"999998":{"comment": "Next version last updated November 14, 2023.",'
                 b'"windows":"original"}}}\n')
        cache.write_bytes(b'old module paths')
        cef_api.write_bytes(prior)
        os.utime(cef_api, ns=(self.ns, self.ns))
        pin = self.record()
        self.fresh_times()
        cache.write_bytes(b'new discovery cache')
        fresh = prior.replace(b'November 14, 2023', b'December 06, 2026')
        cef_api.write_bytes(fresh)
        stamps = [path.stat().st_mtime_ns for path in (cache, cef_api)]
        self.assertEqual(self.apply(pin)['files'], len(self.files))
        self.assertEqual(cef_api.read_bytes(), fresh)
        self.assertEqual([path.stat().st_mtime_ns for path in (cache, cef_api)], stamps)

        # A source change mixed with the date change cannot match the old digest.
        self.fresh_times()
        cef_api.write_bytes(fresh.replace(b'original', b'modified'))
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            self.apply(pin)
        self.assertTrue(all(path.stat().st_mtime_ns == self.ns + 10**9 for path in self.files))

    def test_restore_keeps_fresh_gcs_entries_only_when_the_same_checkouts_are_reordered(self):
        entries = self.root / subject.GCS_ENTRIES
        sealed = {'src': {'src/third_party/node/linux': ['node-linux-x64.tar.gz']},
                  'src/third_party/angle': {'third_party/angle/tools/x': ['a.tar', 'b.tar']},
                  'src/v8': {'v8/tools/y': ['c.tar']}}
        write = lambda value, newline=b'\n': entries.write_bytes(json.dumps(value, indent=2).encode().replace(b'\n', newline))
        reordered = {key: sealed[key] for key in ('src/v8', 'src', 'src/third_party/angle')}
        record = lambda: ((self.root / subject.SIDECAR).unlink(missing_ok=True), self.record())[1]
        for newline in (b'\n', b'\r\n'):
            write(sealed, newline)
            os.utime(entries, ns=(self.ns, self.ns))
            pin = record()
            self.fresh_times()
            write(reordered, newline)
            fresh, stamp = entries.read_bytes(), entries.stat().st_mtime_ns
            self.assertEqual(self.apply(pin)['files'], len(self.files))
            self.assertEqual((entries.read_bytes(), entries.stat().st_mtime_ns), (fresh, stamp))

            # The same bookkeeping in another spelling, a changed object, a changed inner order, a missing
            # checkout or a duplicated key is a real difference: nothing but the top-level order is forgiven.
            changed = dict(reordered, **{'src/v8': {'v8/tools/y': ['d.tar']}})
            inner = dict(reordered, **{'src/third_party/angle': {'third_party/angle/tools/x': ['b.tar', 'a.tar']}})
            for raw in (json.dumps(reordered, indent=2, sort_keys=False).encode().replace(b'\n', newline) + newline,
                        json.dumps(reordered).encode(),
                        json.dumps(changed, indent=2).encode().replace(b'\n', newline),
                        json.dumps(inner, indent=2).encode().replace(b'\n', newline),
                        json.dumps({key: reordered[key] for key in ('src/v8', 'src')}, indent=2).encode(),
                        b'{"src": 1, "src": 1, "src/v8": 2}', b'not json'):
                self.fresh_times()
                entries.write_bytes(raw)
                with self.subTest(raw=raw[:40]), self.assertRaisesRegex(ValueError, 'BYTES'):
                    self.apply(pin)
            write(sealed, newline)
            os.utime(entries, ns=(self.ns, self.ns))
        # Only this one path has the allowance, and only on restore.
        other = self.root / 'source-checkout/src/.gcs_entries'
        write(sealed)
        os.utime(entries, ns=(self.ns, self.ns))
        other.write_bytes(entries.read_bytes())
        os.utime(other, ns=(self.ns, self.ns))
        pin = record()
        self.fresh_times()
        other.write_bytes(json.dumps(reordered, indent=2).encode())
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            self.apply(pin)
        other.write_bytes(entries.read_bytes())
        os.utime(other, ns=(self.ns, self.ns))
        write(reordered)
        header = subject._identity(self.identity)
        guard = subject._Guard(self.root, header, self.clock, self.fence)
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            subject._verify(guard, header, pin)

    def cipd_slots(self, layout, root=subject.CIPD_PKGS):
        # layout: {slot: instance id}; each slot holds its instance directory with an empty .cipdpkg and _current.txt.
        pkgs = self.root / root
        if pkgs.exists():
            import shutil
            shutil.rmtree(pkgs)
        for slot, instance in layout.items():
            (pkgs / str(slot) / instance / '.cipdpkg').mkdir(parents=True)
            (pkgs / str(slot) / instance / '.cipdpkg/manifest.json').write_bytes(b'{"instance":"' + instance.encode() + b'"}')
            (pkgs / str(slot) / '_current.txt').write_bytes(instance.encode())

    def test_nested_depot_tools_cipd_slots_restore_without_ignoring_package_payloads(self):
        roots = subject.CIPD_PKGS_ROOTS[1:]
        payloads = []
        for root in roots:
            self.cipd_slots({4: 'same-instance-a', 5: 'same-instance-b'}, root)
            payload = self.root / root.rsplit('/.cipd/', 1)[0] / 'tool.exe'
            payload.write_bytes(b'installed executable payload')
            os.utime(payload, ns=(self.ns, self.ns))
            payloads.append(payload)
        pin = self.record()
        rows = [json.loads(line) for line in (self.root / subject.SIDECAR).read_bytes().splitlines()]
        self.assertTrue(set(roots).issubset(rows[0]['exclusions']))
        self.assertFalse([row for row in rows if any(str(row.get('path', '')).startswith(root + '/') for root in roots)])
        self.fresh_times()
        snapshots = {}
        for root in roots:
            self.cipd_slots({4: 'same-instance-b', 5: 'same-instance-a', 8: 'extra-instance'}, root)
            snapshots.update({file: (file.read_bytes(), file.stat().st_mtime_ns)
                              for file in (self.root / root).rglob('*') if file.is_file()})
        result = self.apply(pin)
        self.assertEqual(result['files'], 5)
        self.assertEqual(snapshots, {file: (file.read_bytes(), file.stat().st_mtime_ns) for file in snapshots})
        payloads[0].write_bytes(b'changed executable payload')
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            self.apply(pin)

    def test_each_exact_cipd_root_is_excluded_but_its_directory_identity_stays_audited(self):
        import shutil
        for root in subject.CIPD_PKGS_ROOTS:
            with self.subTest(root=root):
                self.cipd_slots({1: 'instance-a'}, root)
                for suffix in ('', '/1', '/1/instance-a/.cipdpkg/manifest.json'):
                    with self.assertRaisesRegex(ValueError, 'NAMESPACE'):
                        subject._name(root + suffix)
                subject._name(root + '2/1')
                self.assertEqual(subject.audit_links(self.root)['violationCount'], 0)
                shutil.rmtree(self.root / root)
                (self.root / root).write_bytes(b'not a directory')
                self.assertEqual(subject.audit_links(self.root)['violations'][0]['checks'], ['not-directory'])
                (self.root / root).unlink()

    def test_cipd_pkgs_slot_numbering_swap_between_acquisitions_restores_without_touching_the_fresh_pkgs(self):
        # Runs 45226927056..45253778895: the same pinned CIPD instance ids landed in different .cipd/pkgs/<slot>
        # directories on the sealed tree and on a fresh acquisition (96 names only on each side, NAME_SET).
        (self.root / 'source-checkout/.cipd').mkdir()
        (self.root / 'source-checkout/.cipd/bin.txt').write_bytes(b'kept cipd file')
        self.cipd_slots({12: 'UB3hiL4vCifYE_0MXYJmntCZUrhE2NTDr4-zIAgqOz8C', 13: 'z4AuegxVH2KJS6heF4IWjKUm_JdQxTFul0dqZUiYir4C'})
        pin = self.record()
        rows = [json.loads(line) for line in (self.root / subject.SIDECAR).read_bytes().splitlines()]
        self.assertFalse([row for row in rows if '.cipd/pkgs' in str(row.get('path'))])
        self.assertIn('source-checkout/.cipd/bin.txt', [row.get('path') for row in rows])
        self.assertIn(subject.CIPD_PKGS, rows[0]['exclusions'])
        self.fresh_times()
        # The fresh acquisition numbers the slots the other way round, with different _current.txt bytes and even an extra slot.
        self.cipd_slots({12: 'z4AuegxVH2KJS6heF4IWjKUm_JdQxTFul0dqZUiYir4C', 13: 'UB3hiL4vCifYE_0MXYJmntCZUrhE2NTDr4-zIAgqOz8C', 14: 'extra-instance'})
        before = sorted(str(item.relative_to(self.root)) for item in (self.root / subject.CIPD_PKGS).rglob('*'))
        stamps = {item: item.stat().st_mtime_ns for item in (self.root / subject.CIPD_PKGS).rglob('*') if item.is_file()}
        result = self.apply(pin)
        self.assertEqual(result['files'], 4)  # the three inputs and the checked .cipd file; nothing under pkgs
        self.assertTrue(all(file.stat().st_mtime_ns == self.ns for file in self.files))
        # Nothing under pkgs is read, retimed, created or removed: CIPD's own slot numbering stays coherent.
        self.assertEqual(before, sorted(str(item.relative_to(self.root)) for item in (self.root / subject.CIPD_PKGS).rglob('*')))
        self.assertEqual(stamps, {item: item.stat().st_mtime_ns for item in stamps})
        self.assertEqual((self.root / subject.CIPD_PKGS / '12/_current.txt').read_bytes(), b'z4AuegxVH2KJS6heF4IWjKUm_JdQxTFul0dqZUiYir4C')
        # Everything beside pkgs stays strict: a changed byte, a missing or an extra name next to it still denies.
        (self.root / 'source-checkout/.cipd/bin.txt').write_bytes(b'regenerated')
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            self.apply(pin)
        (self.root / 'source-checkout/.cipd/bin.txt').write_bytes(b'kept cipd file')
        os.utime(self.root / 'source-checkout/.cipd/bin.txt', ns=(self.ns, self.ns))
        (self.root / 'source-checkout/.cipd/extra.txt').write_bytes(b'x')
        with self.assertRaisesRegex(ValueError, 'NAME_SET'):
            self.apply(pin)

    def test_cipd_pkgs_exclusion_is_exact_and_the_directory_itself_stays_a_plain_directory(self):
        self.cipd_slots({1: 'instance-a'})
        os.link(self.root / subject.CIPD_PKGS / '1/_current.txt', self.root / subject.CIPD_PKGS / '1/_alias.txt')
        self.assertEqual(subject.audit_links(self.root)['violationCount'], 0)
        for name in ('', '/1', '/1/_current.txt', '/1/instance-a/.cipdpkg'):
            with self.assertRaisesRegex(ValueError, 'NAMESPACE'):
                subject._name(subject.CIPD_PKGS + name)
        # Look-alike names are audited and hashed like any other path.
        subject._name('source-checkout/.cipd/pkgs2/1')
        subject._name('source-checkout/src/.cipd/pkgs/1')
        other = self.root / 'source-checkout/src/.cipd/pkgs'
        other.mkdir(parents=True)
        (other / 'a').write_bytes(b'a')
        os.link(other / 'a', other / 'b')
        report = subject.audit_links(self.root)
        self.assertEqual((report['violationCount'], report['firstCode']), (2, 'REGULAR'))
        import shutil
        shutil.rmtree(self.root / 'source-checkout/src/.cipd')
        shutil.rmtree(self.root / subject.CIPD_PKGS)
        (self.root / subject.CIPD_PKGS).write_bytes(b'not a directory')
        self.assertEqual(subject.audit_links(self.root)['violations'][0]['checks'], ['not-directory'])

    def test_held_sidecar_reads_avoid_repeating_the_tree_walk_fence(self):
        for i in range(64):
            (self.root / 'llvm' / f'fixture-{i}').write_bytes(b'input')
        pin = self.record()
        header = subject._identity(self.identity)

        def verify():
            self.calls = 0
            guard = subject._Guard(self.root, header, self.clock, self.fence)
            rows = subject._verify(guard, header, pin, workers=1)
            return rows, self.calls

        with patch.object(subject, 'SHARED_CHECK_INTERVAL', 0):
            baseline, repeated = verify()
        with patch.object(subject, 'SHARED_CHECK_INTERVAL', 60):
            actual, bounded = verify()
        self.assertEqual(actual, baseline)
        self.assertGreaterEqual(repeated - bounded, 64)
        self.assertGreaterEqual(bounded, len(actual))

    def test_apply_reads_every_file_once_and_proves_the_rest_by_metadata(self):
        pin = self.record()
        self.fresh_times()
        real = subject._hash
        calls = []
        def counting(path, guard, expected=None, timestamp=False, content=True):
            calls.append((path.name, content, timestamp))
            return real(path, guard, expected, timestamp, content)
        with patch.object(subject, '_hash', counting):
            result = self.apply(pin)
        self.assertEqual(result['files'], 3)
        self.assertEqual(sorted(name for name, content, _ in calls if content), ['empty', 'input.cc', 'tool.exe'])
        self.assertEqual(sorted(name for name, content, stamp in calls if not content and stamp), ['empty', 'input.cc', 'tool.exe'])
        self.assertEqual(len(calls), 6)
        self.assertTrue(all(file.stat().st_mtime_ns == self.ns for file in self.files))

    def test_metadata_mutation_pass_still_denies_a_file_changed_after_the_verify(self):
        pin = self.record()
        self.fresh_times()
        verify = subject._verify
        def raced(*args, **kwargs):
            result = verify(*args, **kwargs)
            if kwargs.get('label') == 'verify-restore':
                # Sorted namespace llvm is the first file the mutation pass reaches.
                self.files[1].write_bytes(b'late write')
            return result
        with patch.object(subject, '_verify', side_effect=raced), patch.object(subject, '_set_mtime', side_effect=AssertionError('mutated a changed file')):
            with self.assertRaisesRegex(ValueError, 'CHANGED'):
                self.apply(pin)

    def many_files(self, count=300):
        for index in range(count):
            directory = self.root / 'source-checkout/src' / ('d%d' % (index % 7))
            directory.mkdir(exist_ok=True)
            (directory / ('f%03d.txt' % index)).write_bytes((b'x%d' % index) * (index % 13))
        (self.root / 'rust').mkdir(exist_ok=True)
        (self.root / 'rust/big.bin').write_bytes(bytes(range(256)) * 20)
        (self.root / 'rust/zero.bin').write_bytes(b'')

    def sidecar_bytes(self):
        return (self.root / subject.SIDECAR).read_bytes()

    def test_parallel_record_and_verify_equal_serial_byte_for_byte(self):
        self.many_files()
        with patch.object(subject, 'HASH_CHUNK', 64):
            serial = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=1)
            serial_raw = self.sidecar_bytes()
            (self.root / subject.SIDECAR).unlink()
            parallel = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=8)
            self.assertEqual(serial, parallel)
            self.assertEqual(serial_raw, self.sidecar_bytes())
            header = subject._identity(self.identity)
            results = []
            for workers in (1, 8):
                guard = subject._Guard(self.root, header, self.clock, self.fence)
                results.append(subject._verify(guard, header, parallel['sidecar'], workers=workers))
            self.assertEqual(results[0], results[1])
            self.assertGreater(len(results[0]), 300)

    def test_scrambled_worker_completion_order_keeps_rows_in_walk_order(self):
        self.many_files(60)
        serial = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=1)
        serial_raw = self.sidecar_bytes()
        (self.root / subject.SIDECAR).unlink()
        real = subject._hash
        def slow(path, guard, expected=None, timestamp=False, content=True):
            time.sleep(0.02 if hash(path.name) % 3 == 0 else 0)
            return real(path, guard, expected, timestamp, content)
        with patch.object(subject, '_hash', slow):
            parallel = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=8)
        self.assertEqual(serial, parallel)
        self.assertEqual(serial_raw, self.sidecar_bytes())

    def test_parallel_apply_reports_every_changed_file_and_serial_gives_the_same_code(self):
        self.many_files(50)
        pin = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=1)['sidecar']
        self.fresh_times()
        changed = ['source-checkout/src/d1/f001.txt', 'source-checkout/src/d3/f010.txt', 'rust/big.bin']
        for name in changed:
            path = self.root / name
            path.write_bytes(path.read_bytes() + b'!')
        for workers in (1, 8):
            err = io.StringIO()
            with contextlib.redirect_stderr(err), patch.object(subject, '_set_mtime', side_effect=AssertionError('mutated')):
                with self.assertRaisesRegex(ValueError, 'CHECKPOINT_INPUTS_BYTES'):
                    subject.apply_inputs(self.root, self.identity, pin, self.clock, self.fence, workers=workers)
            text = err.getvalue()
            self.assertIn('%d files differ' % len(changed), text)
            for name in changed:
                self.assertIn('changed: ' + name, text)

    def test_worker_deadline_or_fence_failure_fails_the_call_and_joins_every_thread(self):
        self.many_files(200)
        pin = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=1)['sidecar']
        self.fresh_times()
        main = threading.get_ident()
        before = threading.active_count()
        for kind in ('deadline', 'fence'):
            state = dict(count=0)
            def remaining():
                if threading.get_ident() != main:
                    state['count'] += 1
                    if kind == 'deadline' and state['count'] > 20:
                        return 0
                return 600
            def fence():
                if kind == 'fence' and threading.get_ident() != main:
                    state['count'] += 1
                    if state['count'] > 20:
                        raise RuntimeError('owner retired')
            clock = types.SimpleNamespace(remaining=remaining)
            with patch.object(subject, 'SHARED_CHECK_INTERVAL', 0), patch.object(subject, '_set_mtime', side_effect=AssertionError('mutated')):
                with self.assertRaises((ValueError, RuntimeError)) as caught:
                    subject.apply_inputs(self.root, self.identity, pin, clock, fence, workers=8)
            self.assertIn('DEADLINE' if kind == 'deadline' else 'owner retired', str(caught.exception))
            self.assertEqual(threading.active_count(), before)

    def test_worker_hash_error_cancels_outstanding_and_leaks_no_thread(self):
        self.many_files(200)
        pin = subject.record_inputs(self.root, self.identity, self.clock, self.fence, workers=1)['sidecar']
        self.fresh_times()
        real = subject._hash
        before = threading.active_count()
        def broken(path, guard, expected=None, timestamp=False, content=True):
            if content and path.name == 'f005.txt':
                raise ValueError('CHECKPOINT_INPUTS_OPEN')
            return real(path, guard, expected, timestamp, content)
        with patch.object(subject, '_hash', broken):
            with self.assertRaisesRegex(ValueError, 'CHECKPOINT_INPUTS_OPEN'):
                subject.apply_inputs(self.root, self.identity, pin, self.clock, self.fence, workers=8)
        self.assertEqual(threading.active_count(), before)

    def test_worker_count_env_and_default(self):
        with patch.dict(os.environ, {subject.HASH_WORKERS_ENV: '1'}):
            self.assertEqual(subject._worker_count(), 1)
        with patch.dict(os.environ, {subject.HASH_WORKERS_ENV: '5'}):
            self.assertEqual(subject._worker_count(), 5)
        with patch.dict(os.environ, {subject.HASH_WORKERS_ENV: ''}):
            self.assertTrue(4 <= subject._worker_count() <= 16)


class SealProgressTests(CheckpointInputTests):
    def setUp(self):
        super().setUp()
        self.addCleanup(subject.PROGRESS.disable)

    def beat(self):
        return json.loads((self.root / subject.PROGRESS_FILE).read_bytes())

    def test_disabled_progress_is_inert(self):
        self.assertFalse(subject.PROGRESS.enabled)
        with patch.object(subject.time, 'monotonic', side_effect=AssertionError('clock read')):
            subject.PROGRESS.tick(1, 1, 1)
            subject.PROGRESS.stage('x')
        self.assertFalse((self.root / subject.PROGRESS_FILE).exists())

    def test_record_inputs_heartbeats_stages_timings_and_file_record(self):
        import io
        from contextlib import redirect_stderr
        subject.PROGRESS.enable(self.root, interval=0, thread=False)
        err = io.StringIO()
        with redirect_stderr(err):
            self.record()
            subject.PROGRESS.final('sealed')
        beat = self.beat()
        self.assertEqual(beat['kind'], subject.PROGRESS_KIND)
        self.assertEqual(beat['outcome'], 'sealed')
        names = [row['name'] for row in beat['stages']]
        self.assertEqual(names, ['link-audit', 'record-walk-hash'])
        walk = beat['stages'][1]
        self.assertEqual((walk['files'], walk['bytes']), (3, 24))
        self.assertGreaterEqual(walk['entries'], 8)
        self.assertTrue(all(type(row['seconds']) is float for row in beat['stages']))
        lines = [line for line in err.getvalue().splitlines() if line.startswith('seal-progress ')]
        self.assertGreaterEqual(len(lines), 6)
        self.assertTrue(all(json.loads(line[len('seal-progress '):])['kind'] == subject.PROGRESS_KIND for line in lines))
        self.assertFalse((self.root / (subject.PROGRESS_FILE + '.tmp')).exists())

    def test_restore_six_hours_fits_engine_output_budget_and_keeps_full_snapshots(self):
        import io
        from contextlib import redirect_stderr
        err = io.StringIO()
        progress = subject.PROGRESS
        with redirect_stderr(err), patch.object(subject.time, 'monotonic', return_value=0) as now:
            progress.enable(self.root, restore=True, thread=False)
            progress.stage('verify-restore')
            progress.tick(1198023, 1100840, 29154980267)
            progress.stage('apply-timestamps', total_entries=1100795)
            for index in range(1, 721):
                now.return_value = index * 30
                progress.tick(1051566, 1051566, 0)
                progress.emit('heartbeat')
            snapshot = json.loads((self.root / subject.RESTORE_PROGRESS_FILE).read_bytes())
            self.assertEqual(snapshot['stages'][0]['bytes'], 29154980267)
            self.assertEqual(snapshot['totalEntries'], 1100795)
            progress.final('restored')
        lines = err.getvalue().splitlines()
        self.assertEqual(len(lines), 723)
        self.assertLess(len(err.getvalue().replace(chr(10), chr(13) + chr(10)).encode()), 96 * 1024)
        self.assertEqual(json.loads(lines[-2].removeprefix('restore-progress '))['entries'], 1051566)
        self.assertEqual(json.loads(lines[-1].removeprefix('restore-progress '))['outcome'], 'restored')

    def test_tick_is_rate_limited_and_final_flushes_last_state(self):
        subject.PROGRESS.enable(self.root, interval=3600, thread=False)
        subject.PROGRESS.stage('record-walk-hash', total_entries=10)
        seq = self.beat()['seq']
        for index in range(100):
            subject.PROGRESS.tick(index, index, index * 2)
        self.assertEqual(self.beat()['seq'], seq)  # inside the interval: no emission
        subject.PROGRESS.final('failed:deadline')
        final = self.beat()
        self.assertEqual((final['reason'], final['outcome']), ('final', 'failed:deadline'))
        self.assertEqual(final['stages'][0]['entries'], 99)

    def test_daemon_thread_beats_while_the_main_thread_is_stuck(self):
        import time
        subject.PROGRESS.enable(self.root, interval=0.05)
        subject.PROGRESS.stage('pack')
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and self.beat()['seq'] < 3:
            time.sleep(0.05)
        beat = self.beat()
        self.assertGreaterEqual(beat['seq'], 3)
        self.assertEqual((beat['stage'], beat['reason']), ('pack', 'heartbeat'))

    def test_verify_without_collect_returns_no_signatures_and_apply_still_does(self):
        pin = self.record()
        header = subject._identity(dict(image=self.identity['image'], sourceId=self.identity['sourceId'],
                                        producerSha256='a' * 64, sourceDateEpoch=self.identity['sourceDateEpoch']))
        guard = subject._Guard(self.root, header, self.clock, self.fence)
        self.assertEqual(subject._verify(guard, header, pin, collect=False), [])
        self.assertEqual(len(subject._verify(guard, header, pin)), 3)

    def test_metadata_only_verify_hashes_nothing_but_still_catches_name_size_and_mtime_drift(self):
        pin = self.record()
        header = subject._identity(dict(image=self.identity['image'], sourceId=self.identity['sourceId'],
                                        producerSha256='a' * 64, sourceDateEpoch=self.identity['sourceDateEpoch']))
        guard = subject._Guard(self.root, header, self.clock, self.fence)
        kwargs = dict(require_mtime=True, collect=False, content=False)
        with patch.object(subject, '_hash', side_effect=AssertionError('hashed')):
            self.assertEqual(subject._verify(guard, header, pin, **kwargs), [])
        file = self.files[1]
        raw, stamp = file.read_bytes(), file.stat().st_mtime_ns
        file.write_bytes(raw + b'x')
        os.utime(file, ns=(stamp, stamp))
        with self.assertRaisesRegex(ValueError, 'BYTES'):
            subject._verify(subject._Guard(self.root, header, self.clock, self.fence), header, pin, **kwargs)
        file.write_bytes(raw)
        os.utime(file, ns=(stamp + 10**9, stamp + 10**9))
        with self.assertRaisesRegex(ValueError, 'MTIME'):
            subject._verify(subject._Guard(self.root, header, self.clock, self.fence), header, pin, **kwargs)
        os.utime(file, ns=(stamp, stamp))
        (self.root / 'llvm' / 'extra.txt').write_bytes(b'new')
        with self.assertRaisesRegex(ValueError, 'NAME_SET|ROW'):
            subject._verify(subject._Guard(self.root, header, self.clock, self.fence), header, pin, **kwargs)

    def test_root_swap_is_still_caught_after_resolve_throttle(self):
        header = subject._identity(dict(image=self.identity['image'], sourceId=self.identity['sourceId'],
                                        producerSha256='a' * 64, sourceDateEpoch=self.identity['sourceDateEpoch']))
        guard = subject._Guard(self.root, header, self.clock, self.fence)
        guard.check()
        moved = self.root.with_name('moved-away')
        self.root.rename(moved)
        self.root.mkdir()
        with self.assertRaises(ValueError):
            guard.check()
        with self.assertRaises(ValueError):
            guard.check()  # sticky failure


if __name__ == '__main__':
    unittest.main()
