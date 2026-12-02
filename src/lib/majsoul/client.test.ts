import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
  ACCOUNT_QUOTA_COOLDOWN_MS,
  fetchMajsoulGame,
  getMajsoulAccountPool,
  MajsoulError,
  MajsoulNotConfiguredError,
  resetMajsoulMemoryCooldowns,
  withMajsoulSession,
  type MajsoulCredentials,
  type MajsoulGameFetch,
  type MajsoulSessionReport,
  type MajsoulTransportSession,
} from "@/lib/majsoul/client";

function fakeGame(uuid: string): MajsoulGameFetch {
  return {
    record: { uuid, start_time: 1000, end_time: 2000 },
    detail: null,
  };
}

function fakeSession(behavior: {
  onLogin?: () => void;
  onFetch?: (gameUuid: string) => MajsoulGameFetch;
}): MajsoulTransportSession & { closed: boolean } {
  const session = {
    callCounts: {} as Record<string, number>,
    step: "connect",
    acceptedVersion: null as MajsoulTransportSession["acceptedVersion"],
    rejectedVersions: [] as string[],
    closed: false,
    async connect() {
      session.step = "connect";
    },
    async login() {
      session.step = "oauth2Auth";
      session.callCounts.oauth2Auth = (session.callCounts.oauth2Auth ?? 0) + 1;
      behavior.onLogin?.();
      session.acceptedVersion = {
        string: "WebGL_2022-4.0.13",
        resource: "0.11.252.w",
        package: "4.0.13",
      };
      session.step = "oauth2Login";
      session.callCounts.oauth2Login = 1;
    },
    async fetchGameRecord(gameUuid: string) {
      session.step = "fetchGameRecord";
      session.callCounts.fetchGameRecord = (session.callCounts.fetchGameRecord ?? 0) + 1;
      return behavior.onFetch ? behavior.onFetch(gameUuid) : fakeGame(gameUuid);
    },
    close() {
      session.closed = true;
    },
  };
  return session;
}

