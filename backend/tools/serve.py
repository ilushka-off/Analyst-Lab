"""Run the Python HTTP API. Secrets are read from environment or a private local file."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/"backend"))


def main():
    from installation import load_installation, apply_profile_environment
    profile = load_installation()
    if profile: apply_profile_environment(profile)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--services-file",type=Path,default=ROOT/".local/services.json")
    parser.add_argument("--database-key",default="database_url")
    args=parser.parse_args()
    if args.services_file.exists():
        values=json.loads(args.services_file.read_text())
        os.environ.setdefault("DATABASE_URL",values[args.database_key])
        os.environ.setdefault("REDIS_URL",values["redis_url"])
    from media_services import media_environment
    for key,value in media_environment().items():
        os.environ.setdefault(key,value)
    import uvicorn
    from app.main import create_app
    # Uvicorn must not rewrite the peer address before our exact proxy check.
    uvicorn.run(create_app(),host=os.environ.get("API_HOST","127.0.0.1"),
                port=int(os.environ.get("API_PORT","3001")),proxy_headers=False,
                log_level="warning",access_log=False,timeout_keep_alive=5,
                limit_concurrency=100)


if __name__=="__main__":
    main()
