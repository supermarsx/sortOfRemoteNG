"""Exact inverse of the Mac owned-source changes, newest first.

-2. mac_resume_cost_inverse.json: no second snapshot without writes and no second walk without reads.
-1. mac_cipd_canonical_inverse.json: CIPD pkgs/<N> and sentinel canonicalization on Mac.
0. mac_lean_cache_inverse.json: streamed cache, text keys and the no-copy postcheck view.
1. mac_framework_partial_inverse.json: a framework tree with no alias is a valid time-cut state.
2. mac_source_reuse_inverse.json: digest reuse and the 5400 s budget.
Pairs are (current text, previous text); every current text must occur exactly once. Fixtures load
this file by path because they run isolated (-I) and cannot import siblings.
"""
import json
import hashlib
from pathlib import Path

_HERE = Path(__file__).parent
_BUDGET = json.loads((_HERE / 'resume_budget_inverse.json').read_text(encoding='utf8'))['archive']
_RESUME = json.loads((_HERE / 'mac_resume_cost_inverse.json').read_text(encoding='utf8'))['archive']
_CIPD = json.loads((_HERE / 'mac_cipd_canonical_inverse.json').read_text(encoding='utf8'))['archive']
_LEAN = json.loads((_HERE / 'mac_lean_cache_inverse.json').read_text(encoding='utf8'))['archive']
_FRAMEWORK = json.loads((_HERE / 'mac_framework_partial_inverse.json').read_text(encoding='utf8'))['archive']
_REUSE = json.loads((_HERE / 'mac_source_reuse_inverse.json').read_text(encoding='utf8'))['archive']


def before_avf_compatibility(raw, filename):
    """Closed whole-file test DATA rewind of the AVFoundation source-scope layer."""
    import json as _json
    if filename == 'scripts/lib/cef-checkpoint-archive.py':
        spec = json.loads((_HERE / 'mac_output_budget_inverse.json').read_text(encoding='utf-8'))
        value = raw.encode() if isinstance(raw, str) else raw
        if hashlib.sha256(value).hexdigest() == spec['current']:
            assert spec['current'] == 'aaa087de54d893fda5ce0f246fe9d0f4c2890fbd0d446f32b3f5e6804028c9f7'
            for current, previous in spec['pairs']:
                assert value.count(current.encode()) == 1
                value = value.replace(current.encode(), previous.encode())
            assert hashlib.sha256(value).hexdigest() == 'd2fc2b2a1bc92a98367336a5c7c9aa04b0c0fa5d94bb6a285d78a1b8a75709d6'
            raw = value.decode() if isinstance(raw, str) else value
    image_raw = (_HERE / 'mac_image_inverse.json').read_bytes()
    assert len(image_raw) == 72144 and hashlib.sha256(image_raw).hexdigest() == '100f32322a264f761bae3f425a5933dc332c725aa1d110b72ce16ea89a19c24f'
    image = _json.loads(image_raw)
    spec = next((row for row in image['files'] if row['path'] == filename), None)
    value = raw.encode() if isinstance(raw, str) else raw
    if spec is not None and len(value) == spec['after']['bytes'] and hashlib.sha256(value).hexdigest() == spec['after']['sha256']:
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == spec['after']['blob']
        text = value.decode()
        for pair in reversed(spec['pairs']):
            assert text.count(pair['current']) == 1
            text = text.replace(pair['current'], pair['previous'], 1)
        value = text.encode()
        assert len(value) == spec['before']['bytes'] and hashlib.sha256(value).hexdigest() == spec['before']['sha256']
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == spec['before']['blob']
        raw = value.decode() if isinstance(raw, str) else value
    gcs_raw = (_HERE / 'mac_gcs_snapshot_binding_inverse.json').read_bytes()
    assert len(gcs_raw) == 45673 and hashlib.sha256(gcs_raw).hexdigest() == 'bc07435712d9de1ac4389583b110469a33c852b3c6bb1a7988729ef29810d3c6'
    gcs = _json.loads(gcs_raw)
    spec = next((row for row in gcs['files'] if row['path'] == filename), None)
    value = raw.encode() if isinstance(raw, str) else raw
    if spec is not None and len(value) == spec['after']['bytes'] and hashlib.sha256(value).hexdigest() == spec['after']['sha256']:
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == spec['after']['blob']
        text = value.decode()
        for pair in reversed(spec['pairs']):
            assert text.count(pair['current']) == 1
            text = text.replace(pair['current'], pair['previous'], 1)
        value = text.encode()
        assert len(value) == spec['before']['bytes'] and hashlib.sha256(value).hexdigest() == spec['before']['sha256']
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == spec['before']['blob']
        raw = value.decode() if isinstance(raw, str) else value
    snapshot_raw = (_HERE / 'mac_snapshot_compat_inverse.json').read_bytes()
    assert len(snapshot_raw) == 66800 and hashlib.sha256(snapshot_raw).hexdigest() == 'f47c4a698525fdd42af2906199b10778787d0a247eb0dad0d07a325cd8dbe333'
    snapshot = _json.loads(snapshot_raw)
    spec = next((row for row in snapshot['files'] if row['path'] == filename), None)
    value = raw.encode() if isinstance(raw, str) else raw
    if spec is not None and len(value) == spec['after']['bytes'] and hashlib.sha256(value).hexdigest() == spec['after']['sha256']:
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == spec['after']['blob']
        text = value.decode()
        for pair in reversed(spec['pairs']):
            assert text.count(pair['current']) == 1
            text = text.replace(pair['current'], pair['previous'], 1)
        value = text.encode()
        assert len(value) == spec['before']['bytes'] and hashlib.sha256(value).hexdigest() == spec['before']['sha256']
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == spec['before']['blob']
        raw = value.decode() if isinstance(raw, str) else value
    avf_raw = (_HERE / 'avf_compat_inverse.json').read_bytes()
    avf = _json.loads(avf_raw)
    spec = next((row for row in avf['files'] if row['path'] == filename), None)
    value = raw.encode() if isinstance(raw, str) else raw
    if spec is None or len(value) != spec['after']['bytes'] or hashlib.sha256(value).hexdigest() != spec['after']['sha256']:
        return raw
    text = value.decode()
    for pair in reversed(spec['pairs']):
        assert text.count(pair['current']) == 1
        text = text.replace(pair['current'], pair['previous'], 1)
    value = text.encode()
    assert len(value) == spec['before']['bytes'] and hashlib.sha256(value).hexdigest() == spec['before']['sha256']
    return value.decode() if isinstance(raw, str) else value


