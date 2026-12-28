from dataclasses import dataclass, field
from typing import Any, Dict


class Platform(str):
    """Hermes' Platform enum accepts plugin names: Platform("forum")."""

    @property
    def value(self):
        return str(self)


@dataclass
class PlatformConfig:
    enabled: bool = True
    extra: Dict[str, Any] = field(default_factory=dict)
