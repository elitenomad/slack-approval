import { describe, it, expect, vi } from "vitest";
import { ApprovalState } from "./state";
import type { ApprovalConfig } from "./config";
import { createButtonHandler, createForeignClickHandler, handleRelayedClick } from "./handlers";
import { watchRelays } from "./relay";
import { createApprovalMessage } from "./message";
import { createFakeChat } from "./message/fake-chat";
import type { Step } from "./step";

const step: Step = {
  stepId: "qa",
  runIdentity: "RUN",
  github: { actor: "a", serverUrl: "s", repository: "r", runId: "1", workflow: "w", runnerOs: "L", actionsUrl: "u" },
};

async function setup(opts: { required?: string[]; minimum?: number; config?: Partial<ApprovalConfig> } = {}) {
  const config: ApprovalConfig = {
    baseMessageTs: "",
    requiredApprovers: opts.required ?? ["U1", "U2"],
    minimumApprovalCount: opts.minimum ?? 1,
    baseMessagePayload: {},
    successMessagePayload: {},
    failMessagePayload: {},
    ...opts.config,
  };
  const state = new ApprovalState(config);
  const fake = createFakeChat();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const message = createApprovalMessage({ chat: fake.chat, channelId: "C1", config, state, step, logger });
  await message.publish();
  fake.calls.length = 0;
  const exit = vi.fn();
  const deps = { state, message, runIdentity: "RUN", exit };
  const ack = vi.fn();
  const click = (kind: "approve" | "reject", user: any = { id: "U1", name: "alice" }, value = "RUN", type = "button") =>
    createButtonHandler(deps)({
      ack,
      client: fake,
      body: { user, channel: { id: "OTHER" } },
      logger,
      action: { type, value, action_id: `slack-approval-${kind}-qa` },
    } as any);
  return { state, fake, exit, deps, ack, click, logger, message };
}

const updates = (fake: ReturnType<typeof createFakeChat>) => fake.of("update");
const ephemerals = (fake: ReturnType<typeof createFakeChat>) => fake.of("postEphemeral").map((a) => a.text);

