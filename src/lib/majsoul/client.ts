import { createHash, randomUUID } from "node:crypto";

import WebSocket from "ws";

import { liqiType, type MajsoulRecordGame } from "@/lib/majsoul/proto";
import { getMajsoulVersionCandidates, type MajsoulVersionCandidate } from "@/lib/majsoul/version";

const MSG_TYPE_NOTIFY = 1;
const MSG_TYPE_REQUEST = 2;
const MSG_TYPE_RESPONSE = 3;
const MAX_MSG_INDEX = 2 ** 16;

const EN_GATEWAY = "wss://engs.mahjongsoul.com:443/gateway";
const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 15_000;

/** How long an account that hits Mahjong Soul's log-lookup quota (540) or session conflict rests when backups exist. */
export const ACCOUNT_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;
/** How long an account with rejected/expired credentials rests when backups exist. */
export const ACCOUNT_CREDENTIAL_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/** Error codes tied to the specific Mahjong Soul account rather than the requested game or client version. */
const ACCOUNT_QUOTA_CODES = new Set([540, 1004, 1005]);
const ACCOUNT_CREDENTIAL_CODES = new Set([109, 110, 503, 1002, 1006]);

/** Codes worth translating; anything else surfaces its numeric code. */
const ERROR_MESSAGES: Record<number, string> = {
  // The usual failure once the stored token rotates.
  109: "The Mahjong Soul import token has expired — refresh MAJSOUL_TOKEN.",
  110: "Mahjong Soul rejected the import credentials — check MAJSOUL_UID and MAJSOUL_TOKEN.",
  151: "Mahjong Soul rejected the importer's client version. Try again in a minute; if it keeps failing the server needs a version bump.",
  503: "The Mahjong Soul account used for imports is banned.",
  1002: "The Mahjong Soul import account is not signed up.",
  1004: "The Mahjong Soul import account is not logged in.",
  1005: "The Mahjong Soul import account is already logged in elsewhere.",
  1006: "The Mahjong Soul import account does not exist.",
  // Server-side "log retrieval limit exceeded" quota on the downloading account
  // (added in Mahjong Soul's 2026-11-06 update). Login and lobby calls still
  // succeed, while fetchGameRecord is refused until the account's quota resets;
  // backup accounts (MAJSOUL_UID_2 / MAJSOUL_TOKEN_2, ...) fail over around it.
  540: "Mahjong Soul is temporarily refusing game-log lookups for the import account. Try again later, or enter the game manually.",
  1203: "No Mahjong Soul game found with that ID.",
};

export class MajsoulError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "MajsoulError";
  }
}

export class MajsoulNotConfiguredError extends Error {
  constructor() {
    super("Mahjong Soul lookup is not configured on this server.");
    this.name = "MajsoulNotConfiguredError";
  }
}

export function isFailoverAccountError(err: unknown): err is MajsoulError {
  return (
    err instanceof MajsoulError &&
    (ACCOUNT_QUOTA_CODES.has(err.code) || ACCOUNT_CREDENTIAL_CODES.has(err.code))
  );
}

function cooldownDurationMs(err: MajsoulError): number {
  return ACCOUNT_CREDENTIAL_CODES.has(err.code)
    ? ACCOUNT_CREDENTIAL_COOLDOWN_MS
    : ACCOUNT_QUOTA_COOLDOWN_MS;
}

