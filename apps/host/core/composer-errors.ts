import { CLAUDE_FOLDED_DRAFT_MESSAGE, FALLBACK_ENTER_WITHHELD_MESSAGE, submitNotTyped } from "../../../packages/protocol/submit-outcome.ts";
import { withCheck } from "../herdr/channel.ts";
import { HerdrError } from "../herdr/client.ts";
import { claudeInputBoxContent, foldedPlaceholder } from "../agents/claude/claude-input.ts";
import type { PendingIdentity } from "../panes/pending-input.ts";

export const CLAUDE_INPUT_DRAFT_MESSAGE = "Claude Code's input box is not empty (a draft, bash mode, or a box that could not be read); send or clear it in the terminal, then send this message";

export const claudeRefusalMessage = (live: string): string => {
  const content = claudeInputBoxContent(live);
  return content !== null && foldedPlaceholder(content, true) ? CLAUDE_FOLDED_DRAFT_MESSAGE : CLAUDE_INPUT_DRAFT_MESSAGE;
};

/** The pane is scrolled away from its bottom: what its composer holds cannot be read, and typing would land out of sight. */
export const HERMES_SCROLLED_MESSAGE = "the pane's output is scrolled away from its bottom; bring it back to the bottom, then send this message";
export const HERMES_INPUT_DRAFT_MESSAGE = "Hermes' input in the terminal is not empty (a draft, or an input that could not be read); send or clear it there, then send this message";

export class InputDraftError extends HerdrError {
  readonly draft: string | null;
  constructor(draft: string | null, readonly identity?: PendingIdentity, readonly box: string | null = null, message = CLAUDE_INPUT_DRAFT_MESSAGE) {
    super("input_draft", message);
    withCheck(this, "input-draft");
    this.draft = draft;
  }
}

export class ClaudeBoxMovedError extends InputDraftError {}

/**
 * Claude Code's box took the paste but Ovis withheld Enter (FALLBACK_ENTER_WITHHELD_MESSAGE): `pasted` is the text as it
 * went into the box, and `identity` the Claude it went to, which Send it and Take it back must find again.
 */
export class WithheldEnterError extends HerdrError {
  constructor(readonly identity: PendingIdentity, readonly pasted: string) {
    super("submit_partial", FALLBACK_ENTER_WITHHELD_MESSAGE);
  }
}

/** What a withheld message's Send it or Take it back acts on: the WithheldEnterError it answers. */
export type WithheldAction = { action: "send" | "take_back"; identity: PendingIdentity; pasted: string };

export const RESTORED_CLEAR_GAP_MS = 200;
export const RESTORED_CLEAR_SETTLE_MS = 300;
export const RESTORED_CLEAR_RESERVE_MS = 2_000;

/**
 * The longest line the terminal's input line types raw; a longer one goes to the pane's agent as its prompt.
 * Typed raw, a line reaches the program in pty-sized reads, and Claude Code took each full one for a paste of
 * its own and dropped it before the Enter came: only the tail was sent (#1174). Lines of about 400 characters
 * still arrived whole; 200 (at most 600 bytes) stays well under the smallest read seen, 1,022 bytes.
 */
export const TYPED_LINE_MAX = 200;

export const PROMPT_REFUSED = new Set(["agent_not_found", "agent_not_ready", "agent_blocked"]);
/** A reply from herdr refusing the first input, not a missing reply or a refusal after a paste. */
export const refusedFirstWrite = (error: unknown): boolean => error instanceof HerdrError && error.fromReply
  && (error.code === "agent_not_found" || submitNotTyped(error.code));