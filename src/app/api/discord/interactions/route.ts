import { NextResponse } from "next/server";

import { getApprovalChannelId } from "@/lib/discord/bot";
import { parseChangeRequestCustomId } from "@/lib/discord/changeRequestMessage";

import {
  buildAlreadyAnsweredReply,
  buildAnswerModal,
  buildAnswerReceipt,
  buildBeginnerModal,
  buildUnavailableReply,
  FIELD_FU,
  FIELD_HAN,
  FIELD_SCORE,
  parseCustomId,
} from "@/lib/discord/quizForm";
import {
  autocompleteReply,
  ephemeralReply,
  getApplicationPublicKey,
  getPlayerPublicKey,
  InteractionResponseType,
  InteractionType,
  interactionUser,
  isAuthorizedInteractionSigner,
  modalValues,
  verifyInteractionSignatureWithKey,
  type Interaction,
} from "@/lib/discord/interactions";
import {
  handleImportButton,
  handleImportCommand,
  handleImportModalSubmit,
  IMPORT_COMMAND_NAME,
} from "@/lib/discord/importCommand";
import { isImportControlId } from "@/lib/discord/importDraft";
import { handlePlayerAutocomplete, handlePlayerCommand } from "@/lib/discord/playerCommand";
import { isShuffleControlId, SHUFFLE_COMMAND_NAME } from "@/lib/discord/shuffle";
import { handleShuffleButton, handleShuffleCommand } from "@/lib/discord/shuffleCommand";
import {
  handleSignupChannelCommand,
  SIGNUP_CHANNEL_COMMAND_NAME,
} from "@/lib/discord/signupChannel";
import { decideGameChange } from "@/lib/imports/changeRequests";
import { parseCount, parseScore, type AnswerMode } from "@/lib/quiz/answer";
import { withFuBreakdown } from "@/lib/quiz/fu";
import { loadQuiz, recordAnswer } from "@/lib/quiz/store";
import { getSupabaseAdmin } from "@/lib/supabase/server";

/** `/import` finishes its Mahjong Soul lookup in `after()`, which shares this budget. */
export const maxDuration = 60;

/**
 * Discord interactions endpoint (slash commands, buttons, and modals).
 *
 * Discord requires a reply within three seconds and cannot defer a modal, so
 * this module must stay small. Do not import `@/lib/quiz/daily` or
 * `@/lib/majsoul/*` (or anything else that pulls in `riichi-rs-node` / `sharp`):
 * a cold start that loads the wasm solver is enough to miss the deadline and
 * show "This interaction failed" on the first click of the day.
 *
 * Discord also verifies the endpoint by sending deliberately invalid
 * signatures, so every request is checked before it is parsed.
 */
