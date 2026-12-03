import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLUB_COMMANDS } from "@/lib/discord/commands";
import {
  confirmButtons,
  deal,
  parseShuffleId,
  render,
  renderSignup,
  rosterIds,
  SHUFFLE_COMMAND,
  signupHeader,
  toggle,
} from "@/lib/discord/shuffle";

describe("shuffle", () => {
  it("is registered on the club bot", () => {
    assert.ok(CLUB_COMMANDS.some((command) => command.name === "shuffle"));
    assert.ok(SHUFFLE_COMMAND.description.length <= 100);
    for (const option of SHUFFLE_COMMAND.options) {
      assert.ok(option.description.length <= 100);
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
  });

  it("reads deal and cancel buttons", () => {
    assert.deepEqual(parseShuffleId("online-shuffle:join"), { action: "join" });
    assert.deepEqual(parseShuffleId("online-shuffle:deal"), { action: "deal" });
    const buttons = confirmButtons("42", true);
    const ids = buttons[0].components.map((button) => button.custom_id);
    assert.deepEqual(parseShuffleId(ids[0]), { action: "confirm", messageId: "42" });
    assert.deepEqual(parseShuffleId(ids[1]), {
      action: "cancel",
      messageId: "42",
      buttonJoin: true,
    });
    assert.equal(parseShuffleId("quiz:answer:1"), null);
  });
});
