__all__ = ["Feiyu"]
__version__ = "0.96.0"


def __getattr__(name):
    if name == "Feiyu":
        from .agent import Feiyu

        globals()[name] = Feiyu
        return Feiyu
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
