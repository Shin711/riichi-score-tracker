/**
 * Minimal Discord bot REST client for the `Flushing Riichi Club` bot.
 *
 * One Discord application (`DISCORD_BOT_TOKEN` / `DISCORD_PUBLIC_KEY`) owns
 * the daily scoring quiz, slash commands (`/player`, `/import`, `/shuffle`,
 * `/signup-channel`), game-change approvals, and channel posts for the monthly
 * leaderboard and game log. Event Interested taps are watched by the gateway
 * process in `discord-gateway/`, using this same bot token.
 */

const API_BASE = "https://discord.com/api/v10";
const REQUEST_TIMEOUT_MS = 10_000;
const RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 5_000;

export const CLUB_BOT_NAME = "Flushing Riichi Club";

export class DiscordBotError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "DiscordBotError";
  }
}

export function getBotToken(): string | null {
  return process.env.DISCORD_BOT_TOKEN?.trim() || null;
}

/**
 * Legacy second-bot token (`DISCORD_PLAYER_BOT_TOKEN`). Kept only so
 * `POST /api/discord/commands` can remove leftover slash commands from the
 * retired player application while consolidating onto `Flushing Riichi Club`.
 */
export function getPlayerBotToken(): string | null {
  return process.env.DISCORD_PLAYER_BOT_TOKEN?.trim() || null;
}

export function getGuildId(): string | null {
  return process.env.DISCORD_GUILD_ID?.trim() || null;
}

export function getQuizChannelId(): string | null {
  return process.env.DISCORD_QUIZ_CHANNEL_ID?.trim() || null;
}

/** Private channel where edits/removals of recorded games are approved. */
export function getApprovalChannelId(): string | null {
  return process.env.DISCORD_APPROVAL_CHANNEL_ID?.trim() || null;
}

/** Channel where the live monthly standings are posted by `Flushing Riichi Club`. */
export function getLeaderboardChannelId(): string | null {
  return process.env.DISCORD_LEADERBOARD_CHANNEL_ID?.trim() || null;
}

/** Channel where each recorded game is logged by `Flushing Riichi Club`. */
export function getGameLogChannelId(): string | null {
  return process.env.DISCORD_LOG_CHANNEL_ID?.trim() || null;
}

export function isQuizConfigured(): boolean {
  return getBotToken() !== null && getQuizChannelId() !== null;
}

