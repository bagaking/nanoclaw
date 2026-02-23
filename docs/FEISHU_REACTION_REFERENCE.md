# 飞书消息表情回复（Reaction）参考

更新时间：2026-02-19

## 1) NanoClaw 当前约定

在飞书通道中，NanoClaw 按以下阶段添加/移除消息表情：

1. 收到消息：添加 `FEISHU_REACTION_GET`（默认 `Get`）
2. 开始处理：添加 `FEISHU_REACTION_WORK`（默认 `STRIVE`）
3. 处理完成：添加 `FEISHU_REACTION_DONE`（默认 `DONE`），并移除 `WORK`

相关配置（`.env`）：

```env
FEISHU_REACTION_GET=Get
FEISHU_REACTION_WORK=STRIVE
FEISHU_REACTION_DONE=DONE
```

> 注意：`emoji_type` 存在大小写敏感且混合命名（例如 `Get`、`OnIt`、`Typing`、`ThumbsDown`），不要统一转大写。

## 2) 常用 emoji_type（状态类）

- 收到：`Get`（也可用 `GLANCE`）
- 处理中：`STRIVE`（也可用 `OnIt`、`Typing`）
- 完成：`DONE`
- 错误/失败：`ERROR`（可选，当前实现默认仍用 `DONE` 表示“已结束”）

## 3) API 速查

1. 添加表情
   - `POST /open-apis/im/v1/messages/:message_id/reactions`
2. 查询表情列表
   - `GET /open-apis/im/v1/messages/:message_id/reactions`
3. 删除表情
   - `DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id`

请求体（添加）示例：

```json
{
  "reaction_type": {
    "emoji_type": "Get"
  }
}
```

## 4) 常见错误排查

- `231001 reaction type is invalid`
  - `emoji_type` 不合法或大小写错误（尤其是 `Get`、`OnIt` 这类）
- `231002/231008 no permission`
  - 机器人不在该会话、或无消息表情权限
- `231003 message not found`
  - `message_id` 错误或消息已撤回
- `231017 not supported for this message type`
  - 目标消息类型不支持添加表情

## 5) 代码位置

- 飞书通道收消息并打“收到”表情：`src/channels/feishu.ts`
- 处理过程打“处理中/完成”表情：`src/index.ts`
- 表情配置与别名归一化：`src/config.ts`