type PendingCall = {
  resolve: (data: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

export type MajsoulGameFetch = {
  record: MajsoulRecordGame;
  /** Encoded replay (a Wrapper around GameDetailRecords), when Mahjong Soul sent one. */
  detail: Uint8Array | null;
};

export type MajsoulCredentials = {
  /** "1" for MAJSOUL_UID/MAJSOUL_TOKEN (or _1), "2" for _2, etc. Safe to log. */
  slot: string;
  /** Non-secret fingerprint of uid+token so replacing either immediately clears any prior cooldown. */
  id: string;
  uid: string;
  token: string;
  clientVersion?: string;
};

function credentialFingerprint(uid: string, token: string): string {
  return createHash("sha256").update(`${uid}:${token}`).digest("hex").slice(0, 12);
}

/**
 * Reads all configured Mahjong Soul import accounts in slot order:
 * `MAJSOUL_UID` + `MAJSOUL_TOKEN` first (slot "1"), followed by numbered
 * `MAJSOUL_UID_<N>` + `MAJSOUL_TOKEN_<N>` pairs sorted numerically.
 */
export function getMajsoulAccountPool(
  env: Record<string, string | undefined> = process.env
): MajsoulCredentials[] {
  const clientVersion = env.MAJSOUL_CLIENT_VERSION?.trim() || undefined;
  const seenUids = new Set<string>();
  const pool: MajsoulCredentials[] = [];

  const addSlot = (slot: string, rawUid: string | undefined, rawToken: string | undefined) => {
    const uid = rawUid?.trim();
    const token = rawToken?.trim();
    if (!uid || !token || seenUids.has(uid)) return;
    seenUids.add(uid);
    pool.push({
      slot,
      id: credentialFingerprint(uid, token),
      uid,
      token,
      clientVersion,
    });
  };

  addSlot("1", env.MAJSOUL_UID, env.MAJSOUL_TOKEN);

  const numberedSlots = Object.keys(env)
    .map((key) => {
      const match = key.match(/^MAJSOUL_UID_(\d+)$/);
      return match ? Number.parseInt(match[1], 10) : null;
    })
    .filter((n): n is number => n !== null && Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);

  for (const n of numberedSlots) {
    const slot = String(n);
    addSlot(slot, env[`MAJSOUL_UID_${slot}`], env[`MAJSOUL_TOKEN_${slot}`]);
  }

  return pool;
}

export function getMajsoulCredentials(
  env: Record<string, string | undefined> = process.env
): MajsoulCredentials | null {
  return getMajsoulAccountPool(env)[0] ?? null;
}

export function isMajsoulLookupConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return getMajsoulAccountPool(env).length > 0;
}

/**
 * Short-lived Mahjong Soul websocket session.
 *
 * Majsoul frames every request as:
 *   [0x02][index:u16le][Wrapper{ name, data }]
 * and replies with the same index under message type 0x03. Notifications
 * (0x01) carry no index and are ignored here.
 */
/** Client version that last passed oauth2Auth on this (warm) instance. */
let lastGoodVersion: MajsoulVersionCandidate | null = null;

/** Per-account cooldown expiry (epoch ms) remembered on this warm instance. */
const memoryCooldownUntil = new Map<string, number>();

/** Clears in-memory account cooldowns (for tests). */
export function resetMajsoulMemoryCooldowns(): void {
  memoryCooldownUntil.clear();
}

function isLastGoodVersion(candidate: MajsoulVersionCandidate): boolean {
  return (
    lastGoodVersion !== null &&
    candidate.string === lastGoodVersion.string &&
    candidate.resource === lastGoodVersion.resource
  );
}

export interface MajsoulTransportSession {
  readonly callCounts: Record<string, number>;
  step: string;
  acceptedVersion: MajsoulVersionCandidate | null;
  readonly rejectedVersions: string[];
  connect(): Promise<void>;
  login(): Promise<void>;
  fetchGameRecord(gameUuid: string): Promise<MajsoulGameFetch>;
  close(): void;
}

class MajsoulSession implements MajsoulTransportSession {
  private ws: WebSocket | null = null;
  private index = 0;
  /** Requests sent this session, by method — logged so API load is visible. */
  readonly callCounts: Record<string, number> = {};
  /** The step in flight; calls run one at a time, so on failure it's the one that failed. */
  step = "connect";
  /** The client version oauth2Auth accepted, once login gets that far. */
  acceptedVersion: MajsoulVersionCandidate | null = null;
  /** Version strings oauth2Auth rejected (151) this session, in order. */
  readonly rejectedVersions: string[] = [];
  private readonly pending = new Map<number, PendingCall>();
  private clientVersion: MajsoulVersionCandidate = {
    string: "WebGL_2022-4.0.13",
    resource: "0.11.252.w",
    package: "4.0.13",
  };

  constructor(private readonly credentials: MajsoulCredentials) {}

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(EN_GATEWAY, { handshakeTimeout: CONNECT_TIMEOUT_MS });
      this.ws = ws;

      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Timed out connecting to Mahjong Soul."));
      }, CONNECT_TIMEOUT_MS);

      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
      ws.on("message", (data) => this.onMessage(data as Buffer));
      ws.on("close", () => this.failAllPending(new Error("Mahjong Soul closed the connection.")));
    });
  }

  private onMessage(raw: Buffer) {
    if (raw.length < 1) return;
    const msgType = raw[0];
    if (msgType === MSG_TYPE_NOTIFY) return; // push notifications are irrelevant here
    if (msgType !== MSG_TYPE_RESPONSE || raw.length < 3) return;

    const msgIndex = raw.readUInt16LE(1);
    const pending = this.pending.get(msgIndex);
    if (!pending) return;
    this.pending.delete(msgIndex);
    clearTimeout(pending.timer);

    try {
      const wrapper = liqiType("Wrapper").decode(raw.subarray(3)) as unknown as {
        data: Uint8Array;
      };
      pending.resolve(wrapper.data);
    } catch (err) {
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private failAllPending(err: Error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }

  /**
   * Issue one request/response round trip.
   *
   * `service` matters: connection setup lives on `lq.Route`, everything else on
   * `lq.Lobby`.
   */
  private async call<T>(
    service: "Lobby" | "Route",
    method: string,
    reqType: string,
    resType: string,
    payload: Record<string, unknown>
  ): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("Mahjong Soul connection is not open.");
    }

    const msgIndex = this.index;
    this.index = (this.index + 1) % MAX_MSG_INDEX;
    this.callCounts[method] = (this.callCounts[method] ?? 0) + 1;
    this.step = method;

    const request = liqiType(reqType);
    const reqErr = request.verify(payload);
    if (reqErr) throw new Error(`Invalid ${reqType}: ${reqErr}`);
    const body = request.encode(request.create(payload)).finish();

    const wrapperType = liqiType("Wrapper");
    const wrapped = wrapperType
      .encode(wrapperType.create({ name: `.lq.${service}.${method}`, data: body }))
      .finish();

    const header = Buffer.alloc(3);
    header.writeUInt8(MSG_TYPE_REQUEST, 0);
    header.writeUInt16LE(msgIndex, 1);

    const responseData = await new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(msgIndex);
        reject(new Error(`Mahjong Soul did not respond to ${method} in time.`));
      }, CALL_TIMEOUT_MS);

      this.pending.set(msgIndex, { resolve, reject, timer });
      ws.send(Buffer.concat([header, Buffer.from(wrapped)]), (err) => {
        if (!err) return;
        this.pending.delete(msgIndex);
        clearTimeout(timer);
        reject(err);
      });
    });

    const decoded = liqiType(resType).decode(responseData) as unknown as {
      error?: { code?: number };
    } & T;

    const code = decoded.error?.code ?? 0;
    if (code) {
      throw new MajsoulError(
        code,
        ERROR_MESSAGES[code] ?? `Mahjong Soul returned error code ${code}.`
      );
    }

    return decoded;
  }

  /**
   * Yo-star (EN) login handshake, mirroring Longhorn-Riichi/InjusticeJudge.
   *
   * `type: 22` means "Yostar session token": since Mahjong Soul moved the
   * English server onto unified Yostar accounts (March 2026), the session token
   * captured from `en-sdk-api.yostarplat.com/user/quick-login` is passed
   * straight to oauth2Auth. There is no password login on this server — Yostar
   * sign-in is email plus an emailed code — so the token must be captured once
   * from a browser and supplied via env.
   */
  async login(): Promise<void> {
    await this.call("Route", "requestConnection", "ReqRequestConnection", "ResRequestConnection", {
      type: 1,
      route_id: "en-2",
      timestamp: Math.floor(Date.now() / 1000),
      platform: "Web",
    });
    try {
      await this.call("Route", "heartbeat", "ReqHeartbeat", "ResHeartbeat", {
        delay: 0,
        no_operation_counter: 0,
        platform: 11,
        network_quality: 0,
      });
    } catch {
      // Heartbeat is best-effort; oauth2Auth is what matters.
    }

    // Try the version that worked last time first, so a warm instance doesn't
    // burn several rejected oauth2Auth calls per login.
    const candidates = await getMajsoulVersionCandidates(this.credentials.clientVersion);
    candidates.sort(
      (a, b) => Number(isLastGoodVersion(b)) - Number(isLastGoodVersion(a))
    );
    let auth: { access_token: string } | null = null;
    let lastVersionError: MajsoulError | null = null;

    for (const candidate of candidates) {
      // oauth2Auth only sends the string, so a string already rejected will be
      // rejected again whatever resource version rides with it.
      if (this.rejectedVersions.includes(candidate.string)) continue;
      this.clientVersion = candidate;
      try {
        auth = await this.call<{ access_token: string }>(
          "Lobby",
          "oauth2Auth",
          "ReqOauth2Auth",
          "ResOauth2Auth",
          {
            type: 22,
            code: this.credentials.token,
            uid: this.credentials.uid,
            client_version_string: candidate.string,
          }
        );
        lastGoodVersion = candidate;
        this.acceptedVersion = candidate;
        break;
      } catch (err) {
        if (err instanceof MajsoulError && err.code === 151) {
          if (isLastGoodVersion(candidate)) lastGoodVersion = null;
          this.rejectedVersions.push(candidate.string);
          lastVersionError = err;
          continue;
        }
        throw err;
      }
    }

    if (!auth) {
      throw lastVersionError ?? new MajsoulError(151, ERROR_MESSAGES[151]);
    }

    try {
      await this.call("Route", "heartbeat", "ReqHeartbeat", "ResHeartbeat", {
        delay: 0,
        no_operation_counter: 0,
        platform: 11,
        network_quality: 0,
      });
    } catch {
      // ignore
    }

    const check = await this.call<{ has_account: boolean }>(
      "Lobby",
      "oauth2Check",
      "ReqOauth2Check",
      "ResOauth2Check",
      { type: 22, access_token: auth.access_token }
    );
    const device = {
      platform: "pc",
      hardware: "pc",
      os: "windows",
      is_browser: true,
      software: "Firefox",
      sale_platform: "web",
    };

    if (!check.has_account) {
      await this.call("Lobby", "oauth2Signup", "ReqOauth2Signup", "ResOauth2Signup", {
        type: 22,
        access_token: auth.access_token,
        device,
        client_version: {
          resource: this.clientVersion.resource,
          package: this.clientVersion.package,
        },
        client_version_string: this.clientVersion.string,
        tag: "en",
      });
    }

    await this.call("Lobby", "oauth2Login", "ReqOauth2Login", "ResLogin", {
      type: 22,
      access_token: auth.access_token,
      reconnect: false,
      device,
      random_key: randomUUID(),
      client_version: {
        resource: this.clientVersion.resource,
        package: this.clientVersion.package,
      },
      currency_platforms: [],
      client_version_string: this.clientVersion.string,
      tag: "en",
    });
  }

  async fetchGameRecord(gameUuid: string): Promise<MajsoulGameFetch> {
    const res = await this.call<{ head?: MajsoulRecordGame; data?: Uint8Array; data_url?: string }>(
      "Lobby",
      "fetchGameRecord",
      "ReqGameRecord",
      "ResGameRecord",
      { game_uuid: gameUuid, client_version_string: this.clientVersion.string }
    );
    if (!res.head) {
      throw new MajsoulError(1203, ERROR_MESSAGES[1203]);
    }
    return { record: res.head, detail: await readReplayDetail(res.data, res.data_url) };
  }

  close(): void {
    this.failAllPending(new Error("Mahjong Soul session closed."));
    try {
      this.ws?.close();
    } catch {
      // best effort — the socket is being discarded either way
    }
    this.ws = null;
  }
}

