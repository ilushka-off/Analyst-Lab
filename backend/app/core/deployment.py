"""Capabilities for an explicitly selected, SSH-only reduced pilot."""
import os
from app.core.http import APIError


def is_pilot(settings):
    return getattr(settings, "deployment_profile", "full") == "pilot"


def validate_runtime_profile(settings):
    if is_pilot(settings) and os.environ.get("MEDIA_ENABLED", "0") != "0":
        raise ValueError("The reduced pilot requires MEDIA_ENABLED=0")


def account_policy(settings):
    value = {"registrationEnabled": settings.registration_enabled}
    if is_pilot(settings):
        value.update(deploymentProfile="pilot", capabilities={"customer": False, "media": False})
    return value


def ensure_lab_enabled(request, lab):
    if is_pilot(request.app.state.settings) and lab == "customer":
        raise APIError(503, "Customer Lab с нейросетью отключён в этом пилоте.",
                       {"code": "FEATURE_DISABLED", "feature": "customer"})


def ensure_config_enabled(request, config):
    for stage in config.get("stages", []):
        ensure_lab_enabled(request, stage.get("lab"))
