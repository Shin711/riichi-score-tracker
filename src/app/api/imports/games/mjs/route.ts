import { after, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getUserIdFromRequest } from "@/lib/api/bearerAuth";
import { postGameLogAfterResponse } from "@/lib/discord/postGameLog";
import { refreshDiscordLeaderboardAfterResponse } from "@/lib/discord/postLeaderboard";
import { parseMjsPaipuUrl } from "@/lib/imports/mjsPaipu";
import { resolveImportPlayers } from "@/lib/imports/resolvePlayers";
import { humanImportEntries, importSeatWindLabel } from "@/lib/imports/types";
import type { ImportedGameRow } from "@/lib/imports/types";
import { storedHandResults } from "@/lib/leaderboard/handResults";
import {
  fetchMajsoulGame,
  getMajsoulAccountPool,
  isMajsoulLookupConfigured,
  MajsoulError,
  MajsoulNotConfiguredError,
} from "@/lib/majsoul/client";
import {
  MajsoulRecordShapeError,
  summarizeMajsoulRecord,
  type MajsoulGameSummary,
} from "@/lib/majsoul/record";
import {
  readMajsoulAccountCooldowns,
  recordMajsoulLookups,
  writeMajsoulAccountCooldowns,
  type MajsoulLookupLogEntry,
} from "@/lib/majsoul/lookupLog";
import {
  createMajsoulPreviewToken,
  verifyMajsoulPreviewToken,
} from "@/lib/majsoul/previewToken";
import { computeMajsoulGameStats, type MajsoulGameStats } from "@/lib/majsoul/stats";
import { findPlayerByDisplayName } from "@/lib/players/names";
import {
  checkMajsoulAccountRateLimit,
  checkMajsoulImportRateLimit,
  rateLimitRetryAfterSeconds,
} from "@/lib/rateLimit";
import { getClientIp } from "@/lib/requestIp";
import { getSupabaseAdmin } from "@/lib/supabase/server";

export const runtime = "nodejs";
/** A cold Mahjong Soul login plus the record fetch runs ~3-6s. */
export const maxDuration = 30;

const IMPORT_SELECT =
  "id, played_at, starting_points, entries_json, hand_results_json, mjs_paipu_url, mjs_record_uuid, created_at, imported_by_user_id";

type SeatOverride = {
  seat?: number;
  displayName?: string;
  playerId?: string;
};

type MjsImportBody = {
  input?: string;
  preview?: boolean;
  seats?: SeatOverride[];
  /** From a preview response; lets the confirm skip a second Mahjong Soul lookup. */
  previewToken?: string;
};

export type MjsPreviewSeat = {
  seat: number;
  windLabel: string;
  nickname: string;
  finalScore: number;
  isAi: boolean;
  suggestedPlayerId: string | null;
  suggestedDisplayName: string | null;
};

export type MjsPreviewPayload = {
  recordUuid: string;
  paipuUrl: string;
  playedAt: string;
  startingPoints: number;
  seats: MjsPreviewSeat[];
  /** Signed copy of the lookup, to send back on confirm. Null if no signing secret. */
  previewToken?: string | null;
};

/** Reports whether server-side Mahjong Soul lookup is available. */
export async function GET() {
  return NextResponse.json({ configured: isMajsoulLookupConfigured() });
}

/**
 * Import a finished Mahjong Soul game from its id or share link.
 *
 * - `{ input, preview: true }` — fetch the log and return seats/scores with
 *   club-name suggestions. No DB write.
 * - `{ input, seats: [...], previewToken }` — reuse the preview's signed
 *   lookup (or re-fetch the log if the token is missing/expired; scores cannot
 *   be forged either way), apply the caller's club names, then insert.
 * - `{ input }` alone — auto-import (nickname → club match/create) for bots.
 */
