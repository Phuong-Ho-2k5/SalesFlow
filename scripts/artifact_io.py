"""Atomic exclusive file publication; contains no dataset/business rules."""
import os
from pathlib import Path
import tempfile


def atomic_publish(destination, payload):
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix='.' + destination.name + '-', suffix='.tmp',
                                         dir=destination.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        # A same-filesystem link atomically exposes complete bytes and refuses an
        # existing destination on Windows and POSIX. Unsupported filesystems fail
        # safely; there is deliberately no in-place-write fallback.
        os.link(temporary, destination)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
