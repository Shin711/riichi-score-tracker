import { NextResponse } from "next/server";

import { readSignupChannels } from "@/lib/discord/signupChannel";
import { getSupabaseAdmin } from "@/lib/supabase/server";

/**
 * Channel overrides for event signup lists. The gateway process reads this;
 * `/signup-channel` writes it. An empty `channels` map means "use #upcoming-events".
 */
export async function GET() {
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return NextResponse.json({ error: "Signup channel store is not configured." }, { status: 503 });
  }
  try {
    const channels = await readSignupChannels(supabase);
    return NextResponse.json({ channels }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error("[discord] signup channel read failed", error);
    return NextResponse.json({ error: "Signup channel store is unavailable." }, { status: 503 });
  }
}
