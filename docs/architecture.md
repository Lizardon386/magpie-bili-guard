# magpie-bili-guard 架构

## 目标

把所有 bili 本地兼容性治理收敛到一个 Magpie 插件中，同时避免把插件写成不断膨胀的单体脚本。核心原则：

1. **一个插件维护所有 bili 补丁**；
2. **一个数据面端口**，不为每个问题新增代理层；
3. **一个运行时生命周期**，插件热重载不重复监听；
4. **补丁只表达业务差异**，传输、取消、背压、状态和恢复由公共层负责；
5. **关键路由失败不得静默降级到错误会话**。

## 分层

```text
index.mjs                 Magpie/OpenCode 插件入口
  └─ lib/runtime.mjs      全局单例、模式选择、配置更新、统一状态
       ├─ lib/watchdog.mjs    带外 bili 进程探测与 detached 拉起
       ├─ lib/proxy.mjs       带内 HTTP 传输与补丁管线
       │    └─ patches/index.mjs
       │         └─ patches/claude-subagent-isolation.mjs
       └─ lib/util.mjs        配置/原子写/回环探测/日志等公共能力

cli.mjs                   start / ensure / status / doctor / stop
session-start-hook.mjs    Claude SessionStart 接入与配置收敛
revert.mjs                直连回滚
```

### 入口层

`index.mjs` 只调用 `startPluginRuntime(options)` 并返回 `{}`。它不注册 provider、不持有业务状态，也不直接操作 HTTP。

### 运行时层

`lib/runtime.mjs` 负责：

- 用 `Symbol.for("magpie-bili-guard.runtime.v1")` 保存全局运行时 Promise；
- 并发插件加载共享同一个启动过程；
- 热重载时复用监听器、活动连接、补丁状态和看门狗；
- 发现健康的 standalone 实例时采用 external 模式，不重复开端口；
- 聚合 `/__bili-guard/status`；
- 关闭时释放看门狗、补丁和 HTTP 资源。

监听 host/port 与 stateDir 属于启动期参数，热更新不原地迁移；变更需重启运行时。看门狗周期、阈值和补丁开关可随配置更新。

### 传输层

`lib/proxy.mjs` 提供通用能力：

- 默认流式透传；只有匹配补丁且声明需要缓冲时才读取请求体；
- 请求补丁按注册顺序执行；
- SSE 响应逐块观察，不修改响应字节；
- JSON 响应仅在存在 JSON 观察器时缓冲；
- 上游 keep-alive、无请求超时、SSE 背压、客户端取消传播；
- 本地健康/状态端点与上游路径分离。

### 补丁层

补丁描述“针对某个 bili/客户端缺陷要做什么”，不实现 HTTP 服务器。当前唯一补丁：

`claude-subagent-isolation`

- `/v1/messages`：识别 Claude Code 子代理，派生稳定 `|sub:` 会话键；
- 响应观察：记录 SSE/JSON 中的 `tool_use.id` 与 witness；
- `/__bili/plugin/tool`：按持久化工具归属改写 `conversationId`。

### 看门狗层

看门狗仍是带外能力：只探测 TCP，只在连续明确 `ECONNREFUSED` 后拉起 bili。超时、未知错误或端口已监听均不触发重复实例。

## 运行模式与互斥

| 模式 | 启动者 | 用途 |
|---|---|---|
| plugin | Magpie Bun 插件宿主 | 主模式，随插件生命周期管理 |
| standalone | `cli.mjs start` / SessionStart ensure | Magpie 未运行或宿主退出后的恢复 |
| external adoption | 插件发现已有健康 standalone | 避免双实例，直接采用现有运行时 |

互斥依据不是“端口能连通”，而是 `/__bili-guard/health` 返回本插件服务身份。外来端口占用会被拒绝替换。

## 失败策略

| 场景 | 策略 | 原因 |
|---|---|---|
| 关键请求补丁异常 | 返回 400，不发往上游 | 防止错误会话路由污染主对话 |
| 非关键补丁异常 | 恢复该补丁执行前快照并继续 | 观测/增强能力不应阻断主链路 |
| 响应观察器异常 | 记录错误，响应继续透传 | 观察失败不应破坏模型输出 |
| 上游不可达 | 未发头返回 502；已发流则断开 | 保持 HTTP/SSE 语义 |
| ensure 失败 | SessionStart 保留 bili 直连兜底 | 不把客户端钉到不健康端口 |
| 外来端口占用 | 明确失败，不 kill | 避免误伤其他服务 |

当前子代理隔离补丁标记为 `critical: true`。未来纯日志、统计、提示增强类补丁应默认 fail-open。

## 状态与持久化

默认目录：`~/.cache/magpie/bili-guard/`

- `status.json`：看门狗心跳、端口状态、运行时摘要；原子写。
- `guard.log`：大小受限并轮转。
- `tool-map.journal.jsonl`：工具 ID/witness 追加日志；启动重建，超过 16 MB 压实。
- `tool-map.snapshot.jsonl`：关闭快照，便于人工检查。

内存映射有上限：工具 ID 默认 200,000；witness 默认 2 小时 TTL。旧 shim journal 只在默认状态目录首次缺失时复制导入，不删除旧文件。

## 安全与兼容边界

- 默认只绑定 `127.0.0.1`。
- 不修改 bili 安装目录，不改变 bili 版本指纹。
- 不修改模型选择、自动压缩开关或上游凭据。
- 不记录工具参数正文到普通日志；journal 只保存归属所需 ID/哈希。
- 已 DEAD 的历史 ref 不可由本插件恢复。
- Claude Code 子代理识别依赖当前 system prompt 结构；客户端升级后必须跑回归并按需更新补丁，而不是修改传输层。

## 性能边界

统一架构不会消除带内代理必然存在的回环转发与 JSON 解析成本，但避免每个补丁重复建代理。主对话不改写时转发原始请求字节；子代理改写才重新序列化。SSE 观察为增量解析，不缓冲完整流。上游连接使用 keep-alive 减少重复握手。

把补丁放进 Magpie 共享 Bun 宿主意味着大 JSON 解析与宿主共享事件循环；因此补丁必须避免无界缓冲、同步重计算和逐 token 全量 JSON.parse。未来重计算型补丁应限流、采样或移到受控后台任务，而不是阻塞请求路径。
