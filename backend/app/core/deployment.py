"""Capabilities shared by explicit private and public reduced deployments."""
import os
from app.core.http import APIError


def is_reduced(settings):
    return getattr(settings, "deployment_profile", "full") in {"pilot", "public"}


def validate_runtime_profile(settings):
    public_image = os.environ.get("ANALYST_PUBLIC_IMAGE", "0")
    if public_image not in {"0", "1"}:
        raise ValueError("ANALYST_PUBLIC_IMAGE must be 0 or 1")
    if public_image == "1" and getattr(settings, "deployment_profile", "full") != "public":
        raise ValueError("The public image requires ANALYST_DEPLOYMENT_PROFILE=public")
    reduced_image = os.environ.get("ANALYST_REDUCED_IMAGE", "0")
    if reduced_image not in {"0", "1"}:
        raise ValueError("ANALYST_REDUCED_IMAGE must be 0 or 1")
    if reduced_image == "1" and (not is_reduced(settings) or settings.registration_enabled
                                 or os.environ.get("REGISTRATION_ENABLED", "0") != "0"):
        raise ValueError("The reduced image requires a reduced profile and REGISTRATION_ENABLED=0")
    if is_reduced(settings) and os.environ.get("MEDIA_ENABLED", "0") != "0":
        raise ValueError("The reduced deployment requires MEDIA_ENABLED=0")


def account_policy(settings):
    value = {"registrationEnabled": settings.registration_enabled}
    if is_reduced(settings):
        value.update(deploymentProfile=settings.deployment_profile, capabilities={"customer": False, "media": False})
        if settings.deployment_profile == "public":
            value["capabilities"].update(plantuml=False, xlsx=False)
    return value


def ensure_lab_enabled(request, lab):
    if is_reduced(request.app.state.settings) and lab == "customer":
        raise APIError(503, "Customer Lab с нейросетью отключён в этой установке.",
                       {"code": "FEATURE_DISABLED", "feature": "customer"})


def ensure_config_enabled(request, config):
    for stage in config.get("stages", []):
        ensure_lab_enabled(request, stage.get("lab"))
