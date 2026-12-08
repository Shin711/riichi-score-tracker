import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLUB_COMMANDS } from "@/lib/discord/commands";
import {
  handleShuffleButton,
  handleShuffleCommand,
} from "@/lib/discord/shuffleCommand";
import {
  confirmButtons,
  deal,
  defaultRoleName,
  isShuffleControlId,
  missingRoleMention,
  parseShuffleId,
  parseShuffleVenue,
  render,
  renderGroups,
  renderSignup,
  rosterIds,
  SHUFFLE_COMMAND,
  shuffleButtons,
  signupHeader,
  toggle,
} from "@/lib/discord/shuffle";
import {
  InteractionResponseType,
  InteractionType,
  type Interaction,
} from "@/lib/discord/interactions";

describe("shuffle", () => {
  it("is registered on the club bot", () => {
    assert.ok(CLUB_COMMANDS.some((command) => command.name === "shuffle"));
    assert.match(SHUFFLE_COMMAND.description, /Online/);
    assert.match(SHUFFLE_COMMAND.description, /in-person/);
    assert.ok(SHUFFLE_COMMAND.description.length <= 100);
    const ping = SHUFFLE_COMMAND.options.find((option) => option.name === "ping");
    assert.ok(ping);
    assert.match(ping.description, /unless you turn this on/);
    const where = SHUFFLE_COMMAND.options.find((option) => option.name === "where");
    assert.ok(where && "choices" in where);
    assert.deepEqual(
      where.choices.map((choice) => choice.value),
      ["online", "irl"]
    );
    for (const option of SHUFFLE_COMMAND.options) {
      assert.ok(option.description.length <= 100);
      if ("choices" in option) {
        for (const choice of option.choices) assert.ok(choice.name.length <= 100);
      }
    }
  });

  it("deals full tables and leaves a remainder sitting out", () => {
    const names = ["Char", "hou", "Aichi", "Richard", "BPJ", "hoppingjack", "Twoof", "alex"];
    let n = 0;
    const random = () => {
      const values = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
      const value = values[n] ?? 0;
      n += 1;
      return value;
    };
    const eight = deal(names, 4, random);
    assert.equal(eight.tables.length, 2);
    assert.deepEqual(
      eight.tables.map((table) => table.length),
      [4, 4]
    );
    assert.deepEqual(eight.sitting, []);
    assert.deepEqual([...eight.tables[0], ...eight.tables[1]].sort(), [...names].sort());

    const seven = deal(
      ["p0", "p1", "p2", "p3", "p4", "p5", "p6"],
      4,
      () => 0
    );
    assert.equal(seven.tables.length, 1);
    assert.equal(seven.tables[0].length, 4);
    assert.equal(seven.sitting.length, 3);

    const three = deal(["a", "b", "c"], 4, () => 0);
    assert.deepEqual(three.tables, []);
    assert.deepEqual([...three.sitting].sort(), ["a", "b", "c"]);
  });

  it("renders empty, short, and seated lists", () => {
    assert.equal(render([], [], 0), "Nobody joined.");
    assert.match(render([], ["a", "b", "c"], 3), /Need 1 more/);
    const two = render(
      [
        ["a", "b", "c", "d"],
        ["e", "f", "g", "h"],
      ],
      [],
      8
    );
    assert.match(two, /\*\*Group 1\*\*/);
    assert.match(two, /\*\*Group 2\*\*/);
    assert.match(render([["a", "b", "c", "d"]], ["e", "f", "g"], 7), /\*\*Sitting out\*\*/);
  });

  it("seats in-person players with the same deal and labels the post", () => {
    const names = ["p0", "p1", "p2", "p3", "p4"];
    const seated = deal(names, 4, () => 0);
    const body = render(seated.tables, seated.sitting, names.length);
    assert.equal(renderGroups("online", seated.tables, seated.sitting, names.length), body);
    assert.equal(
      renderGroups("irl", seated.tables, seated.sitting, names.length),
      `**In-person groups**\n\n${body}`
    );
    assert.equal(renderGroups("irl", [], [], 0), "**In-person groups**\n\nNobody joined.");
    assert.match(renderGroups("irl", [], ["a", "b"], 2), /Need 2 more/);
    assert.equal(defaultRoleName("online"), "online");
    assert.equal(defaultRoleName("irl"), "irl");
    assert.equal(missingRoleMention("online"), "@Online");
    assert.equal(missingRoleMention("irl"), "@IRL");
    assert.equal(parseShuffleVenue(undefined), "online");
    assert.equal(parseShuffleVenue("online"), "online");
    assert.equal(parseShuffleVenue("somewhere"), "online");
    assert.equal(parseShuffleVenue("irl"), "irl");
  });

  it("round-trips the join list and ignores an older thumbs-up message", () => {
    const header = "<@&99> shuffle time\nPress Join to play.";
    assert.deepEqual(rosterIds(renderSignup(header, [])), []);
    const first = toggle([], "4");
    const second = toggle(first.ids, "5");
    assert.deepEqual(rosterIds(renderSignup(header, second.ids)), ["4", "5"]);
    assert.equal(second.joined, true);
    const removed = toggle(second.ids, "4");
    assert.deepEqual(removed.ids, ["5"]);
    assert.equal(removed.joined, false);
    assert.equal(rosterIds("Add a 👍 to join."), null);
    assert.equal(signupHeader(null).startsWith("Shuffle time"), true);
    const online = signupHeader("<@&1>");
    const irl = signupHeader("<@&2>", "irl");
    assert.match(online, /<@&1> shuffle time/);
    assert.doesNotMatch(online, /in-person/);
    assert.match(irl, /<@&2> in-person shuffle time/);
    assert.match(irl, /Press Join to play/);
    assert.equal(signupHeader(null, "irl").startsWith("In-person shuffle time"), true);
    const irlList = renderSignup(irl, []);
    assert.match(irlList, /Joined \(0\)/);
    assert.match(irlList, /—/);
    assert.deepEqual(rosterIds(renderSignup(irl, ["9"])), ["9"]);
  });

  it("reads deal and cancel buttons for online and in person", () => {
    assert.equal(isShuffleControlId("online-shuffle:join"), true);
    assert.equal(isShuffleControlId("irl-shuffle:deal"), true);
    assert.equal(isShuffleControlId("quiz:answer:1"), false);
    assert.equal(isShuffleControlId(undefined), false);
    assert.deepEqual(parseShuffleId("online-shuffle:join"), { action: "join", venue: "online" });
    assert.deepEqual(parseShuffleId("online-shuffle:deal"), { action: "deal", venue: "online" });
    assert.deepEqual(parseShuffleId("irl-shuffle:join"), { action: "join", venue: "irl" });
    assert.deepEqual(parseShuffleId("irl-shuffle:deal"), { action: "deal", venue: "irl" });
    assert.equal(shuffleButtons()[0].components[0].custom_id, "online-shuffle:join");
    assert.equal(shuffleButtons("irl")[0].components[1].custom_id, "irl-shuffle:deal");
    const buttons = confirmButtons("42", true);
    const ids = buttons[0].components.map((button) => button.custom_id);
    assert.deepEqual(parseShuffleId(ids[0]), {
      action: "confirm",
      messageId: "42",
      venue: "online",
    });
    assert.deepEqual(parseShuffleId(ids[1]), {
      action: "cancel",
      messageId: "42",
      buttonJoin: true,
      venue: "online",
    });
    const irlButtons = confirmButtons("7", false, "irl");
    const irlIds = irlButtons[0].components.map((button) => button.custom_id);
    assert.deepEqual(parseShuffleId(irlIds[0]), {
      action: "confirm",
      messageId: "7",
      venue: "irl",
    });
    assert.deepEqual(parseShuffleId(irlIds[1]), {
      action: "cancel",
      messageId: "7",
      buttonJoin: false,
      venue: "irl",
    });
    assert.equal(parseShuffleId("quiz:answer:1"), null);
    assert.equal(parseShuffleId("irl-shuffle:confirm:nope"), null);
    assert.equal(parseShuffleId("online-shuffle:cancel:1:2"), null);
  });
});

