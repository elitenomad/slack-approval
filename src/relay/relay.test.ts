import { describe, it, expect, vi } from "vitest";
import { createFakeChat } from "../message/fake-chat";
import { checkRelayAccess, relayClick, watchRelays, type RelayedClick } from ".";

const MSG = "1700.000";

function setup() {
  const fake = createFakeChat();
  const received: RelayedClick[] = [];
  const logger = { warn: vi.fn() };
  const watcher = watchRelays({
    client: fake,
    channelId: "C1",
    messageTs: MSG,
    stepId: "us",
    runIdentity: "RUN",
    onClick: async (c) => {
      received.push(c);
    },
    logger,
    intervalMs: 0,
    botId: "B_SELF",
    oldest: "0",
  });
  const relay = (click: Partial<RelayedClick> = {}) =>
    relayClick(fake, {
      channelId: "C1",
      messageTs: MSG,
      click: { stepId: "us", runIdentity: "RUN", kind: "approve", userId: "U1", ...click },
    });
  return { fake, watcher, relay, received, logger };
}

describe("Click relay", () => {
  it("delivers a click relayed by another Step to the owner, once, and deletes the relay", async () => {
    const { fake, watcher, relay, received } = setup();

    await relay();
    await watcher.checkNow();
    await watcher.checkNow();

    expect(received).toEqual([{ stepId: "us", runIdentity: "RUN", kind: "approve", userId: "U1" }]);
    expect(fake.messages.filter((m) => m.thread_ts)).toHaveLength(0);
  });
});

describe("Click relay details", () => {
  it("posts the relay as a thread reply carrying the click as metadata", async () => {
    const { fake, relay } = setup();
    await relay({ kind: "reject", userId: "U7" });
    const [post] = fake.of("postMessage");
    expect(post).toMatchObject({
      channel: "C1",
      thread_ts: MSG,
      metadata: { event_type: "slack_approval_click", event_payload: { stepId: "us", kind: "reject", userId: "U7" } },
    });
  });

  it("ignores relays for another Step or another run, and leaves them in place", async () => {
    const { fake, watcher, relay, received } = setup();
    await relay({ stepId: "eu" });
    await relay({ runIdentity: "OLD" });
    await watcher.checkNow();
    expect(received).toHaveLength(0);
    expect(fake.of("delete")).toHaveLength(0);
  });

  it("applies relays oldest first", async () => {
    const { watcher, relay, received } = setup();
    await relay({ userId: "U1" });
    await relay({ userId: "U2", kind: "reject" });
    await watcher.checkNow();
    expect(received.map((c) => c.userId)).toEqual(["U1", "U2"]);
  });

  it("applies a relay once even when deleting it fails", async () => {
    const { fake, watcher, relay, received, logger } = setup();
    await relay();
    fake.fail("delete");
    await watcher.checkNow();
    await watcher.checkNow();
    expect(received).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("on stop, deletes leftover relays without applying them", async () => {
    const { fake, watcher, relay, received } = setup();
    await relay();
    await watcher.stop();
    expect(received).toHaveLength(0);
    expect(fake.messages.filter((m) => m.thread_ts)).toHaveLength(0);
  });

  it("disables itself with one clear warning when a scope is missing", async () => {
    const { fake, watcher, logger } = setup();
    fake.fail("replies", "missing_scope");
    await watcher.checkNow();
    await watcher.checkNow();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0][0]).toContain("channels:history");
    expect(fake.of("replies")).toHaveLength(1);
  });

  it("keeps watching after a transient read failure", async () => {
    const { fake, watcher, relay, received } = setup();
    await relay();
    fake.fail("replies", "ratelimited");
    await watcher.checkNow();
    fake.heal("replies");
    await watcher.checkNow();
    expect(received).toHaveLength(1);
  });

  it("checks on a timer when an interval is given", async () => {
    vi.useFakeTimers();
    const fake = createFakeChat();
    const onClick = vi.fn(async () => {});
    const watcher = watchRelays({
      client: fake, channelId: "C1", messageTs: MSG, stepId: "us", runIdentity: "RUN", onClick, intervalMs: 3000,
      botId: "B_SELF", oldest: "0", jitterMs: 0,
    });
    await relayClick(fake, { channelId: "C1", messageTs: MSG, click: { stepId: "us", runIdentity: "RUN", kind: "approve", userId: "U1" } });
    await vi.advanceTimersByTimeAsync(3000);
    expect(onClick).toHaveBeenCalledOnce();
    await watcher.stop();
    vi.useRealTimers();
  });
});

describe("Click relay safety", () => {
  it("ignores relays posted by anyone other than this bot", async () => {
    const { fake, watcher, received } = setup();
    await fake.chat.postMessage({
      channel: "C1",
      thread_ts: MSG,
      text: "forged",
      metadata: { event_type: "slack_approval_click", event_payload: { stepId: "us", runIdentity: "RUN", kind: "approve", userId: "U1" } },
      __bot_id: "B_OTHER",
    });
    await watcher.checkNow();
    expect(received).toHaveLength(0);
  });

  it("reads only replies newer than the Step's start, across pages", async () => {
    const fake = createFakeChat();
    const received: RelayedClick[] = [];
    for (let i = 0; i < 5; i++) await fake.chat.postMessage({ channel: "C1", thread_ts: MSG, text: "chatter" });
    const watcher = watchRelays({
      client: fake, channelId: "C1", messageTs: MSG, stepId: "us", runIdentity: "RUN",
      onClick: async (c) => { received.push(c); }, intervalMs: 0, botId: "B_SELF", oldest: "1700.9", pageSize: 2,
    });
    for (let i = 0; i < 3; i++) {
      await relayClick(fake, { channelId: "C1", messageTs: MSG, click: { stepId: "us", runIdentity: "RUN", kind: "approve", userId: `U${i}` } });
    }
    await watcher.checkNow();
    expect(received.map((c) => c.userId)).toEqual(["U0", "U1", "U2"]);
    expect(fake.of("replies")[0].oldest).toBe("1700.9");
  });

  it("the relaying Step deletes its relay later if nobody used it", async () => {
    vi.useFakeTimers();
    const fake = createFakeChat();
    await relayClick(fake, {
      channelId: "C1", messageTs: MSG, orphanAfterMs: 60_000,
      click: { stepId: "gone", runIdentity: "RUN", kind: "approve", userId: "U1" },
    });
    expect(fake.messages.filter((m) => m.thread_ts)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.messages.filter((m) => m.thread_ts)).toHaveLength(0);
    vi.useRealTimers();
  });
});

describe("checkRelayAccess", () => {
  it("is readable when the thread can be read", async () => {
    const fake = createFakeChat();
    expect(await checkRelayAccess(fake, "C1", MSG)).toEqual({ readable: true });
  });

  it("names Slack's error and how to fix it", async () => {
    const fake = createFakeChat();
    fake.fail("replies", "not_in_channel");
    expect(await checkRelayAccess(fake, "C1", MSG)).toEqual({
      readable: false,
      reason: "not_in_channel",
      fix: "invite the app's bot user to the channel (/invite @<bot>)",
    });
    fake.fail("replies", "missing_scope");
    expect(await checkRelayAccess(fake, "C1", MSG)).toMatchObject({
      readable: false,
      reason: "missing_scope",
      fix: "add the channels:history and groups:history scopes and reinstall the app",
    });
  });

  it("still reports unknown failures", async () => {
    const fake = createFakeChat();
    fake.fail("replies");
    expect(await checkRelayAccess(fake, "C1", MSG)).toMatchObject({ readable: false, reason: "replies failed" });
  });
});
