# Local HTTP API

The default listener is `127.0.0.1:4310`. Every `/v1` route except
`POST /v1/sessions` requires `Authorization: Bearer <BY_HUMAN_API_TOKEN>` or a
browser session cookie (below). The server token is independent of the OpenAI
login; it never travels to OpenAI. Responses use `Cache-Control: no-store`. The
same server serves an embedded [browser client](web-chat.md) at `/`, with local
CSS/JavaScript assets. This slice has no browser CORS policy, public TLS
endpoint or device pairing UI.

| Method | Route | Result |
| --- | --- | --- |
| GET | `/health` | Minimal PostgreSQL readiness; no authentication required |
| POST | `/v1/sessions` | Exchange `{"token":"..."}` for a browser session cookie |
| GET | `/v1/session` | Current credentials: `method` is `browser` or `bearer`, with the session's `expires_at` |
| POST | `/v1/passgrant` | [Owner panel](passgrant.md) commands, browser session and configured origin only |
| DELETE | `/v1/session` | End the current browser session |
| POST | `/v1/conversations` | Create with `{}` for an automatic title or `{"title":"..."}` for an explicit title |
| GET | `/v1/conversations` | 100 conversations with the latest activity, and `has_more` |
| GET | `/v1/conversations/search?q=...` | Conversations whose title or messages contain the text |
| GET | `/v1/conversations/{id}` | Conversation, latest chat messages and public run states |
| PATCH | `/v1/conversations/{id}` | Rename with `{"title":"..."}` |
| DELETE | `/v1/conversations/{id}` | Permanently delete the conversation and its records |
| GET | `/v1/conversations/{id}/snapshot` | Browser view with a bounded window of public runs |
| POST | `/v1/conversations/{id}/runs` | Submit `{"message":"...","idempotency_key":"..."}` |
| GET | `/v1/runs/{id}` | Public run state and settled text |
| POST | `/v1/runs/{id}/cancel` | Request Stop; repeated requests are safe |
| GET | `/v1/runs/{id}/review` | Explicit owner inspection of run and tool records |
| POST | `/v1/runs/{id}/resolve` | Acknowledge uncertain work with a note; never replay |
| GET | `/v1/runs/{id}/events` | Durable server-sent events |

A new submission returns `202` with its run ID. An exact retry of the same key
and text returns the same run with `200`. Changing the text behind that key, or
starting distinct work while the conversation has queued/running/unreviewed uncertain work,
returns `409`. A missing resource returns `404`.

Conversations created without a title start as `新しい会話`. When the first
message is accepted, the server saves a short title derived from that message
in the same transaction. The submission response includes `conversation_title`
on both acceptance and exact retry. Existing conversations and explicitly
supplied titles retain their names.

Conversations carry `last_activity_at`: the creation time, raised to each newly
accepted run's `created_at`. Exact retries, Stop, finished replies, renames and
reviews do not change it. The list is ordered by it, newest first.

The list adds `has_more: true` when older conversations exist beyond those 100.
Search finds them.

`GET /v1/conversations/search` takes exactly one `q` (1 to 100 characters
after trimming, at most 400 bytes, no NUL); any other parameter returns `400`.
It matches titles, your messages and reply text as a case-insensitive
substring, so one- or two-character Japanese queries work and `%`, `_` and `\`
are ordinary characters. Tool arguments and results, reasoning, events and
review notes are never searched. The response lists up to 50 conversations in
list order as `{"conversations":[...],"truncated":bool}`. Each item has the
conversation fields and `match`: `null` for a title-only match, otherwise the
newest matching message as `{"run_id","role":"user"|"assistant","snippet"}`.
The snippet is plain text of at most 121 characters around the match, with
whitespace collapsed and `…` where it was cut. A reply is searchable once its
run settles. A search that exceeds 3 seconds returns `503`.

`PATCH` takes exactly `{"title":"..."}` (1 to 200 characters after trimming)
and returns `200` with the conversation, `400` for an invalid title, `404` for
a missing conversation or `422` for other fields. A manual title turns off the
automatic title, whichever commits first.

`DELETE` returns `204` after removing the conversation with its runs, events
and tool records in one transaction. It returns `409` while the conversation
has queued or running work or an unreviewed uncertain run, and `404` when the
conversation does not exist. Deletion cannot be undone. Afterwards its runs
and events return `404`.

For SSE, preserve each integer `id` and reconnect to the **same run** with
`Last-Event-ID`. Events are replayed from PostgreSQL; closing the stream does not
cancel execution. Event names include `run.queued`, `run.running`, `model_started`,
`text_delta`, `tool.started`, `tool.completed`, `model.usage` and `run.finished`.
With passgrant enabled, browser session status includes `passgrant_origin`.
The `mcp.authorizing` event has an empty object payload and precedes a protected
MCP dispatch reservation. If the grant expires during the commit,
`mcp.not_sent` records the abandoned call ID and the unsent reservation is
removed. A denied call ends with `MCP_NOT_AUTHORIZED`.
The `text_delta` payload contains `{"delta":"..."}`. `tool.started` contains
`{"call_id":"...","name":"..."}` and `tool.completed` contains `{"call_id":"..."}`.
OpenAI's hosted web search reports the same two events: `tool.started` carries
`name` set to `web_search` and its search ID as `call_id`, while `tool.completed`
carries only that `call_id`, so match a completion to its start by `call_id`.
The search runs at OpenAI, so it has no tool record in `/review` and cannot leave
an unknown tool outcome. Use the settled run state after completion rather than
treating partial output as a successful reply.
Canonical reasoning and tool arguments/results are not chat messages and are
omitted from public run/history responses.

Only the latest 100 runs are projected into conversation history in this slice;
pagination is not implemented. Message input is limited to 24 KiB at the API.
The browser snapshot includes only `conversation`, `runs` (newest first), and
`older_runs_omitted`. It keeps a contiguous window of at most 100 runs within
8 MiB of serialized JSON, including escaped text. Omitted history stays stored.
Canonical context exceeding 256 completed turns or 2 MiB fails explicitly with
`CONTEXT_LIMIT_REACHED`; compaction is not implemented yet.

## Browser sessions

`POST /v1/sessions` compares the submitted token with the server token in
constant time and, on success, returns `200 {"expires_at":...}` with
`Set-Cookie: by_human_session=<random>; Path=/; HttpOnly; SameSite=Strict;
Max-Age=34560000`. The cookie holds 32 random bytes, not the token, and
PostgreSQL stores only SHA-256 hashes. A wrong token returns `401` without a
cookie.

- The request must carry exactly one `Origin` that matches the page's own
  loopback address (`http://127.0.0.1:<port>` or `http://localhost:<port>` for
  the bound listener) or `BY_HUMAN_PUBLIC_ORIGIN`; anything else returns `403`.
  `BY_HUMAN_PUBLIC_ORIGIN` is one exact `https://` origin, such as Tailscale
  Serve's `https://<machine>.<tailnet>.ts.net`, that proxies to a loopback
  listener; it is ignored for other listeners. Cookies set for an `https`
  origin, including the expired one from sign-out, carry `Secure`.
