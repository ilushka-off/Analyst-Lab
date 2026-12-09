"""Official database bootstrap keeps the daily freshness boundary fail-closed."""
from pathlib import Path
import sys

import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from bootstrap_av_database import require_fresh_daily


def header(path, timestamp):
    value=f"ClamAV-VDB:30 Nov 2026 06-27 +0000:28197:355837:90:payload:signature:publisher:{timestamp}"
    path.write_text(value.ljust(512))
    return path


def test_official_daily_header_freshness_uses_publisher_time_not_file_mtime(tmp_path):
    now=1800000000
    path=header(tmp_path/'daily.cvd',now-6*86400)
    result=require_fresh_daily(path,now=now)
    assert result['version']==28197
    assert result['max_age_seconds']==7*86400
    assert result['created_at']==now-6*86400


def test_old_or_future_database_is_not_accepted(tmp_path):
    now=1800000000
    for timestamp in (now-7*86400-1,now+3601):
        path=header(tmp_path/'daily.cvd',timestamp)
        with pytest.raises(RuntimeError):require_fresh_daily(path,now=now)


def test_bootstrap_cannot_weaken_seven_day_freshness_cap(tmp_path):
    now=1800000000
    path=header(tmp_path/'daily.cvd',now-8*86400)
    with pytest.raises(RuntimeError):require_fresh_daily(path,30*86400,now=now)


def test_malformed_header_is_rejected(tmp_path):
    path=tmp_path/'daily.cvd';path.write_text('not a CVD')
    with pytest.raises(RuntimeError):require_fresh_daily(path,now=1800000000)