async function botFetch(
  path: string,
  init: RequestInit,
  tokenOverride?: string | null
): Promise<Response> {
  const token = tokenOverride === undefined ? getBotToken() : tokenOverride?.trim() || null;
  if (!token) throw new DiscordBotError("DISCORD_BOT_TOKEN is not set.", 503);

  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bot ${token}`,
        // Only set JSON content-type when sending a JSON string body; bodyless
        // DELETEs (e.g. leaving a guild) fail with 400 if forced to JSON, and
        // FormData uploads need fetch to set the multipart boundary itself.
        ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.status !== 429 || attempt >= RATE_LIMIT_RETRIES) return response;

    const retryAfter = Number(response.headers.get("retry-after") ?? "1");
    const waitMs = Math.min(
      Number.isFinite(retryAfter) ? retryAfter * 1000 : 1000,
      MAX_RETRY_WAIT_MS
    );
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const body = await response.text().catch(() => "");
  return body
    ? `${fallback} (${response.status}): ${body.slice(0, 300)}`
    : `${fallback} (${response.status})`;
}

export type DiscordMessagePayload = {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  allowed_mentions?: { parse?: string[]; roles?: string[]; users?: string[] };
};

export type PostedMessage = { id: string; channelId: string };

export type MessageAttachment = { filename: string; data: Buffer };

/**
 * Builds the multipart body Discord wants for attachments: the message goes in
 * a `payload_json` part, each file in a `files[n]` part. An embed refers to a
 * file as `attachment://<filename>`.
 */
function attachmentBody(
  payload: DiscordMessagePayload,
  files: MessageAttachment[]
): FormData {
  const form = new FormData();
  form.append(
    "payload_json",
    JSON.stringify({
      allowed_mentions: { parse: [] },
      ...payload,
      attachments: files.map((file, index) => ({ id: index, filename: file.filename })),
    })
  );
  files.forEach((file, index) => {
    form.append(
      `files[${index}]`,
      new Blob([new Uint8Array(file.data)], { type: "image/png" }),
      file.filename
    );
  });
  return form;
}

export async function postChannelMessage(
  channelId: string,
  payload: DiscordMessagePayload,
  files: MessageAttachment[] = []
): Promise<PostedMessage> {
  const init: RequestInit =
    files.length > 0
      ? { method: "POST", body: attachmentBody(payload, files) }
      : {
          method: "POST",
          body: JSON.stringify({ allowed_mentions: { parse: [] }, ...payload }),
        };

  const response = await botFetch(`/channels/${channelId}/messages`, init);

  if (!response.ok) {
    throw new DiscordBotError(
      await errorMessage(response, "Discord rejected the post"),
      response.status
    );
  }

  const data = (await response.json()) as { id?: string; channel_id?: string };
  if (!data.id) {
    throw new DiscordBotError("Discord returned a message without an id.", response.status);
  }
  return { id: data.id, channelId: data.channel_id ?? channelId };
}

/** JSON Discord call. Throws DiscordBotError with the response body on failure. */
export async function botJson<T>(
  path: string,
  init: RequestInit,
  fallback: string,
  tokenOverride?: string | null
): Promise<T> {
  const response = await botFetch(path, init, tokenOverride);
  if (!response.ok) {
    throw new DiscordBotError(await errorMessage(response, fallback), response.status);
  }
  return (await response.json()) as T;
}

/** The application this bot token belongs to. */
export async function getBotApplicationId(tokenOverride?: string | null): Promise<string> {
  const data = await botJson<{ id?: string }>(
    "/oauth2/applications/@me",
    { method: "GET" },
    "Discord rejected the application lookup",
    tokenOverride
  );
  if (!data.id) throw new DiscordBotError("Discord returned an application without an id.", 502);
  return data.id;
}

/** The guild a channel belongs to, or null if the bot cannot see the channel. */
export async function getChannelGuildId(
  channelId: string,
  tokenOverride?: string | null
): Promise<string | null> {
  const response = await botFetch(`/channels/${channelId}`, { method: "GET" }, tokenOverride);
  if (!response.ok) return null;
  const data = (await response.json()) as { guild_id?: string };
  return data.guild_id ?? null;
}

export type GuildEmoji = { id: string; name: string };

/** Custom emoji uploaded to a guild. Used for the tile art. */
export async function getGuildEmojis(guildId: string): Promise<GuildEmoji[]> {
  const response = await botFetch(`/guilds/${guildId}/emojis`, { method: "GET" });
  if (!response.ok) return [];
  const data = (await response.json()) as Array<{ id?: string; name?: string }>;
  return data.flatMap((entry) =>
    entry.id && entry.name ? [{ id: entry.id, name: entry.name }] : []
  );
}

export async function getChannelMessage(
  channelId: string,
  messageId: string
): Promise<{ id: string; content: string } | null> {
  const response = await botFetch(`/channels/${channelId}/messages/${messageId}`, { method: "GET" });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new DiscordBotError(
      await errorMessage(response, "Discord rejected the message read"),
      response.status
    );
  }
  const data = (await response.json()) as { id?: string; content?: string };
  if (!data.id) return null;
  return { id: data.id, content: data.content ?? "" };
}

/** People who added `emoji`, skipping bots. A missing reaction is an empty list. */
export async function getReactionUserIds(
  channelId: string,
  messageId: string,
  emoji: string
): Promise<string[]> {
  const response = await botFetch(
    `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}?limit=100`,
    { method: "GET" }
  );
  if (response.status === 404) return [];
  if (!response.ok) {
    throw new DiscordBotError(
      await errorMessage(response, "Discord rejected the reaction list"),
      response.status
    );
  }
  const data = (await response.json()) as Array<{ id?: string; bot?: boolean }>;
  return data.flatMap((user) => (user.id && !user.bot ? [user.id] : []));
}

/** Server nickname, otherwise the Discord display name. */
export async function getGuildMemberName(guildId: string, userId: string): Promise<string> {
  const response = await botFetch(`/guilds/${guildId}/members/${userId}`, { method: "GET" });
  if (!response.ok) return `<@${userId}>`;
  const data = (await response.json()) as {
    nick?: string | null;
    user?: { username?: string; global_name?: string | null };
  };
  return data.nick || data.user?.global_name || data.user?.username || `<@${userId}>`;
}

/** Removes a message we posted. */
export async function deleteChannelMessage(
  channelId: string,
  messageId: string
): Promise<boolean> {
  const response = await botFetch(`/channels/${channelId}/messages/${messageId}`, {
    method: "DELETE",
  });
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new DiscordBotError(
      await errorMessage(response, "Discord rejected the delete"),
      response.status
    );
  }
  return true;
}

/**
 * Edits a message we posted. Used to strip the Answer button once the hand is
 * revealed, so a stale button can never take a late answer.
 */
