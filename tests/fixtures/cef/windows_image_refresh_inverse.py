"""Test-only exact image-refresh prefix; original whole historical pins remain."""
import hashlib
import json
from pathlib import Path
METADATA_SPECS = json.loads(Path(__file__).with_name('windows_metadata_diagnostic_inverse.json').read_text())
CACHE_SPECS = json.loads(Path(__file__).with_name('windows_siso_cache_inverse.json').read_text())
BASE_HOOKS_SPECS = json.loads(Path(__file__).with_name('windows_hooks_budget_inverse.json').read_text())
CAP_SPECS = json.loads(Path(__file__).with_name('windows_compile_cap_inverse.json').read_text())
ENGINE_HOST_SPECS = json.loads(Path(__file__).with_name('windows_engine_host_arch_inverse.json').read_text())
RUNTIME_BUDGET_SPECS = json.loads(Path(__file__).with_name('windows_runtime_budget_inverse.json').read_text())
RESTORE_INPUT_SPECS = json.loads(Path(__file__).with_name('windows_restore_input_history.json').read_text(encoding='utf-8'))
SOURCE_CPU_SPECS = json.loads(Path(__file__).with_name('windows_source_cpu_history.json').read_text(encoding='utf-8'))
GCS_ENTRIES_SPECS = json.loads(Path(__file__).with_name('windows_gcs_entries_history.json').read_text(encoding='utf-8'))
COMPILE_ALIAS_SPECS = json.loads(Path(__file__).with_name('windows_compile_alias_history.json').read_text(encoding='utf-8'))
IMAGE_340_SPECS = json.loads(Path(__file__).with_name('windows_image_340_history.json').read_text(encoding='utf-8'))
PACK_CHECK_SPECS = json.loads(Path(__file__).with_name('windows_pack_check_history.json').read_text(encoding='utf-8'))
SHORT_CHECKOUT_SPECS = json.loads(Path(__file__).with_name('windows_short_checkout_history.json').read_text(encoding='utf-8'))
SPECS = json.loads(Path(__file__).with_suffix('.json').read_text())
NAMES = {'driver':'native/windows-arm-full-sdk/full-sdk-source-driver.mjs','controller':'native/windows-arm-full-sdk/full_sdk_control.mjs','python':'native/windows-arm-full-sdk/full_sdk_source.py','producer':'native/windows-arm-full-sdk/producer.py','profile':'native/windows-arm-full-sdk/full-sdk-source-profile.json'}


def extend_hooks_specs():
    specs = dict(BASE_HOOKS_SPECS)
    for file, restore in RESTORE_INPUT_SPECS.items():
        base = BASE_HOOKS_SPECS[file]
        assert restore['beforeBytes'] == base['bytes']
        assert restore['beforeSha256'] == base['sha256']
        specs[file] = dict(base, bytes=restore['bytes'], sha256=restore['sha256'],
                           pairs=restore['pairs'] + base['pairs'])
    return specs


HOOKS_SPECS = extend_hooks_specs()


def exact_history_prefix(raw, file, specs, label):
    # Exact whole current files only.
    spec = specs.get(file)
    if not spec or hashlib.sha256(raw).hexdigest() != spec['sha256']: return raw
    assert len(raw) == spec['bytes'], label + '_HISTORY_BYTES'
    for row in spec['pairs']:
        current, previous = row['current'].encode(), row['previous'].encode()
        assert raw.count(current) == 1, label + '_HISTORY_COUNT'
        raw = raw.replace(current, previous, 1)
    assert len(raw) == spec['beforeBytes'] and hashlib.sha256(raw).hexdigest() == spec['beforeSha256'], label + '_HISTORY_OLD_WHOLE'
    return raw


def compile_alias_prefix(raw, file):
    raw = exact_history_prefix(raw, file, IMAGE_340_SPECS, 'IMAGE_340')
    raw = exact_history_prefix(raw, file, PACK_CHECK_SPECS, 'PACK_CHECK')
    raw = exact_history_prefix(raw, file, SHORT_CHECKOUT_SPECS, 'SHORT_CHECKOUT')
    raw = exact_history_prefix(raw, file, GCS_ENTRIES_SPECS, 'GCS_ENTRIES')
    return exact_history_prefix(raw, file, COMPILE_ALIAS_SPECS, 'COMPILE_ALIAS')


def source_cpu_prefix(raw, file):
    raw = compile_alias_prefix(raw, file)
    spec = SOURCE_CPU_SPECS.get(file)
    if not spec: return raw
    normal = raw.replace(b'\r\n', b'\n') if file.startswith('tests/') else raw
    if hashlib.sha256(normal).hexdigest() != spec['sha256']: return raw
    raw = normal
    assert len(raw) == spec['bytes'], 'SOURCE_CPU_HISTORY_BYTES'
    for row in spec['pairs']:
        current, previous = row['current'].encode(), row['previous'].encode()
        assert raw.count(current) == 1, 'SOURCE_CPU_HISTORY_COUNT'
        raw = raw.replace(current, previous, 1)
    assert len(raw) == spec['beforeBytes'] and hashlib.sha256(raw).hexdigest() == spec['beforeSha256'], 'SOURCE_CPU_HISTORY_OLD_WHOLE'
    return raw


def metadata_inverse(raw, file):
    raw=cache_prefix(raw,file)
    spec=METADATA_SPECS[file]
    assert len(raw)==spec['bytes'] and hashlib.sha256(raw).hexdigest()==spec['sha256'], 'METADATA_HISTORY_WHOLE'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'METADATA_HISTORY_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'METADATA_HISTORY_OLD_WHOLE'
    return raw

