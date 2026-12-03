/**
 * Online shuffle: Join builds a list, Deal groups splits it into tables of 4.
 *
 * The list lives in the message text so a click on any server can update it.
 * These helpers stay free of Discord HTTP so the interactions route can load
 * them on a cold start.
 */

import { ButtonStyle, ComponentType } from "@/lib/discord/interactions";

export const SHUFFLE_COMMAND_NAME = "shuffle";
export const TABLE_SIZE = 4;
export const JOINED_MARK = "\n\nJoined (";
const USER_MENTION = /<@(\d+)>/g;

export const SHUFFLE_COMMAND = {
  name: SHUFFLE_COMMAND_NAME,
  description: "Post an Online shuffle signup",
  dm_permission: false,
  options: [
    {
      type: 8,
      name: "role",
      description: "Role to ping (defaults to Online)",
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

export function signupHeader(mention: string | null): string {
  const opening = mention ? `${mention} shuffle time` : "Shuffle time";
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

export function shuffleButtons() {
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Primary,
          label: "Join",
          custom_id: "online-shuffle:join",
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Deal groups",
          custom_id: "online-shuffle:deal",
        },
      ],
    },
  ];
}

export function confirmButtons(messageId: string, buttonJoin: boolean) {
  const flag = buttonJoin ? "1" : "0";
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Danger,
          label: "Deal now",
          custom_id: `online-shuffle:confirm:${messageId}`,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Cancel",
          custom_id: `online-shuffle:cancel:${messageId}:${flag}`,
        },
      ],
    },
  ];
}

export type ShuffleControl =
  | { action: "join" }
  | { action: "deal" }
  | { action: "confirm"; messageId: string }
  | { action: "cancel"; messageId: string; buttonJoin: boolean };

export function isShuffleControlId(customId: string | undefined): boolean {
  return typeof customId === "string" && customId.startsWith("online-shuffle:");
}

export function parseShuffleId(customId: string): ShuffleControl | null {
  if (customId === "online-shuffle:join") return { action: "join" };
  if (customId === "online-shuffle:deal") return { action: "deal" };
  const confirm = /^online-shuffle:confirm:(\d+)$/.exec(customId);
  if (confirm) return { action: "confirm", messageId: confirm[1] };
  const cancel = /^online-shuffle:cancel:(\d+):([01])$/.exec(customId);
  if (cancel) return { action: "cancel", messageId: cancel[1], buttonJoin: cancel[2] === "1" };
  return null;
}
