# NanoClaw 工作原理详解

## 目录

1. [系统概览](#系统概览)
2. [启动流程](#启动流程)
3. [Channel 注册机制](#channel-注册机制)
4. [消息接收流程](#消息接收流程)
5. [Agent 执行任务](#agent-执行任务)
6. [消息发送流程](#消息发送流程)
7. [IPC 通信机制](#ipc-通信机制)
8. [定时任务调度](#定时任务调度)
9. [并发控制与队列](#并发控制与队列)
10. [安全模型](#安全模型)
11. [关键数据结构](#关键数据结构)

---

## 系统概览

NanoClaw 是一个单进程 Node.js 应用，架构如下：

```
消息源 (WhatsApp/Telegram/Slack/...)
    ↓ onMessage 回调
  SQLite 数据库 (store/messages.db)
    ↓ 轮询 (每 2 秒)
  消息循环 (startMessageLoop)
    ↓ 格式化为 XML
  容器 Agent (Docker/Apple Container 中的 Claude Agent SDK)
    ↓ stdout 标记提取
  输出路由 → Channel.sendMessage() → 用户
```

核心设计：**消息不是实时推送给 Agent 的**，而是先存入数据库，再由轮询循环批量取出、格式化后送入容器。这种 "存储-轮询" 模式解耦了消息接收和处理，使系统具备断线恢复和消息聚合能力。

---

## 启动流程

入口函数 `main()` 位于 `src/index.ts:701`，按以下顺序初始化：

| 步骤 | 函数                             | 文件:行号               | 说明                                                                                                                                                |
| ---- | -------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `ensureContainerSystemRunning()` | `index.ts:703`          | 检查 Docker/Apple Container 运行时是否就绪；清理上次崩溃遗留的孤儿容器                                                                              |
| 2    | `initDatabase()`                 | `db.ts:249`             | 打开/创建 SQLite，运行建表语句和增量迁移                                                                                                            |
| 3    | `loadState()`                    | `index.ts:186`          | 从数据库恢复内存状态：`lastTimestamp`（全局游标）、`lastAgentTimestamp`（每群组游标）、`sessions`（会话 ID 映射）、`registeredGroups`（注册群组表） |
| 4    | `startCredentialProxy()`         | `credential-proxy.ts`   | 启动 HTTP 代理服务器，容器通过它安全获取 API 密钥                                                                                                   |
| 5    | 注册关闭处理器                   | `index.ts:722-730`      | `SIGTERM/SIGINT` → 关闭代理、容器队列、断开所有 Channel                                                                                             |
| 6    | Channel 创建与连接               | `index.ts:737-787`      | 遍历已注册的 Channel 工厂，创建实例并调用 `connect()`                                                                                               |
| 7    | `startSchedulerLoop()`           | `task-scheduler.ts:343` | 启动定时任务调度器（每 60 秒轮询一次到期任务）                                                                                                      |
| 8    | `startIpcWatcher()`              | `ipc.ts:102`            | 启动 IPC 文件监听器（每 1 秒轮询容器写出的 JSON 文件）                                                                                              |
| 9    | `queue.setProcessMessagesFn()`   | `index.ts:832`          | 将 `processGroupMessages` 注入队列（延迟注入避免循环依赖）                                                                                          |
| 10   | `recoverPendingMessages()`       | `index.ts:665`          | 崩溃恢复：检查各群组是否有未处理的消息，入队处理                                                                                                    |
| 11   | `startMessageLoop()`             | `index.ts:546`          | 启动消息轮询主循环                                                                                                                                  |

---

## Channel 注册机制

### 自注册模式

Channel 使用"自注册工厂"模式——每个 Channel 模块在被 import 时，自动调用 `registerChannel()` 注册自己。

**核心文件：**

- `src/channels/registry.ts` — 全局注册表
- `src/channels/index.ts` — 自动导入桶文件
- `src/types.ts` — Channel 接口定义

### 注册表结构

```
模块级 Map<string, ChannelFactory>
  ├── "whatsapp" → whatsappFactory
  ├── "telegram" → telegramFactory
  └── "slack"    → slackFactory
```

### 关键函数

| 函数                             | 文件:行号        | 作用                              |
| -------------------------------- | ---------------- | --------------------------------- |
| `registerChannel(name, factory)` | `registry.ts:54` | 将 Channel 工厂函数注册到全局 Map |
| `getChannelFactory(name)`        | `registry.ts:59` | 按名称取回工厂函数                |
| `getRegisteredChannelNames()`    | `registry.ts:64` | 返回所有已注册的 Channel 名称     |

### 注册流程

```
1. src/index.ts 导入 './channels/index.js'      (侧效应导入)
        ↓
2. channels/index.ts 导入各 Channel 模块          (如 whatsapp.js, telegram.js)
        ↓
3. 每个 Channel 模块在顶层调用:
   registerChannel('whatsapp', (opts) => {
     // 检查环境变量是否配置
     // 返回 Channel 实例或 null
   })
        ↓
4. main() 中遍历 getRegisteredChannelNames()
        ↓
5. 对每个名称调用 getChannelFactory(name)
        ↓
6. 调用 factory(channelOpts) 得到 Channel 实例
        ↓
7. 调用 channel.connect() 建立连接
```

### Channel 接口 (`types.ts:158-172`)

每个 Channel 必须实现：

```typescript
interface Channel {
  name: string; // Channel 名称
  connect(): Promise<void>; // 建立连接
  sendMessage(jid: string, text: string): Promise<void>; // 发送消息
  isConnected(): boolean; // 连接状态
  ownsJid(jid: string): boolean; // 判断 JID 是否属于此 Channel
  disconnect(): Promise<void>; // 断开连接
  setTyping?(jid: string, isTyping: boolean): Promise<void>; // 可选：打字状态
  syncGroups?(force: boolean): Promise<void>; // 可选：同步群组列表
}
```

### ChannelOpts — 注入给工厂的依赖

工厂函数接收 `ChannelOpts`（`registry.ts:34-38`），包含三个回调：

| 回调                                        | 作用                                   |
| ------------------------------------------- | -------------------------------------- |
| `onMessage(chatJid, msg)`                   | 收到消息时调用，存入数据库             |
| `onChatMetadata(chatJid, timestamp, name?)` | 发现聊天/群组时调用，更新元数据        |
| `registeredGroups()`                        | 获取当前已注册群组（用于过滤无关消息） |

---

## 消息接收流程

消息从外部到达 Agent 的完整路径：

### 第一步：Channel 收到消息

Channel 适配器（如 WhatsApp）收到用户消息后：

1. 构造 `NewMessage` 对象（`types.ts:95-104`）
2. 调用 `onMessage(chatJid, msg)` 回调（定义在 `index.ts:738-757`）

### 第二步：安全检查与存储

`onMessage` 回调内部（`index.ts:738-757`）：

```
收到消息
  ↓
shouldDropMessage(chatJid, allowlistConfig)   → drop 模式？整条消息丢弃
  ↓
isSenderAllowed(chatJid, sender, config)      → 发送者在白名单中？
  ↓
storeMessage(msg)                             → 写入 SQLite messages 表
```

同时，Channel 调用 `onChatMetadata()` 更新 chats 表。

### 第三步：轮询循环检测新消息

`startMessageLoop()`（`index.ts:546-656`）是一个 `while(true)` 循环：

```
每 2 秒 (POLL_INTERVAL):
  ↓
getNewMessages(allJids, lastTimestamp, botName)    ← db.ts:471
  → SQL: 从 messages 表查询 timestamp > lastTimestamp 的非 bot 消息
  → 返回 { messages[], newTimestamp }
  ↓
更新 lastTimestamp = newTimestamp
  ↓
按 chat_jid 分组消息 → Map<chatJid, messages[]>
  ↓
对每个有新消息的群组:
  ├─ 非主群组：检查是否包含触发词 (@Andy)
  ├─ 检查 isTriggerAllowed() 发送者权限
  ├─ getMessagesSince(chatJid, lastAgentTimestamp[chatJid])  ← 获取完整待处理消息
  ├─ formatMessages(messages, TIMEZONE) → XML 格式
  ├─ 管道模式：queue.sendMessage() → 直接发给正在运行的容器
  └─ 队列模式：queue.enqueueMessageCheck() → 排队等待容器处理
```

### 第四步：处理群组消息

当 `GroupQueue` 分配到槽位后，调用 `processGroupMessages(chatJid)`（`index.ts:295-425`）：

```
processGroupMessages(chatJid)
  ↓
findChannel(channels, chatJid)           → 找到所属 Channel
  ↓
getMessagesSince(chatJid, lastAgentTimestamp)  → 获取所有未处理消息
  ↓
trigger 检查（非主群组）
  ↓
formatMessages(messages, TIMEZONE)       → 生成 XML prompt
  ↓
乐观推进 lastAgentTimestamp              → 标记为"已处理"
  ↓
runAgent(group, prompt, chatJid, callback)     → 启动容器
  ↓
出错且无输出时：回滚 lastAgentTimestamp  → 下次重试
```

### 双游标系统

系统使用两层时间戳游标：

| 游标                          | 作用                     | 更新时机                             |
| ----------------------------- | ------------------------ | ------------------------------------ |
| `lastTimestamp`               | 全局"已看到"游标         | 每次轮询后更新为最新消息时间戳       |
| `lastAgentTimestamp[chatJid]` | 每群组"Agent 已处理"游标 | Agent 开始处理时乐观推进；出错时回滚 |

这种设计的好处：`lastTimestamp` 确保消息不会被漏检；`lastAgentTimestamp` 确保 Agent 能看到完整上下文。

---

## Agent 执行任务

### 容器启动

`runContainerAgent()`（`container-runner.ts:408`）是 Agent 执行的核心：

```
runContainerAgent(group, input, onProcess, onOutput)
  ↓
resolveGroupFolderPath() + mkdirSync()     → 确保群组目录存在
  ↓
buildVolumeMounts(group, isMain)           → 构建挂载列表
  ↓
buildContainerArgs(mounts, containerName)  → 构建 docker/container run 参数
  ↓
spawn(CONTAINER_RUNTIME_BIN, args)         → 启动容器进程
  ↓
onProcess(container, containerName)        → 注册到 GroupQueue
  ↓
container.stdin.write(JSON.stringify(input)) → 通过 stdin 传入 prompt
container.stdin.end()
```

### 挂载策略（`buildVolumeMounts`，`container-runner.ts:133`）

| 群组类型 | 挂载内容                                                          |
| -------- | ----------------------------------------------------------------- |
| 主群组   | 项目根目录（只读）+ `.env` 被 `/dev/null` 遮蔽 + 群组目录（读写） |
| 非主群组 | 群组目录（读写）+ `groups/global/`（只读）                        |
| 所有群组 | `.claude/` 会话目录 + IPC 目录 + `agent-runner-src/`              |

### 输出提取

容器内的 Claude Agent 将结果写入 stdout，用特殊标记包裹：

```
---NANOCLAW_OUTPUT_START---
{"status":"success","result":"回复内容","newSessionId":"xxx"}
---NANOCLAW_OUTPUT_END---
```

`stdout.on('data')` 处理器（`container-runner.ts:487-543`）：

1. 在 `parseBuffer` 中累积数据
2. 搜索 `OUTPUT_START_MARKER` 和 `OUTPUT_END_MARKER`
3. 提取标记之间的 JSON，解析为 `ContainerOutput`
4. 调用 `onOutput(parsed)` 回调（顺序执行，通过 promise 链保证）
5. 重置超时计时器（防止正在工作的容器被杀死）

### 超时管理（`container-runner.ts:570-602`）

```
硬超时 = max(CONTAINER_TIMEOUT, IDLE_TIMEOUT + 30s)
  ↓
超时触发:
  ├─ exec(stopContainer(name))   → 先优雅停止
  ├─ 5 秒后 → SIGKILL 强制杀死
  ↓
容器 close 事件:
  ├─ 已有输出 → status: 'success'（视为空闲后被清理）
  └─ 无输出   → status: 'error'，error 包含 'timed out'
```

### ContainerOutput 结构

```typescript
interface ContainerOutput {
  status: 'success' | 'error';
  result?: string; // Agent 的回复文本
  newSessionId?: string; // 更新后的会话 ID（用于下次恢复上下文）
  error?: string; // 错误信息
}
```

---

## 消息发送流程

Agent 的回复从容器到达用户的路径：

### 流式回调路径（普通消息处理）

在 `processGroupMessages()` 的回调中（`index.ts:370-397`）：

```
容器 onOutput 回调
  ↓
raw.replace(/<internal>[\s\S]*?<\/internal>/g, '')  → 去除 internal 标签
  ↓
channel.sendMessage(chatJid, text)                  → 通过 Channel 发送给用户
```

### 格式化函数

| 函数                                 | 文件:行号       | 作用                                      |
| ------------------------------------ | --------------- | ----------------------------------------- |
| `formatMessages(msgs, tz)`           | `router.ts:57`  | 入站：`NewMessage[]` → XML 字符串         |
| `escapeXml(s)`                       | `router.ts:34`  | XML 特殊字符转义（`& < > "`）             |
| `stripInternalTags(text)`            | `router.ts:79`  | 移除 `<internal>...</internal>` 标签      |
| `formatOutbound(rawText)`            | `router.ts:90`  | 出站：去除 internal 标签，空则返回 `""`   |
| `routeOutbound(channels, jid, text)` | `router.ts:104` | 找到拥有此 JID 的已连接 Channel 并发送    |
| `findChannel(channels, jid)`         | `router.ts:120` | 找到拥有此 JID 的 Channel（不要求已连接） |

### XML 格式示例

`formatMessages()` 生成的 prompt 格式：

```xml
<context timezone="Asia/Shanghai" />
<messages>
<message sender="Alice" time="Jan 1, 2024, 2:30 PM">你好</message>
<message sender="Bob" time="Jan 1, 2024, 2:31 PM">@Andy 帮我查下天气</message>
</messages>
```

---

## IPC 通信机制

IPC 是容器与宿主之间的**基于文件的双向通信**。

### 目录结构

```
DATA_DIR/ipc/{groupFolder}/
  ├── input/       ← 宿主 → 容器（新消息、关闭信号）
  ├── messages/    ← 容器 → 宿主（发送消息请求）
  ├── tasks/       ← 容器 → 宿主（任务管理请求）
  └── errors/      ← 处理失败的文件移到这里
```

### 宿主 → 容器

| 操作     | 函数                       | 文件:行号            | 机制                                         |
| -------- | -------------------------- | -------------------- | -------------------------------------------- |
| 发送消息 | `GroupQueue.sendMessage()` | `group-queue.ts:265` | 写 `{type:'message', text}` JSON 到 `input/` |
| 关闭容器 | `GroupQueue.closeStdin()`  | `group-queue.ts:297` | 写空 `_close` 哨兵文件到 `input/`            |

两者都使用**原子写入**：先写 `.tmp` 临时文件，再 `rename` 到最终路径，避免容器读到半写的文件。

### 容器 → 宿主

`startIpcWatcher()`（`ipc.ts:102`）每 1 秒轮询一次 `DATA_DIR/ipc/` 下所有群组的 `messages/` 和 `tasks/` 目录：

**消息文件处理**（`ipc.ts:147-198`）：

```
读取 messages/*.json
  ↓
授权检查: isMain || (targetGroup.folder === sourceGroup)
  ↓
调用 deps.sendMessage(chatJid, text)
  ↓
成功 → 删除文件
失败 → 移到 errors/
```

**任务文件处理**（`ipc.ts:200-233`）：

```
读取 tasks/*.json
  ↓
调用 processTaskIpc(data, sourceGroup, isMain, deps)
  ↓
成功 → 删除文件
失败 → 移到 errors/
```

### processTaskIpc 支持的操作

`processTaskIpc()`（`ipc.ts:257`）根据 `data.type` 分发：

| 操作类型         | 行号    | 说明         | 权限                     |
| ---------------- | ------- | ------------ | ------------------------ |
| `schedule_task`  | 293-391 | 创建定时任务 | 非主群组只能为自己创建   |
| `pause_task`     | 398-414 | 暂停任务     | 非主群组只能暂停自己的   |
| `resume_task`    | 419-435 | 恢复任务     | 非主群组只能恢复自己的   |
| `cancel_task`    | 440-456 | 删除任务     | 非主群组只能删除自己的   |
| `update_task`    | 464-526 | 更新任务参数 | 非主群组只能更新自己的   |
| `refresh_groups` | 534-556 | 刷新群组列表 | 仅主群组                 |
| `register_group` | 567-600 | 注册新群组   | 仅主群组，且验证路径安全 |

---

## 定时任务调度

### 调度循环

`startSchedulerLoop()`（`task-scheduler.ts:343`）每 60 秒：

```
loop():
  ↓
getDueTasks()                  → SQL: WHERE status='active' AND next_run <= now
  ↓
对每个到期任务:
  ├─ getTaskById() 双重检查状态（可能被 IPC 暂停/取消了）
  └─ queue.enqueueTask(chatJid, taskId, () => runTask(task, deps))
  ↓
setTimeout(loop, 60000)        → 60 秒后再次检查
```

### 任务执行

`runTask()`（`task-scheduler.ts:151`）：

```
runTask(task, deps)
  ↓
验证群组文件夹路径合法性
  ↓
查找 RegisteredGroup（按 folder 匹配）
  ↓
writeTasksSnapshot()            → 写入任务快照供 Agent 参考
  ↓
runContainerAgent(group, input) → 启动容器
  ├─ input.isScheduledTask = true
  ├─ sessionId: context_mode='group' 时复用群组会话
  └─ onOutput: 发送结果给用户，10 秒后关闭容器
  ↓
logTaskRun()                    → 记录执行日志到 task_run_logs 表
  ↓
computeNextRun(task)            → 计算下次运行时间
  ↓
updateTaskAfterRun()            → 更新任务的 next_run 和 last_run
```

### 调度类型

| 类型       | `computeNextRun` 逻辑（`task-scheduler.ts:70`）             |
| ---------- | ----------------------------------------------------------- |
| `once`     | 返回 `null`（执行一次后完成）                               |
| `cron`     | 用 `cron-parser` 解析表达式，取 `.next().toISOString()`     |
| `interval` | 防漂移：从上次 `next_run` 锚点加 interval，跳过已错过的周期 |

---

## 并发控制与队列

`GroupQueue`（`group-queue.ts`）管理容器的并发执行：

### 核心规则

1. **每群组互斥**：同一群组同时只有一个容器在运行
2. **全局并发限制**：总活跃容器数 ≤ `MAX_CONCURRENT_CONTAINERS`
3. **任务优先**：同一群组有待处理的任务和消息时，任务先执行
4. **失败重试**：指数退避（5s → 10s → 20s → 40s → 80s），最多 5 次
5. **任务去重**：调度器重复入队同一运行中的任务时静默忽略

### 核心方法

| 方法                                              | 行号 | 作用                                 |
| ------------------------------------------------- | ---- | ------------------------------------ |
| `enqueueMessageCheck(groupJid)`                   | 130  | 入队消息检查请求                     |
| `enqueueTask(groupJid, taskId, fn)`               | 174  | 入队任务（含去重和空闲抢占）         |
| `setProcessMessagesFn(fn)`                        | 125  | 注入消息处理函数                     |
| `registerProcess(jid, proc, containerId, folder)` | 242  | 关联容器进程与群组                   |
| `sendMessage(groupJid, text)`                     | 265  | 向运行中的容器发送新消息（管道模式） |
| `notifyIdle(groupJid)`                            | 310  | 标记容器为空闲状态                   |
| `shutdown(timeout)`                               | 345  | 优雅关闭（等待活跃容器完成）         |

### 空闲抢占机制

```
容器处理完消息后进入空闲等待（等新消息）
  ↓
notifyIdle(groupJid)      → 标记 idleWaiting = true
  ↓
如果有待处理的任务:
  closeStdin(groupJid)    → 写 _close 文件，容器优雅退出
  → 容器退出后 drainGroup() 启动任务
  ↓
如果收到新消息:
  sendMessage(groupJid)   → 重置 idleWaiting = false
  → 容器继续处理新消息（管道模式）
```

### 执行优先级

`drainGroup()`（`group-queue.ts:442`）在容器退出后决定下一步：

```
容器退出
  ↓
1. 有待处理任务？ → pendingTasks.shift() → runTask()
2. 有待处理消息？ → runForGroup() → processGroupMessages()
3. 都没有？      → drainWaiting() → 把槽位让给其他等待的群组
```

---

## 安全模型

### 权限等级

| 等级                 | 容器看到什么                         | 能做什么                                           |
| -------------------- | ------------------------------------ | -------------------------------------------------- |
| 主群组 (isMain=true) | 项目根目录（只读）、所有群组任务快照 | 跨群组发消息、管理所有任务、注册群组、刷新群组列表 |
| 非主群组             | 仅自己的群组目录 + `groups/global/`  | 只能操作自己的资源                                 |

### 安全防线

1. **`.env` 遮蔽**：容器中 `.env` 被 `/dev/null` 挂载覆盖，API 密钥通过 HTTP 代理获取
2. **挂载验证**：`validateAdditionalMounts()`（`mount-security.ts`）阻止路径遍历攻击
3. **IPC 授权**：每个 IPC 操作都检查 `isMain || (task.group_folder === sourceGroup)`
4. **文件夹路径验证**：`isValidGroupFolder()`（`group-folder.ts`）拒绝含 `..`、`/` 等危险字符的路径
5. **register_group 防御**：即使通过 IPC 传入 `isMain: true`，也会被强制忽略（`ipc.ts:585-586`）

---

## 关键数据结构

### SQLite 表

| 表                  | 主要字段                                                                                          | 用途                                     |
| ------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `messages`          | id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message                 | 消息存储                                 |
| `chats`             | jid, name, last_message_time                                                                      | 聊天/群组元数据                          |
| `registered_groups` | jid, name, folder, trigger, added_at, is_main, require_trigger                                    | 已注册群组                               |
| `tasks`             | id, group_folder, chat_jid, prompt, schedule_type, schedule_value, context_mode, next_run, status | 定时任务                                 |
| `task_run_logs`     | task_id, started_at, finished_at, status, error                                                   | 任务执行日志                             |
| `state`             | key, value                                                                                        | 持久化状态（lastTimestamp, sessions 等） |

### 内存状态变量（`index.ts:148-179`）

| 变量                 | 类型                              | 用途                        |
| -------------------- | --------------------------------- | --------------------------- |
| `lastTimestamp`      | `string`                          | 全局"已看到"游标            |
| `lastAgentTimestamp` | `Record<string, string>`          | 每群组"Agent 已处理"游标    |
| `sessions`           | `Record<string, string>`          | 群组文件夹 → Claude 会话 ID |
| `registeredGroups`   | `Record<string, RegisteredGroup>` | JID → 群组注册信息          |
| `channels`           | `Channel[]`                       | 活跃的 Channel 实例         |
| `queue`              | `GroupQueue`                      | 并发控制队列                |

---

## 完整消息处理时序

将以上所有流程串联，一条用户消息的完整生命周期：

```
1. 用户在 WhatsApp 群组发送 "@Andy 今天天气怎样"
        ↓
2. WhatsApp Channel 适配器收到消息
   → 构造 NewMessage { sender_name: "Alice", content: "@Andy 今天天气怎样", ... }
   → 调用 onMessage(chatJid, msg)
        ↓
3. onMessage 回调:
   → shouldDropMessage() ← 检查 drop 模式
   → isSenderAllowed()   ← 检查发送者白名单
   → storeMessage(msg)   ← 写入 SQLite
        ↓
4. startMessageLoop() 轮询 (每 2 秒):
   → getNewMessages() 发现新消息
   → 更新 lastTimestamp
   → 检测到 @Andy 触发词
   → isTriggerAllowed() 通过
   → getMessagesSince() 获取完整待处理消息
   → formatMessages() 生成 XML prompt
   → queue.enqueueMessageCheck(chatJid)
        ↓
5. GroupQueue 分配槽位:
   → processGroupMessages(chatJid)
   → formatMessages() 生成最终 prompt
   → 乐观推进 lastAgentTimestamp
        ↓
6. runContainerAgent():
   → buildVolumeMounts()    ← 构建挂载
   → spawn(docker, args)    ← 启动容器
   → stdin.write(prompt)    ← 传入 prompt
   → 等待 stdout 标记输出
        ↓
7. 容器内 Claude Agent SDK 处理 prompt:
   → 读取 CLAUDE.md 获取群组记忆
   → 可能使用工具（浏览器、文件操作等）
   → 写出结果到 stdout（标记包裹）
   → 可能通过 IPC 写文件创建定时任务
        ↓
8. 宿主检测到 stdout 标记:
   → 解析 ContainerOutput JSON
   → onOutput 回调触发
   → stripInternalTags()  ← 去除内部标签
   → channel.sendMessage(chatJid, text) ← 发送给用户
        ↓
9. 用户在 WhatsApp 看到 Agent 的回复
```