describe("majsoul account pool & failover", () => {
  beforeEach(() => {
    resetMajsoulMemoryCooldowns();
  });

  it("reads primary and numbered accounts in numeric order and deduplicates by uid", () => {
    const pool = getMajsoulAccountPool({
      MAJSOUL_UID: "uid-primary",
      MAJSOUL_TOKEN: "tok-primary",
      MAJSOUL_UID_1: "uid-primary",
      MAJSOUL_TOKEN_1: "tok-duplicate",
      MAJSOUL_UID_10: "uid-ten",
      MAJSOUL_TOKEN_10: "tok-ten",
      MAJSOUL_UID_2: "uid-two",
      MAJSOUL_TOKEN_2: "tok-two",
      MAJSOUL_UID_3: "uid-incomplete",
    });

    assert.deepEqual(
      pool.map((a) => ({ slot: a.slot, uid: a.uid })),
      [
        { slot: "1", uid: "uid-primary" },
        { slot: "2", uid: "uid-two" },
        { slot: "10", uid: "uid-ten" },
      ]
    );
  });

  it("changes the account fingerprint when either uid or token is rotated", () => {
    const [original] = getMajsoulAccountPool({ MAJSOUL_UID: "u1", MAJSOUL_TOKEN: "t1" });
    const [refreshedToken] = getMajsoulAccountPool({ MAJSOUL_UID: "u1", MAJSOUL_TOKEN: "t2" });
    const [replacedUid] = getMajsoulAccountPool({ MAJSOUL_UID: "u2", MAJSOUL_TOKEN: "t1" });

    assert.notEqual(original.id, refreshedToken.id);
    assert.notEqual(original.id, replacedUid.id);
  });

  it("throws MajsoulNotConfiguredError when no complete account is set", async () => {
    await assert.rejects(
      () => fetchMajsoulGame("game-1", { env: { MAJSOUL_UID: "only-uid" } }),
      MajsoulNotConfiguredError
    );
  });

  it("fails over to backup account on 540 and skips the cooled-down primary on subsequent calls", async () => {
    const env = {
      MAJSOUL_UID: "u1",
      MAJSOUL_TOKEN: "t1",
      MAJSOUL_UID_2: "u2",
      MAJSOUL_TOKEN_2: "t2",
    };
    const [acct1] = getMajsoulAccountPool(env);
    let nowMs = Date.UTC(2026, 11, 2, 2, 0, 0);
    const reports: MajsoulSessionReport[] = [];
    let savedCooldowns: Record<string, string> = {};
    const openedSlots: string[] = [];

    const createSession = (creds: MajsoulCredentials) => {
      openedSlots.push(creds.slot);
      return fakeSession({
        onFetch(uuid) {
          if (creds.slot === "1") {
            throw new MajsoulError(540, "throttled");
          }
          return fakeGame(uuid);
        },
      });
    };

    const res1 = await fetchMajsoulGame("game-a", {
      env,
      now: () => nowMs,
      createSession,
      onReport: (r) => reports.push(r),
      onCooldownChange: (c) => {
        savedCooldowns = c;
      },
    });
    assert.equal(res1.record.uuid, "game-a");
    assert.deepEqual(openedSlots, ["1", "2"]);
    assert.equal(reports.length, 2);
    assert.equal(reports[0].accountSlot, "1");
    assert.equal(reports[0].code, 540);
    assert.equal(reports[0].ok, false);
    assert.equal(reports[1].accountSlot, "2");
    assert.equal(reports[1].ok, true);
    assert.ok(savedCooldowns[acct1.id]);

    // Simulate a cold serverless instance that loads `savedCooldowns` from maintenance_state.
    resetMajsoulMemoryCooldowns();
    nowMs += 5 * 60 * 1000;
    const res2 = await fetchMajsoulGame("game-b", {
      env,
      now: () => nowMs,
      cooldowns: savedCooldowns,
      createSession,
    });
    assert.equal(res2.record.uuid, "game-b");
    assert.deepEqual(openedSlots, ["1", "2", "2"]);
  });

  it("does not fail over on 1203 (missing game) or 151 (client version rejected)", async () => {
    const env = {
      MAJSOUL_UID: "u1",
      MAJSOUL_TOKEN: "t1",
      MAJSOUL_UID_2: "u2",
      MAJSOUL_TOKEN_2: "t2",
    };

    for (const code of [1203, 151]) {
      const openedSlots: string[] = [];
      await assert.rejects(
        () =>
          fetchMajsoulGame("missing-game", {
            env,
            createSession: (creds) => {
              openedSlots.push(creds.slot);
              return fakeSession({
                onLogin:
                  code === 151
                    ? () => {
                        throw new MajsoulError(151, "stale version");
                      }
                    : undefined,
                onFetch:
                  code === 1203
                    ? () => {
                        throw new MajsoulError(1203, "not found");
                      }
                    : undefined,
              });
            },
          }),
        (err: unknown) => err instanceof MajsoulError && err.code === code
      );
      assert.deepEqual(openedSlots, ["1"]);
    }
  });

  it("switches accounts mid-batch inside withMajsoulSession without losing earlier games", async () => {
    const env = {
      MAJSOUL_UID: "u1",
      MAJSOUL_TOKEN: "t1",
      MAJSOUL_UID_2: "u2",
      MAJSOUL_TOKEN_2: "t2",
    };
    const handledBy: Array<{ uuid: string; slot: string }> = [];

    await withMajsoulSession(
      async (fetchGame) => {
        for (const uuid of ["g1", "g2", "g3"]) {
          const res = await fetchGame(uuid);
          assert.equal(res.record.uuid, uuid);
        }
      },
      {
        env,
        createSession: (creds) =>
          fakeSession({
            onFetch(uuid) {
              if (creds.slot === "1" && uuid === "g2") {
                throw new MajsoulError(540, "limit reached");
              }
              handledBy.push({ uuid, slot: creds.slot });
              return fakeGame(uuid);
            },
          }),
      }
    );

    assert.deepEqual(handledBy, [
      { uuid: "g1", slot: "1" },
      { uuid: "g2", slot: "2" },
      { uuid: "g3", slot: "2" },
    ]);
  });

  it("probes one account at a time in round-robin order when all accounts are on cooldown, and clears cooldown on recovery", async () => {
    const env = {
      MAJSOUL_UID: "u1",
      MAJSOUL_TOKEN: "t1",
      MAJSOUL_UID_2: "u2",
      MAJSOUL_TOKEN_2: "t2",
    };
    const [acct1, acct2] = getMajsoulAccountPool(env);
    let nowMs = Date.UTC(2026, 11, 2, 2, 0, 0);
    let cooldowns: Record<string, string> = {
      [acct1.id]: new Date(nowMs + 10 * 60 * 1000).toISOString(),
      [acct2.id]: new Date(nowMs + 20 * 60 * 1000).toISOString(),
    };
    let acct2Recovered = false;
    const probed: string[] = [];

    const runProbe = () =>
      fetchMajsoulGame("game-probe", {
        env,
        now: () => nowMs,
        cooldowns,
        onCooldownChange: (next) => {
          cooldowns = next;
        },
        createSession: (creds) => {
          probed.push(creds.slot);
          return fakeSession({
            onFetch(uuid) {
              if (creds.slot === "2" && acct2Recovered) return fakeGame(uuid);
              throw new MajsoulError(540, "still over limit");
            },
          });
        },
      });

    // First probe tries only slot 1 (earliest expiry), fails fast, and bumps slot 1's expiry past slot 2.
    await assert.rejects(runProbe, (err: unknown) => err instanceof MajsoulError && err.code === 540);
    assert.deepEqual(probed, ["1"]);
    assert.ok(Date.parse(cooldowns[acct1.id]) === nowMs + ACCOUNT_QUOTA_COOLDOWN_MS);

    // Next probe 1 minute later automatically rotates to slot 2; when slot 2 succeeds, its cooldown clears.
    resetMajsoulMemoryCooldowns();
    nowMs += 60 * 1000;
    acct2Recovered = true;
    const recovered = await runProbe();
    assert.equal(recovered.record.uuid, "game-probe");
    assert.deepEqual(probed, ["1", "2"]);
    assert.equal(cooldowns[acct2.id], undefined);
    assert.ok(cooldowns[acct1.id]);
  });
});
