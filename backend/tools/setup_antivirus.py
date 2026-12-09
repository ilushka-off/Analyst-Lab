"""Explicitly download official ClamAV databases and enable required scanning."""
from antivirus_services import update,ensure_running,prepare
from media_services import load_media_config,MEDIA_FILE
from local_services import private_json
import argparse

if __name__=='__main__':
    try:
        from installation import load_installation, apply_profile_environment
        profile = load_installation()
        if profile: apply_profile_environment(profile)
        parser=argparse.ArgumentParser(description=__doc__)
        parser.add_argument('--use-installed-database',action='store_true',help='Use an already verified official database; no CDN request')
        args=parser.parse_args()
        config=load_media_config()
        if not args.use_installed_database:
            update(config)
        version=ensure_running(config)
        root,_,_=prepare(config)
        config['environment'].update({'MEDIA_CLAMD_SOCKET':str(root/'clamd.sock'),
                                      'MEDIA_AV_MAX_DB_AGE_SECONDS':'604800','MEDIA_HLS_ENABLED':'1',
                                      'MEDIA_FFMPEG_BINARY':'/opt/homebrew/bin/ffmpeg'})
        private_json(MEDIA_FILE,config)
        print('Official antivirus database ready: '+version)
    except Exception as error:
        raise SystemExit('Antivirus setup refused: '+type(error).__name__) from None
