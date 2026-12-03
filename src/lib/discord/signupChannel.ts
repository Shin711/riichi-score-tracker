/**
 * `/signup-channel` chooses where event rosters are posted.
 *
 * The gateway process that watches Interested taps reads this from
 * `GET /api/discord/signup-channel`. The value lives in `maintenance_state`
 * so the website and the gateway share one setting.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { getSupabaseAdmin } from "@/lib/supabase/server";
import {
  ephemeralReply,
  type Interaction,
} from "@/lib/discord/interactions";

export const SIGNUP_CHANNEL_COMMAND_NAME = "signup-channel";
export const SIGNUP_CHANNEL_KEY = "discord_signup_channel";

const MANAGE_GUILD = BigInt(1 << 5);
const ADMINISTRATOR = BigInt(1 << 3);

export const SIGNUP_CHANNEL_COMMAND = {
  name: SIGNUP_CHANNEL_COMMAND_NAME,
  description: "Post event signup order in this channel",
  dm_permission: false,
  default_member_permissions: String(MANAGE_GUILD),
  options: [
    {
      type: 7,
      name: "channel",
      description: "Channel that should receive the ordered lists",
      required: true,
      channel_types: [0, 5],
    },
  ],
} as const;

export function hasManageGuild(permissions: string | undefined): boolean {
  if (!permissions || !/^\d+$/.test(permissions)) return false;
  const bits = BigInt(permissions);
  return (bits & ADMINISTRATOR) === ADMINISTRATOR || (bits & MANAGE_GUILD) === MANAGE_GUILD;
}

export function signupChannelsFromValue(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const channels = (value as { channels?: unknown }).channels;
  if (!channels || typeof channels !== "object") return {};
  const saved: Record<string, string> = {};
  for (const [guildId, channelId] of Object.entries(channels)) {
    if (typeof channelId === "string" && /^\d+$/.test(guildId) && /^\d+$/.test(channelId)) {
      saved[guildId] = channelId;
    }
  }
  return saved;
}

export async function readSignupChannels(
  supabase: SupabaseClient
): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from("maintenance_state")
    .select("value_json")
    .eq("key", SIGNUP_CHANNEL_KEY)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return signupChannelsFromValue(data?.value_json);
}

export async function writeSignupChannel(
  supabase: SupabaseClient,
  guildId: string,
  channelId: string
): Promise<void> {
  const channels = await readSignupChannels(supabase);
  channels[guildId] = channelId;
  const { error } = await supabase.from("maintenance_state").upsert({
    key: SIGNUP_CHANNEL_KEY,
    value_json: { channels },
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
}

export async function handleSignupChannelCommand(interaction: Interaction) {
  if (interaction.data?.name !== SIGNUP_CHANNEL_COMMAND_NAME) {
    return ephemeralReply("That command is not available.");
  }
  const guildId = interaction.guild_id;
  if (!guildId) return ephemeralReply("Use this in the club server.");
  if (!hasManageGuild(interaction.member?.permissions)) {
    return ephemeralReply("You need Manage Server to do that.");
  }
  const channelId = interaction.data?.options?.find((option) => option.name === "channel")?.value;
  if (typeof channelId !== "string" || !/^\d+$/.test(channelId)) {
    return ephemeralReply("Pick a text channel for the signup lists.");
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) return ephemeralReply("The database is not configured.");
  try {
    await writeSignupChannel(supabase, guildId, channelId);
  } catch (error) {
    console.error("[discord] signup channel save failed", error);
    return ephemeralReply("Could not save that channel. Try it again.");
  }
  return ephemeralReply(`Signup lists will be posted in <#${channelId}>.`);
}