export async function POST(req: Request) {
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return NextResponse.json({ error: "Supabase is not configured." }, { status: 500 });
  }

  const body = (await req.json().catch(() => ({}))) as MjsImportBody;
  const input = body.input?.trim();
  if (!input) {
    return NextResponse.json(
      { error: "Paste a Mahjong Soul game ID or share link." },
      { status: 400 }
    );
  }

  const parsed = parseMjsPaipuUrl(input);
  if (!parsed) {
    return NextResponse.json(
      { error: "That doesn't look like a Mahjong Soul game ID or log link." },
      { status: 400 }
    );
  }

  // Cheap duplicate check before spending a Mahjong Soul login.
  const { data: existing } = await supabase
    .from("imported_games")
    .select("id")
    .eq("mjs_record_uuid", parsed.recordUuid)
    .maybeSingle();
  if (existing) {
    return NextResponse.json(
      { error: "This Mahjong Soul game was already imported." },
      { status: 409 }
    );
  }

  // A confirm carrying a genuine preview token reuses that lookup: no second
  // Mahjong Soul login, so it doesn't count against the lookup limits either.
  const fromPreview =
    body.preview === true ? null : verifyMajsoulPreviewToken(body.previewToken, parsed.recordUuid);

  let cooldowns: Record<string, string> | undefined;
  if (!fromPreview) {
    const [blocked, loadedCooldowns] = await Promise.all([
      guardMajsoulLookup(supabase, req),
      getMajsoulAccountPool().length > 1
        ? readMajsoulAccountCooldowns(supabase)
        : Promise.resolve(undefined),
    ]);
    if (blocked) return blocked;
    cooldowns = loadedCooldowns;
  }

  try {
    let summary: MajsoulGameSummary;
    let stats: MajsoulGameStats | null;
    if (fromPreview) {
      ({ summary, stats } = fromPreview);
    } else {
      const purpose = body.preview === true ? "preview" : "import";
      const lookupEntries: MajsoulLookupLogEntry[] = [];
      let updatedCooldowns: Record<string, string> | null = null;
      try {
        const { record, detail } = await fetchMajsoulGame(parsed.recordUuid, {
          cooldowns,
          onCooldownChange: (next) => {
            updatedCooldowns = next;
          },
          onReport: (report) => {
            lookupEntries.push({ ...report, recordUuid: parsed.recordUuid, purpose });
          },
        });
        summary = summarizeMajsoulRecord(record);
        stats = detail ? computeMajsoulGameStats(detail) : null;
      } finally {
        const cooldownSnapshot = updatedCooldowns;
        if (lookupEntries.length > 0 || cooldownSnapshot !== null) {
          after(async () => {
            await Promise.all([
              lookupEntries.length > 0
                ? recordMajsoulLookups(supabase, lookupEntries)
                : Promise.resolve(),
              cooldownSnapshot !== null
                ? writeMajsoulAccountCooldowns(supabase, cooldownSnapshot)
                : Promise.resolve(),
            ]);
          });
        }
      }
    }

    if (body.preview === true) {
      const preview = await buildPreview(supabase, summary, parsed.paipuUrl);
      const previewToken = createMajsoulPreviewToken(parsed.recordUuid, summary, stats);
      return NextResponse.json({ preview: { ...preview, previewToken } });
    }

    const entries =
      body.seats && body.seats.length > 0
        ? await resolveConfirmedSeats(supabase, summary, body.seats)
        : await resolveImportPlayers(
            supabase,
            summary.seats.map((seat) => ({
              displayName: seat.nickname,
              finalScore: seat.finalScore,
              isAi: seat.isAi,
              windLabel: importSeatWindLabel(seat.seat),
            }))
          );

    if (humanImportEntries({ entries_json: entries }).length < 2) {
      return NextResponse.json(
        { error: "That game has fewer than two human players, so it can't be ranked." },
        { status: 400 }
      );
    }

    const importedByUserId = await getUserIdFromRequest(req, supabase);

    const { data, error } = await supabase
      .from("imported_games")
      .insert({
        played_at: summary.playedAt.toISOString(),
        starting_points: summary.startingPoints,
        entries_json: entries,
        hand_results_json: storedHandResults(stats),
        mjs_paipu_url: parsed.paipuUrl,
        mjs_record_uuid: summary.recordUuid || parsed.recordUuid,
        imported_by_user_id: importedByUserId,
      })
      .select(IMPORT_SELECT)
      .single();

    if (error) {
      // Unique index on mjs_record_uuid — a concurrent import beat us here.
      if (error.code === "23505") {
        return NextResponse.json(
          { error: "This Mahjong Soul game was already imported." },
          { status: 409 }
        );
      }
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    refreshDiscordLeaderboardAfterResponse();
    // Entries are stored in the log's seat order, so replay stats line up by index.
    postGameLogAfterResponse(data as ImportedGameRow, stats);

    return NextResponse.json({ import: data as ImportedGameRow });
  } catch (e) {
    if (e instanceof MajsoulNotConfiguredError) {
      return NextResponse.json(
        {
          error:
            "Mahjong Soul lookup isn't set up on this server. Add MAJSOUL_UID and MAJSOUL_TOKEN, or enter the game manually.",
        },
        { status: 503 }
      );
    }
    if (e instanceof MajsoulError) {
      if (e.code === 1203) {
        return NextResponse.json({ error: e.message }, { status: 404 });
      }
      // Credential/account problems are ours to fix, not the caller's.
      // 540 is a log-fetch throttle on our import account — also ours, and temporary.
      const isCredentialProblem = [109, 110, 151, 503, 540, 1002, 1005, 1006].includes(e.code);
      return NextResponse.json({ error: e.message }, { status: isCredentialProblem ? 503 : 502 });
    }
    if (e instanceof MajsoulRecordShapeError) {
      return NextResponse.json({ error: e.message }, { status: 422 });
    }
    if (e instanceof SeatOverrideError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to import from Mahjong Soul." },
      { status: 500 }
    );
  }
}

