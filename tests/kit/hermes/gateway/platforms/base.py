import asyncio
from dataclasses import dataclass, field
from enum import Enum
from types import SimpleNamespace
from typing import Any, List, Optional


class MessageType(Enum):
    TEXT = "text"


class ProcessingOutcome(Enum):
    SUCCESS = "success"
    FAILURE = "failure"
    CANCELLED = "cancelled"


@dataclass
class MessageEvent:
    text: str
    message_type: MessageType = MessageType.TEXT
    user_id: Optional[str] = None
    user_name: Optional[str] = None
    source: Any = None
    raw_message: Any = None
    message_id: Optional[str] = None
    allow_gateway_control: bool = True


@dataclass
class SendResult:
    success: bool
    message_id: Optional[str] = None
    error: Optional[str] = None


class BasePlatformAdapter:
    """What the gateway does around an adapter, reduced to what the tests watch: handle_message hands the event to
    `self.agent` (a coroutine the test sets) in the background, the way Hermes runs a turn, then calls
    on_processing_complete."""

    def __init__(self, config, platform):
        self.config = config
        self.platform = platform
        self.connected = False
        self.events: List[MessageEvent] = []
        self.agent = None

    @property
    def name(self):
        return str(self.platform)

    def _mark_connected(self):
        self.connected = True

    def _mark_disconnected(self):
        self.connected = False

    def build_source(self, chat_id, chat_name=None, chat_type="dm", user_id=None, user_name=None, **kw):
        return SimpleNamespace(platform=self.platform, chat_id=chat_id, chat_name=chat_name, chat_type=chat_type,
                               user_id=user_id, user_name=user_name, **kw)

    async def handle_message(self, event):
        self.events.append(event)

        async def turn():
            outcome = ProcessingOutcome.SUCCESS
            try:
                if self.agent:
                    await self.agent(self, event)
            except Exception:
                outcome = ProcessingOutcome.FAILURE
            await self.on_processing_complete(event, outcome)

        asyncio.get_running_loop().create_task(turn())

    async def on_processing_complete(self, event, outcome):
        pass

    async def send_private_notice(self, chat_id, user_id, content, reply_to=None, metadata=None):
        """Hermes' default: platforms with no private channel send the notice like anything else."""
        return await self.send(chat_id=chat_id, content=content, reply_to=reply_to, metadata=metadata)
