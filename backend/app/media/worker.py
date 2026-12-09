"""Compatibility import and python -m entry point for the media worker."""
import sys
from app.workers import media as _implementation
if __name__=="__main__":
    _implementation.main()
else:
    sys.modules[__name__]=_implementation
