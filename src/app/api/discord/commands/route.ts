import { NextResponse } from "next/server";

import { authorizeCron } from "@/lib/cron/auth";
import {
  checkBotChannelAccess,
  CLUB_BOT_NAME,
  getApprovalChannelId,
  getBotApplicationId,
  getBotToken,
  getChannelGuildId,
  getGameLogChannelId,
  getGuildId,
  getLeaderboardChannelId,
  getPlayerBotToken,
  getQuizChannelId,
  leaveGuild,
  syncBotIdentity,
  type BotChannelAccess,
} from "@/lib/discord/bot";
import { registerClubCommands, unregisterClubCommands } from "@/lib/discord/commands";
import {
  deleteDiscordWebhook,
  getGameLogWebhook,
  getLeaderboardWebhook,
  getWebhookChannelId,
} from "@/lib/discord/webhook";

async function resolveClubGuildId(
  botToken: string,
  legacyPlayerToken: string | null
): Promise<string | null> {
  const explicit = getGuildId();
  if (explicit) return explicit;

  const candidateChannels = [
    getQuizChannelId(),
    getApprovalChannelId(),
    getLeaderboardChannelId(),
    getGameLogChannelId(),
  ].filter((id): id is string => Boolean(id));

  for (const channelId of candidateChannels) {
    const fromMainBot = await getChannelGuildId(channelId, botToken);
    if (fromMainBot) return fromMainBot;
    if (legacyPlayerToken) {
      const fromLegacyBot = await getChannelGuildId(channelId, legacyPlayerToken);
      if (fromLegacyBot) return fromLegacyBot;
    }
  }

  return null;
}

/**
 * Registers the Flushing Riichi Club commands (`/player`, `/import`, `/shuffle`,
 * `/signup-channel`) on `DISCORD_BOT_TOKEN`, syncs its Discord display name,
 * checks channel permissions, and cleans up leftover copies of those commands
 * on `DISCORD_PLAYER_BOT_TOKEN`.
 *
 * Passing `?retireLegacy=1` also removes the retired second bot from the guild
 * and deletes the legacy leaderboard/game-log webhooks once channel access is
 * confirmed.
 *
 * Called after deploy:
 *   curl -H "Authorization: Bearer $CRON_SECRET" -X POST …/api/discord/commands
 */
export async function POST(req: Request) {
  const denied = authorizeCron(req);
  if (denied) return denied;

  const botToken = getBotToken();
  if (!botToken) {
    return NextResponse.json(
      {
        error:
          "DISCORD_BOT_TOKEN is not set. Configure the Flushing Riichi Club bot token before registering commands.",
      },
      { status: 503 }
    );
  }

  try {
    const legacyPlayerToken = getPlayerBotToken();
    const guildId = await resolveClubGuildId(botToken, legacyPlayerToken);
    if (!guildId) {
      return NextResponse.json(
        {
          error:
            "Set DISCORD_GUILD_ID (or let Flushing Riichi Club see a configured Discord channel) so the server can be identified.",
        },
        { status: 502 }
      );
    }

    const [{ applicationId, commands }, botIdentity] = await Promise.all([
      registerClubCommands(guildId, botToken),
      syncBotIdentity(guildId, botToken, CLUB_BOT_NAME),
    ]);

    let removedFromLegacyBot = false;
    if (legacyPlayerToken) {
      removedFromLegacyBot = await unregisterClubCommands(
        guildId,
        legacyPlayerToken,
        applicationId
      ).catch(() => false);
    }

    const leaderboardWebhook = getLeaderboardWebhook();
    const gameLogWebhook = getGameLogWebhook();
    const [leaderboardChannelId, gameLogChannelId] = await Promise.all([
      getLeaderboardChannelId() ??
        (leaderboardWebhook ? getWebhookChannelId(leaderboardWebhook) : Promise.resolve(null)),
      getGameLogChannelId() ??
        (gameLogWebhook ? getWebhookChannelId(gameLogWebhook) : Promise.resolve(null)),
    ]);

    const namedChannels = {
      quiz: getQuizChannelId(),
      approval: getApprovalChannelId(),
      leaderboard: leaderboardChannelId,
      gameLog: gameLogChannelId,
    };
    const channelEntries = await Promise.all(
      (Object.entries(namedChannels) as Array<[keyof typeof namedChannels, string | null]>).map(
        async ([key, channelId]): Promise<[string, BotChannelAccess | null]> => {
          if (!channelId) return [key, null];
          const access = await checkBotChannelAccess(guildId, botIdentity.id, channelId, botToken);
          return [key, access];
        }
      )
    );
    const channels = Object.fromEntries(channelEntries) as Record<
      keyof typeof namedChannels,
      BotChannelAccess | null
    >;

    const retireLegacy = new URL(req.url).searchParams.get("retireLegacy") === "1";
    let retired:
      | {
          legacyBotLeftGuild: boolean;
          deletedLeaderboardWebhook: boolean;
          deletedGameLogWebhook: boolean;
        }
      | undefined;

    if (retireLegacy) {
      let legacyBotLeftGuild = false;
      if (legacyPlayerToken) {
        const legacyAppId = await getBotApplicationId(legacyPlayerToken).catch(() => null);
        if (legacyAppId && legacyAppId !== applicationId) {
          legacyBotLeftGuild = await leaveGuild(guildId, legacyPlayerToken).catch(() => false);
        }
      }

      const deletedLeaderboardWebhook =
        leaderboardWebhook && channels.leaderboard?.canPost
          ? await deleteDiscordWebhook(leaderboardWebhook).catch(() => false)
          : false;
      const deletedGameLogWebhook =
        gameLogWebhook && channels.gameLog?.canPost
          ? await deleteDiscordWebhook(gameLogWebhook).catch(() => false)
          : false;

      retired = {
        legacyBotLeftGuild,
        deletedLeaderboardWebhook,
        deletedGameLogWebhook,
      };
    }

    return NextResponse.json({
      ok: true,
      guildId,
      applicationId,
      botIdentity,
      commands,
      removedFromLegacyBot,
      channels,
      ...(retired ? { retired } : {}),
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to register the command." },
      { status: 502 }
    );
  }
}
