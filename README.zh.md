# Agentic Tool Catalog（Agent 工具目录）

**由 Agent 自动生成并维护工具目录：工具 schema 默认不占上下文，按需加载。**

[English](README.md) | [中文](README.zh.md)

DeepSeek Harness 默认把**每个可见工具的完整 schema** 放进**每一次**模型请求。接的 MCP/扩展插件一多，
上下文就会膨胀、请求变慢，工具超过几十个后模型选择准确率也会下降。

Agentic Tool Catalog 换一种做法：上下文里只保留一份**目录**。插件启动一个**真正的 DSH 子代理**，
读取当前工具清单、按用户意图分组、自检覆盖率，交回一份目录；插件严格校验后缓存到**官方 DSH Storage**，
每次请求只发几行目录文字，具体工具由 `search_tools` 在需要时加载。

## 你能得到什么

- **更小的请求**：未加载工具 schema 不进上下文（本机实测：91 个延迟工具 schema 合计约 109.6 KB ≈ 2.7 万 tokens，
  被 443 字符的目录提示替代）；
- **Agent 生成的语义分组**：按意图拆组（浏览器拆成操作/观察/判断；Google 按邮件/日历/登录拆；跨 server 能力合并），
  而不是按名字前缀；
- **零插件配合**：无需其他插件声明字段、元数据或改代码；装了就会被自动发现；
- **本地优先**：生成使用本机 DSH 模型，不需要外部服务；
- **可靠性**：严格校验、失败带反馈重试一次、进程级单飞（同一时间只跑一个真实生成子代理，预热也受限）、
  超时真正取消并归档子会话、官方 Storage 持久化、目录变化增量重生成；
  生成没完成时状态会显式标 `stale`（或使用扁平引导目录），**不会静默失败**；
- **纯删除不浪费生成**：工具集只少不多（或没变化）时，用上次成功分组在进程内本地过滤即得到正确目录——
  不调模型、不起子代理；只有出现新工具才重新生成。观测：`generation.removalOnlySkips` 与带工具名的
  `catalog-removal-only` 告警；
- **只改说明也能静默跟上**：工具名字没变、只有说明文字变了时，目录条目里的说明在原地刷新——不调模型、
  不起子代理、不弹提示、分组不动，`search_tools` 仍能按新说明命中；观测：`generation.descriptionRefreshes`；
- **抖动先稳定再算**：桥接插件（如 Google Workspace）每次 token 刷新会重连并逐个摘/挂工具（约 1 秒），
  现在 `tools/change` 先去抖：`catalogStabilizeMs`（默认 **2.5 秒**，期间再来事件就重置）后才重建，
  且重建时重新读取工具快照——绝不用抖动中间态；硬上限 `catalogStabilizeMaxMs`（默认 **30 秒**），
  持续抖动也到点必算一次。窗口内 `search_tools` 和系统提示用上一版目录（新工具窗口结束后可见，
  被移除工具可能短暂残留）；`catalogStabilizeMs: 0` 可关闭去抖；状态见
  `catalog_status.generation.stabilize`；
- **全局后台工作，不挂在用户会话下**：生成由**插件自持的空白根 agent** 当 parent（懒创建，
  `ctx.agents.create()`），不是恰好触发重建的那个会话。生成子会话只出现在 owner 的 subagent 树里，
  任何用户会话的 `list_agents` 都不会新增 `agentic-tool-catalog generation` 子会话；owner 会话是空白会话，
  不会出现在会话列表；插件卸载时尽力归档 owner 会话（空白会话本来就不显示，归档是附加语义），
  下一次生成前先 unarchive。
  `catalogOwner: session` 可退回旧行为（回滚用）；状态见 `catalog_status.generation.owner`；
- **可观测**：`catalog_status` 提供目录新鲜度/来源、分组、已加载、生成与存储健康状态。

## 工作机制

```
需要工具
  → 目录指纹（工具名 + 缓存命名空间）
  → 内存/官方 Storage 命中？ ── 是 → 直接使用
  → 否：用 DSH 子代理（parent = 插件自持的 owner agent）生成，有上次目录时优先增量
        → 校验（100% 覆盖、无重复、组合理）
        → 写入官方 Storage 并应用目录（按需释放工具）
        → 失败：带错误反馈重试一次；仍失败 → 沿用最近一次成功分组
          （状态 stale + 显式告警 + 退避重试）或扁平引导目录
```

- **新会话**在全局空闲时立即预热生成；**恢复的旧会话**在第一条用户消息/搜索时才生成；**目录新增工具**立即重新生成（优先增量）；
  **目录纯删除**（没有新工具）采用本地适配：按当前名单过滤上次成功分组、丢弃空组、不启动生成；
  **只改说明**（名字不变）在原地刷新目录文字，同样不启动生成；
  **连续抖动**（多个 `tools/change` 事件）在稳定窗口内合并成一次重建（最多一次生成），使用结算时的快照；
