# 提交、查询与重试

[English](notifications.md) | 简体中文

适用于 Noticeflow 0.2.0 及以后版本。两种工具都使用现有的 OAuth 权限 `notification:submit`。如果客户端只列出一个工具，升级服务后刷新工具列表。

## 提交前保存请求编号

每条新通知都生成一个随机 UUID，连同完整参数一起保存。向 `submit_notification` 传入以下参数会发送真实通知。请先换成自己的编号，在测试群验证。

```json
{
  "requestId": "fa190bf3-c55c-4f19-a02f-6dea9f38b515",
  "topic": "build-failure",
  "title": "Build 42 failed",
  "content": "The **API** tests failed. Check the CI log before retrying."
}
```

`requestId` 区分大小写，长度为 1 到 128 个字符，首字符为英文字母或数字，其余字符还可用点、下划线、冒号和连字符。不要使用密钥、个人信息或容易猜到的编号。

同一 OAuth 客户端用同一编号、同一主题、标题和正文重试，服务会返回原 `notificationId` 和 `deduplicated: true`。首次入队时该字段为 `false`。不传 `requestId` 时，每次成功提交都会新建通知。

## 根据返回值决定下一步

工具返回结构化结果和相同的 JSON 文本。工具错误带有 `isError: true`。只有 `retryable: true` 才建议自动重试本次操作，查询失败时也只重试查询。

| 收到的结果 | 下一步 |
| --- | --- |
| `accepted` | 已入队，保存通知编号。需要确认投递时按 `check_status` 查询。不要重新提交。 |
| `rejected`，`QUEUE_FULL` 或 `RATE_LIMITED` | 按 `retry` 至少等待 `retryAfterSeconds` 秒，用原参数重试。限制重试次数，连续失败时延长等待。 |
| `rejected`，`INVALID_INPUT`、`UNKNOWN_TOPIC` 或 `UNSUPPORTED_CONTENT` | 按 `fix_request` 检查参数、主题或内容。 |
| `rejected`，`REQUEST_ID_CONFLICT` | 该编号已有不同内容。按 `check_status` 核对原通知。仅在确实要发另一条通知时使用新编号。 |
| 提交返回 `unknown`、超时、连接中断或没有可靠的工具结果 | 用原 `requestId` 查询。没有任何编号时按 `contact_operator` 联系管理员，避免盲目重发。 |

收到 HTTP 401 或 403 时先检查授权。只有已认证的工具调用才有业务回执。一次明确的拒绝不能排除更早的调用已经成功。

## 查询入队和投递结果

调用只读工具 `get_notification_status`，传入 `requestId` 或 `notificationId`，二选一。即使首次提交响应丢失，也可以使用事先保存的编号。

```json
{ "requestId": "fa190bf3-c55c-4f19-a02f-6dea9f38b515" }
```

`status: accepted` 表示已入队。`deliveries` 列出各状态的任务数，`deliveryStatus` 表示总体进度。

| 投递进度 | 下一步 |
| --- | --- |
| `queued`、`sending`、`retrying` | 按 `wait` 至少等待 `pollAfterSeconds` 秒后再查询。服务负责投递重试。 |
| `delivered` | 全部机器人已确认请求成功。按 `do_not_retry` 结束，无法据此判断群成员是否已读。 |
| `failed`、`partial_failure` | 按 `contact_operator` 请管理员[检查失败任务](operations.zh-CN.md#查询和重试投递)。重新提交整条通知可能让已成功的群再收到一次。 |
| `history_incomplete` | 接收已满 90 天，部分记录可能已清理。请管理员核对。 |

`status: not_found` 只表示没有可见回执。按 `verify_request` 确认客户端、编号和提交时间。刚才发生超时，且确认使用同一客户端、同一服务、期间没有恢复或回滚时，可用原编号和原参数重试。其他情况先联系管理员。

## 范围与保留期

回执按 OAuth 客户端 ID 隔离，共享同一客户端 ID 的连接共用编号空间。查询只返回编号、进度、计数和操作建议。旧版通知缺少客户端归属信息，只能由管理员使用命令行查询。

终态任务保留 90 天。最后一条任务被清理后，服务不再记得这个编号。恢复备份会回退到备份时的状态。去重只覆盖仍有记录的入队操作。外部机器人已接收、服务尚未记录结果时发生中断，仍可能重复投递。