export async function editChannelMessage(
  channelId: string,
  messageId: string,
  payload: DiscordMessagePayload
): Promise<boolean> {
  const response = await botFetch(`/channels/${channelId}/messages/${messageId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });

  if (response.status === 404) return false;
  if (!response.ok) {
    throw new DiscordBotError(
      await errorMessage(response, "Discord rejected the quiz edit"),
      response.status
    );
  }
  return true;
}

export type BotIdentitySync = {
  id: string;
  username: string;
  usernameUpdated: boolean;
  nicknameUpdated: boolean;
};

/**
 * Ensures the bot user's username and guild nickname match `CLUB_BOT_NAME`.
 * Profile/nickname edits are best-effort so rate limits or missing
 * `CHANGE_NICKNAME` permission never block command registration.
 */
export async function syncBotIdentity(
  guildId: string,
  tokenOverride?: string | null,
  desiredName: string = CLUB_BOT_NAME
): Promise<BotIdentitySync> {
  const me = await botJson<{ id: string; username: string }>(
    "/users/@me",
    { method: "GET" },
    "Discord rejected the bot user lookup",
    tokenOverride
  );

  let username = me.username;
  let usernameUpdated = false;
  if (me.username !== desiredName) {
    const patchRes = await botFetch(
      "/users/@me",
      { method: "PATCH", body: JSON.stringify({ username: desiredName }) },
      tokenOverride
    );
    if (patchRes.ok) {
      const updated = (await patchRes.json().catch(() => null)) as { username?: string } | null;
      username = updated?.username ?? desiredName;
      usernameUpdated = true;
    }
  }

  const nickRes = await botFetch(
    `/guilds/${guildId}/members/@me`,
    { method: "PATCH", body: JSON.stringify({ nick: desiredName }) },
    tokenOverride
  );

  return {
    id: me.id,
    username,
    usernameUpdated,
    nicknameUpdated: nickRes.ok,
  };
}

const PERM_ZERO = BigInt(0);
const PERM_ADMINISTRATOR = BigInt(8);
const PERM_VIEW_CHANNEL = BigInt(1024);
const PERM_SEND_MESSAGES = BigInt(2048);
const PERM_EMBED_LINKS = BigInt(16384);

export type BotChannelAccess = {
  channelId: string;
  canView: boolean;
  canPost: boolean;
};

/** Checks whether the bot can view, send messages, and embed links in `channelId`. */
export async function checkBotChannelAccess(
  guildId: string,
  botUserId: string,
  channelId: string,
  tokenOverride?: string | null
): Promise<BotChannelAccess> {
  const channelRes = await botFetch(`/channels/${channelId}`, { method: "GET" }, tokenOverride);
  if (!channelRes.ok) {
    return { channelId, canView: false, canPost: false };
  }
  const channel = (await channelRes.json()) as {
    permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }>;
  };

  const [guildRes, memberRes] = await Promise.all([
    botFetch(`/guilds/${guildId}`, { method: "GET" }, tokenOverride),
    botFetch(`/guilds/${guildId}/members/${botUserId}`, { method: "GET" }, tokenOverride),
  ]);
  if (!guildRes.ok || !memberRes.ok) {
    return { channelId, canView: true, canPost: true };
  }

  const guild = (await guildRes.json()) as {
    roles?: Array<{ id: string; permissions: string }>;
  };
  const member = (await memberRes.json()) as { roles?: string[] };
  const memberRoles = new Set(member.roles ?? []);

  let perms = PERM_ZERO;
  for (const role of guild.roles ?? []) {
    if (role.id === guildId || memberRoles.has(role.id)) {
      perms |= BigInt(role.permissions);
    }
  }
  if ((perms & PERM_ADMINISTRATOR) === PERM_ADMINISTRATOR) {
    return { channelId, canView: true, canPost: true };
  }

  const overwrites = channel.permission_overwrites ?? [];
  const everyoneOw = overwrites.find((ow) => ow.id === guildId);
  if (everyoneOw) {
    perms = (perms & ~BigInt(everyoneOw.deny)) | BigInt(everyoneOw.allow);
  }

  let roleAllow = PERM_ZERO;
  let roleDeny = PERM_ZERO;
  for (const ow of overwrites) {
    if (ow.type === 0 && ow.id !== guildId && memberRoles.has(ow.id)) {
      roleAllow |= BigInt(ow.allow);
      roleDeny |= BigInt(ow.deny);
    }
  }
  perms = (perms & ~roleDeny) | roleAllow;

  const memberOw = overwrites.find((ow) => ow.type === 1 && ow.id === botUserId);
  if (memberOw) {
    perms = (perms & ~BigInt(memberOw.deny)) | BigInt(memberOw.allow);
  }

  const canView = (perms & PERM_VIEW_CHANNEL) === PERM_VIEW_CHANNEL;
  const canPost =
    canView &&
    (perms & PERM_SEND_MESSAGES) === PERM_SEND_MESSAGES &&
    (perms & PERM_EMBED_LINKS) === PERM_EMBED_LINKS;
  return { channelId, canView, canPost };
}

/** Removes a bot from a guild (used to retire the legacy second bot cleanly). */
export async function leaveGuild(
  guildId: string,
  tokenOverride: string
): Promise<boolean> {
  const response = await botFetch(
    `/users/@me/guilds/${guildId}`,
    { method: "DELETE" },
    tokenOverride
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new DiscordBotError(
      await errorMessage(response, "Discord rejected leaving the server"),
      response.status
    );
  }
  return true;
}