describe("approve", () => {
  it("final Approval: acks, shows queued then approved, exits 0", async () => {
    const h = await setup({ config: { successMessagePayload: { text: "yay" } } });

    await h.click("approve");

    expect(h.ack).toHaveBeenCalledOnce();
    const [queued, approved] = updates(h.fake);
    expect(JSON.stringify(queued.blocks)).toContain("Queued approval");
    expect(approved).toMatchObject({ channel: "C1", ts: "1700.000", text: "yay" });
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("partial Approval: shows progress and does not exit", async () => {
    const h = await setup({ minimum: 2 });

    await h.click("approve");

    expect(JSON.stringify(updates(h.fake)[1].blocks)).toContain("Approve (1 needed)");
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("ignores clicks from another run", async () => {
    const h = await setup();
    await h.click("approve", undefined, "STALE");
    expect(h.fake.calls).toHaveLength(0);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("ignores non-button actions", async () => {
    const h = await setup();
    await h.click("approve", undefined, "RUN", "static_select");
    expect(h.fake.calls).toHaveLength(0);
  });

  it("ignores clicks with no user", async () => {
    const h = await setup();
    await h.click("approve", {});
    expect(h.fake.calls).toHaveLength(0);
  });

  it("tells a user who already approved, without changing the message", async () => {
    const h = await setup({ minimum: 2 });
    await h.click("approve");
    h.fake.calls.length = 0;

    await h.click("approve");

    expect(ephemerals(h.fake)).toEqual(["You have already approved this request."]);
    expect(updates(h.fake)).toHaveLength(0);
  });

  it("refuses users who are not Required approvers", async () => {
    const h = await setup();
    await h.click("approve", { id: "U9" });
    expect(ephemerals(h.fake)).toEqual(["You are not authorized to approve this request."]);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("still exits 0 when the approved update fails, after telling the user", async () => {
    const h = await setup();
    h.fake.fail("update");
    await h.click("approve");
    expect(ephemerals(h.fake)[0]).toContain("Failed to update the approval message");
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("survives a failing ephemeral post", async () => {
    const h = await setup();
    h.fake.fail("postEphemeral");
    await expect(h.click("approve", { id: "U9" })).resolves.toBeUndefined();
    expect(h.logger.error).toHaveBeenCalled();
  });
});

describe("reject", () => {
  it("shows queued then rejected and exits 1", async () => {
    const h = await setup();

    await h.click("reject", { id: "U2" });

    const [queued, rejected] = updates(h.fake);
    expect(JSON.stringify(queued.blocks)).toContain("Queued rejection");
    expect(rejected.text).toBe("❌ Request rejected by <@U2>");
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("uses failMessagePayload when given", async () => {
    const h = await setup({ config: { failMessagePayload: { text: "nope" } } });
    await h.click("reject");
    expect(updates(h.fake)[1]).toMatchObject({ text: "nope" });
  });

  it("refuses unauthorised users and does not exit", async () => {
    const h = await setup();
    await h.click("reject", { id: "U9" });
    expect(ephemerals(h.fake)).toEqual(["You are not authorized to reject this request."]);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("refuses a Rejection after the request is Approved", async () => {
    const h = await setup();
    h.state.approve("U1");
    await h.click("reject");
    expect(ephemerals(h.fake)[0]).toContain("already been approved");
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("ignores clicks from another run", async () => {
    const h = await setup();
    await h.click("reject", undefined, "STALE");
    expect(h.fake.calls).toHaveLength(0);
  });

  it("still exits 1 when the rejected update fails", async () => {
    const h = await setup();
    h.fake.fail("update");
    await h.click("reject");
    expect(ephemerals(h.fake)[0]).toContain("will still be rejected");
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("clicks Slack delivers to another Step", () => {
  function foreignClick(fake: any, opts: { actionId: string; value?: string; userId?: string; canRelay?: boolean }) {
    const ack = vi.fn();
    const respond = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const run = createForeignClickHandler("eu", { canRelay: () => opts.canRelay ?? true })({
      ack,
      respond,
      client: fake,
      logger,
      action: { type: "button", action_id: opts.actionId, value: opts.value ?? "RUN" },
      body: { user: { id: opts.userId ?? "U1" }, channel: { id: "C1" }, message: { ts: "1700.000" } },
    } as any);
    return { ack, respond, run };
  }

  it("leaves this Step's own clicks alone (no second ack)", async () => {
    const h = await setup();
    const f = foreignClick(h.fake, { actionId: "slack-approval-approve-eu" });
    await f.run;
    expect(f.ack).not.toHaveBeenCalled();
    expect(h.fake.calls).toHaveLength(0);
  });

  it("a misrouted approve is relayed and approves the owning Step on its next check", async () => {
    const h = await setup();
    const watcher = watchRelays({
      client: h.fake,
      channelId: "C1",
      messageTs: "1700.000",
      stepId: "qa",
      runIdentity: "RUN",
      onClick: handleRelayedClick(h.deps, { client: h.fake, channelId: "C1", logger: h.logger }),
      intervalMs: 0,
      botId: "B_SELF",
      oldest: "0",
    });

    const f = foreignClick(h.fake, { actionId: "slack-approval-approve-qa" });
    await f.run;
    expect(f.ack).toHaveBeenCalledOnce();
    expect(f.respond).not.toHaveBeenCalled();
    expect(h.exit).not.toHaveBeenCalled();

    await watcher.checkNow();

    expect(h.state.approvers).toEqual(["U1"]);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(h.fake.messages.filter((m) => m.thread_ts)).toHaveLength(0);
  });

  it("a relayed click from someone who may not approve is refused like a direct one", async () => {
    const h = await setup();
    const onClick = handleRelayedClick(h.deps, { client: h.fake, channelId: "C1", logger: h.logger });
    await onClick({ stepId: "qa", runIdentity: "RUN", kind: "approve", userId: "U9" });
    expect(ephemerals(h.fake)).toEqual(["You are not authorized to approve this request."]);
    expect(h.fake.of("postEphemeral")[0].channel).toBe("C1");
  });

  it("asks the user to click again when the relay can't be posted", async () => {
    const h = await setup();
    h.fake.fail("postMessage");
    const f = foreignClick(h.fake, { actionId: "slack-approval-reject-qa" });
    await f.run;
    expect(f.respond.mock.calls[0][0].text).toContain("Please click again");
  });

  it("falls back to 'click again' when this Step can't read relays (scope missing)", async () => {
    const h = await setup();
    const f = foreignClick(h.fake, { actionId: "slack-approval-approve-qa", canRelay: false });
    await f.run;
    expect(h.fake.of("postMessage")).toHaveLength(0);
    expect(f.respond.mock.calls[0][0].text).toContain("Please click again");
  });
});

describe("after a decision", () => {
  it("a click arriving after a Rejection changes nothing and says it's decided", async () => {
    const h = await setup();
    const onClick = handleRelayedClick(h.deps, { client: h.fake, channelId: "C1", logger: h.logger });

    await onClick({ stepId: "qa", runIdentity: "RUN", kind: "reject", userId: "U1" });
    const afterReject = updates(h.fake).length;
    await onClick({ stepId: "qa", runIdentity: "RUN", kind: "approve", userId: "U2" });

    expect(updates(h.fake)).toHaveLength(afterReject);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(ephemerals(h.fake)).toEqual(["This request has already been decided."]);
  });

  it("two overlapping approvals from the same user count once and leave no Queued state", async () => {
    const h = await setup({ minimum: 2 });
    const onClick = handleRelayedClick(h.deps, { client: h.fake, channelId: "C1", logger: h.logger });
    const c = { stepId: "qa", runIdentity: "RUN", kind: "approve" as const, userId: "U1" };

    await Promise.all([onClick(c), onClick(c)]);

    expect(h.state.approvers).toEqual(["U1"]);
    expect(JSON.stringify(updates(h.fake).at(-1).blocks)).toContain("Approve (1 needed)");
  });

});
