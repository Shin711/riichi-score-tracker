# Discord `/player` and `/import` commands

The **`Flushing Riichi Club`** bot (`DISCORD_BOT_TOKEN` / `DISCORD_PUBLIC_KEY`) registers its guild slash commands alongside the daily quiz, game approvals, leaderboard, and game log. `/player` and `/import` are below. The same registration also publishes `/shuffle` (deal online or in-person tables) and `/signup-channel` (where event rosters are posted). Event Interested taps are watched by `discord-gateway/` using this same bot token.

- **`/player`** — shows one roster player's stats for the current leaderboard month (US Eastern):
  - **Rank & rating** — exact leaderboard standing, net points, and per-game average
  - **Placements & scores** — 1st/2nd/3rd/4th breakdown, average placement, Top 2 and 4th rates, and high/low game scores
  - **Best matchups** — opponents they finish above most often (head-to-head win–loss record)
  - **Toughest matchups** — opponents who finish above them most often
- **`/import`** — imports a finished Mahjong Soul game from its log link/ID as an editable draft (or opens a manual entry form when invoked with no link).

Everything in `/player` comes from final game scores and placements, so in-person games and online Mahjong Soul games count equally with 100% coverage and no replay backfill required. AI seats are included in 1–4 table numbering and left off the matchup lists.

---

## Setup

`/player` and `/import` run on the single **`Flushing Riichi Club`** application (`DISCORD_BOT_TOKEN` and `DISCORD_PUBLIC_KEY`). If you already set up the bot in [`discord-scoring-quiz-setup.md`](discord-scoring-quiz-setup.md), no second application is needed.

### Step 1: Confirm scopes and environment variables

1. In the [Discord Developer Portal](https://discord.com/developers/applications), open **`Flushing Riichi Club`**.
2. Make sure the bot was invited to the club server with both **`bot`** and **`applications.commands`** scopes (plus **Send Messages** and **Embed Links**). If not, generate a fresh invite under **OAuth2 → URL Generator** and re-authorize it on the server.
3. Confirm **General Information → Interactions Endpoint URL** points to:

   ```text
   https://flushing-riichi-mahjong-club.vercel.app/api/discord/interactions
   ```

4. In Vercel → **Settings** → **Environment Variables** (Production):

| Key | Value |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Bot token for `Flushing Riichi Club` |
| `DISCORD_PUBLIC_KEY` | Public key for `Flushing Riichi Club` |
| `DISCORD_GUILD_ID` | Optional (`1508641664124850266`); if unset, resolved from configured club channels |

### Step 2: Register the slash commands

After deploying, register the club commands on `Flushing Riichi Club`, including `/shuffle` and `/signup-channel` (if `DISCORD_PLAYER_BOT_TOKEN` is still set from an older two-bot setup, this also removes the club commands from the retired bot):

```bash
curl -H "Authorization: Bearer $CRON_SECRET" -X POST \
  https://flushing-riichi-mahjong-club.vercel.app/api/discord/commands
```

A successful response looks like:

```json
{
  "ok": true,
  "guildId": "…",
  "applicationId": "…",
  "commands": [
    { "id": "…", "name": "player" },
    { "id": "…", "name": "import" }
  ],
  "removedFromLegacyBot": false
}
```

Once verified, remove any leftover `DISCORD_PLAYER_BOT_TOKEN` and `DISCORD_PLAYER_PUBLIC_KEY` variables from Vercel and kick the retired bot from the server.

---

## Trying it

In the club server:

```text
/player name:Alice
/import game:<Mahjong Soul log link>
/shuffle
/shuffle where:In person
```

The `name` field suggests roster names as you type. An unknown name gets a private reply.

`/shuffle` posts a Join list and deals tables of 4. Leave `where` blank for Online. Set `where` to In person for the same seating at the club. `ping` stays off until you turn it on. With `ping: True`, Online pings the Online role and In person pings the IRL role. `role` overrides that ping. After this deploy, register commands again so Discord shows `where`.
