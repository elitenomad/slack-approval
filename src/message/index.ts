import type { ApprovalState } from "../state";
import type { ApprovalConfig } from "../config";
import type { Step } from "../step";
import {
  hasPayload,
  renderOutcomeLine,
  withBlocks,
  type Outcome,
  renderCancelledBlock,
  renderQueuedBlock,
  renderRejectionBlock,
  renderRequest,
} from "./blocks";

export type { Step } from "../step";

export interface ChatClient {
  chat: {
    postMessage(args: any): Promise<{ ts?: string }>;
    update(args: any): Promise<{ ts?: string }>;
  };
}

export interface ApprovalMessage {
  /** Posts the request, or updates the message at baseMessageTs. Returns the message ts. */
  publish(): Promise<string>;
  /** Best effort: logs and never throws. */
  showQueued(userId: string, kind: "approve" | "reject"): Promise<void>;
  showProgress(): Promise<void>;
  showApproved(): Promise<void>;
  showRejected(userId: string): Promise<void>;
  showCancelled(): Promise<void>;
}

export interface ApprovalMessageOptions {
  chat: ChatClient["chat"];
  channelId: string;
  config: ApprovalConfig;
  state: ApprovalState;
  step: Step;
  logger?: { warn(msg: string): void };
  now?: () => Date;
}

/** The Slack message a Step renders into, and every transition it goes through. */
export function createApprovalMessage(opts: ApprovalMessageOptions): ApprovalMessage {
  const { chat, channelId, config, state, step, logger = console, now = () => new Date() } = opts;
  let ts = config.baseMessageTs;

  const request = () => renderRequest(config.baseMessagePayload, state, step);
  const replaceStatus = (...blocks: any[]) => [...request().blocks.slice(0, -2), ...blocks];
  const finish = (payload: any, outcome: Outcome) => {
    const p = withBlocks(payload);
    // Slack allows 50 blocks; a full payload gives up its last block to the Outcome line.
    const kept = p.blocks.length >= 50 ? p.blocks.slice(0, 49) : p.blocks;
    return { ...p, blocks: [...kept, renderOutcomeLine(outcome, now())] };
  };
  const update = (payload: Record<string, any>) => chat.update({ channel: channelId, ts, ...payload });

  return {
    async publish() {
      const res = ts
        ? await chat.update({ channel: channelId, ts, ...request() })
        : await chat.postMessage({ channel: channelId, ...request() });
      ts = res.ts ?? ts;
      return ts;
    },

    async showQueued(userId, kind) {
      try {
        await update({ text: "", blocks: [...request().blocks.slice(0, -1), renderQueuedBlock(userId, kind)] });
      } catch (err) {
        logger.warn(`Failed to set queued state: ${err}`);
      }
    },

    async showProgress() {
      await update({ text: "", blocks: request().blocks });
    },

    async showApproved() {
      const base = hasPayload(config.successMessagePayload) ? config.successMessagePayload : request();
      await update(finish(base, { kind: "approved", approvers: state.approvers }));
    },

    async showRejected(userId) {
      const base = hasPayload(config.failMessagePayload)
        ? config.failMessagePayload
        : { text: `❌ Request rejected by <@${userId}>`, blocks: replaceStatus(renderRejectionBlock()) };
      await update(finish(base, { kind: "rejected", userId }));
    },

    async showCancelled() {
      const base = hasPayload(config.failMessagePayload)
        ? config.failMessagePayload
        : { text: "⏹ Request cancelled", blocks: replaceStatus(renderCancelledBlock()) };
      await update(finish(base, { kind: "cancelled" }));
    },
  };
}
