import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildLeaderboardWebhookPayloads,
  LEADERBOARD_PAGE_SIZE,
} from "@/lib/discord/leaderboardMessage";
import type { LeaderboardEntry } from "@/lib/leaderboard/computeLeaderboard";
import { minGamesForLeaderboardRank } from "@/lib/leaderboard/qualification";

const PERIOD = { year: 2026, month: 11, label: "November 2026" };
const MIN_GAMES = minGamesForLeaderboardRank(PERIOD.year, PERIOD.month);

function entry(i: number, gamesPlayed: number): LeaderboardEntry {
  const points = 1000 - i;
  return {
    playerId: `p${i}`,
    displayName: `Player ${i}`,
    gamesPlayed,
    totalDelta: points * 1000,
    points,
  };
}

function build(rankedCount: number, unrankedCount: number) {
  const entries = [
    ...Array.from({ length: rankedCount }, (_, i) => entry(i, MIN_GAMES + 5)),
    ...Array.from({ length: unrankedCount }, (_, i) => entry(rankedCount + i, 1)),
  ];
  return buildLeaderboardWebhookPayloads({
    entries,
    period: PERIOD,
    minGamesForRank: MIN_GAMES,
    useRating: true,
    gamesWithPlayers: 42,
  });
}

function embed(payload: ReturnType<typeof build>[number]) {
  return payload.embeds![0];
}

describe("buildLeaderboardWebhookPayloads", () => {
  it("posts unranked players first and the ranked scoring last", () => {
    const payloads = build(10, 3);
    assert.equal(payloads.length, 2);
    assert.match(embed(payloads[0]).title!, /^Not ranked yet/);
    assert.match(embed(payloads[0]).description!, /Player 12/);
    assert.equal(embed(payloads[1]).title, "November 2026 Leaderboard");
    assert.match(embed(payloads[1]).description!, /Player 9/);
    assert.doesNotMatch(embed(payloads[1]).description!, /Player 10/);
  });

  it("splits ranked players into pages of 50 with continuing rank numbers", () => {
    const payloads = build(LEADERBOARD_PAGE_SIZE * 2 + 1, 0);
    assert.equal(payloads.length, 3);
    assert.equal(embed(payloads[0]).title, "November 2026 Leaderboard (1/3)");
    assert.equal(embed(payloads[2]).title, "November 2026 Leaderboard (3/3)");

    const firstRows = embed(payloads[0]).description!.split("\n").slice(2, -1);
    assert.equal(firstRows.length, LEADERBOARD_PAGE_SIZE);
    assert.match(embed(payloads[1]).description!, /\n +51 +Player 50 /);
    assert.match(embed(payloads[2]).description!, /\n *101 +Player 100 /);
    for (const payload of payloads) {
      assert.ok(embed(payload).description!.length <= 4096);
      assert.ok(embed(payload).description!.endsWith("\n```"));
    }
  });

  it("paginates the unranked post too, still ahead of the ranked scoring", () => {
    const payloads = build(1, LEADERBOARD_PAGE_SIZE + 5);
    assert.equal(payloads.length, 3);
    assert.match(embed(payloads[0]).title!, /\(1\/2\)$/);
    assert.equal(embed(payloads[0]).description!.split("\n").length, LEADERBOARD_PAGE_SIZE);
    assert.equal(embed(payloads[1]).description!.split("\n").length, 5);
    assert.equal(embed(payloads[2]).title, "November 2026 Leaderboard");
  });

  it("still posts the standings header last when nobody is ranked", () => {
    const payloads = build(0, 2);
    assert.equal(payloads.length, 2);
    assert.match(embed(payloads[0]).title!, /^Not ranked yet/);
    assert.match(embed(payloads[1]).description!, /No one has hit/);
  });

  it("posts a single message when everyone is ranked", () => {
    assert.equal(build(5, 0).length, 1);
  });
});
