# Notifications

Radium notifies a user when one of their Chatroom runs finishes, waits for them, or fails, and tells workspace owners when the [usage limits](Radium_Gateway/Limits.md) of their credentials change. An open browser tab shows a toast and plays a sound; when no tab is open, the user's subscribed browsers get a Web Push notification instead. A phone app (Expo) is planned as the channel between the two.

## Implemented

### Producers

Every notification goes through `notify` (`packages/server/src/notifications/notify.ts`), one row per recipient in `notifications`. `notify` runs in the producer's transaction.

| Kind                                                                                                                        | Category    | Recipient                     | Fires when                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `session_finished`                                                                                                          | `finished`  | The user who sent the request | A Chatroom request completed                                                                                      |
| `session_approval`, `session_question`                                                                                      | `attention` | The user who sent the request | The request ended on a tool call waiting for approval, or on a `question` call                                    |
| `session_failed`                                                                                                            | `failed`    | The user who sent the request | A request failed; upstream error text is not copied into notifications                                           |
| `limit_low`, `limit_critical`, `limit_exhausted`, `limit_reset`, `credential_expired`, `credential_restored`, `poll_failed` | `limits`    | The workspace owner           | `recordLimitEvent` recorded the event ([Limits](Radium_Gateway/Limits.md#events)); archived workspaces stay quiet |

Chatroom notifications come from the end of `POST /api/chat` (`src/chats/turn.ts`, after the reply was saved; `sessionNotificationKind` in `src/notifications/session.ts`) and ACP notifications from the Worker's `updateSession` (`idle` with stop reason `end_turn` from `running`/`awaiting` → finished; the first `failed` → failed, in `src/acp/lifecycle.ts`) and `openInteraction` (permission → approval, elicitation → question, in `src/acp/interactions.ts`), all to `acp_sessions.turn_by`. A stopped/disconnected built-in request notifies nobody. `notify` checks the recipient's category preference, then seals `{ title, body }` (80/160 characters, `short` padding) to the recipient's active identity with `notificationAad` **before** the insert, so no plaintext reaches the database or a job payload; a user without an active identity gets a generic row. The body is "Session" for sessions (a chat title is sealed to the chat key, which the server cannot open) and `limitNotificationBody` for limit events (bounded credential, provider and meter, never upstream failure text); the open client fills in workspace names. The insert and the fallback job (`notifications:push`, 10 s later) share one transaction. Producers never fail their main write because of an alert: `notifyBestEffort` runs `notify` in a savepoint, and the Chatroom turn end catches everything. After the commit the user's Tabs are invalidated (`notifications.recent`); `recordLimitEvent` runs inside its callers' transactions, so it enqueues `notifications:announce` instead.

### Delivery

```mermaid
sequenceDiagram
  participant P as Producer
  participant DB as notifications
  participant T as Open Tabs
  participant F as notifications:push (after 10 s)
  participant W as web-push
  P->>DB: notify (skipped if the category is off)
  DB-->>T: invalidation of notifications.recent
  T->>T: toast (unless viewing that session)
  T->>DB: claim (focused Tab first, others after 1.5 s)
  DB-->>T: true for exactly one Tab: sound + system notification if in background
  F->>DB: update pushed_at only if unclaimed and unpushed (claim-or-push)
  F->>W: winner pushes to every subscribed browser
  W->>DB: delivered count, last_delivered_at; drop 404/410 subscriptions
```

- **Open Tab.** Every open Tab of the user watches `notifications.recent` (refetched through the invalidation feed) and acts only on rows that arrive while it is open. It shows a toast in the notifications Toaster (top right, newest on top, up to five, 8 s, fading in place) unless the user is looking at that session in a focused, visible Tab. The Tab then calls `notifications.claim`: one conditional `UPDATE … RETURNING`, so exactly one caller wins, and only while the notification is under 5 minutes old and was neither claimed nor pushed. The winner plays the category's sound when enabled and, when it is not the focused, visible Tab, shows a system notification through the service worker. A Tab without focus waits 1.5 s before claiming so a focused Tab wins. Claiming is what keeps a device from ringing twice.
- **Phone (planned).** The fallback will try a registered Expo phone before desktop push. No app or token storage exists yet; Settings shows a `Planned` row.
- **Desktop push.** Ten seconds after creation, the `notifications:push` job (`src/notifications/push.ts`) marks an unclaimed, unpushed notification pushed with one conditional update (so a retry or overlapping run never pushes twice) and sends it with the `web-push` library to the user's subscribed browsers, with a 1-hour TTL and high urgency for sessions and a 12-hour TTL and normal urgency for limits, and a 10 s timeout per request. Nothing is sent while Web Push is unconfigured or the user has no device. The payload carries id, kind, category, user, the sealed `{ keyId, box }` (base64url), the generic title/body, path and workspace, not title/body plaintext. The bundled service worker (`apps/web/src/notifications-sw.ts`) opens remembered device keys only for the matching recipient/identity and unexpired idle policy. Locked, password-required, signed-out, stale and malformed payloads show generic text. Subscriptions returning 404/410 are removed; other failures are logged and not retried.

A toast is a round card (`components/notifications/notification-toast.tsx`): category tile, title, and up to two lines of body. Clicking the card opens its target and dismisses it; the X on its top-left corner (shown on hover or focus, always on touch screens) or a swipe only dismisses. Clicking a card, a system notification, or a pushed notification opens the session, or Gateway > Limits after switching to the notification's workspace (from a pushed notification that opens a new window, the current workspace is used). The service worker focuses an open Radium window and posts the target to it, or opens a new window.

### Sound

Each category has a short Web Audio cue (`components/notifications/notification-sounds.ts`), synthesized as soft bell-like notes (a few sine partials, a fast attack, a long decay, a low-pass filter, and a small synthetic reverb): a rising fifth for finished, two taps and a lift for attention, a falling minor third for failed, one low note for limits. Browsers allow audio only after a user gesture on the page, so a tab plays sounds once the user has clicked or typed in it since it loaded; a background tab with that activation still plays. Pushed notifications use the operating system's notification sound.

### Preferences And Devices

**Settings > Account > Notifications** (`components/notifications/notifications-panel.tsx`):

- **This device:** `System notifications` asks for the browser's notification permission (enabling it also subscribes to push when available). `Push while Radium is closed` subscribes or unsubscribes this browser (`Enable`, `Turn off`), or shows an `Unconfigured` tag when the deployment has no VAPID keys and `Unavailable` when the browser cannot receive push. `Send test` shows a toast, plays the attention cue, and shows a system notification locally.
- **Notify me about:** per category, a preview button for its sound, `Sound`, and `Notify` (create notifications at all, on every channel). Stored per user in `user_preferences.notifications` (`notifications.preferences`, `notifications.setPreference`, which merges one category in one statement); defaults are on, with sound for every category except limits.
- **Push devices:** every browser subscribed for the user (`notifications.devices`, without endpoints or keys), marked `This device` for the current one (by endpoint), with `Remove` (`notifications.unsubscribe`).

A browser profile receives pushes for whoever subscribed it last: signing in as another user re-registers the subscription. Signing out does not unsubscribe, but removes the remembered decryption record, so late pushes cannot reveal old content. Account switching removes the previous account's remembered keys.

### Data And Retention

- `notifications`: recipient, workspace, kind, optional chat, timestamps (`seen_at` = claimed, `pushed_at` = pushed, with devices/delivered counts) and a recipient-sealed box. Never stores title/body plaintext. Deleted with its chat; pruned after 7 days by the hourly `notifications:prune` task.
- `push_subscriptions`: user, endpoint, keys, browser label, `last_delivered_at`. Endpoints must be HTTPS URLs on a known push service (FCM, Mozilla autopush, WNS, APNs), because the server POSTs to them; at most 20 per user (counted under a per-user lock). Another user's subscribe moves the endpoint to the caller.

### Configuration

Web Push needs VAPID keys in the server environment (`packages/server/.env.example`); without them, Tabs and system notifications from open Tabs still work and Settings tags push `Unconfigured`. Both keys or neither.

```bash
bunx web-push generate-vapid-keys
# WEB_PUSH_VAPID_PUBLIC_KEY=<public key>
# WEB_PUSH_VAPID_PRIVATE_KEY=<private key>
# WEB_PUSH_SUBJECT=mailto:admin@example.com   # optional; defaults to SITE_URL
```

Push services require the subject to be a `mailto:` or `https:` URL. Changing the key pair invalidates every existing subscription; users enable push again. The service worker needs a secure context (HTTPS, or `localhost`); Safari delivers Web Push only to an installed web app.

`bun run --cwd apps/web build:notifications-sw` generates the ignored `public/notifications-sw.js`; Vite dev and build scripts invoke it automatically. Rebuild after changing worker or shared crypto sources, and deploy it with matching browser/backend code. Existing remembered records without the idle-policy field remain generic until a fresh unlock rewrites them.

## Limitations

- Toasts and sounds come only from open Radium Tabs; no in-app inbox lists past notifications.
- Session notifications cover the built-in agent's requests and ACP turns (finished, failed, waiting for approval or an answer, sent to the user who sent the prompt); Worker task progress does not notify.
- The Expo phone channel is planned.
- Push delivery is not retried after a non-404/410 failure.

## Verification

```bash
bun test src/notifications src/chats/turn.test.ts src/acp/acp.test.ts src/limits/limits.test.ts   # in packages/server
bun test src/lib/crypto/notification-content.test.ts   # in apps/web
```

`src/notifications/notifications.test.ts` exercises preferences, sealing under the AAD, recipient isolation, claims, the push fallback with a fake push service, subscriptions and retention; the producers are covered in `turn.test.ts`, `acp.test.ts` and `limits.test.ts`. Browser crypto tests cover recipient/workspace/row substitution. Delivery through a real push provider and the service worker were not exercised by these tests.