/**
 * The replay rides along in the same response as the head, either inline or —
 * for big logs — as a URL to download. It only feeds optional stats, so a
 * failed download degrades to "no detail" rather than failing the lookup.
 */
async function readReplayDetail(
  data: Uint8Array | undefined,
  dataUrl: string | undefined
): Promise<Uint8Array | null> {
  if (data && data.length > 0) return data;
  if (!dataUrl) return null;
  try {
    const response = await fetch(dataUrl, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  }
}

export type MajsoulSessionOptions = {
  onReport?: (report: MajsoulSessionReport) => void;
  /** Shared per-account cooldowns `{ [accountId]: isoExpiry }`, e.g. from `maintenance_state`. */
  cooldowns?: Record<string, string>;
  /** Invoked whenever an account enters or exits cooldown so callers can persist the map. */
  onCooldownChange?: (cooldowns: Record<string, string>) => void;
  /** Overrides `process.env` when resolving accounts (for tests). */
  env?: Record<string, string | undefined>;
  /** Overrides transport creation (for tests). */
  createSession?: (credentials: MajsoulCredentials) => MajsoulTransportSession;
  /** Overrides clock (for tests). */
  now?: () => number;
};

function normalizeSessionOptions(
  optionsOrOnReport?: ((report: MajsoulSessionReport) => void) | MajsoulSessionOptions
): MajsoulSessionOptions {
  if (typeof optionsOrOnReport === "function") {
    return { onReport: optionsOrOnReport };
  }
  return optionsOrOnReport ?? {};
}

function mergeActiveCooldowns(
  external: Record<string, string> | undefined,
  nowMs: number
): Map<string, number> {
  const active = new Map<string, number>();

  for (const [id, until] of memoryCooldownUntil) {
    if (until > nowMs) active.set(id, until);
    else memoryCooldownUntil.delete(id);
  }

  if (external) {
    for (const [id, iso] of Object.entries(external)) {
      const parsed = Date.parse(iso);
      if (!Number.isNaN(parsed) && parsed > nowMs) {
        const current = active.get(id) ?? 0;
        if (parsed > current) {
          active.set(id, parsed);
          memoryCooldownUntil.set(id, parsed);
        }
      }
    }
  }

  return active;
}

function serializeCooldowns(active: Map<string, number>, nowMs: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, until] of active) {
    if (until > nowMs) out[id] = new Date(until).toISOString();
  }
  return out;
}