def before_compiler_compatibility(raw, filename):
    """Closed whole-file test DATA rewind; never production/source authority."""
    raw = before_avf_compatibility(raw, filename)
    data_raw = (_HERE / 'compiler_compat_inverse.json').read_bytes()
    assert len(data_raw) == 30210 and hashlib.sha256(data_raw).hexdigest() == 'b69d5e1f82821f4dbf6e7e894eb83cecf9f696a08ffa9c984e1f68149836c6da'
    data = json.loads(data_raw)
    spec = next(row for row in data['files'] if row['path'] == filename)
    value = raw.encode() if isinstance(raw, str) else raw
    def pin(value, expected):
        assert len(value) == expected['bytes']
        assert hashlib.sha256(value).hexdigest() == expected['sha256']
        assert hashlib.sha1(b'blob ' + str(len(value)).encode() + b'\0' + value).hexdigest() == expected['blob']
    if len(value) == spec['before']['bytes'] and hashlib.sha256(value).hexdigest() == spec['before']['sha256']:
        pin(value, spec['before'])
        return raw
    pin(value, spec['after'])
    text = value.decode()
    for pair in reversed(spec['pairs']):
        assert text.count(pair['current']) == 1
        text = text.replace(pair['current'], pair['previous'], 1)
    value = text.encode()
    pin(value, spec['before'])
    return value.decode() if isinstance(raw, str) else value


def inverse(raw):
    raw = before_compiler_compatibility(raw, 'scripts/lib/cef-checkpoint-archive.py')
    text = raw.decode() if isinstance(raw, bytes) else raw
    # Exact whole-file prefix; retained history never executes in production.
    value = text.encode()
    assert len(value) == 240123 and hashlib.sha256(value).hexdigest() == 'd5e9ac6002b5a36584d5f2a7fa6240a5627983ba16a32657ceaeb7a327d1f2d6'
    current = "        require(current == expected, 'source-metadata-postcheck')\n"
    assert text.count(current) == 1
    text = text.replace(current, "", 1)
    value = text.encode()
    assert len(value) == 240057 and hashlib.sha256(value).hexdigest() == 'ab584206c6d6bd4ad4acedf7ac0de90281a22e85967d28e19e98b6a03957fee4'
    marker = _REUSE['helperStart']
    if marker not in text:
        return raw
    for current, previous in _BUDGET['pairs'] + _RESUME['pairs'] + _CIPD['pairs'] + _LEAN['pairs'] + _FRAMEWORK['pairs']:
        assert text.count(current) == 1, current[:60]
        text = text.replace(current, previous, 1)
    assert text.count(marker) == 1 and text.count(_REUSE['helperEnd']) == 1
    start = text.index(marker)
    end = text.index(_REUSE['helperEnd'], start)
    text = text[:start] + text[end:]
    for current, previous in _REUSE['pairs']:
        assert text.count(current) == 1, current[:60]
        text = text.replace(current, previous, 1)
    return text.encode() if isinstance(raw, bytes) else text
