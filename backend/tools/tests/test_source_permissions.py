"""Permission recovery never changes source bytes or private installation data."""
import importlib.util
import os
from pathlib import Path
import stat
import subprocess

import pytest

SPEC = importlib.util.spec_from_file_location('repair_source_permissions', Path(__file__).resolve().parents[1] / 'repair_source_permissions.py')
repair = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(repair)


def git(root, *args, input=None):
    return subprocess.check_output(['git', '-C', str(root), *args], input=input, stderr=subprocess.PIPE)


def mode(path):
    return stat.S_IMODE(path.stat().st_mode)


@pytest.fixture
def checkout(tmp_path):
    root = tmp_path / 'checkout'
    root.mkdir(mode=0o700)
    git(root, 'init', '--quiet')
    for relative, content, permissions in [('src/app.py', b'ordinary source\n', 0o644), ('tools/run.sh', b'#!/bin/sh\n', 0o755), ('z.py', b'last source\n', 0o644)]:
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(permissions)
    git(root, 'add', '--all')
    for path in [root / 'src/app.py', root / 'tools/run.sh', root / 'z.py']:
        path.chmod(0o600)
    for path in [root / 'src', root / 'tools', root / '.git']:
        path.chmod(0o700)
    return root


def test_repairs_restrictive_checkout_preserves_bytes_executable_bits_and_is_idempotent(checkout):
    root = checkout
    before = {p: p.read_bytes() for p in [root/'src/app.py', root/'tools/run.sh', root/'z.py']}
    result = repair.normalize(root)
    assert result['repaired'] and result['filesChanged'] == 3
    assert mode(root/'src/app.py') == mode(root/'z.py') == 0o644
    assert mode(root/'tools/run.sh') == 0o755
    assert mode(root/'src') == mode(root/'tools') == 0o755
    assert mode(root) == mode(root/'.git') == 0o700
    assert all(path.read_bytes() == value for path, value in before.items())
    assert git(root, 'diff', '--quiet') == b''
    again = repair.normalize(root)
    assert again['filesChanged'] == again['directoriesChanged'] == 0


@pytest.mark.parametrize('relative', ['.local/pilot/compose.env', '.ssh/id_ed25519', '.aws/credentials', 'nested/.ssh/private'])
def test_private_paths_are_never_touched_even_if_accidentally_indexed(checkout, relative):
    root = checkout
    path = root/relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b'private fixture\n')
    path.chmod(0o600)
    git(root, 'add', '--force', relative)
    for parent in path.parents:
        if parent == root: break
        parent.chmod(0o700)
    result = repair.normalize(root)
    assert result['skipped']['private'] == 1
    assert path.read_bytes() == b'private fixture\n' and mode(path) == 0o600
    for parent in path.parents:
        if parent == root: break
        assert mode(parent) == 0o700


def test_indexed_symlink_and_gitlink_are_skipped_without_visiting_their_contents(checkout, tmp_path):
    root = checkout
    outside = tmp_path/'private'
    outside.write_bytes(b'outside')
    outside.chmod(0o600)
    (root/'source-link').symlink_to(outside)
    git(root, 'add', 'source-link')
    (root/'submodule').mkdir(mode=0o700)
    secret = root/'submodule/private'
    secret.write_bytes(b'not our index');secret.chmod(0o600)
    git(root, 'update-index', '--add', '--cacheinfo', '160000,'+'f'*40+',submodule')
    result = repair.normalize(root)
    assert result['skipped']['symlinks'] == result['skipped']['gitlinks'] == 1
    assert mode(outside) == mode(secret) == 0o600 and mode(root/'submodule') == 0o700


@pytest.mark.parametrize('replacement', ['symlink', 'parent-symlink', 'hardlink', 'directory', 'fifo'])
def test_unsafe_inventory_is_fully_rejected_before_any_permission_changes(checkout, tmp_path, replacement):
    root = checkout
    target = root/'z.py'
    outside = tmp_path/'outside'
    outside.mkdir(mode=0o700)
    private = outside/'private'
    private.write_bytes(b'outside');private.chmod(0o600)
    if replacement == 'hardlink':
        os.link(target, outside/'linked')
    else:
        target.unlink()
        if replacement == 'symlink': target.symlink_to(private)
        elif replacement == 'parent-symlink':
            target.write_bytes(b'last source\n');target.chmod(0o600)
            (root/'src/app.py').unlink();(root/'src').rmdir();(root/'src').symlink_to(outside, target_is_directory=True)
        elif replacement == 'directory': target.mkdir(mode=0o700)
        else: os.mkfifo(target, 0o600)
    with pytest.raises(RuntimeError): repair.normalize(root)
    assert mode(root/'tools/run.sh') == 0o600 and mode(root/'tools') == 0o700
    assert mode(private) == 0o600 and private.read_bytes() == b'outside'


def test_unresolved_index_is_refused_before_any_mutation(checkout):
    root = checkout
    blob = git(root, 'hash-object', '-w', '--stdin', input=b'conflict').strip()
    payload = b'0 '+b'0'*40+b'\tz.py\n100644 '+blob+b' 1\tz.py\n100644 '+blob+b' 2\tz.py\n'
    git(root, 'update-index', '--index-info', input=payload)
    with pytest.raises(RuntimeError, match='Resolve the Git index'): repair.normalize(root)
    assert mode(root/'src/app.py') == 0o600 and mode(root/'src') == 0o700


def test_generated_frontend_graphs_are_left_untouched_with_explicit_warning(checkout):
    root = checkout
    generated = root/'frontend/dist'
    generated.mkdir(parents=True)
    asset = generated/'asset-manifest.json'
    asset.write_bytes(b'{"buildId":"fixture"}');asset.chmod(0o600)
    generated.chmod(0o700)
    result = repair.normalize(root)
    assert result['warnings'] and mode(generated) == 0o700 and mode(asset) == 0o600
    assert asset.read_bytes() == b'{"buildId":"fixture"}'
