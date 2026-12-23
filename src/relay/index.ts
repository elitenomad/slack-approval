/**
 * Click relay: Slack spreads button clicks across every Socket Mode connection that shares
 * the app token, so a click can reach a Step that doesn't own it. That Step relays the click
 * as a thread reply (with message metadata) under the clicked message; the owning Step
 * watches its own thread, applies each relay once, and deletes it.
 */

export const RELAY_EVENT = "slack_approval_click";

export interface RelayedClick {
  stepId: string;
  runIdentity: string;
  kind: "approve" | "reject";
  userId: string;
}

export interface RelayClient {
  chat: {
    postMessage(args: any): Promise<unknown>;
    delete(args: any): Promise<unknown>;
  };
  conversations: {
    replies(args: any): Promise<{
      messages?: Array<{ ts?: string; metadata?: any; bot_id?: string }>;
      response_metadata?: { next_cursor?: string };
    }>;
  };
}

/**
 * Posts the click under the clicked message. Throws if Slack refuses.
 * If the owner never consumes it (owner gone, stale buttons), the relay deletes itself after orphanAfterMs.
 */
export async function relayClick(
  client: Pick<RelayClient, "chat">,
  opts: { channelId: string; messageTs: string; click: RelayedClick; orphanAfterMs?: number },
): Promise<void> {
  const { click } = opts;
  const res: any = await client.chat.postMessage({
    channel: opts.channelId,
    thread_ts: opts.messageTs,
    text: `🔄 Relaying <@${click.userId}>'s ${click.kind}…`,
    metadata: { event_type: RELAY_EVENT, event_payload: { ...click } },
  });
  const ts = res?.ts;
  if (ts) {
    const t = setTimeout(() => {
      // Fails harmlessly (message_not_found) when the owner already consumed it.
      client.chat.delete({ channel: opts.channelId, ts }).catch(() => {});
    }, opts.orphanAfterMs ?? 60_000);
    t.unref?.();
  }
}

/** True if this token can read the message's thread (i.e. has the history scope for this channel). */
export type RelayAccess = { readable: true } | { readable: false; reason: string; fix: string };

const FIXES: Record<string, string> = {
  not_in_channel: "invite the app's bot user to the channel (/invite @<bot>)",
  missing_scope: "add the channels:history and groups:history scopes and reinstall the app",
  channel_not_found: "check SLACK_CHANNEL_ID and invite the app's bot user to the channel",
};

/** Probes whether this Step can read its own thread, i.e. whether the Click relay can work. */
export async function checkRelayAccess(
  client: Pick<RelayClient, "conversations">,
  channelId: string,
  messageTs: string,
): Promise<RelayAccess> {
  try {
    await client.conversations.replies({ channel: channelId, ts: messageTs, limit: 1 });
    return { readable: true };
  } catch (err) {
    const reason = slackError(err).code ?? (err instanceof Error ? err.message : String(err));
    return { readable: false, reason, fix: FIXES[reason] ?? FIXES.missing_scope };
  }
}

export interface RelayWatcher {
  /** Reads the thread once and applies new relays. Used by the timer, and by tests. */
  checkNow(): Promise<void>;
  /** Stops watching and deletes leftover relays without applying them. */
  stop(): Promise<void>;
}

export interface WatchOptions {
  client: RelayClient;
  channelId: string;
  messageTs: string;
  stepId: string;
  runIdentity: string;
  onClick(click: RelayedClick): Promise<void>;
  logger?: { warn(msg: string): void };
  /** Only relays posted by this bot are trusted (from auth.test). */
  botId: string;
  /** Slack ts; only replies newer than this are read (the Step's start). */
  oldest: string;
  /** 0 disables the timer (tests drive checkNow). Default 6000: stays under conversations.replies rate limits with several parallel Steps. */
  intervalMs?: number;
  /** Random extra delay per check, so parallel Steps don't poll in lockstep. Default 1000. */
  jitterMs?: number;
  pageSize?: number;
}

function slackError(err: unknown): { code?: string; needed?: string } {
  const data = (err as { data?: { error?: string; needed?: string } })?.data;
  return { code: data?.error, needed: data?.needed };
}

export function watchRelays(opts: WatchOptions): RelayWatcher {
  const { client, channelId, messageTs, stepId, runIdentity, onClick, botId, oldest, logger = console } = opts;
  const intervalMs = opts.intervalMs ?? 6000;
  const jitterMs = opts.jitterMs ?? 1000;
  const applied = new Set<string>();
  let disabled = false;
  let busy: Promise<void> | null = null;

  const ours = (m: { metadata?: any; bot_id?: string }): RelayedClick | null => {
    if (m.bot_id !== botId) return null;
    const md = m.metadata;
    if (md?.event_type !== RELAY_EVENT) return null;
    const p = md.event_payload ?? {};
    if (p.stepId !== stepId || p.runIdentity !== runIdentity) return null;
    if ((p.kind !== "approve" && p.kind !== "reject") || typeof p.userId !== "string") return null;
    return { stepId, runIdentity, kind: p.kind, userId: p.userId };
  };

  async function readRelays(): Promise<Array<{ ts: string; click: RelayedClick }>> {
    const all: Array<{ ts?: string; metadata?: any; bot_id?: string }> = [];
    let cursor: string | undefined;
    do {
      const res = await client.conversations.replies({
        channel: channelId,
        ts: messageTs,
        oldest,
        include_all_metadata: true,
        limit: opts.pageSize ?? 200,
        cursor,
      });
      all.push(...(res.messages ?? []));
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return all
      .filter((m) => m.ts && m.ts !== messageTs)
      .map((m) => ({ ts: m.ts as string, click: ours(m) }))
      .filter((r): r is { ts: string; click: RelayedClick } => r.click !== null)
      .sort((a, b) => Number(a.ts) - Number(b.ts));
  }

  async function remove(ts: string) {
    try {
      await client.chat.delete({ channel: channelId, ts });
    } catch (err) {
      logger.warn(`Failed to delete relayed click ${ts}: ${err}`);
    }
  }

  async function check(apply: boolean) {
    if (disabled) return;
    let relays;
    try {
      relays = await readRelays();
    } catch (err) {
      const { code, needed } = slackError(err);
      if (code === "missing_scope" || code === "not_in_channel" || code === "channel_not_found") {
        disabled = true;
        logger.warn(
          `Click relay disabled (${code}${needed ? `, needs ${needed}` : ""}). Add the channels:history and groups:history scopes to the Slack app and reinstall it; until then, clicks Slack delivers to another Step must be clicked again.`,
        );
      } else {
        logger.warn(`Failed to read relayed clicks: ${err}`);
      }
      return;
    }
    for (const { ts, click } of relays) {
      if (applied.has(ts)) continue;
      applied.add(ts);
      if (apply) await onClick(click);
      await remove(ts);
    }
  }

  const checkNow = () => {
    if (!busy) busy = check(true).finally(() => (busy = null));
    return busy;
  };

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (stopped || intervalMs <= 0) return;
    timer = setTimeout(async () => {
      await checkNow();
      schedule();
    }, intervalMs + Math.random() * jitterMs);
    timer.unref?.();
  };
  schedule();

  return {
    checkNow,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await busy;
      await check(false);
      disabled = true;
    },
  };
}
