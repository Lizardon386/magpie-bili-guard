# 新增 bili 补丁规范

后续遇到新的 bili/客户端兼容性问题，按本规范追加到 `magpie-bili-guard`，不要新建独立 shim、端口或配置体系。

## 1. 先分类

| 类型 | 放置位置 | 示例 |
|---|---|---|
| 进程生命周期 | `lib/watchdog.mjs` 或独立 service 模块 | 端口停止、假死恢复策略 |
| 请求/响应流量兼容 | `patches/<name>.mjs` | 会话键、请求头、工具路由 |
| 客户端接入配置 | `session-start-hook.mjs` / `cli.mjs doctor` | pin、钩子收敛、诊断 |
| 公共传输能力 | `lib/proxy.mjs` | 背压、取消、缓冲上限 |

只有多个补丁共用的能力才进入公共层；单个缺陷的规则留在补丁内。

## 2. 补丁接口

```js
export function createExamplePatch({ config, log }) {
  return {
    id: "example-patch",
    version: 1,
    critical: false,
    bufferRequest: true,

    match(ctx) {
      return ctx.method === "POST" && ctx.pathOnly.endsWith("/v1/messages");
    },

    async beforeRequest(ctx) {
      // ctx.body: Buffer | null
      // ctx.headers: 可修改的出站头
      // ctx.state: 本请求内共享状态
      // 可重新赋值 ctx.body / ctx.headers
    },

    observeSse(ctx) {
      return {
        push(chunk) {},
        end() {},
      };
    },

    observeJson(ctx, bodyBuffer) {},

    getStatus() {
      return { stats: {} };
    },

    close() {},
  };
}
```

约束：

- `match` 必须轻量，不做网络/磁盘重操作。
- `beforeRequest` 只在确有需要时缓冲请求体。
- 响应观察不得修改客户端收到的字节。
- `critical: true` 仅用于“错误降级会造成会话污染/错误执行”的补丁。
- 非关键补丁异常会由传输层恢复执行前快照；不要在补丁内捕获后假装成功。
- `getStatus` 只返回可序列化摘要，不返回原始请求/凭据。
- `close` 必须释放定时器、流和持久化资源。

## 3. 注册

在 `patches/index.mjs` 的 `PATCH_DEFINITIONS` 中追加：

```js
{
  id: "example-patch",
  enabled: (config) => config.patches.examplePatch !== false,
  create: createExamplePatch,
}
```

同时在 `lib/config.mjs` 的 `patches` 默认值中声明开关。注册顺序即请求执行顺序；有依赖关系的补丁必须显式说明顺序。

## 4. 必须补充的测试

至少覆盖：

1. 不匹配请求完全透传；
2. 匹配请求的目标行为；
3. 并行/多轮稳定性；
4. 异常时 critical/fail-open 策略；
5. 如涉及持久化，进程重启后恢复；
6. 如涉及 SSE，跨 TCP 分片与客户端取消；
7. Node 与 Magpie Bun 双运行时通过。

流量类测试放入 `test/integration.mjs` 或新增独立测试文件，并加入 `package.json` 的 `test` / `test:bun`。生命周期类测试放入 `test/plugin-lifecycle.mjs`。

## 5. 版本与发布纪律

- 行为/协议改动：升 `package.json` version，更新 `CHANGELOG.md`、README 和相关 docs。
- 纯文档/排版：不升版本。
- 本地验证：`npm run check`、`npm test`，并用 Magpie 自带 Bun 跑同一测试集。
- 真实环境：`cli.mjs doctor` 必须 `ok: true`；确认 `/__bili-guard/status` 的补丁计数与日志。
- 发布 npm / 推送公开 GitHub 属于外部可见操作，须按项目规则在交互终端完成 2FA 并核对远端；不得静默发布。

## 6. 上线检查清单

- [ ] 没有新增第二个数据面端口或独立补丁进程。
- [ ] 没有修改 bili 安装包源码。
- [ ] 没有改变用户模型、自动压缩开关或无关钩子。
- [ ] 关键补丁不会静默路由到主会话。
- [ ] 状态/日志有上限，不记录敏感正文。
- [ ] 热重载不丢活动流、不重复监听。
- [ ] ensure 对外来端口占用明确失败。
- [ ] 回滚脚本可恢复直连且只停止本插件运行时。
- [ ] Node/Bun 测试与真实 doctor 均通过。