/**
 * Picks which accounts this session may try, in order:
 * - If any accounts are not on cooldown, try those healthy accounts in slot
 *   order (skipping accounts already known to be exhausted).
 * - If every configured account is on cooldown, probe only the single account
 *   whose cooldown expires soonest so recovery is automatic without multiplying
 *   latency across N exhausted accounts on one request.
 */
export function selectMajsoulAccountCandidates(
  pool: MajsoulCredentials[],
  activeCooldowns: ReadonlyMap<string, number>,
  nowMs: number
): MajsoulCredentials[] {
  const healthy: MajsoulCredentials[] = [];
  const cooled: Array<{ account: MajsoulCredentials; until: number }> = [];

  for (const account of pool) {
    const until = activeCooldowns.get(account.id) ?? 0;
    if (until > nowMs) {
      cooled.push({ account, until });
    } else {
      healthy.push(account);
    }
  }

  if (healthy.length > 0) return healthy;
  if (cooled.length === 0) return [];

  cooled.sort((a, b) => a.until - b.until);
  return [cooled[0].account];
}

/**
 * Log in, run `fn` with a game-record fetcher, and disconnect.
 *
 * When multiple accounts are configured (`MAJSOUL_UID_2` / `MAJSOUL_TOKEN_2`,
 * etc.) and the active account fails with an account-level error such as `540`
 * (log-lookup quota), that account is placed on cooldown and the session
 * transparently fails over to the next healthy account in the pool.
 */
