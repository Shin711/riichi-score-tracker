"""Watch Discord event Interested taps for the Flushing Riichi Club bot.

Slash commands, including /shuffle and /signup-channel, are handled by the
website's interactions endpoint. This process must not register commands.
A gateway sync would replace the club's command list and drop /player and
/import.

Online events (the word "online" in the name or location) are not capped.
"""

from __future__ import annotations

import json
import os
import time
import urllib.request
from pathlib import Path

import discord

from roster import capacity_for, roster_fields, roster_summary

TOKEN = os.environ.get("DISCORD_TOKEN") or os.environ.get("DISCORD_BOT_TOKEN")
if not TOKEN:
    raise SystemExit("Set DISCORD_TOKEN to the Flushing Riichi Club bot token.")

DEFAULT_CAPACITY = int(os.environ.get("DEFAULT_CAPACITY", "8"))
LOG_CHANNEL_ID = os.environ.get("LOG_CHANNEL_ID") or ""
DATA_DIR = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parent / "data"))
DATA_PATH = DATA_DIR / "signups.json"
CHANNEL_NAME = "upcoming-events"
CONFIG_URL = os.environ.get(
    "SIGNUP_CONFIG_URL",
    "https://flushing-riichi-mahjong-club.vercel.app/api/discord/signup-channel",
)
_REMOTE_TTL = 5.0
_remote_cache: tuple[float, dict[str, str]] | None = None


def channel_slug(name: str) -> str:
    return "".join(ch for ch in name.lower() if ch.isascii() and (ch.isalnum() or ch == "-")).strip("-")


intents = discord.Intents.default()
intents.guild_scheduled_events = True

bot = discord.Client(intents=intents)
lock = __import__("asyncio").Lock()


def install_interest_parser() -> None:
    """Keep Interested taps the library would otherwise drop.

    discord.py only emits the signup event when the user is already cached.
    Without the members intent, a first tap from someone the bot has not seen
    is discarded and the roster never changes.
    """
    state = bot._connection

    def parse(data: dict, added: bool) -> None:
        guild_id = int(data["guild_id"])
        event_id = int(data["guild_scheduled_event_id"])
        user_id = int(data["user_id"])
        guild = state._get_guild(guild_id)
        user = state.get_user(user_id) if guild is not None else None
        event = guild.get_scheduled_event(event_id) if guild is not None else None
        if event is not None and user is not None:
            if added:
                event._add_user(user)
            else:
                event._pop_user(user.id)
        state.dispatch(
            "scheduled_event_interest",
            guild_id,
            event_id,
            user_id,
            added,
            getattr(user, "bot", False),
        )

    # The library copies these into a dict at startup. Replacing the methods
    # later does not change that dict, so the old parsers would keep dropping taps.
    state.parsers["GUILD_SCHEDULED_EVENT_USER_ADD"] = lambda data: parse(data, True)
    state.parsers["GUILD_SCHEDULED_EVENT_USER_REMOVE"] = lambda data: parse(data, False)


install_interest_parser()


def load_data() -> dict:
    if not DATA_PATH.exists():
        return {"channels": {}, "explicit_channels": {}, "events": {}}
    data = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    data.setdefault("channels", {})
    data.setdefault("explicit_channels", {})
    data.setdefault("events", {})
    return data


def save_data(data: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    temporary = DATA_PATH.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, indent=2), encoding="utf-8")
    temporary.replace(DATA_PATH)