export async function POST(req: Request) {
  const started = Date.now();
  const mainKey = getApplicationPublicKey();
  const legacyPlayerKey = getPlayerPublicKey();
  if (!mainKey && !legacyPlayerKey) {
    console.error("[discord] DISCORD_PUBLIC_KEY is not set");
    return NextResponse.json({ error: "Discord public key is not set." }, { status: 503 });
  }

  // The signature covers the exact bytes Discord sent, so verify before parsing.
  const rawBody = await req.text();
  const [signedByMain, signedByLegacyPlayer] = await Promise.all([
    verifyInteractionSignatureWithKey(req, rawBody, mainKey),
    legacyPlayerKey && legacyPlayerKey !== mainKey
      ? verifyInteractionSignatureWithKey(req, rawBody, legacyPlayerKey)
      : Promise.resolve(false),
  ]);
  if (!signedByMain && !signedByLegacyPlayer) {
    console.warn("[discord] invalid request signature", { ms: Date.now() - started });
    return new NextResponse("invalid request signature", { status: 401 });
  }

  let interaction: Interaction;
  try {
    interaction = JSON.parse(rawBody) as Interaction;
  } catch {
    return NextResponse.json({ error: "Malformed interaction." }, { status: 400 });
  }

  if (interaction.type === InteractionType.Ping) {
    return NextResponse.json({ type: InteractionResponseType.Pong });
  }

  const isClubCommandInteraction =
    interaction.type === InteractionType.ApplicationCommandAutocomplete ||
    interaction.type === InteractionType.ApplicationCommand ||
    isImportControlId(interaction.data?.custom_id);
  // `Flushing Riichi Club` (DISCORD_PUBLIC_KEY) owns every interaction. While
  // DISCORD_PLAYER_PUBLIC_KEY is still set during cutover, open `/import`
  // drafts posted by the retired second bot remain clickable until dismissed.
  if (
    !isAuthorizedInteractionSigner({
      signedByMain,
      signedByLegacyPlayer,
      isClubCommandInteraction,
    })
  ) {
    return new NextResponse("invalid request signature", { status: 401 });
  }

  try {
    if (interaction.type === InteractionType.ApplicationCommandAutocomplete) {
      const response = await handlePlayerAutocomplete(interaction);
      console.log("[discord] autocomplete", {
        command: interaction.data?.name,
        region: process.env.VERCEL_REGION ?? "local",
        ms: Date.now() - started,
      });
      return NextResponse.json(response);
    }

    if (interaction.type === InteractionType.ApplicationCommand) {
      const commandName = interaction.data?.name;
      const response =
        commandName === IMPORT_COMMAND_NAME
          ? await handleImportCommand(interaction, new URL(req.url).origin)
          : commandName === SHUFFLE_COMMAND_NAME
            ? await handleShuffleCommand(interaction)
            : commandName === SIGNUP_CHANNEL_COMMAND_NAME
              ? await handleSignupChannelCommand(interaction)
              : await handlePlayerCommand(interaction);
      console.log("[discord] command", {
        command: interaction.data?.name,
        user: interactionUser(interaction)?.id,
        region: process.env.VERCEL_REGION ?? "local",
        ms: Date.now() - started,
      });
      return NextResponse.json(response);
    }

    if (interaction.type === InteractionType.MessageComponent) {
      const response = await handleButton(interaction);
      const customId = interaction.data?.custom_id ?? "";
      const buttonKind = isShuffleControlId(customId)
        ? "shuffle"
        : isImportControlId(customId)
          ? "import"
          : "quiz";
      console.log(`[${buttonKind}] button`, {
        customId,
        user: interactionUser(interaction)?.id,
        region: process.env.VERCEL_REGION ?? "local",
        ms: Date.now() - started,
      });
      return NextResponse.json(response);
    }

    if (interaction.type === InteractionType.ModalSubmit) {
      const response = await handleModalSubmit(interaction);
      console.log("[quiz] modal", {
        customId: interaction.data?.custom_id,
        user: interactionUser(interaction)?.id,
        region: process.env.VERCEL_REGION ?? "local",
        ms: Date.now() - started,
      });
      return NextResponse.json(response);
    }
  } catch (e) {
    console.error("[discord] interaction handler failed", {
      type: interaction.type,
      command: interaction.data?.name,
      customId: interaction.data?.custom_id,
      user: interactionUser(interaction)?.id,
      region: process.env.VERCEL_REGION ?? "local",
      ms: Date.now() - started,
      error: e instanceof Error ? e.message : e,
    });
    // Autocomplete can only answer with choices. An ephemeral message here shows
    // up in Discord as "This interaction failed".
    if (interaction.type === InteractionType.ApplicationCommandAutocomplete) {
      return NextResponse.json(autocompleteReply([]));
    }
    return NextResponse.json(
      ephemeralReply("Something went wrong with that request. Try it again.")
    );
  }

  return NextResponse.json(ephemeralReply("Unsupported interaction."));
}

