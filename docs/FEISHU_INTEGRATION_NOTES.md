# 飞书接入现状与多 Client 行为分析

更新时间：2026-02-17

## 1. 参考文档关键信息（飞书服务端 SDK 概述）

结合你提供的文档，当前和本项目相关的关键点是：

1. SDK 内置了事件长连接能力（WebSocket），可直接接收事件推送。
2. SDK 提供结构化 API 入参和类型系统，减少手写请求负担。
3. SDK 托管 `tenant_access_token` 生命周期（不托管 `user_access_token`）。
4. 长连接模式的注意事项：
   - 事件处理应在 3 秒内完成，否则会触发超时重推。
   - 消息推送是集群模式，不广播；同一应用部署多个客户端时，单条消息只会随机发到其中一个客户端。
   - 长连接仅支持事件订阅，不支持回调订阅。

代码佐证（SDK 自带文档）：`node_modules/@larksuiteoapi/node-sdk/README.zh.md:537`、`node_modules/@larksuiteoapi/node-sdk/README.zh.md:549`、`node_modules/@larksuiteoapi/node-sdk/README.zh.md:550`。

## 2. 当前项目飞书接入方式（代码现状）

### 2.1 通道选择

项目当前运行时只会启用一个通道，由 `NANOCLAW_CHANNEL` 决定：`whatsapp` / `telegram` / `feishu` 三选一。

- `src/config.ts:68`
- `src/index.ts:470`
- `src/index.ts:474`

### 2.2 飞书通道实现

当前飞书实现位于 `src/channels/feishu.ts`，核心逻辑：

1. 创建 `Client`（调用 OpenAPI）与 `WSClient`（长连接收事件）。
2. 注册事件 `im.message.receive_v1`。
3. 收到消息后写入本地数据库（通过回调 `onMessage` / `onChatMetadata`）。
4. 发送消息调用 `client.im.message.create`。

关键位置：

- `src/channels/feishu.ts:42`
- `src/channels/feishu.ts:48`
- `src/channels/feishu.ts:55`
- `src/channels/feishu.ts:85`
- `src/channels/feishu.ts:110`

### 2.3 本地持久化与去重

消息表主键是 `(id, chat_jid)`，写入是 `INSERT OR REPLACE`，同一消息 ID 重推时会覆盖而不是新增重复行。

- `src/db.ts:26`
- `src/db.ts:209`

## 3. “多个 client 链接上来”会怎么样

这里分三种场景：

### 场景 A：同一个飞书应用被部署为多个 NanoClaw 实例（每个实例都连 WS）

结论：**事件会被随机分配到某一个实例，不会广播给所有实例。**

直接影响：

1. 每个实例只看到部分消息，状态会分裂（本项目是本地 SQLite + 本地会话）。
2. 如果实例之间不共享 `store/messages.db`、`groups/*`、session 状态，回复上下文会不一致。
3. 若某实例处理超时或抛错，可能触发重推，事件可能再次被某实例消费（至少一次语义）。

依据：`node_modules/@larksuiteoapi/node-sdk/README.zh.md:549`、`node_modules/@larksuiteoapi/node-sdk/README.zh.md:550`。

### 场景 B：单实例下有多个聊天 client/会话同时发消息

结论：**可以接收，但处理是“入库后轮询 + 队列化”模型。**

1. 飞书事件回调直接写库。
2. 主循环按轮询窗口取消息，再按群/会话分组。
3. 组内串行、全局受并发限制。

依据：`src/channels/feishu.ts:55`、`src/index.ts:306`、`src/index.ts:327`、`src/group-queue.ts`。

### 场景 C：同一进程里出现多个 WS 连接（重复 connect / 未正确 close）

结论：**当前实现有风险点。**

1. `disconnect()` 只改 `connected=false`，没有显式 `wsClient.close()`。
2. 如果未来出现重复初始化或热重连不当，可能留下额外连接/重连任务。

依据：`src/channels/feishu.ts:138`、`node_modules/@larksuiteoapi/node-sdk/lib/index.js:85594`。

## 4. 现状风险（与多 Client 问题强相关）

1. `main()` 里定义了局部 `channel`，遮蔽了全局 `channel`，`processGroupMessages()` 读取全局变量时可能是 `undefined`。
   - `src/index.ts:54`
   - `src/index.ts:174`
   - `src/index.ts:472`

2. 发送消息固定 `receive_id_type: 'open_id'`，但入站使用 `chat_id`，JID 类型不一致时会导致发送失败入队。
   - `src/channels/feishu.ts:56`
   - `src/channels/feishu.ts:112`

3. `wsClient.start(...)` 后立刻标记 `connected = true`，未等待真实建连完成。
   - `src/channels/feishu.ts:85`
   - `src/channels/feishu.ts:87`

4. 入站消息内容直接 `JSON.parse(data.message.content).text`，未按 `msg_type` 做健壮处理；异常会导致 SDK 回包 500，可能触发重推。
   - `src/channels/feishu.ts:57`
   - `node_modules/@larksuiteoapi/node-sdk/lib/index.js:85566`

## 5. 建议（按优先级）

1. **先修正确性**
   - 消除 `channel` 变量遮蔽，统一使用同一实例引用。
   - 按 JID 类型动态选择 `receive_id_type`（至少区分 `chat_id` / `open_id`）。
   - `disconnect()` 时调用 `wsClient.close()`。

2. **再做多实例策略**
   - 若需要多实例，必须引入共享状态（DB + session）与幂等消费策略（以 `message_id` 为键）。
   - 增加“单活实例”机制（leader election / 分布式锁），避免上下文分裂。

3. **提高事件处理鲁棒性**
   - 按 `msg_type` 分支解析，文本外类型做降级处理，避免抛错导致重推。
   - 增加飞书通道集成测试（至少覆盖：群消息、私聊消息、重推去重、重连）。

## 6. 相关设计文档

多实例/多 client 生产化方案见：`docs/FEISHU_MULTI_INSTANCE_DESIGN.md`。
