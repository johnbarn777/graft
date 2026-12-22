"""The errors a host sees."""


class GraftError(Exception):
    """Something a host should show or log: a refused install, a failed run, a misconfigured surface.
    The message says what to do next."""


class HostError(GraftError):
    """An error about the host's own store or files, which agents are never shown."""
