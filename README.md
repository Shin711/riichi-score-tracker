# Flushing Riichi Mahjong Club

Web app for **Flushing Riichi Mahjong Club**: player profiles, shareable session links, round-by-round scoring, monthly leaderboard, and Mahjong Soul imports.

**Production URL:** `https://flushing-riichi-mahjong-club.vercel.app` (set the Vercel project name to `flushing-riichi-mahjong-club`).

## Stack

- **Next.js** (App Router) + TypeScript + Tailwind
- **Supabase** (Postgres + Auth) — free tier
- **Vercel** — free hosting (recommended)

## Setup

1. Create a [Supabase](https://supabase.com) project.
2. In the Supabase SQL editor, run these migrations in order:
   - [`supabase/migrations/001_init.sql`](supabase/migrations/001_init.sql)
   - [`supabase/migrations/002_rls_minimal_and_constraints.sql`](supabase/migrations/002_rls_minimal_and_constraints.sql)
   - [`supabase/migrations/003_session_ended_at.sql`](supabase/migrations/003_session_ended_at.sql)
   - [`supabase/migrations/004_leaderboard_monthly_archives.sql`](supabase/migrations/004_leaderboard_monthly_archives.sql)
   - [`supabase/migrations/005_imported_games.sql`](supabase/migrations/005_imported_games.sql)
   - [`supabase/migrations/006_maintenance.sql`](supabase/migrations/006_maintenance.sql)
3. Copy [`.env.local.example`](.env.local.example) to `.env.local` and fill in:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` (recommended for API writes)
   - `CRON_SECRET` (optional; secures the monthly archive cron on Vercel)
   - `STORAGE_ALERT_WEBHOOK_URL` (optional; Discord/Slack webhook when DB ≥ 400 MB)
   - `DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `DISCORD_GUILD_ID` (optional; consolidated `Flushing Riichi Club` Discord bot for the daily quiz, `/player`, `/import`, `/shuffle` (online or in person), `/signup-channel`, game approvals, leaderboard, and game log — see [`docs/discord-scoring-quiz-setup.md`](docs/discord-scoring-quiz-setup.md) and [`docs/discord-player-command-setup.md`](docs/discord-player-command-setup.md))
   - `DISCORD_QUIZ_CHANNEL_ID`, `DISCORD_APPROVAL_CHANNEL_ID`, `DISCORD_LEADERBOARD_CHANNEL_ID`, `DISCORD_LOG_CHANNEL_ID` (optional channel IDs for each Discord feature; `DISCORD_LEADERBOARD_WEBHOOK_URL` and `DISCORD_LOG_WEBHOOK_URL` remain supported as legacy fallbacks)
4. Enable **Email** auth in Supabase (Authentication → Providers) for magic-link sign-in.
5. **Google sign-in (recommended):** follow [`docs/google-sign-in-setup.md`](docs/google-sign-in-setup.md) — no email SMTP needed.
6. **Email magic links (optional):** configure **[Resend](https://resend.com)** SMTP — see [`docs/auth-email-setup.md`](docs/auth-email-setup.md).
7. Install and run:

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Deploy (Vercel + GitHub)

1. Push this repo to GitHub.
2. Import the repo in [Vercel](https://vercel.com).
3. Set the Vercel **project name** to `flushing-riichi-mahjong-club` (Settings → General → Project Name) so the default URL matches the club.
4. Add the same environment variables in Vercel project settings.
5. Deploy. For scheduled jobs on Vercel, also follow [`docs/vercel-monthly-cron-setup.md`](docs/vercel-monthly-cron-setup.md) (`CRON_SECRET` + production redeploy). The daily **maintenance** cron deletes empty sessions older than 7 days and checks database size (alerts at 400 MB).
6. **Daily scoring quiz (optional):** follow [`docs/discord-scoring-quiz-setup.md`](docs/discord-scoring-quiz-setup.md) to create the Discord app and point it at `/api/discord/interactions`.
7. **Player stats command (optional):** follow [`docs/discord-player-command-setup.md`](docs/discord-player-command-setup.md) so `/player` can show monthly placements, scores, and head-to-head matchups.

After renaming an existing deployment, update **Google OAuth** authorized origins and any Supabase **Site URL** / redirect URLs to the new hostname.

## Usage

- **Players**: add names on `/players`. Admins (see `ADMIN_USER_IDS` / `ADMIN_EMAILS` in env) can remove a player profile; sessions, imports, and other players' leaderboard scores are kept.
- **Leaderboard**: `/leaderboard` ranks players for the **current calendar month (US Eastern)**. Players need **3+ finished games** in the month to appear on the ranked board; fewer games still show points in an “not ranked yet” section. When a month ends, standings are archived and downloadable under **Past months**. Setup: [`docs/vercel-monthly-cron-setup.md`](docs/vercel-monthly-cron-setup.md).
- **Import game**: `/import` — add a finished friendly / Mahjong Soul match (final scores + optional paipu link). Mark AI/bot seats on mixed human–bot games; bot scores are saved but only humans count on the leaderboard.
- **End game**: on a session you edit, tap **End game** when play is over — locks score entry and counts the game on the leaderboard. Use **Reopen** if you ended by mistake.
- **New session**: click **Create session** on the home page. The edit key is stored in this browser’s `localStorage`. Anonymous creation is rate-limited (10/hour, 30/day per network).
- **Share**: send `/s/<shareId>` for view-only access. Use the in-page editor link (`?editKey=...`) or paste an edit key into the session page to enable edits on another device.
- **Claim**: sign in at `/login`, open a session you created, click **Claim session** to attach it to your account (`/my/sessions`).
- **Safety**: use **Undo last event** in session history to quickly revert the latest mistaken entry.
- **Daily scoring quiz**: the bot posts a generated winning hand to Discord each morning (10am ET) and asks for **han**, **fu**, and the **score** — typed, or as multiple choice via the **Beginner** button. Answers are private, one attempt each; you see the correct answer, its yaku, and where the fu came from as soon as you submit, and the answer and a recap go up for everyone at 10pm ET. Setup: [`docs/discord-scoring-quiz-setup.md`](docs/discord-scoring-quiz-setup.md).
- **Discord `/player`**: in the club server, `/player` replies with a player's current-month leaderboard rank, placements, high/low scores, and best/toughest head-to-head matchups across every IRL and online game. Setup: [`docs/discord-player-command-setup.md`](docs/discord-player-command-setup.md).

## Event types (MVP)

- `riichi` — player places a riichi stick (default 1000)
- `win` — ron/tsumo helper computes seat deltas (+ honba)
- `manual_adjustment` — arbitrary per-seat deltas (chombo, corrections)
