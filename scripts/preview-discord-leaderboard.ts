/**
 * Prints the Discord standings messages for the live site's current leaderboard
 * without posting anything. Run: npx tsx scripts/preview-discord-leaderboard.ts
 */
import { buildLeaderboardWebhookPayloads } from "../src/lib/discord/leaderboardMessage";

const SOURCE = "https://flushing-riichi-mahjong-club.vercel.app/api/leaderboard";

async function main() {
  const res = await fetch(SOURCE);
  const data = await res.json();

  const payloads = buildLeaderboardWebhookPayloads({
    entries: data.entries,
    period: data.period,
    minGamesForRank: data.minGamesForRank,
    useRating: data.useRating,
    gamesWithPlayers: data.gamesWithPlayers,
  });

  payloads.forEach((payload, index) => {
    const embed = payload.embeds![0];
    console.log(`\n===== MESSAGE ${index + 1}/${payloads.length} =====`);
    console.log(`TITLE: ${embed.title}`);
    console.log(`URL:   ${embed.url}`);
    console.log(embed.description);
    console.log(`\nFOOTER: ${embed.footer?.text}`);
    console.log(`--- raw payload bytes: ${JSON.stringify(payload).length} ---`);
  });
}

void main();
