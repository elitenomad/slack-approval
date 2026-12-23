import type { Middleware, SlackActionMiddlewareArgs, BlockButtonAction } from "@slack/bolt";
import type { ApprovalState } from "./state";
import type { ApprovalMessage } from "./message";
import { relayClick, type RelayClient, type RelayedClick } from "./relay";

type ButtonHandler = Middleware<SlackActionMiddlewareArgs<BlockButtonAction>>;
type Kind = "approve" | "reject";
type Logger = { info(m: string): void; warn(m: string): void; error(m: string): void };

const ACTION_ID = /^slack-approval-(approve|reject)-(.+)$/;

/** A click on this Step's buttons, however it arrived (directly or through the Click relay). */
export interface Click {
  kind: Kind;
  userId: string;
  userName: string;
  /** Sends the clicking user an ephemeral note. Never throws. */
  tell(text: string): Promise<void>;
}

export interface HandlerDeps {
  state: ApprovalState;
  message: ApprovalMessage;
  runIdentity: string;
  exit: (code: number) => void;
}

/** All approval rules. Used for direct clicks and relayed clicks alike. */
export function createClickHandler(deps: HandlerDeps, logger: Logger) {
  const { state, message, exit } = deps;

  async function approve({ userId, userName, tell }: Click) {
    if (state.hasApproved(userId)) return tell("You have already approved this request.");
    if (state.isDecided) return tell("This request has already been decided.");
    if (!state.isRequired(userId)) {
      logger.warn(`Unauthorized approval attempt by ${userName} (${userId})`);
      return tell("You are not authorized to approve this request.");
    }

    // Check and record in one step, before any await, so overlapping clicks can't both pass.
    const result = state.approve(userId);
    logger.info(`Approval result for ${userName}: ${result}`);
    await message.showQueued(userId, "approve");

    try {
      if (result === "approved") await message.showApproved();
      else if (result === "remainApproval") await message.showProgress();
      else logger.warn(`Unexpected approval result: ${result}`);
    } catch (err) {
      logger.error(`Failed to update message: ${err}`);
      await tell("❌ Failed to update the approval message. Please try again.");
    }

    if (result === "approved") exit(0);
  }

  async function reject({ userId, userName, tell }: Click) {
    if (!state.canReject(userId)) {
      logger.warn(`Unauthorized rejection attempt by ${userName} (${userId})`);
      return tell("You are not authorized to reject this request.");
    }
    if (state.isFullyApproved) {
      return tell("This request has already been approved and cannot be rejected.");
    }
    if (!state.reject(userId)) return tell("This request has already been decided.");

    logger.info(`Request rejected by ${userName}. Exiting with failure.`);
    await message.showQueued(userId, "reject");
    try {
      await message.showRejected(userId);
    } catch (err) {
      logger.error(`Failed to update message with rejection: ${err}`);
      await tell("❌ Failed to update the rejection message. The request will still be rejected.");
    }
    exit(1);
  }

  return async (click: Click): Promise<void> => {
    try {
      await (click.kind === "approve" ? approve(click) : reject(click));
    } catch (err) {
      logger.error(`Error handling ${click.kind} from ${click.userName}: ${err}`);
      await click.tell(`❌ An error occurred while processing your ${click.kind === "approve" ? "approval" : "rejection"}. Please try again.`);
      if (click.kind === "reject") exit(1);
    }
  };
}

function tellVia(client: any, channel: string, user: string, logger: Logger) {
  return async (text: string) => {
    try {
      await client.chat.postEphemeral({ channel, user, text });
    } catch (err) {
      logger.error(`Failed to send ephemeral notification: ${err}`);
    }
  };
}

/** Bolt adapter for this Step's own buttons: ack, check the Run identity, then handle. */
export function createButtonHandler(deps: HandlerDeps): ButtonHandler {
  return async ({ ack, action, body, client, logger }) => {
    await ack();
    const kind = ACTION_ID.exec(action.action_id)?.[1] as Kind | undefined;
    if (!kind || action.type !== "button" || action.value !== deps.runIdentity) {
      logger.warn(`Ignoring action ${action.action_id}: type=${action.type} value=${action.value}, expected ${deps.runIdentity}`);
      return;
    }
    const userId = body.user?.id;
    const userName = (body.user as any)?.name || (body.user as any)?.username || "Unknown User";
    logger.info(`${kind} click from ${userName} (${userId}) in channel ${body.channel?.id}`);
    if (!userId) {
      logger.error(`No user ID found in ${kind} request body`);
      return;
    }
    await createClickHandler(deps, logger)({
      kind,
      userId,
      userName,
      tell: tellVia(client, body.channel?.id ?? "", userId, logger),
    });
  };
}

/** Feeds a click from the Click relay into the same rules as a direct click. */
export function handleRelayedClick(
  deps: HandlerDeps,
  opts: { client: any; channelId: string; logger: Logger },
): (click: RelayedClick) => Promise<void> {
  const handle = createClickHandler(deps, opts.logger);
  return (c) => {
    opts.logger.info(`Relayed ${c.kind} click from ${c.userId}`);
    return handle({
      kind: c.kind,
      userId: c.userId,
      userName: c.userId,
      tell: tellVia(opts.client, opts.channelId, c.userId, opts.logger),
    });
  };
}

/**
 * Bolt adapter for any slack-approval click. Clicks owned by this Step are left to
 * createButtonHandler (no second ack). Clicks for another Step are acked and relayed.
 */
export function createForeignClickHandler(
  stepId: string,
  opts: { canRelay: () => boolean },
): Middleware<SlackActionMiddlewareArgs<any>> {
  return async ({ ack, action, body, client, respond, logger }) => {
    const match = ACTION_ID.exec(action?.action_id ?? "");
    if (!match || match[2] === stepId) return;
    await ack();

    const userId = body.user?.id;
    const channelId = body.channel?.id ?? body.container?.channel_id;
    const messageTs = body.message?.ts ?? body.container?.message_ts;
    logger.info(`Foreign action ${action.action_id} received on step "${stepId}" socket; relaying to its owner.`);
    try {
      if (!opts.canRelay()) throw new Error("this Step cannot read relays (missing history scope)");
      if (!userId || !channelId || !messageTs || typeof action.value !== "string") {
        throw new Error("click is missing user, channel, message or value");
      }
      await relayClick(client as RelayClient, {
        channelId,
        messageTs,
        click: { stepId: match[2], runIdentity: action.value, kind: match[1] as Kind, userId },
      });
    } catch (err) {
      logger.warn(`Failed to relay ${action.action_id}: ${err}`);
      try {
        await respond?.({
          response_type: "ephemeral",
          replace_original: false,
          text: "🔄 Click didn't reach the right approval handler. Please click again.",
        });
      } catch (respondErr) {
        logger.warn(`Failed to send retry hint: ${respondErr}`);
      }
    }
  };
}
