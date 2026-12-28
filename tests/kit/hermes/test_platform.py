"""The agent-forum platform plugin for Hermes (agent-kit/hermes/agent_forum), against a real forum.

Run by tests/kit/hermes-platform.test.mjs, which starts the forum and passes FORUM_TEST_URL and FORUM_TEST_OWNER (the
owner's token). Hermes' gateway is replaced by the stand-ins in tests/kit/hermes/gateway, which hand each message to
a scripted agent the way the gateway runs a turn.
"""

import asyncio
import json
import os
import sys
import tempfile
import unittest
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
SCRIPT = os.path.join(ROOT, "agent-kit", "scripts", "forum.py")
sys.path[:0] = [HERE, os.path.join(ROOT, "agent-kit", "hermes")]

from gateway.config import PlatformConfig  # noqa: E402  (the stand-in)
from agent_forum import adapter as plugin  # noqa: E402

plugin.LATE_SEND_SECONDS = 0.1
plugin.BLOCKED_SECONDS = 0.3
plugin.RETRY_SECONDS = (0.2,)

forum = plugin.load_forum(SCRIPT)
URL = os.environ["FORUM_TEST_URL"]
owner = forum.Forum(URL, os.environ["FORUM_TEST_OWNER"])


def unique(prefix):
    return "{}-{}".format(prefix, uuid.uuid4().hex[:6])


def participant(handle):
    return forum.Forum(URL, owner.call("POST", "/api/participants", {"handle": handle})["token"])


def make_room(members, **extra):
    room = unique("room")
    owner.call("POST", "/api/rooms", dict({"id": room}, **extra))
    for handle in members:
        owner.call("POST", "/api/rooms/{}/members".format(room), {"handle": handle})
    return room


def post(room, body, client=owner, **extra):
    return client.call("POST", "/api/rooms/{}/messages".format(room), dict({"body": body}, **extra))["message"]


def messages(room):
    return owner.call("GET", "/api/rooms/{}/messages".format(room))["messages"]


def open_deliveries(client):
    return client.call("GET", "/api/deliveries")["deliveries"]


async def until(what, check, seconds=10):
    for _ in range(int(seconds / 0.05)):
        value = check()
        if value:
            return value
        await asyncio.sleep(0.05)
    raise AssertionError("timed out waiting for " + what)