export async function withMajsoulSession<T>(
  fn: (fetchGame: (gameUuid: string) => Promise<MajsoulGameFetch>) => Promise<T>,
  optionsOrOnReport?: ((report: MajsoulSessionReport) => void) | MajsoulSessionOptions
): Promise<T> {
  const options = normalizeSessionOptions(optionsOrOnReport);
  const now = options.now ?? Date.now;
  const pool = getMajsoulAccountPool(options.env);
  if (pool.length === 0) throw new MajsoulNotConfiguredError();

  const createSession =
    options.createSession ?? ((credentials: MajsoulCredentials) => new MajsoulSession(credentials));

  const activeCooldowns = mergeActiveCooldowns(options.cooldowns, now());
  const candidates = selectMajsoulAccountCandidates(pool, activeCooldowns, now());
  let candidateIndex = 0;

  type OpenAttempt = {
    account: MajsoulCredentials;
    session: MajsoulTransportSession;
    startedAt: number;
    failure: unknown;
  };
  const state: { currentAttempt: OpenAttempt | null } = { currentAttempt: null };

  const markAccountCooldown = (account: MajsoulCredentials, err: MajsoulError) => {
    const nowMs = now();
    const until = nowMs + cooldownDurationMs(err);
    activeCooldowns.set(account.id, until);
    memoryCooldownUntil.set(account.id, until);
    try {
      options.onCooldownChange?.(serializeCooldowns(activeCooldowns, nowMs));
    } catch (cbErr) {
      console.error("[majsoul] cooldown change handler failed:", cbErr);
    }
  };

  const clearAccountCooldown = (account: MajsoulCredentials) => {
    if (!activeCooldowns.has(account.id) && !memoryCooldownUntil.has(account.id)) return;
    activeCooldowns.delete(account.id);
    memoryCooldownUntil.delete(account.id);
    try {
      options.onCooldownChange?.(serializeCooldowns(activeCooldowns, now()));
    } catch (cbErr) {
      console.error("[majsoul] cooldown change handler failed:", cbErr);
    }
  };

  const closeAndReport = (attempt: OpenAttempt) => {
    if (state.currentAttempt === attempt) state.currentAttempt = null;
    attempt.session.close();
    const { account, session, startedAt, failure } = attempt;
    const report: MajsoulSessionReport = {
      at: new Date(startedAt).toISOString(),
      ok: failure === null,
      code: failure instanceof MajsoulError ? failure.code : null,
      error: failure === null ? null : failure instanceof Error ? failure.message : String(failure),
      failedAt: failure === null ? null : session.step,
      durationMs: Math.max(0, now() - startedAt),
      calls: { ...session.callCounts },
      clientVersion: session.acceptedVersion,
      rejectedVersions: [...session.rejectedVersions],
      versionOverride: account.clientVersion ?? null,
      accountSlot: account.slot,
      accountPoolSize: pool.length,
    };
    const outcome = report.ok ? "ok" : `error ${report.code ?? ""} at ${report.failedAt}`;
    console.info(
      `[majsoul] session ${outcome} in ${report.durationMs}ms (account ${report.accountSlot}/${report.accountPoolSize}),` +
        ` version: ${report.clientVersion?.string ?? "none"}` +
        ` (rejected: ${report.rejectedVersions.join(", ") || "none"}), calls: ${JSON.stringify(report.calls)}`
    );
    try {
      options.onReport?.(report);
    } catch (err) {
      console.error("[majsoul] session report handler failed:", err);
    }
  };

  const ensureConnected = async (): Promise<OpenAttempt> => {
    if (state.currentAttempt) return state.currentAttempt;

    while (candidateIndex < candidates.length) {
      const account = candidates[candidateIndex];
      const attempt: OpenAttempt = {
        account,
        session: createSession(account),
        startedAt: now(),
        failure: null,
      };
      state.currentAttempt = attempt;

      try {
        await attempt.session.connect();
        await attempt.session.login();
        return attempt;
      } catch (err) {
        attempt.failure = err;
        closeAndReport(attempt);
        if (isFailoverAccountError(err)) {
          markAccountCooldown(account, err);
          candidateIndex += 1;
          if (candidateIndex < candidates.length) continue;
        }
        throw err;
      }
    }

    throw new MajsoulNotConfiguredError();
  };

  try {
    await ensureConnected();
    return await fn(async (gameUuid: string) => {
      while (true) {
        const attempt = await ensureConnected();
        try {
          const result = await attempt.session.fetchGameRecord(gameUuid);
          clearAccountCooldown(attempt.account);
          return result;
        } catch (err) {
          if (isFailoverAccountError(err)) {
            attempt.failure = err;
            closeAndReport(attempt);
            markAccountCooldown(attempt.account, err);
            candidateIndex += 1;
            if (candidateIndex < candidates.length) continue;
            throw err;
          }
          attempt.failure = err;
          throw err;
        }
      }
    });
  } catch (err) {
    if (state.currentAttempt && state.currentAttempt.failure === null) {
      state.currentAttempt.failure = err;
    }
    throw err;
  } finally {
    if (state.currentAttempt) {
      closeAndReport(state.currentAttempt);
    }
  }
}