type ShuffleReply = {
  type?: number;
  data: {
    content?: string;
    components?: Array<{ components: Array<{ custom_id: string }> }>;
    allowed_mentions?: { parse: string[]; roles?: string[] };
  };
};

function replyOf(value: Record<string, unknown>): ShuffleReply {
  return value as ShuffleReply;
}

function shuffleInteraction(options: NonNullable<Interaction["data"]>["options"]): Interaction {
  return {
    type: InteractionType.ApplicationCommand,
    guild_id: "1",
    channel_id: "2",
    data: { name: "shuffle", options },
  };
}

describe("/shuffle command", () => {
  it("rejects the wrong command and a signup outside a channel", async () => {
    const wrong = replyOf(
      await handleShuffleCommand({
        type: InteractionType.ApplicationCommand,
        guild_id: "1",
        channel_id: "2",
        data: { name: "player" },
      })
    );
    assert.equal(wrong.data.content, "That command is not available.");
    const dm = replyOf(
      await handleShuffleCommand({
        type: InteractionType.ApplicationCommand,
        data: { name: "shuffle" },
      })
    );
    assert.equal(dm.data.content, "Use this in a server text channel.");
  });

  it("posts an empty online list unless where is in person", async () => {
    const online = replyOf(
      await handleShuffleCommand(shuffleInteraction([{ name: "ping", type: 5, value: false }]))
    );
    assert.equal(online.type, InteractionResponseType.ChannelMessageWithSource);
    assert.match(String(online.data.content), /^Shuffle time\n/);
    assert.match(String(online.data.content), /Joined \(0\)/);
    assert.match(String(online.data.content), /—/);
    assert.doesNotMatch(String(online.data.content), /in-person/);
    const onlineIds = online.data.components?.[0].components.map((button) => button.custom_id);
    assert.deepEqual(onlineIds, ["online-shuffle:join", "online-shuffle:deal"]);

    const irl = replyOf(
      await handleShuffleCommand(
        shuffleInteraction([
          { name: "where", type: 3, value: "irl" },
          { name: "ping", type: 5, value: false },
        ])
      )
    );
    assert.match(String(irl.data.content), /^In-person shuffle time\n/);
    assert.match(String(irl.data.content), /Joined \(0\)/);
    const irlIds = irl.data.components?.[0].components.map((button) => button.custom_id);
    assert.deepEqual(irlIds, ["irl-shuffle:join", "irl-shuffle:deal"]);

    const unknown = replyOf(
      await handleShuffleCommand(
        shuffleInteraction([
          { name: "where", type: 3, value: "lobby" },
          { name: "ping", type: 5, value: false },
        ])
      )
    );
    assert.match(String(unknown.data.content), /^Shuffle time\n/);
  });

  it("stays quiet until ping is turned on", async () => {
    const online = replyOf(await handleShuffleCommand(shuffleInteraction([])));
    assert.match(String(online.data.content), /^Shuffle time\n/);
    assert.doesNotMatch(String(online.data.content), /<@&/);
    assert.deepEqual(online.data.allowed_mentions, { parse: [] });

    const irl = replyOf(
      await handleShuffleCommand(
        shuffleInteraction([
          { name: "where", type: 3, value: "irl" },
          { name: "role", type: 8, value: "99" },
        ])
      )
    );
    assert.match(String(irl.data.content), /^In-person shuffle time\n/);
    assert.doesNotMatch(String(irl.data.content), /<@&/);
    assert.deepEqual(irl.data.allowed_mentions, { parse: [] });
  });

  it("pings a chosen role only when ping is on", async () => {
    const irl = replyOf(
      await handleShuffleCommand(
        shuffleInteraction([
          { name: "where", type: 3, value: "irl" },
          { name: "role", type: 8, value: "99" },
          { name: "ping", type: 5, value: true },
        ])
      )
    );
    assert.match(String(irl.data.content), /^<@&99> in-person shuffle time\n/);
    assert.deepEqual(irl.data.allowed_mentions, { parse: [], roles: ["99"] });

    const online = replyOf(
      await handleShuffleCommand(
        shuffleInteraction([
          { name: "role", type: 8, value: "42" },
          { name: "ping", type: 5, value: true },
        ])
      )
    );
    assert.match(String(online.data.content), /^<@&42> shuffle time\n/);
    assert.deepEqual(online.data.allowed_mentions, { parse: [], roles: ["42"] });
  });
});

