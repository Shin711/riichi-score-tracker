import { after } from "next/server";

import {
  DiscordBotError,
  getBotToken,
  getGameLogChannelId,
  postChannelMessage,
} from "@/lib/discord/bot";
import {
  buildGameLogWebhookPayload,
  type GameLogOptions,
  type GameLogRow,
} from "@/lib/discord/gameLogMessage";
import { getGameLogWebhook, postWebhookMessage } from "@/lib/discord/webhook";
import type { MajsoulGameStats } from "@/lib/majsoul/stats";

/**
 * Queues a post of this game to the Discord log channel once the response has
 * been sent, so a slow or broken Discord never delays (or fails) recording it.
 *
 * Prefers the `Flushing Riichi Club` bot (`DISCORD_BOT_TOKEN` +
 * `DISCORD_LOG_CHANNEL_ID`) and falls back to `DISCORD_LOG_WEBHOOK_URL` if
 * unset or if the bot has not been granted channel posting permissions yet.
 */
export function postGameLogAfterResponse(
  row: GameLogRow,
  stats: MajsoulGameStats | null = null,
  options: GameLogOptions = {}
): void {
  const channelId = getGameLogChannelId();
  const useBot = Boolean(channelId && getBotToken());
  const webhook = getGameLogWebhook();
  if (!useBot && !webhook) return;

  after(async () => {
    try {
      const payload = buildGameLogWebhookPayload(row, stats, options);
      if (useBot && channelId) {
        try {
          await postChannelMessage(channelId, payload);
          return;
        } catch (e) {
          if (
            webhook &&
            e instanceof DiscordBotError &&
            (e.status === 403 || e.status === 404)
          ) {
            console.warn(
              `[discord] bot lacks permission in game-log channel ${channelId}; falling back to webhook`
            );
          } else {
            throw e;
          }
        }
      }
      if (webhook) {
        await postWebhookMessage(webhook, payload);
      }
    } catch (e) {
      console.error("[discord] game log post failed:", e);
    }
  });
}
