-- The standings now span several messages (50 ranked rows per post, plus a
-- separate post for players not ranked yet). Keep every id so the next refresh
-- can delete the whole set. message_id stays as the first post for older code.

alter table public.discord_leaderboard_posts
  add column if not exists message_ids text[];

comment on column public.discord_leaderboard_posts.message_ids is
  'Every message in the live standings post set, in posting order. Null on rows written before pagination; fall back to message_id.';
