"""Download and verify the three pinned public sources into a fresh CI build directory."""
from __future__ import annotations
import argparse, hashlib, io, json, pathlib, shutil, tarfile, urllib.request
ROOT = pathlib.Path(__file__).resolve().parents[2]
LOCK = pathlib.Path(__file__).with_name('sources.lock.json')


def checked_source(spec):
    with urllib.request.urlopen(spec['url'], timeout=90) as response:
        data = response.read(spec['bytes'] + 1)
    if len(data) != spec['bytes'] or hashlib.sha256(data).hexdigest() != spec['sha256']:
        raise RuntimeError('Pinned source length/SHA-256 differs')
    return data


def prepare(destination):
    destination.mkdir(parents=True, exist_ok=False)
    lock = json.loads(LOCK.read_bytes())
    context = destination / 'context'; context.mkdir()
    ui = destination / 'viz'; ui.mkdir()
    source_bytes = {name: checked_source(spec) for name, spec in lock['sources'].items()}
    for name in ['expat', 'graphviz']:
        (context / (name + '.tar.gz')).write_bytes(source_bytes[name])
    prefix = lock['sources']['viz']['prefix']
    wanted = {'packages/viz/backend/viz.c', 'packages/viz/backend/pre.js', 'packages/viz/src/viz.js',
              'packages/viz/src/wrapper.js', 'packages/viz/src/errors.js', 'LICENSE'}
    with tarfile.open(fileobj=io.BytesIO(source_bytes['viz']), mode='r:gz') as archive:
        found = set()
        for member in archive:
            if not member.name.startswith(prefix):
                continue
            relative = member.name[len(prefix):]
            if relative not in wanted:
                continue
            if not member.isfile() or pathlib.PurePosixPath(relative).is_absolute() or '..' in pathlib.PurePosixPath(relative).parts:
                raise RuntimeError('Unexpected source archive member')
            target = ui / relative; target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.extractfile(member).read()); found.add(relative)
        if found != wanted:
            raise RuntimeError('Pinned source archive is incomplete')
    c_source = (ui / 'packages/viz/backend/viz.c').read_text()
    c_source += '\n#include <expat.h>\nEMSCRIPTEN_KEEPALIVE\nconst XML_LChar *analyst_expat_version(void) { return XML_ExpatVersion(); }\n'
    (context / 'viz.c').write_text(c_source)
    shutil.copyfile(ui / 'packages/viz/backend/pre.js', context / 'pre.js')
    shutil.copyfile(pathlib.Path(__file__).with_name('Dockerfile'), context / 'Dockerfile')
    shutil.copyfile(LOCK, destination / 'sources.lock.json')
    # Notices are extracted from the same verified release archives as the compiler inputs.
    licenses = destination / 'licenses'; licenses.mkdir()
    shutil.copyfile(ui / 'LICENSE', licenses / 'viz.LICENSE')
    for name, suffix in [('expat', 'COPYING'), ('graphviz', 'COPYING')]:
        with tarfile.open(fileobj=io.BytesIO(source_bytes[name]), mode='r:gz') as archive:
            candidates = [m for m in archive if m.isfile() and m.name.split('/', 1)[-1] == suffix]
            if len(candidates) != 1:
                raise RuntimeError('Pinned license member missing or ambiguous')
            (licenses / (name + '.LICENSE')).write_bytes(archive.extractfile(candidates[0]).read())
    print(json.dumps({'prepared': True, 'sources': {name: value['sha256'] for name, value in lock['sources'].items()},
                      'toolchainImage': lock['toolchain']['image'], 'platform': lock['toolchain']['platform']}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--destination', required=True, type=pathlib.Path)
    prepare(parser.parse_args().destination)
