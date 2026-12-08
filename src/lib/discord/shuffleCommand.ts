/**
 * `/shuffle` and its buttons for the Flushing Riichi Club bot.
 *
 * `where` picks Online or In person. Both deal the same tables of 4.
 * Discord delivers these to the interactions endpoint, not to the gateway
 * process that watches event signups.
 */

import { after } from "next/server";

import {
  botJson,
  editChannelMessage,
  getChannelMessage,
  getGuildMemberName,
  getReactionUserIds,
  postChannelMessage,
  type DiscordMessagePayload,
} from "@/lib/discord/bot";
import {
  ephemeralReply,
  InteractionResponseType,
  MessageFlags,
  interactionUser,
  type Interaction,
} from "@/lib/discord/interactions";
import {
  confirmButtons,
  deal,
  defaultRoleName,
  isShuffleControlId,
  missingRoleMention,
  parseShuffleId,
  parseShuffleVenue,
  renderGroups,
  JOINED_MARK,
  renderSignup,
  rosterIds,
  shuffleButtons,
  signupHeader,
  toggle,
  SHUFFLE_COMMAND_NAME,
  type ShuffleVenue,
} from "@/lib/discord/shuffle";

const THUMBS = "👍";

type Reply = Record<string, unknown>;

function commandBool(interaction: Interaction, name: string, fallback: boolean): boolean {
  const option = interaction.data?.options?.find((entry) => entry.name === name);
  if (option?.value == null) return fallback;
  if (typeof option.value === "boolean") return option.value;
  return String(option.value) === "true";
}

async function roleIdByName(guildId: string, roleName: string): Promise<string | null> {
  try {
    const roles = await botJson<Array<{ id?: string; name?: string }>>(
      `/guilds/${guildId}/roles`,
      { method: "GET" },
      "Discord rejected the role list"
    );
    const role = roles.find((entry) => entry.name?.toLowerCase() === roleName && entry.id);
    return role?.id ?? null;
  } catch (error) {
    console.error("[discord] shuffle role lookup failed", error);
    return null;
  }
}

async function displayNames(guildId: string, ids: readonly string[]): Promise<string[]> {
  return Promise.all(ids.map((id) => getGuildMemberName(guildId, id)));
}

async function playerIds(channelId: string, content: string, messageId: string): Promise<{
  ids: string[];
  buttonJoin: boolean;
} | null> {
  const fromButtons = rosterIds(content);
  if (fromButtons) return { ids: fromButtons, buttonJoin: true };
  const fromThumbs = await getReactionUserIds(channelId, messageId, THUMBS);
  return { ids: fromThumbs, buttonJoin: false };
}

async function editSignup(
  channelId: string,
  messageId: string,
  content: string,
  venue: ShuffleVenue
): Promise<boolean> {
  const payload: DiscordMessagePayload = {
    content,
    components: shuffleButtons(venue),
    allowed_mentions: { parse: [] },
  };
  return editChannelMessage(channelId, messageId, payload);
}

