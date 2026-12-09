"""The deploy artifact enforces the same boundaries when built and verified."""
import hashlib
import importlib.util
import json
from pathlib import Path
import stat
import zipfile
import pytest

spec=importlib.util.spec_from_file_location('stage_package_under_test',Path(__file__).parents[3]/'scripts/package-stage-release.py')
package=importlib.util.module_from_spec(spec);spec.loader.exec_module(package)

@pytest.mark.parametrize('name',['a//b','a/./b','a/../b','/absolute','a\\b','frontend/src/.dockerignore/file','frontend/src/.python-version','frontend/src/.env','frontend/src/node_modules/a','frontend/src/a/'])
def test_noncanonical_private_or_dependency_paths_refused(name):
 assert package.safe_name(name) is False

@pytest.mark.parametrize('name',['.dockerignore','.python-version','frontend/src/vendor/sql-wasm.wasm','backend/app/main.py'])
def test_canonical_public_source_paths_allowed(name):
 assert package.safe_name(name)


def forged(path,name,data,mode=stat.S_IFREG|0o644):
 row={'path':name,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'mode':oct(mode&0o7777)}
 with zipfile.ZipFile(path,'w')as archive:
  info=zipfile.ZipInfo(package.PREFIX+'/'+name);info.create_system=3;info.external_attr=mode<<16;archive.writestr(info,data)
  info=zipfile.ZipInfo(package.PREFIX+'/stage-release-manifest.json');info.create_system=3;info.external_attr=(stat.S_IFREG|0o644)<<16;archive.writestr(info,json.dumps({'files':[row]}))

@pytest.mark.parametrize('name,data,mode,reason',[
 ('frontend/src/operator.pem',b'not even a secret',stat.S_IFREG|0o644,'Private/data'),
 ('configs/production/production.env',b'operator-only-config',stat.S_IFREG|0o644,'Non-allowlisted'),
 ('configs/dependencies/libxml2/libxml2.deb',b'!<arch>\nnot-a-source-input',stat.S_IFREG|0o644,'Non-allowlisted'),
 ('frontend/src/worker.bin',b'\x7fELF'+b'\0'*20,stat.S_IFREG|0o644,'Native binary'),
 ('frontend/src/entry.js',b'public',stat.S_IFIFO|0o644,'Non-allowlisted'),
 ('frontend/src/entry.js',b'public',stat.S_IFREG|0o4755,'Non-allowlisted'),
 ('frontend/src/a//b.txt',b'public',stat.S_IFREG|0o644,'Non-allowlisted'),
 ('frontend/src/entry.js',b'actual-private-token',stat.S_IFREG|0o644,'Credential material'),
])
def test_self_rewritten_manifest_cannot_bypass_payload_or_file_guards(tmp_path,monkeypatch,name,data,mode,reason):
 monkeypatch.setattr(package,'private_secrets',lambda:[b'actual-private-token'])
 p=tmp_path/'forged.zip';forged(p,name,data,mode)
 with pytest.raises(RuntimeError,match=reason):package.verify(p)


def test_explicit_file_cannot_escape_through_ancestor_symlink(tmp_path,monkeypatch):
 root=tmp_path/'root';outside=tmp_path/'outside';root.mkdir();outside.mkdir();(root/'frontend').mkdir();(outside/'entry.js').write_text('public');(root/'frontend/src').symlink_to(outside,target_is_directory=True)
 monkeypatch.setattr(package,'ROOT',root)
 with pytest.raises(RuntimeError,match='ancestor symlink'):package.checked_data('frontend/src/entry.js',root/'frontend/src/entry.js',[])