describe("shuffle buttons", () => {
  it("rejects a broken button and a click with no message", async () => {
    const broken = replyOf(
      await handleShuffleButton({
        type: InteractionType.MessageComponent,
        data: { custom_id: "irl-shuffle:nope" },
      })
    );
    assert.equal(broken.data.content, "That button is no longer valid.");

    const join = replyOf(
      await handleShuffleButton({
        type: InteractionType.MessageComponent,
        channel_id: "2",
        data: { custom_id: "irl-shuffle:join" },
        member: { user: { id: "4", username: "ada" } },
      })
    );
    assert.equal(join.data.content, "Missing the shuffle message.");

    const deal = replyOf(
      await handleShuffleButton({
        type: InteractionType.MessageComponent,
        data: { custom_id: "online-shuffle:deal" },
      })
    );
    assert.equal(deal.data.content, "Missing the shuffle message.");
  });

  it("cancels without dealing and refuses a confirm Discord cannot finish", async () => {
    const cancel = replyOf(
      await handleShuffleButton({
        type: InteractionType.MessageComponent,
        data: { custom_id: "irl-shuffle:cancel:42:1" },
      })
    );
    assert.equal(cancel.type, InteractionResponseType.UpdateMessage);
    assert.equal(cancel.data.content, "Cancelled. Press Join to play.");
    assert.deepEqual(cancel.data.components, []);

    const thumbs = replyOf(
      await handleShuffleButton({
        type: InteractionType.MessageComponent,
        data: { custom_id: "online-shuffle:cancel:42:0" },
      })
    );
    assert.equal(thumbs.data.content, "Cancelled. Add a 👍 to join.");

    const confirm = replyOf(
      await handleShuffleButton({
        type: InteractionType.MessageComponent,
        data: { custom_id: "irl-shuffle:confirm:42" },
      })
    );
    assert.equal(confirm.data.content, "Discord didn't send what's needed to deal. Try again.");
  });
});
