"""Compatibility alias for the layered application service."""
import sys
from app.services import live as _implementation
sys.modules[__name__] = _implementation