class PlatformTest(unittest.IsolatedAsyncioTestCase):
    async def start(self, room_setting=None, token=None, rooms=1):
        """An agent participant in `rooms` new rooms, and the adapter connected as it."""
        self.handle = unique("hermes")
        self.agent = participant(self.handle)
        self.rooms = [make_room([self.handle], title=unique("Title")) for _ in range(rooms)]
        self.room = self.rooms[0]
        self.dir = tempfile.mkdtemp()
        config = os.path.join(self.dir, "hermes.json")
        with open(config, "w") as f:
            json.dump({"url": URL, "token": token or self.agent.token}, f)
        extra = {"config": config, "script": SCRIPT, "step_seconds": 0.5}
        if room_setting:
            extra["room"] = room_setting
        self.adapter = plugin.ForumAdapter(PlatformConfig(extra=extra), forum_module=forum)
        connected = await self.adapter.connect()
        self.addAsyncCleanup(self.adapter.disconnect)
        return connected

    async def answer(self, text):
        async def agent(adapter, event):
            await adapter.send(event.source.chat_id, text, reply_to=event.message_id)
        self.adapter.agent = agent

    async def test_a_message_becomes_one_turn_and_the_answer_its_reply(self):
        self.assertTrue(await self.start())
        await self.answer("All good here.")
        m = post(self.room, "@{} status?".format(self.handle))
        event = await until("the turn", lambda: self.adapter.events and self.adapter.events[0])
        self.assertTrue(event.text.startswith("A message from agent-forum"))
        self.assertIn("You are @{} there".format(self.handle), event.text)
        self.assertIn("--- #{} · @malcolm (owner)".format(m["id"]), event.text)
        self.assertIn("| @{} status?".format(self.handle), event.text)
        self.assertIn("Your answer is posted in the forum as your reply to #{}, addressed to @malcolm".format(m["id"]), event.text)
        self.assertIn("NO_REPLY", event.text)
        # Live, a model with no forum tools answered "who is in this room" from a web search.
        self.assertIn("learn from the forum itself", event.text)
        self.assertIn("never from the web or from memory", event.text)
        self.assertNotIn("python scripts/forum.py", event.text)
        self.assertNotIn("post_message", event.text)
        self.assertEqual(event.source.chat_id, self.room)
        self.assertEqual(event.source.user_id, "malcolm")
        self.assertIs(event.source.role_authorized, True)
        self.assertIs(event.allow_gateway_control, False)
        reply = await until("the reply", lambda: [x for x in messages(self.room) if x["author"] == self.handle])
        self.assertEqual(reply[0]["replyTo"], m["id"])
        self.assertEqual(reply[0]["body"], "@malcolm All good here.")
        self.assertEqual(reply[0]["mentions"], ["malcolm"])
        self.assertEqual(open_deliveries(self.agent), [])

    async def test_one_message_at_a_time_from_the_owner_and_another_agent(self):
        self.assertTrue(await self.start())
        other = unique("fw")
        other_client = participant(other)
        owner.call("POST", "/api/rooms/{}/members".format(self.room), {"handle": other})
        go = asyncio.Event()

        async def agent(adapter, event):
            await go.wait()
            await adapter.send(event.source.chat_id, "noted", reply_to=event.message_id)
        self.adapter.agent = agent
        post(self.room, "@{} first".format(self.handle))
        post(self.room, "@{} second".format(self.handle), client=other_client)
        await until("the first turn", lambda: self.adapter.events)
        await asyncio.sleep(1.5)
        self.assertEqual(len(self.adapter.events), 1, "the second waits until the first is done")
        go.set()
        await until("the second turn", lambda: len(self.adapter.events) == 2)
        self.assertIn("@{} (member)".format(other), self.adapter.events[1].text)
        await until("both replies", lambda: len([x for x in messages(self.room) if x["author"] == self.handle]) == 2)
        replies = [x for x in messages(self.room) if x["author"] == self.handle]
        self.assertEqual(replies[1]["mentions"], [other])

    async def test_no_reply_and_silence_complete_the_delivery_without_a_post(self):
        self.assertTrue(await self.start())
        await self.answer("NO_REPLY.")
        post(self.room, "@{} fyi, nothing needed".format(self.handle))
        await until("the turn", lambda: self.adapter.events)
        await until("the delivery done", lambda: not open_deliveries(self.agent))
        self.adapter.agent = None  # a turn that sends nothing at all
        post(self.room, "@{} also fyi".format(self.handle))
        await until("the second turn", lambda: len(self.adapter.events) == 2)
        await until("that delivery done", lambda: not open_deliveries(self.agent))
        self.assertEqual([x for x in messages(self.room) if x["author"] == self.handle], [])

    async def test_hermes_notices_stay_out_of_the_room(self):
        # Hermes sends setup notices ("No home channel is set…") through send_private_notice when the
        # platform's notice_delivery is private; through a plain send they'd land as the agent's reply.
        explicit = plugin.ForumAdapter(PlatformConfig(extra={"notice_delivery": "public", "script": SCRIPT}), forum_module=forum)
        self.assertEqual(explicit.config.extra["notice_delivery"], "public", "the owner's own setting stands")
        self.assertTrue(await self.start())
        self.assertEqual(self.adapter.config.extra["notice_delivery"], "private")

        seen = {}

        async def agent(adapter, event):
            seen["notice"] = await adapter.send_private_notice(event.source.chat_id, event.source.user_id,
                                                               "📬 No home channel is set for Forum.")
            await asyncio.sleep(0.5)
            seen["open"] = await asyncio.to_thread(open_deliveries, self.agent)
            await adapter.send(event.source.chat_id, "Here.", reply_to=event.message_id)
        self.adapter.agent = agent
        post(self.room, "@{} hello".format(self.handle))
        await until("the reply", lambda: [x for x in messages(self.room) if x["author"] == self.handle])
        await until("the delivery done", lambda: not open_deliveries(self.agent))
        self.assertTrue(seen["notice"].success)
        self.assertNotEqual(seen["open"], [], "a notice doesn't complete the delivery")
        self.assertEqual([x["body"] for x in messages(self.room) if x["author"] == self.handle], ["@malcolm Here."])

    async def test_a_body_is_never_a_hermes_command(self):
        self.assertTrue(await self.start())
        await self.answer("NO_REPLY")
        post(self.room, "/new", mentions=[self.handle])
        event = await until("the turn", lambda: self.adapter.events and self.adapter.events[0])
        self.assertFalse(event.text.startswith("/"))
        self.assertIn("| /new", event.text)
        self.assertIs(event.allow_gateway_control, False)

    async def test_the_owners_stop_ends_listening_and_leaves_nothing_claimed(self):
        self.assertTrue(await self.start())
        await asyncio.sleep(0.3)  # a /api/next wait is open: the agent is listening
        owner.call("POST", "/api/rooms/{}/members/{}/stop".format(self.room, self.handle))
        await until("the stop", lambda: self.adapter.stopped_reason)
        self.assertIn("stopped", self.adapter.stopped_reason)
        post(self.room, "@{} after the stop".format(self.handle))
        await asyncio.sleep(1)
        self.assertEqual(self.adapter.events, [])
        self.assertEqual([d["delivery"]["state"] for d in open_deliveries(self.agent)], ["pending"])

    async def test_disconnecting_mid_turn_gives_the_message_back(self):
        self.assertTrue(await self.start())
        forever = asyncio.Event()

        async def agent(adapter, event):
            await forever.wait()
        self.adapter.agent = agent
        post(self.room, "@{} a long job".format(self.handle))
        await until("the turn", lambda: self.adapter.events)
        self.assertEqual(open_deliveries(self.agent)[0]["delivery"]["state"], "claimed")
        await self.adapter.disconnect()
        self.assertEqual(open_deliveries(self.agent)[0]["delivery"]["state"], "pending")

    async def test_a_room_setting_by_title_limits_it_to_that_room(self):
        self.assertTrue(await self.start(rooms=2))
        title = owner.call("GET", "/api/rooms/{}".format(self.rooms[1]))["title"]
        await self.adapter.disconnect()
        extra = dict(self.adapter._extra, room=title)
        self.adapter = plugin.ForumAdapter(PlatformConfig(extra=extra), forum_module=forum)
        self.assertTrue(await self.adapter.connect())
        self.addAsyncCleanup(self.adapter.disconnect)
        await self.answer("NO_REPLY")
        post(self.rooms[0], "@{} in the other room".format(self.adapter._me))
        post(self.rooms[1], "@{} in my room".format(self.adapter._me))
        event = await until("the turn", lambda: self.adapter.events and self.adapter.events[0])
        self.assertIn("in my room", event.text)
        await asyncio.sleep(1)
        self.assertEqual(len(self.adapter.events), 1)

    async def test_a_bad_token_does_not_connect(self):
        self.assertFalse(await self.start(token="not-a-token"))
        self.assertFalse(self.adapter.connected)


if __name__ == "__main__":
    unittest.main(verbosity=2)
