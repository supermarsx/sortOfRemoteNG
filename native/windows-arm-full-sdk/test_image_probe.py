"""Evidence-only runtime source observations; no DLL is loaded or executed."""
import copy
import hashlib
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import image_probe as subject


class RuntimeSourceObservationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.paths = [Path(self.temp.name) / ('runtime-%d.dll' % i) for i in range(17)]
        self.pe = dict(machine=34404, version=dict(fileVersion=[14, 52, 1, 0]),
                       imports=['kernel32.dll'], delayImports=[])
        rows = []
        for i, path in enumerate(self.paths):
            raw = ('fixture-%d' % i).encode()
            path.write_bytes(raw)
            rows.append(dict(source=str(path), destination='runtime/x64/%s' % path.name,
                             bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest(), sourceNlink=1,
                             machine=34404, fileVersion='14.52.1.0', imports=['kernel32.dll'], delayImports=[]))
        self.profile = {'runtime17': {'rows': rows}}

    def observe(self):
        # The pipeline's PE reader is a parser. Assert that source observation
        # cannot dispatch even a subprocess while parsing these local fixtures.
        with patch.object(subject.extract, 'pe_metadata', return_value=copy.deepcopy(self.pe)), \
             patch.object(subject.subprocess, 'run', side_effect=AssertionError('execution forbidden')):
            return subject.runtime_sources(self.profile)

    def test_exact_seventeen_file_hashes_and_metadata_are_observations_only(self):
        result = self.observe()
        self.assertTrue(result['allEqual'])
        self.assertEqual(len(result['rows']), 17)
        for key in ('executed', 'admits', 'sdkBuilt', 'nativeAcceptance'):
            self.assertIs(result[key], False)
        self.assertNotIn('raw', result['rows'][0])

    def test_changed_missing_or_malformed_runtime_never_matches_the_pin(self):
        self.paths[0].write_bytes(b'changed source')
        self.paths[1].unlink()
        self.profile['runtime17']['rows'][2]['machine'] = 43620
        result = self.observe()
        self.assertFalse(result['allEqual'])
        self.assertFalse(result['rows'][0]['sizeAndHashEqual'])
        self.assertFalse(result['rows'][1]['present'])
        self.assertFalse(result['rows'][2]['metadataEqual'])
        with patch.object(subject.extract, 'pe_metadata', side_effect=ValueError('bad PE')):
            result = subject.runtime_sources(self.profile)
        self.assertFalse(result['allEqual'])
        self.assertEqual(result['rows'][0]['metadataError'], 'ValueError')

    def test_missing_or_duplicate_pin_is_not_an_alias_for_a_complete_set(self):
        self.profile['runtime17']['rows'][0]['source'] = str(self.paths[1])
        with self.assertRaisesRegex(ValueError, 'RUNTIME17_PIN_SET'):
            self.observe()
        self.profile['runtime17']['rows'].pop()
        with self.assertRaisesRegex(ValueError, 'RUNTIME17_PIN_SET'):
            self.observe()

    def test_file_identity_change_during_a_held_read_is_a_factual_failure(self):
        real = subject.os.fstat
        calls = 0
        def raced(fd):
            nonlocal calls
            calls += 1
            info = real(fd)
            if calls != 2:
                return info
            return types.SimpleNamespace(**{key: getattr(info, key) + (1 if key == 'st_mtime_ns' else 0)
                                            for key in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns',
                                                        'st_nlink', 'st_ctime_ns', 'st_mode')})
        with patch.object(subject.os, 'fstat', side_effect=raced):
            result = self.observe()
        self.assertFalse(result['allEqual'])
        self.assertFalse(result['rows'][0]['stableHeldIdentity'])
        self.assertFalse(result['rows'][0]['sizeAndHashEqual'])
