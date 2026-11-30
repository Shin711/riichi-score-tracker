import type { SupabaseClient } from "@supabase/supabase-js";
import { after } from "next/server";

import {
  deleteChannelMessage,
  DiscordBotError,
  getBotToken,
  getLeaderboardChannelId,
  postChannelMessage,
  type PostedMessage,
} from "@/lib/discord/bot";
import { buildLeaderboardWebhookPayloads } from "@/lib/discord/leaderboardMessage";
import {
  deleteWebhookMessage,
  getLeaderboardWebhook,
  postWebhookMessage,
  type DiscordMessage,
  type DiscordWebhook,
} from "@/lib/discord/webhook";
import { buildCurrentMonthLeaderboard } from "@/lib/leaderboard/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";

const POSTS_TABLE = "discord_leaderboard_posts";

export type DiscordLeaderboardSyncResult =
  | { status: "posted"; messageIds: string[]; replaced: string[] }
  | { status: "skipped"; reason: string };

export function isDiscordLeaderboardConfigured(): boolean {
  return (
    (getBotToken() !== null && getLeaderboardChannelId() !== null) ||
    getLeaderboardWebhook() !== null
  );
}

async function readLastMessageIds(
  supabase: SupabaseClient,
  postKey: string
): Promise<string[]> {
  const { data, error } = await supabase
    .from(POSTS_TABLE)
    .select("message_id, message_ids")
    .eq("webhook_id", postKey)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) return [];
  const ids = (data.message_ids as string[] | null) ?? [];
  return ids.length > 0 ? ids : [data.message_id as string];
}

async function deleteAllWebhookMessages(
  webhook: DiscordWebhook,
  messageIds: string[]
): Promise<void> {
  for (const id of messageIds) {
    await deleteWebhookMessage(webhook, id);
  }
}

async function deleteAllChannelMessages(
  channelId: string,
  messageIds: string[]
): Promise<void> {
  for (const id of messageIds) {
    await deleteChannelMessage(channelId, id);
  }
}

async function syncViaBotChannel(
  supabase: SupabaseClient,
  channelId: string
): Promise<DiscordLeaderboardSyncResult> {
  const postKey = `bot:${channelId}`;
  const leaderboard = await buildCurrentMonthLeaderboard(supabase);
  const previousBotIds = await readLastMessageIds(supabase, postKey);

  // If the legacy webhook URL is still configured during cutover, clean up its
  // last standings post once the bot has posted the replacement.
  const legacyWebhook = getLeaderboardWebhook();
  const legacyWebhookIds = legacyWebhook
    ? await readLastMessageIds(supabase, legacyWebhook.id)
    : [];

  const posted: PostedMessage[] = [];
  try {
    for (const payload of buildLeaderboardWebhookPayloads(leaderboard)) {
      posted.push(await postChannelMessage(channelId, payload));
    }
  } catch (e) {
    await deleteAllChannelMessages(
      channelId,
      posted.map((message) => message.id)
    ).catch((cleanupError) =>
      console.error("[discord] could not clean up partial leaderboard post:", cleanupError)
    );
    throw e;
  }

  const postedIds = posted.map((message) => message.id);
  const { error } = await supabase.from(POSTS_TABLE).upsert(
    {
      webhook_id: postKey,
      channel_id: channelId,
      message_id: postedIds[0],
      message_ids: postedIds,
      posted_at: new Date().toISOString(),
    },
    { onConflict: "webhook_id" }
  );
  if (error) throw new Error(error.message);

  await deleteAllChannelMessages(
    channelId,
    previousBotIds.filter((id) => !postedIds.includes(id))
  );

  if (legacyWebhook && legacyWebhookIds.length > 0) {
    await deleteAllWebhookMessages(legacyWebhook, legacyWebhookIds).catch((cleanupError) =>
      console.warn("[discord] could not delete legacy webhook leaderboard post:", cleanupError)
    );
    await supabase.from(POSTS_TABLE).delete().eq("webhook_id", legacyWebhook.id);
  }

  return {
    status: "posted",
    messageIds: postedIds,
    replaced: [...previousBotIds, ...legacyWebhookIds],
  };
}

/**
 * Posts the current month's standings to Discord (unranked players first, then
 * one message per 50 ranked players) and deletes the previous set, so the
 * channel opens on the ranked scoring.
 *
 * Prefers the consolidated `Flushing Riichi Club` bot (`DISCORD_BOT_TOKEN` +
 * `DISCORD_LEADERBOARD_CHANNEL_ID`) and falls back to `DISCORD_LEADERBOARD_WEBHOOK_URL`.
 *
 * Posts before deleting: if Discord rejects any new message, the ones already
 * posted this run are removed and the old set stays up, which beats leaving
 * the channel with a half-posted or missing leaderboard.
 */
export async function syncDiscordLeaderboardMessage(
  supabase: SupabaseClient
): Promise<DiscordLeaderboardSyncResult> {
  const channelId = getLeaderboardChannelId();
  const webhook = getLeaderboardWebhook();
  if (channelId && getBotToken()) {
    try {
      return await syncViaBotChannel(supabase, channelId);
    } catch (e) {
      if (webhook && e instanceof DiscordBotError && (e.status === 403 || e.status === 404)) {
        console.warn(
          `[discord] bot lacks permission in leaderboard channel ${channelId}; falling back to webhook`
        );
      } else {
        throw e;
      }
    }
  }

  if (!webhook) {
    return {
      status: "skipped",
      reason:
        "Neither DISCORD_LEADERBOARD_CHANNEL_ID (+ DISCORD_BOT_TOKEN) nor DISCORD_LEADERBOARD_WEBHOOK_URL is set.",
    };
  }

  const leaderboard = await buildCurrentMonthLeaderboard(supabase);
  const previousMessageIds = await readLastMessageIds(supabase, webhook.id);

  const posted: DiscordMessage[] = [];
  try {
    for (const payload of buildLeaderboardWebhookPayloads(leaderboard)) {
      posted.push(await postWebhookMessage(webhook, payload));
    }
  } catch (e) {
    await deleteAllWebhookMessages(
      webhook,
      posted.map((message) => message.id)
    ).catch((cleanupError) =>
      console.error("[discord] could not clean up partial leaderboard post:", cleanupError)
    );
    throw e;
  }

  const postedIds = posted.map((message) => message.id);
  const { error } = await supabase.from(POSTS_TABLE).upsert(
    {
      webhook_id: webhook.id,
      channel_id: posted[0].channelId,
      message_id: postedIds[0],
      message_ids: postedIds,
      posted_at: new Date().toISOString(),
    },
    { onConflict: "webhook_id" }
  );
  if (error) throw new Error(error.message);

  await deleteAllWebhookMessages(
    webhook,
    previousMessageIds.filter((id) => !postedIds.includes(id))
  );

  return {
    status: "posted",
    messageIds: postedIds,
    replaced: previousMessageIds,
  };
}

/**
 * Queues a standings refresh to run once the response has been sent, so a slow
 * or broken Discord never delays (or fails) recording a game.
 */
export function refreshDiscordLeaderboardAfterResponse(): void {
  if (!isDiscordLeaderboardConfigured()) return;

  after(async () => {
    const supabase = getSupabaseAdmin();
    if (!supabase) return;
    try {
      await syncDiscordLeaderboardMessage(supabase);
    } catch (e) {
      console.error("[discord] leaderboard sync failed:", e);
    }
  });
}
