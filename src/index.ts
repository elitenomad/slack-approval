import * as core from "@actions/core";
import { App, LogLevel } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import { ApprovalState } from "./state";
import { createApprovalMessage } from "./message";
import { readStep } from "./step";
import { loadConfig } from "./config";
import { createButtonHandler, createForeignClickHandler, handleRelayedClick } from "./handlers";
import { canReadRelays, watchRelays } from "./relay";

async function run(): Promise<void> {
  try {
    const config = loadConfig();
    const { slack, approval, uniqueStepId } = config;
    console.log("unique_step_id", uniqueStepId);

    const state = new ApprovalState({
      requiredApprovers: approval.requiredApprovers,
      minimumApprovalCount: approval.minimumApprovalCount,
    });

    const app = new App({
      token: slack.botToken,
      signingSecret: slack.signingSecret,
      appToken: slack.appToken,
      socketMode: true,
      port: 3000,
      logLevel: LogLevel.DEBUG,
    });

    const web = new WebClient(slack.botToken);
    // Relays are only read from replies newer than this Step's start, posted by this bot.
    const startedAt = (Date.now() / 1000 - 5).toFixed(6);
    const { bot_id: botId = "" } = await web.auth.test();
    const step = readStep(uniqueStepId);
    const message = createApprovalMessage({
      chat: web.chat,
      channelId: slack.channelId,
      config: approval,
      state,
      step,
      logger: { warn: (m) => core.warning(m) },
    });

    const messageTs = await message.publish();
    core.setOutput("mainMessageTs", messageTs);
    const relayReadable = await canReadRelays(web, slack.channelId, messageTs);
    if (!relayReadable) {
      core.warning(
        "Click relay off: the Slack app can't read message threads. Add the channels:history and groups:history scopes and reinstall the app; until then, clicks Slack delivers to another parallel step must be clicked again.",
      );
    }

    let resolveExit!: (code: number) => void;
    const exitCode = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    let signalled = false;
    const signalExit = (code: number) => {
      if (signalled) return;
      signalled = true;
      resolveExit(code);
    };

    const cancelHandler = async () => {
      try {
        await message.showCancelled();
      } catch (err) {
        core.warning(`Failed to update Slack message on cancel: ${err}`);
      }
      signalExit(1);
    };

    process.on("SIGTERM", cancelHandler);
    process.on("SIGINT", cancelHandler);
    process.on("SIGBREAK", cancelHandler);

    const handlerDeps = { state, message, runIdentity: step.runIdentity, exit: signalExit };
    app.action(`slack-approval-approve-${uniqueStepId}`, createButtonHandler(handlerDeps));
    app.action(`slack-approval-reject-${uniqueStepId}`, createButtonHandler(handlerDeps));

    // Steps sharing one app token each open a Socket Mode connection, and Slack delivers each
    // click to any one of them. A Step that gets another Step's click relays it as a thread
    // reply; every Step watches its own thread for relays (see src/relay).
    app.action(/^slack-approval-(approve|reject)-/, createForeignClickHandler(uniqueStepId, { canRelay: () => relayReadable }));
    const relayLogger = {
      info: (m: string) => core.info(m),
      warn: (m: string) => core.warning(m),
      error: (m: string) => core.error(m),
    };
    const watcher = relayReadable && watchRelays({
      client: web,
      botId,
      oldest: startedAt,
      channelId: slack.channelId,
      messageTs,
      stepId: uniqueStepId,
      runIdentity: step.runIdentity,
      onClick: handleRelayedClick(handlerDeps, { client: web, channelId: slack.channelId, logger: relayLogger }),
      logger: relayLogger,
    });

    await app.start(3000);
    console.log("Waiting Approval reaction.....");

    const code = await exitCode;
    if (watcher) await watcher.stop();

    try {
      await app.stop();
    } catch (err) {
      core.warning(`Failed to stop Slack app cleanly: ${err}`);
    }

    process.exit(code);
  } catch (error) {
    if (error instanceof Error) core.setFailed(error.message);
  }
}

run();