async function handleButton(interaction: Interaction) {
  if (isShuffleControlId(interaction.data?.custom_id)) return handleShuffleButton(interaction);
  if (isImportControlId(interaction.data?.custom_id)) return handleImportButton(interaction);

  const changeRequest = parseChangeRequestCustomId(interaction.data?.custom_id ?? "");
  if (changeRequest) return handleChangeRequestButton(interaction, changeRequest);

  const control = parseCustomId(interaction.data?.custom_id ?? "");
  if (!control) return ephemeralReply("That button is no longer valid.");

  const supabase = getSupabaseAdmin();
  if (!supabase) return ephemeralReply("The quiz database is not configured.");

  const quiz = await loadQuiz(supabase, control.quizId);
  if (!quiz) return buildUnavailableReply("That quiz is no longer available.");
  if (quiz.revealed_at) {
    return buildUnavailableReply("This hand has already been revealed — answering is closed.");
  }

  // The beginner form builds its options around the answer stored at post
  // time. It must not re-solve the hand here (see the note above).
  return control.kind === "beginner"
    ? buildBeginnerModal(control.quizId, quiz.hand_json, quiz.answer_json)
    : buildAnswerModal(control.quizId, quiz.hand_json);
}

/**
 * Approve / Reject on an edit or removal request. The buttons only exist in the
 * approval channel, and only people who can see that channel can click them;
 * the channel check below makes sure a click from anywhere else never counts.
 */
async function handleChangeRequestButton(
  interaction: Interaction,
  control: NonNullable<ReturnType<typeof parseChangeRequestCustomId>>
) {
  const approvalChannelId = getApprovalChannelId();
  if (!approvalChannelId || interaction.channel_id !== approvalChannelId) {
    return ephemeralReply("Game changes can only be approved in the approval channel.");
  }

  const user = interactionUser(interaction);
  if (!user) return ephemeralReply("Could not identify who clicked that.");

  const supabase = getSupabaseAdmin();
  if (!supabase) return ephemeralReply("The database is not configured.");

  const result = await decideGameChange(supabase, control.requestId, control.decision, user);
  if (!result.ok) return ephemeralReply(result.message);

  // Replace the buttons with the outcome so the request can't be clicked again.
  return {
    type: InteractionResponseType.UpdateMessage,
    data: { content: result.line, components: [], allowed_mentions: { parse: [] } },
  };
}

async function handleModalSubmit(interaction: Interaction) {
  if (isImportControlId(interaction.data?.custom_id)) return handleImportModalSubmit(interaction);

  const control = parseCustomId(interaction.data?.custom_id ?? "");
  if (!control) return ephemeralReply("That form is no longer valid.");
  const mode: AnswerMode = control.kind === "beginner-modal" ? "beginner" : "typed";

  const user = interactionUser(interaction);
  if (!user) return ephemeralReply("Could not identify who submitted that answer.");

  const values = modalValues(interaction);
  const han = parseCount(values[FIELD_HAN] ?? "");
  const fu = parseCount(values[FIELD_FU] ?? "");
  const scoreText = (values[FIELD_SCORE] ?? "").trim();
  const score = parseScore(scoreText);

  if (han === null || fu === null || score === null) {
    // Nothing is stored, so they can reopen the modal and try again — a typo
    // should not burn someone's single attempt.
    return ephemeralReply(
      [
        "Could not read that answer, so nothing was recorded — press **Answer** (or **Beginner**) again.",
        "",
        "Han and fu should be plain numbers (`3`, `30`).",
        "Score can be a total (`3900`) or a tsumo split (`1300/2600`, `2000 all`).",
      ].join("\n")
    );
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) return ephemeralReply("The quiz database is not configured.");

  const quiz = await loadQuiz(supabase, control.quizId);
  if (!quiz) return ephemeralReply("That quiz is no longer available.");

  const result = await recordAnswer(
    supabase,
    quiz,
    { id: user.id, username: user.username },
    { han, fu, score },
    scoreText,
    mode
  );

  if (result.status === "closed") {
    return ephemeralReply("This hand has already been revealed — answering is closed.");
  }

  // The answer comes from the row, stored when the hand was posted — never from
  // re-solving here, which would load the wasm solver (see the note above).
  // Rows from before the fu lines existed get them worked out on the spot.
  const solved = withFuBreakdown(quiz.hand_json, quiz.answer_json);
  if (result.status === "already_answered") {
    return ephemeralReply(buildAlreadyAnsweredReply(solved));
  }

  return ephemeralReply(buildAnswerReceipt({ han, fu, score }, result.grade, solved, mode));
}