- **默认同一时间只跑一个生成子代理**：进程级上限 `catalogMaxConcurrentGenerations`（默认 1，可配 1..4）；
  同一工具指纹的请求跨会话合并；已有生成在跑时预热直接跳过；失败后按指数退避（10 分钟 → 6 小时）重试，
  不再每次 prompt 都重起；
- **生成会话不泄漏**：超时会取消子代理并等待其结束；每次尝试的 `origin=subagent` 会话之后都会归档
  （从所有会话列表隐藏、停掉残留活动）。`catalogArchiveChildSessions` 默认 `true`，排障时可关。
  生成的 parent 是插件自持的空白根 agent（见上），所以生成不会堆进用户会话的 subagent 树；插件卸载时
  会先 drain owner 的 subagent 树，再释放 owner agent；
- **生成由工具集决定，不是按时间**：同一份工具指纹只生成一次，结果缓存进官方 Storage，跨会话/重启复用；
  **没有定时刷新**——只有工具集真的变了（装/卸插件、MCP server 上下线、preset 变化等）才会重新生成。
  `catalogs` 表最多保留 `catalogCacheMaxEntries`（默认 64）个指纹，超出按创建时间淘汰最旧。
- 工具用 `agent.ctx.tools.restrict({ deny })` 从模型请求中隐藏，`search_tools` 命中后通过 DSH 原生
  tool-addition 机制在会话中途释放；
- 缓存走官方 `ctx.storageDomain`（domain `agentic_tool_catalog`）；若 profile 没有 storage 服务，
  降级为纯内存缓存（功能可用、重启后重新生成一次），并在 `storage.mode` 明确报告 `memory`。

## 模型可见工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `search_tools` | `query: string`，`limit?: number` | 按意图/关键词搜索目录（名字、描述、组名/组描述）；query 精确等于组名时整组加载（≤`groupMaxResults`）；加载后本会话即可调用；若当前是 PTC 预设，则在 `run_code` 程序里以 `tools.search_tools(...)` 调用 |
| `catalog_status` | — | 只读 JSON：`catalog`（来源/新鲜度/来源类型/总数/分组/others）、`session`（已加载/待加载/restriction）、`generation`（次数、缓存命中、失败、超时、重试、去重、stale 次数、增量次数、纯删除跳过次数、清理的 loaded 工具数、说明刷新次数、稳定窗口状态、已归档子会话、queue 活动/排队/合并/跳过、`owner` = 生成 parent 的 kind/state/sessionId/生命周期计数、last error/ok、实例）、`storage`（模式/条数/上限/已淘汰）、`warnings` |

系统提示里有一个 `catalog:note` 段：列出延迟分组和数量；初始化中/刷新中会额外写明一行状态。

## 配置

```yaml
- id: agentic-tool-catalog
  name: 'dsh-agentic-tool-catalog'
  config:
    maxResults: 6            # 一次普通搜索最多加载的工具数
    groupMaxResults: 30      # 按组名整组加载的上限
    promptNote: true         # 是否注入 catalog:note 提示
    resident: []             # 覆盖内置常驻清单（工具名/glob）
    extraKeepResident: []    # 追加"必须常驻"的 glob
    extraDeferred: []        # 强制按需的 glob
    catalogProvider: spawn   # 生成用子代理 provider
    catalogOwner: plugin     # 生成 parent：插件自持空白根 agent；`session` = 旧行为（回滚用）
    catalogTimeoutMs: 120000 # 单次生成超时（到点会取消子代理，不只是 abort）
    catalogMaxConcurrentGenerations: 1 # 进程级并发生成上限（夹在 1..4）
    catalogCacheMaxEntries: 64 # 官方 Storage 最多保留的目录指纹数
    catalogArchiveChildSessions: true # 每次生成尝试结束后归档子会话
    catalogResetNonce: ''    # 缓存命名空间；改它可强制重新生成
    catalogStabilizeMs: 2500 # tools/change 稳定窗口；0 = 关闭去抖（每个事件立即重建）
    catalogStabilizeMaxMs: 30000 # 持续抖动时的硬上限
```

大多数情况下**不需要任何配置**；新装插件/MCP 在目录变化时自动收编；只有"某工具必须永远可见"时才需要
`extraKeepResident`。

从 0.3.x 升级不需要改配置：`catalogOwner` 默认 `plugin`，目录内容/缓存/调度行为都不变，只是生成 parent
从「触发会话」换成了插件自持 agent。只有要回滚到旧 parent 行为（生成子会话重新出现在触发会话的
`list_agents` 下）时才设 `catalogOwner: session`。

