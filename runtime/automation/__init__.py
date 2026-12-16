"""CloudDive clean-room automation package (UDS JSON-RPC 2.0 daemon, browser & desktop engines)."""

__all__ = ["HandoffInterrupted"]


class HandoffInterrupted(RuntimeError):
    """Raised whenever human takeover preempts an automated browser or desktop action."""

    exit_code = 125
    http_status = 409

    def __init__(self, message="Desktop is currently under human control.", state=None):
        super().__init__(message)
        self.state = state or {}
