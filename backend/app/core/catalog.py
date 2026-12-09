"""Compatibility alias for the catalog/cache storage adapter."""
import sys
from app.storages import catalog as _implementation
sys.modules[__name__] = _implementation
