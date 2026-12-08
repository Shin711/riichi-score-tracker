/**
 * Shuffle signup: Join builds a list, Deal groups splits it into tables of 4.
 *
 * Online and in person use the same seating. The button id says which one.
 * The list lives in the message text so a click on any server can update it.
 * These helpers stay free of Discord HTTP so the interactions route can load
 * them on a cold start.
 */

import { ButtonStyle, ComponentType } from "@/lib/discord/interactions";

export const SHUFFLE_COMMAND_NAME = "shuffle";
export const TABLE_SIZE = 4;
export const JOINED_MARK = "\n\nJoined (";
const USER_MENTION = /<@(\d+)>/g;

export type ShuffleVenue = "online" | "irl";

const VENUE_PREFIX: Record<ShuffleVenue, string> = {
  online: "online-shuffle",
  irl: "irl-shuffle",
};

export function parseShuffleVenue(value: unknown): ShuffleVenue {
  return value === "irl" ? "irl" : "online";
}

/** Guild role looked up when `/shuffle` pings and no role was chosen. */
export function defaultRoleName(venue: ShuffleVenue): string {
  return venue === "irl" ? "irl" : "online";
}

/** Shown when that role does not exist, so the signup still names the venue. */
export function missingRoleMention(venue: ShuffleVenue): string {
  return venue === "irl" ? "@IRL" : "@Online";
}

export const SHUFFLE_COMMAND = {
  name: SHUFFLE_COMMAND_NAME,
  description: "Post an Online or in-person shuffle signup",
  dm_permission: false,
  options: [
    {
      type: 3,
      name: "where",
      description: "Online or in person (defaults to Online)",
      required: false,
      choices: [
        { name: "Online", value: "online" },
        { name: "In person", value: "irl" },
      ],
    },
    {
      type: 8,
      name: "role",
      description: "Role to ping (defaults to Online, or IRL in person)",
      required: false,
    },
    {
      type: 5,
      name: "ping",
      description: "Ping that role. Turn this off for a quiet signup.",
      required: false,
    },
  ],
} as const;

export function deal(
  names: readonly string[],
  size = TABLE_SIZE,
  random: () => number = Math.random
): { tables: string[][]; sitting: string[] } {
  const bag = [...names];
  for (let i = bag.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swap = bag[i];
    bag[i] = bag[j];
    bag[j] = swap;
  }
  const tables: string[][] = [];
  while (bag.length >= size) tables.push(bag.splice(0, size));
  return { tables, sitting: bag };
}

export function render(tables: string[][], sitting: string[], total: number): string {
  if (total === 0) return "Nobody joined.";
  if (tables.length === 0) {
    const needed = TABLE_SIZE - total;
    const listed = sitting.map((name) => `• ${name}`).join("\n");
    return `Need ${needed} more for a table of ${TABLE_SIZE}.\n${listed}`;
  }
  const parts = tables.map((table, index) => {
    const body = table.map((name) => `• ${name}`).join("\n");
    return `**Group ${index + 1}**\n${body}`;
  });
  if (sitting.length > 0) {
    parts.push(`**Sitting out**\n${sitting.map((name) => `• ${name}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

/** Same groups as online. In person adds a heading so the channel post is obvious. */
export function renderGroups(
  venue: ShuffleVenue,
  tables: string[][],
  sitting: string[],
  total: number
): string {
  const body = render(tables, sitting, total);
  if (venue === "online") return body;
  return `**In-person groups**\n\n${body}`;
}

export function signupHeader(mention: string | null, venue: ShuffleVenue = "online"): string {
  let opening = venue === "irl" ? "In-person shuffle time" : "Shuffle time";
  if (mention) {
    opening = venue === "irl" ? `${mention} in-person shuffle time` : `${mention} shuffle time`;
  }
  return `${opening}\nPress Join to play. Deal groups splits that list. It does not sign you up.`;
}

export function renderSignup(header: string, ids: readonly string[]): string {
  const body = ids.length > 0 ? ids.map((id) => `• <@${id}>`).join("\n") : "—";
  return `${header}${JOINED_MARK}${ids.length})\n${body}`;
}

/** User ids on a Join-button signup. Null means an older thumbs-up signup. */
export function rosterIds(content: string): string[] | null {
  const mark = content.indexOf(JOINED_MARK);
  if (mark < 0) return null;
  const tail = content.slice(mark + JOINED_MARK.length);
  return [...tail.matchAll(USER_MENTION)].map((match) => match[1]);
}

export function toggle(ids: readonly string[], userId: string): { ids: string[]; joined: boolean } {
  if (ids.includes(userId)) return { ids: ids.filter((id) => id !== userId), joined: false };
  return { ids: [...ids, userId], joined: true };
}

export function shuffleButtons(venue: ShuffleVenue = "online") {
  const prefix = VENUE_PREFIX[venue];
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Primary,
          label: "Join",
          custom_id: `${prefix}:join`,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Deal groups",
          custom_id: `${prefix}:deal`,
        },
      ],
    },
  ];
}

export function confirmButtons(
  messageId: string,
  buttonJoin: boolean,
  venue: ShuffleVenue = "online"
) {
  const prefix = VENUE_PREFIX[venue];
  const flag = buttonJoin ? "1" : "0";
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Danger,
          label: "Deal now",
          custom_id: `${prefix}:confirm:${messageId}`,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Cancel",
          custom_id: `${prefix}:cancel:${messageId}:${flag}`,
        },
      ],
    },
  ];
}

export type ShuffleControl =
  | { action: "join"; venue: ShuffleVenue }
  | { action: "deal"; venue: ShuffleVenue }
  | { action: "confirm"; messageId: string; venue: ShuffleVenue }
  | { action: "cancel"; messageId: string; buttonJoin: boolean; venue: ShuffleVenue };

function controlPrefix(customId: string): { venue: ShuffleVenue; rest: string } | null {
  for (const venue of ["online", "irl"] as const) {
    const prefix = `${VENUE_PREFIX[venue]}:`;
    if (customId.startsWith(prefix)) return { venue, rest: customId.slice(prefix.length) };
  }
  return null;
}

export function isShuffleControlId(customId: string | undefined): boolean {
  return typeof customId === "string" && controlPrefix(customId) !== null;
}

export function parseShuffleId(customId: string): ShuffleControl | null {
  const parsed = controlPrefix(customId);
  if (!parsed) return null;
  const { venue, rest } = parsed;
  if (rest === "join") return { action: "join", venue };
  if (rest === "deal") return { action: "deal", venue };
  const confirm = /^confirm:(\d+)$/.exec(rest);
  if (confirm) return { action: "confirm", messageId: confirm[1], venue };
  const cancel = /^cancel:(\d+):([01])$/.exec(rest);
  if (cancel) {
    return { action: "cancel", messageId: cancel[1], buttonJoin: cancel[2] === "1", venue };
  }
  return null;
}