def metadata_prefix(raw, file):
    raw=cache_prefix(raw,file)
    spec=METADATA_SPECS.get(file)
    return metadata_inverse(raw,file) if spec and hashlib.sha256(raw).hexdigest()==spec['sha256'] else raw

def hooks_prefix(raw, file):
    # Exact whole files enter each historical inverse.
    file = NAMES.get(file, file)
    raw = source_cpu_prefix(raw, file)
    spec = HOOKS_SPECS.get(file)
    if not spec: return raw
    normal=raw.replace(b'\r\n',b'\n') if file.startswith(('tests/','scripts/')) else raw
    digest = hashlib.sha256(normal).hexdigest()
    if digest != spec['sha256']:
        spec = BASE_HOOKS_SPECS[file]
        if digest != spec['sha256']:
            return raw
    raw=normal
    assert len(raw)==spec['bytes'], 'HOOKS_BUDGET_BYTES'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'HOOKS_BUDGET_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'HOOKS_BUDGET_OLD_WHOLE'
    return raw

def cap_prefix(raw, file):
    raw=hooks_prefix(raw,file)
    if file=='workflow': file='.github/workflows/windows-arm-full-sdk.yml'
    spec=CAP_SPECS.get(file)
    if not spec: return raw
    normal=raw.replace(b'\r\n',b'\n') if file.endswith('.yml') else raw
    if hashlib.sha256(normal).hexdigest()!=spec['sha256']: return raw
    raw=normal
    assert len(raw)==spec['bytes'], 'COMPILE_CAP_HISTORY_BYTES'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'COMPILE_CAP_HISTORY_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'COMPILE_CAP_HISTORY_OLD_WHOLE'
    return raw

def cache_inverse(raw, file):
    raw=cap_prefix(raw,file)
    if file=='tests/tooling/windowsArmFullSdk.node-test.mjs':raw=raw.replace(b'\r\n',b'\n')
    spec=CACHE_SPECS[file]
    assert len(raw)==spec['bytes'] and hashlib.sha256(raw).hexdigest()==spec['sha256'], 'SISO_CACHE_HISTORY_WHOLE'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'SISO_CACHE_HISTORY_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'SISO_CACHE_HISTORY_OLD_WHOLE'
    return raw

def cache_prefix(raw, file):
    raw=cap_prefix(raw,file)
    if file=='tests/tooling/windowsArmFullSdk.node-test.mjs':raw=raw.replace(b'\r\n',b'\n')
    spec=CACHE_SPECS.get(file)
    return cache_inverse(raw,file) if spec and hashlib.sha256(raw).hexdigest()==spec['sha256'] else raw

def engine_host_prefix(raw, file):
    raw=metadata_prefix(raw,file)
    spec=ENGINE_HOST_SPECS.get(file)
    if not spec or hashlib.sha256(raw).hexdigest()!=spec['sha256']:return raw
    assert len(raw)==spec['bytes'], 'ENGINE_HOST_BYTES'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'ENGINE_HOST_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'ENGINE_HOST_OLD_WHOLE'
    return raw

def runtime_budget_text(raw, file):
    # Normalize this ordinary Git text witness before matching exact history pins.
    return raw.replace(b'\r\n',b'\n') if file=='tests/tooling/windowsArmFullSdk.node-test.mjs' else raw

def runtime_budget_inverse(raw, file):
    spec=RUNTIME_BUDGET_SPECS[file];raw=engine_host_prefix(runtime_budget_text(raw,file),file)
    assert len(raw)==spec['bytes'] and hashlib.sha256(raw).hexdigest()==spec['sha256'], 'RUNTIME_BUDGET_WHOLE'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'RUNTIME_BUDGET_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'RUNTIME_BUDGET_OLD_WHOLE'
    return raw

def runtime_budget_prefix(raw, name):
    file=NAMES.get(name,name);spec=RUNTIME_BUDGET_SPECS.get(file);canonical=engine_host_prefix(runtime_budget_text(raw,file),file)
    return runtime_budget_inverse(canonical,file) if spec and hashlib.sha256(canonical).hexdigest()==spec['sha256'] else raw

def inverse(raw, file):
    raw=runtime_budget_prefix(raw,file)
    spec = SPECS[file]; raw = raw.replace(b'\r\n',b'\n')
    assert len(raw)==spec['bytes'] and hashlib.sha256(raw).hexdigest()==spec['sha256'], 'ASSEMBLY_INVERSE_IMAGE_WHOLE'
    for row in spec['pairs']:
        current,previous=row['current'].encode(),row['previous'].encode()
        assert raw.count(current)==1, 'ASSEMBLY_INVERSE_IMAGE_COUNT'
        raw=raw.replace(current,previous,1)
    assert len(raw)==spec['beforeBytes'] and hashlib.sha256(raw).hexdigest()==spec['beforeSha256'], 'ASSEMBLY_INVERSE_IMAGE_OLD_WHOLE'
    return raw
def prefix(raw, name):
    raw=hooks_prefix(raw,name)  # newest layer first: exact whole current files only, anything else passes through
    raw=runtime_budget_prefix(raw,name)
    file=NAMES.get(name,name);spec=SPECS.get(file);canonical=raw.replace(b'\r\n',b'\n')
    return inverse(canonical,file) if spec and hashlib.sha256(canonical).hexdigest()==spec['sha256'] else raw
