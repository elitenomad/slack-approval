type Method = "postMessage" | "update" | "postEphemeral" | "delete" | "replies";

export interface RecordedCall {
  method: Method;
  args: any;
}

interface StoredMessage {
  ts: string;
  thread_ts?: string;
  text?: string;
  metadata?: any;
  bot_id?: string;
}

/**
 * In-memory adapter for the Slack seam: chat.* and conversations.replies.
 * Records every call, stores posted thread replies so they can be read back and deleted,
 * and can be told to fail a method (optionally with a Slack error code).
 */
export function createFakeChat() {
  const calls: RecordedCall[] = [];
  const failing = new Map<Method, string | undefined>();
  const messages: StoredMessage[] = [];
  let clock = 1700;
  const auth = { test: async () => ({ ok: true, bot_id: "B_SELF" }) };

  const call = async (method: Method, args: any) => {
    calls.push({ method, args });
    if (failing.has(method)) {
      const code = failing.get(method);
      throw Object.assign(new Error(`${method} failed${code ? `: ${code}` : ""}`), code ? { data: { error: code } } : {});
    }
  };

  return {
    chat: {
      async postMessage(args: any) {
        await call("postMessage", args);
        const ts = args.thread_ts ? `${clock++}.500` : "1700.000";
        messages.push({ ts, thread_ts: args.thread_ts, text: args.text, metadata: args.metadata, bot_id: args.__bot_id ?? "B_SELF" });
        return { ok: true, ts };
      },
      async update(args: any) {
        await call("update", args);
        return { ok: true, ts: args.ts };
      },
      async postEphemeral(args: any) {
        await call("postEphemeral", args);
        return { ok: true };
      },
      async delete(args: any) {
        await call("delete", args);
        const i = messages.findIndex((m) => m.ts === args.ts);
        if (i >= 0) messages.splice(i, 1);
        return { ok: true };
      },
    },
    conversations: {
      async replies(args: any) {
        await call("replies", args);
        const thread = messages.filter(
          (m) => m.thread_ts === args.ts && (!args.oldest || Number(m.ts) > Number(args.oldest)),
        );
        const all = [{ ts: args.ts }, ...thread];
        const start = Number(args.cursor ?? 0);
        const limit = args.limit ?? all.length;
        const page = all.slice(start, start + limit);
        const next = start + limit < all.length ? String(start + limit) : "";
        return { ok: true, messages: page, response_metadata: { next_cursor: next } };
      },
    },
    auth,
    calls,
    messages,
    of: (method: Method) => calls.filter((c) => c.method === method).map((c) => c.args),
    last: () => calls[calls.length - 1],
    fail: (method: Method, code?: string) => failing.set(method, code),
    heal: (method: Method) => failing.delete(method),
  };
}
