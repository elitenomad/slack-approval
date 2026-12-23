# slack-approval

A GitHub Action that pauses a workflow until the right people approve it in Slack. It uses Slack Socket Mode, so the runner needs no public URL.

## Why this fork

This is a maintained fork of [TigerWest/slack-approval](https://github.com/TigerWest/slack-approval), which has had no updates since November 2024. I fixed the issues that stopped it working as a deployment gate and released the changes as v1.0.4 to v1.2.1:

- The "Approve" and "Reject" buttons sit in the main message instead of a thread reply.
- Button IDs include `UNIQUE_STEP_ID`, so one workflow can run several approval steps in parallel.
- Approve and reject each update the message with your own `successMessagePayload` or `failMessagePayload`. Without those, the message shows an "Approval Complete", "Request Rejected" or "Request Cancelled" status.
- v1.2.0 relays clicks Slack delivers to the wrong parallel step, so they count on the first try, and ends every final message with who approved, rejected or cancelled, and when.
- v1.1.0 bundles the action into `dist/` (no `npm install` needed), shows a "Queued…" notice on each click, and asks the user to click again when Slack delivers a click to the wrong parallel step.

## Request
<image src="img/approve_at_reply.png" width="800" height="300" />

- When the step runs, it posts a new message to `SLACK_CHANNEL_ID`, or updates the message at `baseMessageTs`, with **✅ Approve (N needed)** and **❌ Reject** buttons.
- Only users in `approvers` can click. Each click briefly shows "⏳ Queued…", then the status updates with who has approved and how many approvals remain.

## Approve
<image src="img/approved.png" width="800" height="100" />

- Once `minimumApprovalCount` approvals are in, the step succeeds and the next steps run.
- The message is replaced with `successMessagePayload` (screenshot above). Without one, the request stays up with an "🎉 Approval Complete!" status.
- Either way, the message ends with "✅ Approved by @a, @b · {time}", so anyone reading the channel later can see what happened.

## Reject and cancel
<image src="img/rejected.png" width="800" height="100" />

- Clicking **Reject**, cancelling the workflow, or hitting `timeout-minutes` fails the step.
- The message is replaced with `failMessagePayload` (screenshot above). Without one, the buttons are replaced by "❌ Request Rejected" or "⏹ Request Cancelled". A payload with only `text` is shown as a message block.
- Either way, the message ends with "❌ Rejected by @user · {time}" or "⏹ Cancelled: job cancelled or timed out · {time}".

## Parallel approval steps

Several steps can wait for approval at once if each one has a distinct `UNIQUE_STEP_ID`. Slack sends each button click to any one of the connections that share the app token, so a click can reach the wrong step. When it does, that step relays the click as a short-lived thread reply under the message. The owning step checks its thread every 6 seconds, applies the click as if it had received it directly, and deletes the reply. The click counts on the first try; it just takes a moment to show.

The relay needs the `channels:history` scope, plus `groups:history` for private channels. Without them, the action logs a warning and falls back to asking the user to click again.

## Upgrading to v1.2.x

Add `channels:history` and `groups:history` to the Slack app's bot scopes (see the manifest below), then reinstall the app to your workspace. The bot user must also be a member of the approval channel (`/invite @<bot>`): `chat:write.public` lets it post without joining, but reading threads needs membership. No workflow changes are needed.

If the relay can't work, the step logs `Click relay off (<Slack error>)` with the fix, for example `not_in_channel` or `missing_scope`.

# How To Use

- First, create a Slack App and install in your workspace.
- Second. set the `App Manifest`
```json
{
    "display_information": {
        "name": "ApproveApp"
    },
    "features": {
        "bot_user": {
            "display_name": "ApproveApp",
            "always_online": false
        }
    },
    "oauth_config": {
        "scopes": {
            "bot": [
                "app_mentions:read",
                "channels:join",
                "channels:history",
                "chat:write",
                "groups:history",
                "users:read"
            ]
        }
    },
    "settings": {
        "interactivity": {
            "is_enabled": true
        },
        "org_deploy_enabled": false,
        "socket_mode_enabled": true,
        "token_rotation_enabled": false
    }
}
```

- Add the workflow step. The action is bundled into `dist/`, so no `npm install` or checkout is needed first.
```yaml
jobs:
  approval:
    runs-on: ubuntu-latest
    steps:
      - name: send approval
        uses: elitenomad/slack-approval@v1.2.1
        env:
          SLACK_APP_TOKEN: ${{ secrets.SLACK_APP_TOKEN }}
          SLACK_BOT_TOKEN: ${{ secrets.SLACK_BOT_TOKEN }}
          SLACK_SIGNING_SECRET: ${{ secrets.SLACK_SIGNING_SECRET }}
          SLACK_CHANNEL_ID: ${{ secrets.SLACK_CHANNEL_ID }}
          UNIQUE_STEP_ID: "1234"
        timeout-minutes: 5
        with:
            approvers: user1,user2
            minimumApprovalCount: 2
            baseMessagePayload: |
              {}
            successMessagePayload: |
              {}
            failMessagePayload: |
              {}
```

## Set environment variables

  - `SLACK_APP_TOKEN`

    - App-level tokens on `Basic Information page`. (starting with `xapp-` )

  - `SLACK_BOT_TOKEN`

    - Bot-level tokens on `OAuth & Permissions page`. (starting with `xoxb-` )

  - `SLACK_SIGNING_SECRET`

    - Signing Secret on `Basic Information page`.

  - `SLACK_CHANNEL_ID`

    - Channel ID for which you want to send approval.

  - `UNIQUE_STEP_ID`

    - Identifies this approval step. Must be different for every approval step that can be waiting at the same time.

## Set Inputs

  - `baseMessageTs`
    - If provided, updates the target message. If not provided, creates a new message
    - Optional

  - `approvers`
    - A comma-separated list of approvers' slack user ids
    - Required

  - `minimumApprovalCount`
    - The minimum number of approvals required
    - Optional (default: "1")

  - `baseMessagePayload`
    - Slack message payload JSON shown above the approval status and buttons. If not set, a default request is shown with the actor, repo, run URL, workflow and runner OS.
    - Optional (default: "{}")

  - `successMessagePayload`
    - Slack message payload JSON shown once approved. If not set, the request stays up with an "Approval Complete" status.
    - Optional (default: "{}")

  - `failMessagePayload`
    - Slack message payload JSON shown when rejected or cancelled. If not set, the buttons are replaced with a "Request Rejected" or "Request Cancelled" status.
    - Optional (default: "{}")


## outputs

- `mainMessageTs`
  - Timestamp of the main message sent to Slack

