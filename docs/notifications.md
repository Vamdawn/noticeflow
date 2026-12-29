# Submission, status and retries

English | [简体中文](notifications.zh-CN.md)

Applies to Noticeflow 0.2.0 and later. Both tools use the existing OAuth scope `notification:submit`. Refresh the client's tool list after upgrading if it still shows only one tool.

## Save a request ID before sending

Generate a random UUID for each new notification. Save it with the exact arguments before calling `submit_notification`. This call sends a real notification. Generate your own ID and use a test group.

```json
{
  "requestId": "fa190bf3-c55c-4f19-a02f-6dea9f38b515",
  "topic": "build-failure",
  "title": "Build 42 failed",
  "content": "The **API** tests failed. Check the CI log before retrying."
}
```

`requestId` is case sensitive and accepts 1 to 128 characters. Start with an ASCII letter or digit. The remaining characters can also include dots, underscores, colons and hyphens. Avoid secrets, personal details and predictable IDs.

Retrying with the same OAuth client, ID, topic, title and content returns the original `notificationId` with `deduplicated: true`. The first acceptance returns `false`. Omitting `requestId` creates a new notification on each successful call.

## Decide what to do with the result

The tools return structured content and equivalent JSON text. Tool errors set `isError: true`. Automatically retry the operation only when `retryable: true`. A retry of a failed lookup repeats the lookup alone.

| Result | Next action |
| --- | --- |
| `accepted` | Save the notification ID. Use `check_status` for delivery progress. Do not resubmit. |
| `rejected` with `QUEUE_FULL` or `RATE_LIMITED` | For `retry`, wait at least `retryAfterSeconds` seconds and reuse the exact arguments. Cap retries and increase the delay after consecutive failures. |
| `rejected` with `INVALID_INPUT`, `UNKNOWN_TOPIC` or `UNSUPPORTED_CONTENT` | For `fix_request`, check the arguments, topic or content. |
| `rejected` with `REQUEST_ID_CONFLICT` | Another payload already uses that ID. Follow `check_status` to inspect the original. Only use a new ID for a separate notification. |
| Submission returned `unknown`, timed out, disconnected or produced no reliable tool result | Look up the original `requestId`. If neither ID is available, follow `contact_operator` before sending again. |

Check authorization first on HTTP 401 or 403. Only authenticated tool calls return business receipts. A rejection of one attempt cannot rule out an earlier successful submission.

## Check acceptance and delivery

Call the read-only tool `get_notification_status` with exactly one of `requestId` or `notificationId`. The saved ID works even when the original submission response was lost.

```json
{ "requestId": "fa190bf3-c55c-4f19-a02f-6dea9f38b515" }
```

`status: accepted` means the notification entered the queue. The `deliveries` object counts tasks in each state. The `deliveryStatus` field summarizes progress.

| Delivery status | Next action |
| --- | --- |
| `queued`, `sending`, `retrying` | For `wait`, allow at least `pollAfterSeconds` seconds before checking again. The worker handles delivery retries. |
| `delivered` | All robots acknowledged success. Follow `do_not_retry`. This does not indicate whether anyone read the message. |
| `failed`, `partial_failure` | Follow `contact_operator` to [inspect failed tasks](operations.md#inspect-and-retry-deliveries). Resubmitting the entire notification can duplicate successful deliveries. |
| `history_incomplete` | At least 90 days have passed since acceptance. Some records may have expired. Ask the operator to check. |

`status: not_found` means no receipt is visible. For `verify_request`, check the client, ID and submission time. For a recent timeout on the same service and client with no intervening restore or rollback, you can retry with the original ID and arguments. Otherwise consult the operator first.

## Scope and retention

Receipts are isolated by OAuth client ID. Connections sharing a client ID share this namespace. Lookups expose only the ID, progress, counts and advice. Older notifications lack client ownership metadata and remain available through the operator CLI.

Terminal tasks are retained for 90 days. When the last task expires, the service forgets the request ID. A restore rewinds state to the backup. Deduplication applies to retained queue entries. An interruption after a robot accepts a request but before the worker records the result can still cause duplicate delivery.
