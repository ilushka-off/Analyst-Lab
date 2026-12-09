"""Watching stage logs must not block an independent lifecycle operation."""
import importlib.util
from pathlib import Path
import sys
import pytest

spec = importlib.util.spec_from_file_location('stage_lifecycle_under_test', Path(__file__).parents[1] / 'stage.py')
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


def test_following_logs_checks_ownership_without_holding_control_lock(monkeypatch):
    seen = []
    monkeypatch.setattr(sys, 'argv', ['stage.py', 'logs', '--service', 'api'])
    monkeypatch.setattr(stage, 'load', lambda: {'project': 'owned-stage'})
    monkeypatch.setattr(stage, 'own_resources', lambda data: seen.append(('ownership', data['project'])))
    monkeypatch.setattr(stage, 'base', lambda data: ['docker', 'compose', '--project-name', data['project']])
    def no_lock(*_args): raise AssertionError('Read-only log following held the mutation lock')
    monkeypatch.setattr(stage.fcntl, 'flock', no_lock)
    class Process:
        def wait(self, *_args): return 0
    def spawn(command, **_kwargs): seen.append(('command', command)); return Process()
    monkeypatch.setattr(stage.subprocess, 'Popen', spawn)
    stage.main()
    assert seen[0] == ('ownership', 'owned-stage')
    assert seen[1][1][-5:] == ['logs', '--tail', '50', '--follow', 'api']


def test_following_logs_rejects_foreign_service_before_spawning(monkeypatch):
    monkeypatch.setattr(sys, 'argv', ['stage.py', 'logs', '--service', 'foreign-service'])
    monkeypatch.setattr(stage, 'load', lambda: {'project': 'owned-stage'})
    monkeypatch.setattr(stage, 'own_resources', lambda _data: None)
    def never(*_args, **_kwargs): raise AssertionError('Foreign service or mutation lock was used')
    monkeypatch.setattr(stage.fcntl, 'flock', never)
    monkeypatch.setattr(stage.subprocess, 'Popen', never)
    with pytest.raises(ValueError, match='Unknown service'): stage.main()


def owner_labels():
    return {'com.docker.compose.project':'owned-stage','com.docker.compose.project.working_dir':str(stage.ROOT/'configs/stage'),'com.docker.compose.project.config_files':str(stage.ROOT/'configs/stage/compose.yml'),'com.docker.compose.service':'api','com.docker.compose.config-hash':'a'*64,'com.docker.compose.container-number':'1'}


def test_ownership_selects_actual_compose_ids_not_inherited_image_labels(monkeypatch):
    import json
    calls=[]
    data={'project':'owned-stage','composeFile':str(stage.ROOT/'configs/stage/compose.yml')}
    monkeypatch.setattr(stage,'base',lambda _data:['docker','compose','OWNED'])
    def run(command,**_kwargs):
        calls.append(command)
        if command==['docker','compose','OWNED','ps','--all','--quiet']:return 'compose-managed-id\n'
        assert command==['docker','inspect','--format','{{json .Config.Labels}}','compose-managed-id']
        return json.dumps(owner_labels())+'\n'
    monkeypatch.setattr(stage,'run',run)
    stage.own_resources(data)
    assert len(calls)==2
    assert not any(command[:3]==['docker','ps','--all']for command in calls)


@pytest.mark.parametrize('key,value',[
 ('com.docker.compose.project','foreign'),('com.docker.compose.project.working_dir','/other/root'),
 ('com.docker.compose.project.config_files','/other/compose.yml'),('com.docker.compose.service','foreign'),
 ('com.docker.compose.config-hash',''),('com.docker.compose.container-number','0'),
])
def test_selected_foreign_or_incomplete_compose_identity_fails_closed(monkeypatch,key,value):
    import json
    labels=owner_labels();labels[key]=value
    data={'project':'owned-stage','composeFile':str(stage.ROOT/'configs/stage/compose.yml')}
    monkeypatch.setattr(stage,'base',lambda _data:['docker','compose','OWNED'])
    monkeypatch.setattr(stage,'run',lambda command,**_kw:'managed\n'if command[-3:]==['ps','--all','--quiet']else json.dumps(labels))
    with pytest.raises(RuntimeError,match='ownership differs'):stage.own_resources(data)


def test_future_restore_clears_only_inherited_compose_image_identity():
    import importlib.util
    from pathlib import Path
    spec=importlib.util.spec_from_file_location('stage_restore_label_guard',Path(__file__).parents[1]/'stage_backup_qa.py')
    backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)
    assert backup.independent_image_labels({'com.docker.compose.project':'source-project','com.docker.compose.service':'minio','unrelated':'keep'})==['--label','com.docker.compose.project=','--label','com.docker.compose.service=']