/**
 * Gate a real Mahjong Soul lookup on the per-IP and account-wide limits.
 * Returns the error response to send, or null to proceed.
 */
async function guardMajsoulLookup(
  supabase: SupabaseClient,
  req: Request
): Promise<NextResponse | null> {
  try {
    const { allowed, reason } = await checkMajsoulImportRateLimit(supabase, getClientIp(req));
    if (!allowed && reason) {
      return NextResponse.json(
        { error: "Too many Mahjong Soul lookups. Please wait and try again." },
        { status: 429, headers: { "Retry-After": String(rateLimitRetryAfterSeconds(reason)) } }
      );
    }

    const account = await checkMajsoulAccountRateLimit(supabase);
    if (!account.allowed) {
      return NextResponse.json(
        { error: "Lots of Mahjong Soul imports right now. Please wait a minute and try again." },
        { status: 429, headers: { "Retry-After": String(account.retryAfterSeconds ?? 60) } }
      );
    }
    return null;
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Rate limit check failed." },
      { status: 500 }
    );
  }
}

class SeatOverrideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeatOverrideError";
  }
}

async function buildPreview(
  supabase: SupabaseClient,
  summary: MajsoulGameSummary,
  paipuUrl: string
): Promise<MjsPreviewPayload> {
  const { data: players, error } = await supabase.from("players").select("id, display_name");
  if (error) throw new Error(error.message);

  const seats: MjsPreviewSeat[] = summary.seats.map((seat) => {
    if (seat.isAi) {
      return {
        seat: seat.seat,
        windLabel: importSeatWindLabel(seat.seat),
        nickname: "",
        finalScore: seat.finalScore,
        isAi: true,
        suggestedPlayerId: null,
        suggestedDisplayName: null,
      };
    }

    const match = findPlayerByDisplayName(players ?? [], seat.nickname);
    return {
      seat: seat.seat,
      windLabel: importSeatWindLabel(seat.seat),
      nickname: seat.nickname,
      finalScore: seat.finalScore,
      isAi: false,
      suggestedPlayerId: match?.id ?? null,
      suggestedDisplayName: match?.display_name ?? null,
    };
  });

  return {
    recordUuid: summary.recordUuid,
    paipuUrl,
    playedAt: summary.playedAt.toISOString(),
    startingPoints: summary.startingPoints,
    seats,
  };
}

async function resolveConfirmedSeats(
  supabase: SupabaseClient,
  summary: MajsoulGameSummary,
  overrides: SeatOverride[]
) {
  const bySeat = new Map<number, SeatOverride>();
  for (const override of overrides) {
    if (typeof override.seat !== "number" || !Number.isInteger(override.seat)) {
      throw new SeatOverrideError("Each seat override needs a seat number (0–3).");
    }
    if (bySeat.has(override.seat)) {
      throw new SeatOverrideError("Duplicate seat in the confirm payload.");
    }
    bySeat.set(override.seat, override);
  }

  for (const seat of summary.seats) {
    if (seat.isAi) continue;
    if (!bySeat.has(seat.seat)) {
      throw new SeatOverrideError(
        `Missing club name for ${importSeatWindLabel(seat.seat)}.`
      );
    }
  }

  return resolveImportPlayers(
    supabase,
    summary.seats.map((seat) => {
      if (seat.isAi) {
        return {
          finalScore: seat.finalScore,
          isAi: true,
          windLabel: importSeatWindLabel(seat.seat),
        };
      }

      const override = bySeat.get(seat.seat)!;
      const displayName = override.displayName?.trim();
      if (!displayName) {
        throw new SeatOverrideError(
          `Each human seat needs a club name (${importSeatWindLabel(seat.seat)}).`
        );
      }

      return {
        playerId: override.playerId?.trim() || undefined,
        displayName,
        finalScore: seat.finalScore,
        isAi: false,
        windLabel: importSeatWindLabel(seat.seat),
      };
    })
  );
}
