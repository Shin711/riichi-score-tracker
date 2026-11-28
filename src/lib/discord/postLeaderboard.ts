import type { SupabaseClient } from "@supabase/supabase-js";
import { after } from "next/server";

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
  return getLeaderboardWebhook() !== null;
}

async function readLastMessageIds(
  supabase: SupabaseClient,
  webhook: DiscordWebhook
): Promise<string[]> {
  const { data, error } = await supabase
    .from(POSTS_TABLE)
    .select("message_id, message_ids")
    .eq("webhook_id", webhook.id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) return [];
  const ids = (data.message_ids as string[] | null) ?? [];
  return ids.length > 0 ? ids : [data.message_id as string];
}

async function deleteAll(webhook: DiscordWebhook, messageIds: string[]): Promise<void> {
  for (const id of messageIds) {
    await deleteWebhookMessage(webhook, id);
  }
}

/**
 * Posts the current month's standings to Discord (one message per 50 ranked
 * players, then the unranked players in their own post) and deletes the
 * previous set, so the channel holds exactly one leaderboard at the bottom.
 *
 * Posts before deleting: if Discord rejects any new message, the ones already
 * posted this run are removed and the old set stays up, which beats leaving
 * the channel with a half-posted or missing leaderboard.
 */
export async function syncDiscordLeaderboardMessage(
  supabase: SupabaseClient
): Promise<DiscordLeaderboardSyncResult> {
  const webhook = getLeaderboardWebhook();
  if (!webhook) {
    return { status: "skipped", reason: "DISCORD_LEADERBOARD_WEBHOOK_URL is not set." };
  }

  const leaderboard = await buildCurrentMonthLeaderboard(supabase);
  const previousMessageIds = await readLastMessageIds(supabase, webhook);

  const posted: DiscordMessage[] = [];
  try {
    for (const payload of buildLeaderboardWebhookPayloads(leaderboard)) {
      posted.push(await postWebhookMessage(webhook, payload));
    }
  } catch (e) {
    await deleteAll(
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

  await deleteAll(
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
