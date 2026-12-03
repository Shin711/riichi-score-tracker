import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLUB_COMMANDS } from "@/lib/discord/commands";
import {
  hasManageGuild,
  SIGNUP_CHANNEL_COMMAND,
  signupChannelsFromValue,
} from "@/lib/discord/signupChannel";

describe("signup channel", () => {
  it("is registered on the club bot for people who can manage the server", () => {
    assert.ok(CLUB_COMMANDS.some((command) => command.name === "signup-channel"));
    assert.equal(SIGNUP_CHANNEL_COMMAND.default_member_permissions, "32");
    assert.equal(SIGNUP_CHANNEL_COMMAND.options[0].name, "channel");
    assert.ok(SIGNUP_CHANNEL_COMMAND.description.length <= 100);
  });

  it("accepts Manage Server and Administrator", () => {
    assert.equal(hasManageGuild("32"), true);
    assert.equal(hasManageGuild("8"), true);
    assert.equal(hasManageGuild("40"), true);
    assert.equal(hasManageGuild("2048"), false);
    assert.equal(hasManageGuild(undefined), false);
  });

  it("keeps only numeric guild and channel ids", () => {
    assert.deepEqual(
      signupChannelsFromValue({ channels: { "150": "999", bad: "1", "2": "nope" } }),
      { "150": "999" }
    );
    assert.deepEqual(signupChannelsFromValue(null), {});
    assert.deepEqual(signupChannelsFromValue({ channels: [] }), {});
  });
});
