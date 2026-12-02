import type { SupabaseClient } from "@supabase/supabase-js";

import type { MajsoulSessionReport } from "@/lib/majsoul/client";

/**
 * The most recent Mahjong Soul lookups, newest first, kept in one
 * `maintenance_state` row so throttling (540s) and account failovers can be
 * checked without access to the hosting logs:
 *
 *   select jsonb_pretty(value_json) from maintenance_state where key = 'mjs_recent_lookups';
 *
 * or `npx tsx --env-file=.env scripts/majsoul-lookups.ts`.
 */
export const MJS_LOOKUP_LOG_KEY = "mjs_recent_lookups";
export const MJS_LOOKUP_LOG_LIMIT = 30;
export const MJS_ACCOUNT_COOLDOWNS_KEY = "mjs_account_cooldowns";

export type MajsoulLookupLogEntry = MajsoulSessionReport & {
  /** The game looked up. */
  recordUuid: string;
  /** "preview" from the import form; "import" for a confirm or one-step import; "backfill" for batch stats backfill. */
  purpose: "preview" | "import" | "backfill";
};

/** Prepend `entry` and keep only the newest `MJS_LOOKUP_LOG_LIMIT`. */
export function appendMajsoulLookup(
  existing: unknown,
  entry: MajsoulLookupLogEntry
): MajsoulLookupLogEntry[] {
  return appendMajsoulLookups(existing, [entry]);
}

/**
 * Prepends chronological `entries` (oldest -> newest) so the resulting list
 * stays newest-first and capped at `MJS_LOOKUP_LOG_LIMIT`.
 */
export function appendMajsoulLookups(
  existing: unknown,
  entries: MajsoulLookupLogEntry[]
): MajsoulLookupLogEntry[] {
  const previous = Array.isArray(existing) ? (existing as MajsoulLookupLogEntry[]) : [];
  if (entries.length === 0) return previous.slice(0, MJS_LOOKUP_LOG_LIMIT);
  return [...entries.slice().reverse(), ...previous].slice(0, MJS_LOOKUP_LOG_LIMIT);
}

export async function readMajsoulLookups(
  supabase: SupabaseClient
): Promise<MajsoulLookupLogEntry[]> {
  const { data, error } = await supabase
    .from("maintenance_state")
    .select("value_json")
    .eq("key", MJS_LOOKUP_LOG_KEY)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const lookups = (data?.value_json as { lookups?: unknown } | undefined)?.lookups;
  return Array.isArray(lookups) ? (lookups as MajsoulLookupLogEntry[]) : [];
}

/**
 * Best effort: a failure here is logged, never surfaced. Read-then-write, so
 * all session attempts from one request are written together via `recordMajsoulLookups`.
 */
export async function recordMajsoulLookups(
  supabase: SupabaseClient,
  entries: MajsoulLookupLogEntry[]
): Promise<void> {
  if (entries.length === 0) return;
  try {
    const lookups = appendMajsoulLookups(await readMajsoulLookups(supabase), entries);
    const { error } = await supabase.from("maintenance_state").upsert({
      key: MJS_LOOKUP_LOG_KEY,
      value_json: { lookups },
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error("[majsoul] failed to record lookup:", err);
  }
}

export async function recordMajsoulLookup(
  supabase: SupabaseClient,
  entry: MajsoulLookupLogEntry
): Promise<void> {
  await recordMajsoulLookups(supabase, [entry]);
}

export function pruneMajsoulAccountCooldowns(
  raw: unknown,
  nowMs = Date.now()
): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [id, iso] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof iso !== "string") continue;
    const until = Date.parse(iso);
    if (!Number.isNaN(until) && until > nowMs) {
      out[id] = new Date(until).toISOString();
    }
  }
  return out;
}

/**
 * Best-effort read of shared per-account cooldowns so serverless cold starts
 * skip an account that recently hit error 540 when backup accounts exist.
 */
export async function readMajsoulAccountCooldowns(
  supabase: SupabaseClient,
  nowMs = Date.now()
): Promise<Record<string, string>> {
  try {
    const { data, error } = await supabase
      .from("maintenance_state")
      .select("value_json")
      .eq("key", MJS_ACCOUNT_COOLDOWNS_KEY)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const accounts = (data?.value_json as { accounts?: unknown } | undefined)?.accounts;
    return pruneMajsoulAccountCooldowns(accounts, nowMs);
  } catch (err) {
    console.error("[majsoul] failed to read account cooldowns:", err);
    return {};
  }
}

export async function writeMajsoulAccountCooldowns(
  supabase: SupabaseClient,
  cooldowns: Record<string, string>,
  nowMs = Date.now()
): Promise<void> {
  try {
    const accounts = pruneMajsoulAccountCooldowns(cooldowns, nowMs);
    const { error } = await supabase.from("maintenance_state").upsert({
      key: MJS_ACCOUNT_COOLDOWNS_KEY,
      value_json: { accounts },
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error("[majsoul] failed to write account cooldowns:", err);
  }
}
