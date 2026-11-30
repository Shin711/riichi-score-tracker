import type { DiscordWebhookPayload } from "@/lib/discord/webhook";
import type { LeaderboardEntry } from "@/lib/leaderboard/computeLeaderboard";
import {
  formatLeaderboardAverage,
  formatLeaderboardPoints,
  formatLeaderboardRating,
  formatPointsValue,
} from "@/lib/leaderboard/points";
import {
  gamesUntilLeaderboardRank,
  getLeaderboardScoringOptions,
  splitLeaderboardEntries,
  type LeaderboardScoringPeriod,
} from "@/lib/leaderboard/qualification";
import { SITE_NAME, SITE_URL } from "@/lib/site";

/** Club gold, matching the site header. */
const EMBED_COLOR = 0xd4a24c;

/** Discord hard limit we have to stay under. */
const MAX_DESCRIPTION = 4096;

/** Rows per Discord message; longer lists continue in follow-up posts. */
export const LEADERBOARD_PAGE_SIZE = 50;
const MAX_NAME_WIDTH = 14;

export type LeaderboardMessageInput = {
  entries: LeaderboardEntry[];
  period: LeaderboardScoringPeriod & { label: string };
  minGamesForRank: number;
  useRating: boolean;
  gamesWithPlayers: number;
};

function truncateName(name: string): string {
  return name.length > MAX_NAME_WIDTH ? `${name.slice(0, MAX_NAME_WIDTH - 1)}…` : name;
}

export function renderTable(
  headers: string[],
  rows: string[][],
  alignRight: boolean[]
): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column].length))
  );
  const renderRow = (cells: string[]) =>
    cells
      .map((cell, column) =>
        alignRight[column] ? cell.padStart(widths[column]) : cell.padEnd(widths[column])
      )
      .join("  ")
      .trimEnd();

  return [renderRow(headers), ...rows.map(renderRow)].join("\n");
}

function rankedTable(
  entries: LeaderboardEntry[],
  scoring: { useRating: boolean; confidenceWeighted: boolean; usePlacementBonus: boolean },
  rankOffset: number
): string {
  const { useRating, confidenceWeighted, usePlacementBonus } = scoring;

  // From the October 2026 season, rating already is the net total, so the extra
  // column shows the score-only part (rating − score = uma).
  const headers = useRating
    ? ["#", "Player", "Rating", "Avg", usePlacementBonus ? "Score" : "Net", "G"]
    : ["#", "Player", "Points", "G"];
  const alignRight = useRating
    ? [true, false, true, true, true, true]
    : [true, false, true, true];

  const rows = entries.map((entry, index) => {
    const rank = String(rankOffset + index + 1);
    const name = truncateName(entry.displayName);
    return useRating
      ? [
          rank,
          name,
          formatLeaderboardRating(entry.points, entry.gamesPlayed, confidenceWeighted),
          formatLeaderboardAverage(entry.points, entry.gamesPlayed),
          formatLeaderboardPoints(entry.totalDelta),
          String(entry.gamesPlayed),
        ]
      : [rank, name, formatLeaderboardPoints(entry.totalDelta), String(entry.gamesPlayed)];
  });

  return renderTable(headers, rows, alignRight);
}

function unrankedLines(entries: LeaderboardEntry[], minGamesForRank: number): string {
  return entries
    .map((entry) => {
      const needed = gamesUntilLeaderboardRank(entry.gamesPlayed, minGamesForRank);
      const games = `${entry.gamesPlayed} game${entry.gamesPlayed === 1 ? "" : "s"}`;
      return `**${truncateName(entry.displayName)}** — net ${formatPointsValue(entry.points)} · ${games} · ${needed} to rank`;
    })
    .join("\n");
}

function paginate<T>(items: T[]): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += LEADERBOARD_PAGE_SIZE) {
    pages.push(items.slice(i, i + LEADERBOARD_PAGE_SIZE));
  }
  return pages;
}

function pageSuffix(page: number, pageCount: number): string {
  return pageCount > 1 ? ` (${page + 1}/${pageCount})` : "";
}

/** Cuts at a line break so a too-long page never ends mid-row. */
function clampDescription(text: string, closing = ""): string {
  const limit = MAX_DESCRIPTION - closing.length - 2;
  if (text.length <= limit) return `${text}${closing}`;
  const cut = text.lastIndexOf("\n", limit - 2);
  return `${text.slice(0, cut > 0 ? cut : limit - 2)}\n…${closing}`;
}

/**
 * Standings as a list of Discord messages. Not-yet-ranked players go out
 * first; the ranked table (pages of LEADERBOARD_PAGE_SIZE) is last, so opening
 * the channel lands on the scoring. There is always at least one message.
 */
export function buildLeaderboardWebhookPayloads(
  input: LeaderboardMessageInput,
  now = new Date()
): DiscordWebhookPayload[] {
  const { ranked, unranked } = splitLeaderboardEntries(input.entries, input.period);
  const games = `${input.gamesWithPlayers} game${input.gamesWithPlayers === 1 ? "" : "s"}`;
  const scoringOptions = { ...getLeaderboardScoringOptions(input.period), useRating: input.useRating };
  const scoring = scoringOptions.usePlacementBonus
    ? "rating = net + uma (+15/+5/−5/−15)"
    : input.useRating
      ? "rating = confidence-weighted net"
      : "points = (ending − start) ÷ 1,000";
  const title = `${input.period.label} Leaderboard`;
  const url = `${SITE_URL}/leaderboard`;
  const timestamp = now.toISOString();

  const payloads: DiscordWebhookPayload[] = [];

  const unrankedPages = paginate(unranked);
  unrankedPages.forEach((page, index) => {
    payloads.push({
      embeds: [
        {
          title: `Not ranked yet — under ${input.minGamesForRank} games${pageSuffix(index, unrankedPages.length)}`,
          url,
          description: clampDescription(unrankedLines(page, input.minGamesForRank)),
          color: EMBED_COLOR,
          footer: { text: `${SITE_NAME} · ${unranked.length} not ranked yet` },
          timestamp,
        },
      ],
    });
  });

  const rankedPages = paginate(ranked);
  if (rankedPages.length === 0) {
    payloads.push({
      embeds: [
        {
          title,
          url,
          description: `No one has hit ${input.minGamesForRank} games yet this month.`,
          color: EMBED_COLOR,
          footer: { text: `${SITE_NAME} · ${games} this month · 0 ranked · ${scoring}` },
          timestamp,
        },
      ],
    });
  }
  rankedPages.forEach((page, index) => {
    const table = rankedTable(page, scoringOptions, index * LEADERBOARD_PAGE_SIZE);
    payloads.push({
      embeds: [
        {
          title: `${title}${pageSuffix(index, rankedPages.length)}`,
          url,
          description: clampDescription(`\`\`\`\n${table}`, "\n```"),
          color: EMBED_COLOR,
          footer: {
            text: `${SITE_NAME} · ${games} this month · ${ranked.length} ranked · ${scoring}`,
          },
          timestamp,
        },
      ],
    });
  });

  return payloads;
}
