/**
 * Discord HTTP interactions: signature verification and the response shapes.
 *
 * Discord signs every interaction request with Ed25519 and expects a reply
 * within three seconds. Verification is mandatory — Discord itself sends
 * deliberately bad signatures when validating an endpoint, and an endpoint that
 * accepts them is rejected.
 */

const SIGNATURE_HEADER = "x-signature-ed25519";
const TIMESTAMP_HEADER = "x-signature-timestamp";

export const InteractionType = {
  Ping: 1,
  ApplicationCommand: 2,
  MessageComponent: 3,
  ApplicationCommandAutocomplete: 4,
  ModalSubmit: 5,
} as const;

export const InteractionResponseType = {
  Pong: 1,
  ChannelMessageWithSource: 4,
  /** "Bot is thinking…" — the real reply is edited in later via the interaction token. */
  DeferredChannelMessageWithSource: 5,
  /** Acknowledge a button now and edit its message later via the interaction token. */
  DeferredUpdateMessage: 6,
  /** Edit the message the clicked button is on. */
  UpdateMessage: 7,
  AutocompleteResult: 8,
  Modal: 9,
} as const;

export const MessageFlags = {
  /** Only the person who clicked sees the reply. */
  Ephemeral: 64,
} as const;

export const ComponentType = {
  ActionRow: 1,
  Button: 2,
  StringSelect: 3,
  TextInput: 4,
  /** A line of markdown; allowed inside a modal. */
  TextDisplay: 10,
  /** Wraps one modal field with its caption; how select menus get into a modal. */
  Label: 18,
} as const;

export const ButtonStyle = {
  Primary: 1,
  Secondary: 2,
  Success: 3,
  Danger: 4,
} as const;

export const TextInputStyle = {
  Short: 1,
  Paragraph: 2,
} as const;

/** Public key for the `Flushing Riichi Club` Discord application. */
export function getApplicationPublicKey(): string | null {
  return process.env.DISCORD_PUBLIC_KEY?.trim() || null;
}

/**
 * Legacy public key (`DISCORD_PLAYER_PUBLIC_KEY`) accepted only for in-flight
 * slash commands or `/import` drafts while retiring the old second bot.
 */
export function getPlayerPublicKey(): string | null {
  return process.env.DISCORD_PLAYER_PUBLIC_KEY?.trim() || null;
}

export function isAuthorizedInteractionSigner(options: {
  signedByMain: boolean;
  signedByLegacyPlayer: boolean;
  isClubCommandInteraction: boolean;
}): boolean {
  if (options.signedByMain) return true;
  return options.isClubCommandInteraction && options.signedByLegacyPlayer;
}

/**
 * Backed by an explicit ArrayBuffer rather than the default `ArrayBufferLike`,
 * which WebCrypto will not accept because it could be a SharedArrayBuffer.
 */
function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function verifyInteractionSignatureWithKey(
  request: Request,
  rawBody: string,
  publicKeyHex: string | null
): Promise<boolean> {
  if (!publicKeyHex) return false;

  const signatureHex = request.headers.get(SIGNATURE_HEADER);
  const timestamp = request.headers.get(TIMESTAMP_HEADER);
  if (!signatureHex || !timestamp) return false;

  const signature = hexToBytes(signatureHex);
  const publicKey = hexToBytes(publicKeyHex);
  if (!signature || !publicKey) return false;

  try {
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, [
      "verify",
    ]);
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      signature,
      new TextEncoder().encode(timestamp + rawBody)
    );
  } catch {
    // A malformed key or signature is a failed verification, not a crash.
    return false;
  }
}

/**
 * Verifies the Ed25519 signature over `timestamp + rawBody`.
 *
 * Uses WebCrypto directly rather than pulling in tweetnacl — Node has supported
 * Ed25519 here since 18.4, and the Vercel Node runtime is well past that.
 */
export async function verifyInteractionSignature(
  request: Request,
  rawBody: string
): Promise<boolean> {
  return verifyInteractionSignatureWithKey(request, rawBody, getApplicationPublicKey());
}

export type InteractionUser = { id: string; username: string };

/**
 * A submitted modal field, or a wrapper around one. Text inputs carry `value`
 * and select menus carry `values`. An action row nests its fields under
 * `components`; the newer label wrapper nests its single field under
 * `component`.
 */
export type SubmittedComponent = {
  type?: number;
  custom_id?: string;
  value?: string;
  values?: string[];
  components?: SubmittedComponent[];
  component?: SubmittedComponent;
};

export type InteractionOption = {
  name?: string;
  type?: number;
  value?: string | number | boolean;
  focused?: boolean;
  options?: InteractionOption[];
};

export type Interaction = {
  type: number;
  /** Needed with `token` to edit a deferred reply. */
  application_id?: string;
  /** Interaction token: valid for 15 minutes, used to edit the original reply. */
  token?: string;
  data?: {
    /** Slash command name. Buttons and modals leave this unset. */
    name?: string;
    custom_id?: string;
    components?: SubmittedComponent[];
    options?: InteractionOption[];
  };
  message?: { id?: string; content?: string; channel_id?: string };
  /** Where the button was clicked. Only people who can see a channel can click in it. */
  channel_id?: string;
  guild_id?: string;
  member?: { user?: InteractionUser; permissions?: string };
  user?: InteractionUser;
};

/** Guild interactions carry the user under `member`; DMs carry it at the top. */
export function interactionUser(interaction: Interaction): InteractionUser | null {
  return interaction.member?.user ?? interaction.user ?? null;
}

/**
 * Flattens a modal submission into `custom_id -> value`, however the fields
 * were nested. A select menu's first selection is its value.
 */
export function modalValues(interaction: Interaction): Record<string, string> {
  const values: Record<string, string> = {};
  const visit = (node: SubmittedComponent) => {
    if (node.custom_id) values[node.custom_id] = node.value ?? node.values?.[0] ?? "";
    node.components?.forEach(visit);
    if (node.component) visit(node.component);
  };
  interaction.data?.components?.forEach(visit);
  return values;
}

export function ephemeralReply(content: string) {
  return {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content, flags: MessageFlags.Ephemeral },
  };
}

/** The string value of a top-level slash-command option, or "". */
export function commandOptionValue(interaction: Interaction, name: string): string {
  const option = interaction.data?.options?.find((entry) => entry.name === name);
  if (option?.value == null) return "";
  return String(option.value);
}

export function autocompleteReply(choices: Array<{ name: string; value: string }>) {
  return {
    type: InteractionResponseType.AutocompleteResult,
    data: { choices },
  };
}
