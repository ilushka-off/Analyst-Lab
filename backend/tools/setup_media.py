"""Explicit first-time MinIO setup; keeps existing accounts and lesson content."""
from media_services import create_media_config, provision

if __name__ == "__main__":
    try:
        from installation import load_installation, apply_profile_environment
        profile = load_installation()
        if profile: apply_profile_environment(profile)
        config = create_media_config()
        provision(config)
        print("Private MinIO ready on localhost:9000; application credentials saved with mode 0600")
    except Exception as error:
        raise SystemExit("MinIO setup refused: " + type(error).__name__) from None
