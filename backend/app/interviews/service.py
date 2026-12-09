"""Compatibility alias for the layered application service."""
import sys
from app.services import interviews as _implementation
sys.modules[__name__] = _implementation
