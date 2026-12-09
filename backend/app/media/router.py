"""Compatibility module for app.api.v1.media."""
import sys
from app.api.v1 import media as _implementation
sys.modules[__name__]=_implementation
