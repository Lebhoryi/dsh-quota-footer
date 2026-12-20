# dsh-quota-footer

> 由 DSH Agent 生成。

DeepSeek Harness Web 侧栏（`sidebar.footer.action`）额度展示插件：默认用浅蓝 / 浅粉粗圆环表示 Codex 与 Antigravity 的 5 小时/每周已用与剩余额度，点击可展开数字详情；挂载时加载、每 60 秒自动刷新。

> 当前为本地开发版本：已安装到 `web` profile，并接入真实采集数据。

## 结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 端：注册 `GET /quota-footer/usage`（`auth: 'required'`），调用 `./lib/collect.mjs` 的 `collectQuotaSnapshot()`，全成功缓存 60 秒、部分/全失败缓存 10 秒、并发共享同一 promise，响应 `Cache-Control: no-store`；支持 `GET`/`HEAD`，其余方法返回 `405`，失败写入 `codex.error` / `agy.error`。 |
| `client.js` | Client 端：`window.__ModuleLoader__.load({ id: 'dsh-quota-footer', factory(require) { ... } })`，通过 `ctx.slots.inject('sidebar.footer.action', ...)` 注册（`id: 'quota-footer'`，`order: 10`）。`wide: false` 时不渲染；`wide: true` 时显示两行卡片。 |
| `cordis.patch.yml` | Bundle patch：插入一行 `id: quota-footer`、`name: dsh-quota-footer`。 |
| `package.json` | `dsh.bundle.patch` 指向 patch；`dsh.client` 声明 `platform: 'web'`、`immediately: true`、`inject: ['@deepseek-ai/dsh-client-ui-sidebar']`（`sidebar.footer.action` 的声明方）。 |
| `locale/*.json` | 插件管理器中展示的标题/描述（可选）。 |
| `lib/collect.mjs` | **不属于本插件外壳**：由采集模块实现并导出 `collectQuotaSnapshot()`。 |

## 数据契约

```json
{
  "updatedAt": "2026-12-20T15:14:21.000Z",
  "codex": {
    "ok": true,
    "planType": "plus",
    "windows": [
      { "id": "5h", "label": "5 小时", "usedPercent": 38, "remainingPercent": 62, "resetsAt": "2026-12-20T20:00:00.000Z" },
      { "id": "weekly", "label": "每周", "usedPercent": 22, "remainingPercent": 78, "resetsAt": null }
    ]
  },
  "agy": {
    "ok": true,
    "groups": [{ "name": "default", "windows": [] }],
    "windows": [
      { "id": "5h", "label": "5 小时", "usedPercent": 23, "remainingPercent": 77, "resetsAt": null },
      { "id": "weekly", "label": "每周", "usedPercent": 28, "remainingPercent": 72, "resetsAt": null }
    ]
  }
}
```

`ok: false` 时带 `error`。客户端取 `codex.windows` 与 `agy.windows`（缺失时用 `agy.groups[].windows` 补齐）。

## 展示

- 默认折叠，每行的 `5h` 和 `1w` 分别表示 5 小时和每周额度。彩色弧线表示剩余，淡色底环表示已用。Codex 用浅蓝（`#7AA7F2`），Antigravity 用浅粉（`#F4A6C0`）。
- 点击两行所在的按钮，或聚焦后按 Enter / 空格，展开或收起详情。展开后显示已用和剩余百分比、重置时间、可用的套餐与更新时间，以及错误信息。
- 加载或失败时显示空心环和「加载中」或「未取到」。背景、边框和文字跟随主题。
- 组件卸载时清理 60 秒定时器、`visibilitychange` 监听并 `abort()` 未完成的 `fetch`。

## 验证状态

- `lib/collect.mjs` 已实现，`node --test test/collect.test.mjs` 4/4 通过。
- 已通过插件管理器安装到 `web` profile（`dsh-quota-footer@0.1.0`）。
- 已在 Web GUI 确认左下角渲染、`/quota-footer/usage` 返回真实数据；60 秒缓存与自动刷新由客户端定时器驱动。

## 性能

- 最后一次可用快照同时放在内存和 `~/.dsh/quota-footer-cache.json`（`0600`）。Host 重启后首个请求可直接读取磁盘快照，不等待外部 CLI。
- 缓存过期时立即返回旧快照，同时后台只跑一个刷新；响应带 `x-quota-footer-refreshing: 1`，客户端短间隔复查，刷新完成后自动换成新数据。
- 同一时刻的并发请求共享一个采集 promise，不会重复启动 `codex` / `agy`。
- 本机实测：`codex` 约 0.87s、`agy` 约 5.15s，并行采集约 5.7s。缓存命中约 3ms；Host 重载后首个请求约 1ms；旧快照返回后约 6s 更新为新快照。外部额度刷新本身仍需约 5.7s。

## License

[MIT](LICENSE) © 2026 Lebhoryi