async function editOriginal(interaction: Interaction, body: DiscordMessagePayload): Promise<void> {
  const response = await fetch(
    `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowed_mentions: { parse: [] }, ...body }),
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok) {
    console.error("[discord] shuffle reply edit failed", response.status, await response.text().catch(() => ""));
  }
}

export async function handleShuffleCommand(interaction: Interaction): Promise<Reply> {
  if (interaction.data?.name !== SHUFFLE_COMMAND_NAME) {
    return ephemeralReply("That command is not available.");
  }
  const guildId = interaction.guild_id;
  const channelId = interaction.channel_id;
  if (!guildId || !channelId) return ephemeralReply("Use this in a server text channel.");

  const venue = parseShuffleVenue(
    interaction.data?.options?.find((option) => option.name === "where")?.value
  );
  const ping = commandBool(interaction, "ping", false);
  let mention: string | null = null;
  let allowedMentions: DiscordMessagePayload["allowed_mentions"] = { parse: [] };
  if (ping) {
    const chosen = interaction.data?.options?.find((option) => option.name === "role")?.value;
    const roleId =
      typeof chosen === "string" && /^\d+$/.test(chosen)
        ? chosen
        : await roleIdByName(guildId, defaultRoleName(venue));
    if (roleId) {
      mention = `<@&${roleId}>`;
      allowedMentions = { parse: [], roles: [roleId] };
    } else {
      mention = missingRoleMention(venue);
    }
  }

  return {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: {
      content: renderSignup(signupHeader(mention, venue), []),
      components: shuffleButtons(venue),
      allowed_mentions: allowedMentions,
    },
  };
}

async function handleJoin(interaction: Interaction, venue: ShuffleVenue): Promise<Reply> {
  const user = interactionUser(interaction);
  const channelId = interaction.channel_id;
  const messageId = interaction.message?.id;
  if (!user || !channelId || !messageId) {
    return ephemeralReply("Missing the shuffle message.");
  }
  const message = await getChannelMessage(channelId, messageId);
  if (!message) return ephemeralReply("Could not read the signup.");
  const ids = rosterIds(message.content);
  if (!ids) return ephemeralReply("This signup uses 👍. Add one to join.");
  const next = toggle(ids, user.id);
  const header = message.content.split(JOINED_MARK, 1)[0];
  const edited = await editSignup(channelId, messageId, renderSignup(header, next.ids), venue);
  if (!edited) return ephemeralReply("Could not update the list.");
  return ephemeralReply(next.joined ? "You're in." : "You're out.");
}

async function handleDeal(interaction: Interaction, venue: ShuffleVenue): Promise<Reply> {
  const channelId = interaction.channel_id;
  const messageId = interaction.message?.id;
  if (!channelId || !messageId) return ephemeralReply("Missing the shuffle message.");
  const message = await getChannelMessage(channelId, messageId);
  if (!message) return ephemeralReply("Could not read the signup.");
  const players = await playerIds(channelId, message.content, messageId);
  if (!players) return ephemeralReply("Could not read the signup.");
  if (players.ids.length === 0) {
    return ephemeralReply(
      players.buttonJoin
        ? "Nobody has joined yet. Press Join."
        : "Nobody has added 👍 yet. Add one to join."
    );
  }
  const noun = players.ids.length === 1 ? "person" : "people";
  const how = players.buttonJoin ? "pressed Join" : "added 👍";
  const lead = venue === "irl" ? "In-person shuffle. " : "";
  return {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: {
      flags: MessageFlags.Ephemeral,
      content: `${lead}This splits ${players.ids.length} ${noun} who ${how}. It does not add you.`,
      components: confirmButtons(messageId, players.buttonJoin, venue),
      allowed_mentions: { parse: [] },
    },
  };
}

async function postGroups(
  interaction: Interaction,
  messageId: string,
  venue: ShuffleVenue
): Promise<void> {
  const channelId = interaction.channel_id;
  const guildId = interaction.guild_id;
  if (!channelId || !guildId) {
    await editOriginal(interaction, { content: "Missing the channel." });
    return;
  }
  try {
    const message = await getChannelMessage(channelId, messageId);
    if (!message) {
      await editOriginal(interaction, { content: "Could not read the signup." });
      return;
    }
    const players = await playerIds(channelId, message.content, messageId);
    const ids = players?.ids ?? [];
    const names = await displayNames(guildId, ids);
    const { tables, sitting } = deal(names);
    await postChannelMessage(channelId, {
      content: renderGroups(venue, tables, sitting, names.length),
    });
    await editOriginal(interaction, { content: "Groups posted.", components: [] });
  } catch (error) {
    console.error("[discord] shuffle deal failed", error);
    await editOriginal(interaction, { content: "Could not post the groups. Try it again." });
  }
}

export async function handleShuffleButton(interaction: Interaction): Promise<Reply> {
  const customId = interaction.data?.custom_id ?? "";
  if (!isShuffleControlId(customId)) return ephemeralReply("That button is no longer valid.");
  const control = parseShuffleId(customId);
  if (!control) return ephemeralReply("That button is no longer valid.");

  if (control.action === "join") return handleJoin(interaction, control.venue);
  if (control.action === "deal") return handleDeal(interaction, control.venue);
  if (control.action === "cancel") {
    const hint = control.buttonJoin ? "Press Join to play." : "Add a 👍 to join.";
    return {
      type: InteractionResponseType.UpdateMessage,
      data: { content: `Cancelled. ${hint}`, components: [], allowed_mentions: { parse: [] } },
    };
  }

  if (!interaction.application_id || !interaction.token) {
    return ephemeralReply("Discord didn't send what's needed to deal. Try again.");
  }
  const messageId = control.messageId;
  after(() => postGroups(interaction, messageId, control.venue));
  return {
    type: InteractionResponseType.DeferredChannelMessageWithSource,
    data: { flags: MessageFlags.Ephemeral },
  };
}