def remote_channels() -> dict[str, str] | None:
    """Guild id -> channel id from /signup-channel. None when the site is down."""
    global _remote_cache
    now = time.monotonic()
    if _remote_cache and now - _remote_cache[0] < _REMOTE_TTL:
        return _remote_cache[1]
    try:
        request = urllib.request.Request(
            CONFIG_URL,
            headers={"accept": "application/json", "user-agent": "FlushingRiichiClub"},
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            body = json.loads(response.read().decode())
        raw = body.get("channels") or {}
        cleaned = {
            str(guild_id): str(channel_id)
            for guild_id, channel_id in raw.items()
            if str(channel_id).isdigit()
        }
    except Exception as error:
        print(f"Signup channel config unavailable: {error}")
        return _remote_cache[1] if _remote_cache else None
    _remote_cache = (now, cleaned)
    return cleaned


def entry_for(data: dict, event: discord.ScheduledEvent) -> dict:
    key = str(event.id)
    if key not in data["events"]:
        data["events"][key] = {
            "message_id": None,
            "guild_id": event.guild_id,
            "signups": [],
        }
    return data["events"][key]


def event_location(event: discord.ScheduledEvent) -> str:
    try:
        return event.location or ""
    except Exception:
        return ""


def roster_embed(event: discord.ScheduledEvent, entry: dict) -> discord.Embed:
    capacity = capacity_for(event.name or "", event_location(event), event.description, DEFAULT_CAPACITY)
    signups = entry["signups"]
    link = f"https://discord.com/events/{event.guild_id}/{event.id}"
    embed = discord.Embed(
        title=event.name,
        url=link,
        colour=discord.Colour.blurple(),
        description=f"{roster_summary(capacity)}\n[Open the event]({link})",
    )
    if event.start_time is not None:
        embed.timestamp = event.start_time
    for name, value in roster_fields(signups, capacity):
        embed.add_field(name=name, value=value, inline=False)
    embed.set_footer(text="Order unknown means the tap happened before the bot saw it.")
    return embed


async def channel_by_id(guild: discord.Guild, channel_id: str | int) -> discord.TextChannel | None:
    channel = guild.get_channel(int(channel_id)) or bot.get_channel(int(channel_id))
    if isinstance(channel, discord.TextChannel):
        return channel
    try:
        fetched = await bot.fetch_channel(int(channel_id))
    except discord.HTTPException:
        return None
    return fetched if isinstance(fetched, discord.TextChannel) else None


async def log_channel_for(guild: discord.Guild, data: dict) -> discord.TextChannel | None:
    if LOG_CHANNEL_ID:
        return await channel_by_id(guild, LOG_CHANNEL_ID)

    remote = (remote_channels() or {}).get(str(guild.id))
    if remote:
        channel = await channel_by_id(guild, remote)
        if channel is not None:
            data["explicit_channels"][str(guild.id)] = channel.id
            return channel

    explicit = data.get("explicit_channels", {}).get(str(guild.id))
    if explicit:
        channel = await channel_by_id(guild, explicit)
        if channel is not None:
            return channel

    saved = data["channels"].get(str(guild.id))
    if saved:
        channel = guild.get_channel(int(saved))
        if isinstance(channel, discord.TextChannel) and channel_slug(channel.name) == CHANNEL_NAME:
            return channel

    for channel in guild.text_channels:
        if channel_slug(channel.name) == CHANNEL_NAME:
            data["channels"][str(guild.id)] = channel.id
            print(f"Signup lists go to #{channel.name} in {guild.name}")
            return channel

    print(f"No #{CHANNEL_NAME} in {guild.name}.")
    return None


async def refresh(event: discord.ScheduledEvent, entry: dict, data: dict) -> None:
    guild = event.guild or bot.get_guild(event.guild_id)
    if guild is None:
        print(f"Guild {event.guild_id} is not available")
        return
    previous_id = entry.get("channel_id") or data["channels"].get(str(guild.id))
    channel = await log_channel_for(guild, data)
    if channel is None:
        return
    embed = roster_embed(event, entry)
    message_id = entry.get("message_id")
    moved = message_id is not None and previous_id and int(previous_id) != channel.id
    if message_id is not None and not moved:
        try:
            message = await channel.fetch_message(int(message_id))
            await message.edit(embed=embed)
            entry["channel_id"] = channel.id
            return
        except discord.NotFound:
            entry["message_id"] = None
        except discord.Forbidden:
            print(f"Cannot edit roster {message_id} in #{channel.name}; posting a new one")
            entry["message_id"] = None
    try:
        message = await channel.send(embed=embed)
    except discord.Forbidden:
        print(f"Cannot send in #{channel.name}")
        return
    if moved and previous_id and message_id:
        previous = guild.get_channel(int(previous_id))
        if isinstance(previous, discord.TextChannel):
            try:
                stale = await previous.fetch_message(int(message_id))
                await stale.delete()
            except discord.HTTPException:
                pass
    entry["message_id"] = message.id
    entry["channel_id"] = channel.id


async def full_event(event: discord.ScheduledEvent) -> discord.ScheduledEvent:
    guild = event.guild or (bot.get_guild(event.guild_id) if event.guild_id else None)
    if guild is None:
        return event
    try:
        return await guild.fetch_scheduled_event(event.id)
    except discord.HTTPException:
        return event


def remember(entry: dict, user_id: int, ordered: bool) -> None:
    for row in entry["signups"]:
        if int(row["id"]) == user_id:
            if ordered:
                row["ordered"] = True
            return
    entry["signups"].append({"id": user_id, "ordered": ordered})


def forget(entry: dict, user_id: int) -> None:
    entry["signups"] = [row for row in entry["signups"] if int(row["id"]) != user_id]


def still_open(event: discord.ScheduledEvent) -> bool:
    return event.status.value not in (3, 4)


async def seed(event: discord.ScheduledEvent, data: dict) -> None:
    if not still_open(event):
        return
    event = await full_event(event)
    if not still_open(event):
        return
    entry = entry_for(data, event)
    already_tracking = bool(entry["signups"]) or entry.get("message_id") is not None
    current_ids: list[int] = []
    async for user in event.users(limit=None):
        if bot.user is None or user.id != bot.user.id:
            current_ids.append(user.id)
    current = set(current_ids)
    entry["signups"] = [row for row in entry["signups"] if int(row["id"]) in current]
    for user_id in current_ids:
        if any(int(row["id"]) == user_id for row in entry["signups"]):
            continue
        # The first pass can only mark existing subscribers as unknown.
        # Someone new on a roster we already posted tapped while we were online.
        remember(entry, user_id, ordered=already_tracking)
    print(f"Roster for {event.name}: {len(entry['signups'])} signup(s)")
    await refresh(event, entry, data)


@bot.event
async def on_ready() -> None:
    print(f"Logged in as {bot.user}")
    async with lock:
        data = load_data()
        for guild in bot.guilds:
            await log_channel_for(guild, data)
            for event in list(guild.scheduled_events):
                try:
                    await seed(event, data)
                except discord.HTTPException as error:
                    print(f"Could not read event {event.id}: {error}")
        save_data(data)


@bot.event
async def on_scheduled_event_create(event: discord.ScheduledEvent) -> None:
    async with lock:
        data = load_data()
        try:
            await seed(event, data)
        except discord.HTTPException as error:
            print(f"Could not read new event {event.id}: {error}")
        save_data(data)


@bot.event
async def on_scheduled_event_update(
    before: discord.ScheduledEvent, after: discord.ScheduledEvent
) -> None:
    async with lock:
        data = load_data()
        after = await full_event(after)
        entry = data["events"].get(str(after.id))
        if entry is None:
            if still_open(after):
                try:
                    await seed(after, data)
                except discord.HTTPException as error:
                    print(f"Could not read event {after.id}: {error}")
            save_data(data)
            return
        if not still_open(after):
            save_data(data)
            return
        await refresh(after, entry, data)
        save_data(data)


@bot.event
async def on_scheduled_event_interest(
    guild_id: int, event_id: int, user_id: int, added: bool, is_bot: bool
) -> None:
    if is_bot or (bot.user is not None and user_id == bot.user.id):
        return
    async with lock:
        data = load_data()
        guild = bot.get_guild(guild_id)
        if guild is None:
            print(f"Guild {guild_id} is not available")
            return
        event = guild.get_scheduled_event(event_id)
        if event is None:
            try:
                event = await guild.fetch_scheduled_event(event_id)
            except discord.HTTPException as error:
                print(f"Could not read event {event_id}: {error}")
                return
        event = await full_event(event)
        if added:
            entry = entry_for(data, event)
            remember(entry, user_id, ordered=True)
            place = next(
                index
                for index, row in enumerate(entry["signups"], start=1)
                if int(row["id"]) == user_id
            )
            print(f"User {user_id} interested in {event.name} at place {place}")
        else:
            entry = data["events"].get(str(event.id))
            if entry is None:
                return
            forget(entry, user_id)
            print(f"User {user_id} removed interest from {event.name}")
        await refresh(event, entry, data)
        save_data(data)


def main() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    bot.run(TOKEN)


if __name__ == "__main__":
    main()