## 安装

本地开发（本工作区）：

```bash
dsh plugin --profile web add dsh-agentic-tool-catalog
# 本地开发（本仓库）
dsh plugin --profile web add /path/to/dsh-agentic-tool-catalog
# 或在 DSH checkout 里
dsh plugin add /path/to/dsh-agentic-tool-catalog
```

发布包：`dsh-agentic-tool-catalog`（npm）；要求 DSH `>=0.2.1-rc.2 <0.3.0`，
已在 `0.2.1-rc.2`、`0.2.2-rc.1`、`0.2.2-rc.2` 与 `0.2.2-rc.3` 上验证（两种子代理激活 spec 形状都支持）；
插件自持生成 owner 的路径已在 `0.2.2-rc.5` 上验证。

## 性能（A/B：用 vs 不用）

5 个任务 × 每臂 2 轮独立会话，同模型、同工具面（122 tools，含 Google Workspace MCP），DSH 0.2.2-rc.1、`deepseek-flash`：

| 指标 | 不用（全量常驻） | 用本插件 | 变化 |
|---|---:|---:|---:|
| 任务通过率 | 100% (10/10) | 100% (10/10) | 持平 |
| 首请求工具 schema（载荷） | 122 tools / 131,390 chars | 31 tools / 21,877 chars | **−83.3%** |
| **首请求真实 prompt tokens**（usage） | **49,504** | **18,536** | **−62.6% / 每请求 −30,968** |
| 平均总 tokens/会话 | 452,463 | 268,551 | **−40.6%** |
| 平均步数 | 7.40 | 7.90 | +6.8% |
| 平均成本/会话 | $0.0112 | $0.0116 | +3.7%（≈持平） |
| 平均墙钟 | 37.0s | 33.3s | −9.9% |
| 平均 `search_tools` 调用 | 0.10 | 1.30 | +1.2/会话 |

一次性目录生成（后台、缓存到官方 DSH Storage）不计入上表任务指标；完整方法与边界见 [`docs/benchmark.md`](docs/benchmark.md) · 完整数据卡：[`docs/data-card.md`](docs/data-card.md)。

## 最小 UI（只读）

官方输入框下方是 **图标 + 一个极小的按需工具数**（hover 有摘要，hover/展开样式与官方 ContextMeter 一致）。
点击展开只读面板（照官方 ContextMeter 的尺寸/token 设计）：常驻/已加载/待加载分段条 + 三行图例 +
状态点/新鲜度 + 一行“分组 · 存储 · 更新时间”。没有目录名堆叠、没有配置项、没有长说明；
使用官方 slot/主题变量，自动跟随明暗主题。

## 开发与发布

分层验证流程（link 开发 profile → npm 产物 → staging 组合 → `next` dogfood → `latest`）见
[`docs/development.md`](docs/development.md)。

插件规范由 `scripts/check-plugin-compliance.mjs` 检查（`npm test` 里以 `--strict` 运行）；
规范来源：`dsh-dev/docs/spec-matrix.md`（DSH 0.2.2-rc.3）。

## 验证

```bash
node scripts/verify-agentic-tool-catalog.mjs          # 模块/回归测试
node scripts/verify-agentic-tool-catalog-schema.mjs   # 真实 dsh-tools/schemastery/storage-domain 编译
node scripts/verify-presentation.mjs                 # 展示文件检查（locale/icon/detail）
npm run test:compliance                              # DSH 插件规范矩阵（A+B 阻断）
```

Benchmark 方法/数据见 [`benchmark/`](../../benchmark/discovery/)；发布数据卡按**用 vs 不用插件**对照。

## 已知限制

- 缓存是**派生数据**：丢了最多重新生成一次（每个目录一次）；它不是用户数据，不做跨介质迁移；
- 冷启动首次没有目录时，会先用扁平引导目录，后台生成完成后自动替换；之后重启/目录变化走持久化/增量路径；
- 生成子会话是**归档**而非删除：和普通归档会话一样日志仍留在磁盘，只是从会话列表隐藏；
  0.3.6 之前版本已经泄漏的会话不会被自动清理，需要的话手动归档一次；
- 生成质量取决于配置的模型：插件会严格校验、重试并在状态里显式标注，但不会"偷偷把坏分组当成正常"；
- 暂无 UI 仪表盘（`catalog_status` 是观测入口）；目前只处理 tools（不含 skills）；数百个工具以上的规模尚未基准测试；
- 依赖公开的 `tools.definitions/restrict` 与官方 `storageDomain` API，遵循 DSH `0.2.x` 的稳定性边界。

## License

MIT。