/** What one Mahjong Soul session did — for spotting throttling without server logs. */
export type MajsoulSessionReport = {
  /** When the session started (ISO). */
  at: string;
  ok: boolean;
  /** Mahjong Soul's error code (e.g. 540), when it sent one. */
  code: number | null;
  error: string | null;
  /** The step that failed: "connect" or the request method (e.g. "fetchGameRecord"). */
  failedAt: string | null;
  durationMs: number;
  /** Requests sent, by method. */
  calls: Record<string, number>;
  /** The client version login went through with (null if login failed before that). */
  clientVersion: MajsoulVersionCandidate | null;
  /** Version strings Mahjong Soul rejected as outdated (151) before one was accepted. */
  rejectedVersions: string[];
  /** MAJSOUL_CLIENT_VERSION, when set: it's tried before the live versions. */
  versionOverride: string | null;
  /** Which configured account slot ran this session ("1", "2", ...). */
  accountSlot?: string;
  /** Total configured accounts in the pool when this session ran. */
  accountPoolSize?: number;
};

/** Log in, fetch one game's summary record plus its replay detail, and disconnect. */
export async function fetchMajsoulGame(
  gameUuid: string,
  optionsOrOnReport?: ((report: MajsoulSessionReport) => void) | MajsoulSessionOptions
): Promise<MajsoulGameFetch> {
  return withMajsoulSession((fetchGame) => fetchGame(gameUuid), optionsOrOnReport);
}
