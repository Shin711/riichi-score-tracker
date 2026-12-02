/**
 * Mints a Yostar EN session (`UID` + `Token`) for a dedicated Mahjong Soul
 * import account via `en-sdk-api.yostarplat.com` (email + 6-digit code) and
 * optionally stores it directly into Vercel as `MAJSOUL_UID_<slot>` +
 * `MAJSOUL_TOKEN_<slot>` (or `MAJSOUL_UID` + `MAJSOUL_TOKEN` for slot 1)
 * without printing the token to stdout.
 *
 * Step 1 — send verification code:
 *   npx tsx scripts/majsoul-yostar-login.ts --send-code you+mjs2@gmail.com
 *
 * Step 2 — verify code & upload to Vercel slot 2:
 *   npx tsx scripts/majsoul-yostar-login.ts --verify you+mjs2@gmail.com 123456 --vercel-slot 2 --project flushing-riichi-mahjong-club --scope shin-s-playground-s-projects
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const YOSTAR_EN_SDK_BASE = "https://en-sdk-api.yostarplat.com";
const YOSTAR_SDK_VERSION = "4.16.2";
const SIGNING_SALT = Buffer.from([
  52, 116, 103, 19, 26, 70, 111, 104, 101, 215, 242, 102, 46, 56, 132, 31, 190, 42, 219, 35,
]).toString("hex");

type YostarEnvelope<T = Record<string, unknown>> = {
  Code: number;
  Msg?: string;
  Data?: T;
};

function deviceIdForEmail(email: string): string {
  const hex = createHash("sha256")
    .update(`majsoul-import-device:${email.trim().toLowerCase()}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function yostarPost<T = Record<string, unknown>>(
  path: string,
  body: Record<string, unknown>,
  deviceId: string,
  auth?: { uid: string; token: string }
): Promise<YostarEnvelope<T>> {
  const head: Record<string, string | number> = {
    Region: "US",
    PID: "US-MAJONGSOUL",
    Channel: "web",
    Platform: "pc",
    Version: YOSTAR_SDK_VERSION,
    Lang: "en",
    DeviceID: deviceId,
    Time: Math.floor(Date.now() / 1000),
  };
  if (auth) {
    head.UID = auth.uid;
    head.Token = auth.token;
  }

  const headJson = JSON.stringify(head);
  const bodyJson = JSON.stringify(body);
  const sign = createHash("md5")
    .update(headJson + bodyJson + SIGNING_SALT)
    .digest("hex")
    .toUpperCase();

  const res = await fetch(`${YOSTAR_EN_SDK_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `{"Head":${headJson},"Sign":"${sign}"}`,
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json",
    },
    body: bodyJson,
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    throw new Error(`Yostar ${path} returned HTTP ${res.status}`);
  }
  return (await res.json()) as YostarEnvelope<T>;
}

async function sendCode(email: string): Promise<void> {
  const deviceId = deviceIdForEmail(email);
  const res = await yostarPost("/yostar/send-code", { Account: email }, deviceId);
  if (res.Code !== 200) {
    throw new Error(`Yostar send-code failed (Code ${res.Code}): ${res.Msg ?? "unknown error"}`);
  }
  console.log(`Verification code sent to ${email}.`);
}

type YostarSession = {
  uid: string;
  token: string;
};

async function verifyCodeAndLogin(email: string, code: string): Promise<YostarSession> {
  const deviceId = deviceIdForEmail(email);

  const authRes = await yostarPost<{ Token?: string }>(
    "/yostar/get-auth",
    { Account: email, Code: code.trim() },
    deviceId
  );
  const authToken = authRes.Data?.Token;
  if (authRes.Code !== 200 || !authToken) {
    throw new Error(`Yostar get-auth failed (Code ${authRes.Code}): ${authRes.Msg ?? "no token"}`);
  }

  const loginRes = await yostarPost<{
    UserInfo?: { ID?: string | number; Token?: string };
  }>(
    "/user/login",
    {
      Type: "yostar",
      OpenID: email,
      Token: authToken,
      Secret: "",
      CheckAccountPlus: 0,
    },
    deviceId
  );
  const rawUid = loginRes.Data?.UserInfo?.ID;
  const sessionToken = loginRes.Data?.UserInfo?.Token;
  if (loginRes.Code !== 200 || rawUid === undefined || !sessionToken) {
    throw new Error(
      `Yostar user/login failed (Code ${loginRes.Code}): ${loginRes.Msg ?? "missing UserInfo"}`
    );
  }

  const uid = String(rawUid);

  // Confirm Yostar user agreement (best-effort; needed once on brand-new Yostar accounts).
  const agreeRes = await yostarPost(
    "/user/agreement/confirm",
    { ReceiveLatestUpdate: 0 },
    deviceId,
    { uid, token: sessionToken }
  );
  if (agreeRes.Code !== 200) {
    console.warn(
      `Note: agreement/confirm returned Code ${agreeRes.Code} (${agreeRes.Msg ?? "continuing"})`
    );
  }

  return { uid, token: sessionToken };
}

function flagValue(name: string): string | null {
  const idx = process.argv.indexOf(name);
  if (idx < 0 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

function addVercelSecret(
  name: string,
  value: string,
  project: string | null,
  scope: string | null
): void {
  const args = [
    "vercel",
    "env",
    "add",
    name,
    "--environment",
    "production,preview",
    "--sensitive",
    "--force",
    "--yes",
  ];
  if (project) args.push("--project", project);
  if (scope) args.push("--scope", scope);

  const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(cmd, args, {
    input: value,
    encoding: "utf8",
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    throw new Error(`Failed to store ${name} in Vercel (exit ${result.status ?? "unknown"}).`);
  }
}

async function main() {
  const sendIdx = process.argv.indexOf("--send-code");
  if (sendIdx >= 0) {
    const email = process.argv[sendIdx + 1]?.trim();
    if (!email) throw new Error("Usage: --send-code <email>");
    await sendCode(email);
    return;
  }

  const verifyIdx = process.argv.indexOf("--verify");
  if (verifyIdx >= 0) {
    const email = process.argv[verifyIdx + 1]?.trim();
    const code = process.argv[verifyIdx + 2]?.trim();
    if (!email || !code) throw new Error("Usage: --verify <email> <6-digit-code> [--vercel-slot N]");

    const session = await verifyCodeAndLogin(email, code);
    const slot = flagValue("--vercel-slot")?.trim();
    if (slot) {
      const suffix = slot === "1" ? "" : `_${slot}`;
      const uidVar = `MAJSOUL_UID${suffix}`;
      const tokenVar = `MAJSOUL_TOKEN${suffix}`;
      const project = flagValue("--project");
      const scope = flagValue("--scope");

      addVercelSecret(uidVar, session.uid, project, scope);
      addVercelSecret(tokenVar, session.token, project, scope);
      console.log(`Stored ${uidVar} and ${tokenVar} in Vercel (production, preview).`);
      return;
    }

    // Without --vercel-slot, print variable names + non-secret fingerprint only unless --print-env is set.
    if (process.argv.includes("--print-env")) {
      console.log(`MAJSOUL_UID_2=${session.uid}`);
      console.log(`MAJSOUL_TOKEN_2=${session.token}`);
    } else {
      const fp = createHash("sha256")
        .update(`${session.uid}:${session.token}`)
        .digest("hex")
        .slice(0, 12);
      console.log(`Authenticated Yostar session (fingerprint ${fp}). Pass --vercel-slot 2 to store in Vercel.`);
    }
    return;
  }

  throw new Error(
    "Pass `--send-code <email>` or `--verify <email> <code> [--vercel-slot 2 --project <name> --scope <team>]`."
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
