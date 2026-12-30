"""Arena visuals for the upstream Windows-MCP ownership/health protocol.

Only the visual implementation changes. Upstream control gates, takeover,
generation validation, consent and fail-open handling remain in place.
"""
from .ai_cursor import CursorTakeover

_visual = None

def start():
    global _visual
    if _visual is None:
        _visual = CursorTakeover()

def is_healthy():
    return _visual is not None and _visual.healthy()

def set_active(active, generation=None):
    start()
    status = {"state": "ai" if active else "ready"}
    if generation is not None:
        status["generation"] = generation
    _visual.on_state(status)
    return is_healthy()

def set_pending(pending, generation=None):
    return set_active(False, generation)

def set_consent(active):
    if _visual is not None:
        _visual.restore()

def stop():
    global _visual
    if _visual is not None:
        _visual.close()
        _visual = None
