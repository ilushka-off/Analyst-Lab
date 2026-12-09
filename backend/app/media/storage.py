"""Compatibility module for app.storages.s3."""
import sys
from app.storages import s3 as _implementation
sys.modules[__name__]=_implementation
