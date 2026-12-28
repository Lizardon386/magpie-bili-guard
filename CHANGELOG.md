# Changelog

## 0.2.0 - 2026-12-28

- 将独立 `bili-subagent-shim` 的 Claude Code 子代理会话隔离与 MCP 工具归属路由并入本插件，统一为单插件、单端口、单状态目录。
- 重构为分层架构：`index.mjs` 插件入口、`lib/runtime.mjs` 生命周期、`lib/proxy.mjs` HTTP 传输、`lib/watchdog.mjs` 进程看门狗、`patches/` 补丁注册表。
- 新增 plugin / standalone / external-adoption 三种运行模式；通过全局单例和健康端点避免热重载或恢复启动造成双实例。
- 新增 `cli.mjs ensure|start|status|doctor|stop|version` 与统一 `session-start-hook.mjs`、`revert.mjs`。
- SessionStart 同时收敛 `ANTHROPIC_BASE_URL` 与 `BILI_MCP_PROXY`，使用稳定 `--magpie-bili-guard` 钩子标记识别自身（不依赖安装目录名），清理旧 shim/重复 bili 原生钩子，保留无关钩子；ensure 失败时保留直连兜底。
- 本地健康探测改用直接回环 HTTP，不依赖 Node/Bun 的全局 fetch 或代理环境。
- 工具归属 journal 迁移到 `~/.cache/magpie/bili-guard/`，首次启动非破坏性导入旧 shim journal。
- HTTP 上游连接改为 keep-alive agent；保留无请求超时、SSE 背压、客户端取消传播和响应字节透传。
- 测试扩展为 22 项，并在 Node 22 与 Magpie Bun 1.5.0 下验证：12 项流量回归、6 项生命周期、1 项看门狗、2 项 SessionStart、1 项回滚。
- 新增架构文档与补丁开发规范，后续 bili 兼容性问题按标准补丁接口追加，不再新增独立代理形态。

## 0.1.0

- 初始后台看门狗：探测 bili lane 端口，连续明确 ECONNREFUSED 后 detached 拉起 bili。