- A cookie-authenticated request other than `GET`/`HEAD` must carry the same
  kind of allowed `Origin`, or it returns `403`. Bearer requests do not need one.
- A request with an `Authorization` header is judged only as bearer; an invalid
  bearer never falls back to the cookie. Missing, duplicate or malformed session
  cookies return `401`.
- A session ends 30 days after its last recorded use. Use is recorded at most
  once per hour, so a session can end up to an hour earlier; the cookie itself
  lasts at most 400 days. `DELETE /v1/session` returns `204` and expires the
  cookie.
- Each session records a fingerprint of the server token. Rotating
  `BY_HUMAN_API_TOKEN` ends every browser session, and at start-up the server
  revokes sessions issued under any other token, so restoring an earlier token
  does not revive them.

## Stop and recovery

Stopping a queued run cancels it before dispatch. Stopping an active run requests
cancellation and checks it before the next model request or tool. A tool receipt
that already happened is preserved. A server crash or an outcome that cannot be
confirmed becomes `uncertain`, never a permission to replay an external action.
The conversation is blocked until the owner explicitly reviews that outcome.
Other conversations can still run.

`GET /v1/runs/{id}/review` returns `{run, tools}`. Unlike ordinary chat/history,
this explicit inspection endpoint includes recorded tool arguments and outputs.
It still excludes raw provider reasoning/items. Treat tool text as untrusted.

To allow new work after reviewing an uncertain run, submit
`{"note":"...","expected_event_seq":N,"acknowledge_unknown":true}` to `/resolve`.
The note is required (up to 4096 UTF-8 bytes); `N` is the inspected run's event
sequence. Only uncertain runs can be reviewed. A stale sequence or different
repeat returns `409`; an exact repeat returns the same review. Unknown fields
and missing/false acknowledgment are rejected. The transaction records the note,
`reviewed_at` and a `run.reviewed` event before releasing the conversation gate.
The run status remains `uncertain`, and its error, output, tool intents and actual
receipts are preserved. No tool executes and no successful receipt is invented.
Public run responses include `reviewed_at`, `review_note` and the owner's
`idempotency_key`, enabling exact client matching after a lost acknowledgment.
The next message sees the reviewed request and note as user context, with an
explicit non-replay warning, rather than incomplete canonical tool items.

One backend owns dispatch for a database/schema. Startup refuses a second owner.
Database-ownership loss stops dispatch; readiness loss terminates the server.
Queued work can resume after restart, while interrupted active work is marked
uncertain. This does not claim exactly-once execution of arbitrary external work.

## 日本語

`/v1`には、OpenAIの認証とは別のサーバー用Bearerトークンが必要です。
送信時に作った`idempotency_key`は再試行でも再利用してください。
同じキーで本文を変更すると`409`になります。
SSEの接続を閉じても実行は止まりません。停止には`/cancel`を使います。
OpenAIのWeb検索の進捗は`tool.started`（`name`は`web_search`）と`tool.completed`で
通知します。`tool.completed`には`call_id`しか含まれないため、`call_id`で開始と
対応付けてください。検索はOpenAI側で実行されるため、ツールの実行記録は作りません。
会話は`PATCH`で名前を変更でき、`DELETE`で完全に削除できます。
`/v1/conversations/search?q=`はタイトルとメッセージ本文を部分一致で検索します。
実行中または確認待ちの処理がある会話の削除は`409`になります。

再起動時、処理中だった実行は結果未確認の`uncertain`として残し、自動再実行しません。
実行記録を確認してメモと明示的な確認操作を残すと、同じ会話を続けられます。
古い実行の結果を成功扱いに変更したり、自動で再実行したりはしません。
履歴ページング、長い会話の圧縮は未実装です。
PostgreSQLと合成モデルを使う契約テストは、実際のOpenAI接続や利用者の実機確認とは区別します。
