# Studio 执行工作区与界面性能优化验收记录

## 目标与边界

本轮把 SuperAgent 的工作区浏览整理为“主会话 → 工单工作区／worktree → 执行轮次”的连续视图，并处理工作区列表和执行记录页面中可以从源码确认的性能热点。Studio 主导航和项目导航由 Gemini 同步调整；我保留了那组文件的现有改动，只做了只读检查和定向类型／测试验证。没有启动、停止或部署 Studio／项目实例。

主会话仍是 DSH 实际管理的协调 Session。内置 DSH worker Session 和外部 Agent 的 attempt 继续按各自身份读取、打开和审计；外部 attempt 不会被伪装成 DSH 原生子 Session。树形关系用于帮助用户浏览工作区，不改变 Ticket、Assignment、Run 或 Attempt 的领域关系。

## 完成内容

- 工作区左栏以真实主会话作为入口，下面按工单展示工作区、执行器、状态、worktree 名称和目录；历史轮次在工作区内展开。主会话仍调用 DSH 原生会话导航，执行记录仍打开其对应 transcript。
- 点击工单或轮次会把工单 ID 和 attempt ID 写入页面路由，刷新或复制页面链接后仍能回到同一执行上下文。详情区保留查看工单入口；移除标题和按钮重复执行同一导航的操作。
- 将工作区树、标签映射拆到 packages/superagent/src/client/workspaces/，主页面约 471 行，树组件约 87 行，标签映射约 25 行。主会话和执行工作区说明采用中英文词条，树结构使用可访问的 group 标签。
- 把原先“每张工单逐条查询 runs，并对 hosted 工单再逐条查询 attempts”的 N+1 读取改为 AgentHost ledger 的批量读取；每批最多 400 个 Ticket ID，避开 SQLite 参数数量限制。attempt 查询只覆盖最新执行目标为 hosted agent 的工单。以 N 张有目录的工单和 H 张 hosted 工单计，读取次数从最多 N + H 次降为 ceil(N/400) + ceil(H/400) 次。
- Transcript entries 与 turn 分组使用 memoization；滚动状态、展开按钮等局部交互不再重复分组整段已加载历史。轮次组件在 props 不变时跳过 Markdown 等内容的重渲染。新增事件到达时仍会重建当前已加载历史；目前没有引入虚拟列表。
- 全局概况每 30 秒刷新会生成新的 Profile 对象；活动读取 hook 现在按可读项目名称集合判断是否需要重启请求，普通状态轮询不会取消仍在进行的慢项目读取。活动仍每 30 秒刷新；同一批未完成时跳过重叠批次，并在页面隐藏时暂停后续刷新。仅项目集合或可读性真正变化时才调整请求范围。
- 项目面板的 DSH manifest 401 已有代理修复：只为 DSH shell 自己的相对 manifest link 加 crossorigin="use-credentials"，让 scoped panel cookie 随请求发送；不会改写页面中其他来源的 manifest。

## 三轮自检结果

1. **全局与项目上下文**：检查从全局工作台回到项目时是否丢失用户的工作位置。当前协作工作树用项目自己的最近页面状态恢复项目工作区；工作区页则把真正的 DSH 主 Session 作为父入口，下面列出各 Ticket 的 worktree。全局面板与项目内导航仍是不同上下文，避免把项目页面伪装成全局设置。
2. **操作路径与会话身份**：检查点击入口后能否回到同一 Ticket 和 Attempt。工作区／执行轮次选择继续同步到 URL；刷新后恢复同一 transcript。工单标题和“查看工单”原本重复导航，现在只保留一个详情操作。外部 Agent Attempt 仍使用自己的 attempt ID，不冒充 DSH 子 Session。
3. **信息层级、性能与可访问性**：工作区左栏改为主会话节点加缩进 worktree 列表，减少重复卡片边框；项目首页当前采用摘要、服务操作、少量快捷入口和一块近期流转，不再并排铺开每项诊断资料。工作区数据库查询从逐 Ticket 读取改成分批读取，轻交互复用 transcript 分组结果。仍需在真人运行环境确认小屏滚动、项目导航回跳和加载态是否自然；这轮没有启动 Studio 做目视验收。

## 面板 manifest 401 的原因与限制

DSH 面板的 manifest 也受 panel scoped cookie 保护。MDN 对需要凭据的 manifest 明确要求 crossorigin="use-credentials"，即使 manifest 与页面同源；省略该属性可能让 manifest 请求不带所需凭据并返回 401。Studio 测试覆盖了代理对目标 manifest link 的改写。MDN 来源：

- [crossorigin HTML 属性](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/crossorigin)
- [Web application manifest](https://developer.mozilla.org/docs/Web/Manifest)

manifest 的 401 通常表示 PWA manifest 未加载，单凭它不能认定 iframe 主页面也加载失败。若浏览器仍报 401，首先确认正在运行的 Studio 包是否包含这版代理改动；本轮没有重启运行中的实例，也没有在真实浏览器中验证运行包。iframe 面板本身通过 ready 握手确认显示状态，并有 15 秒超时诊断。

## 已执行验证

| 检查 | 结果 |
|---|---|
| pnpm --filter @superagent-studio/agent-host typecheck | 通过 |
| pnpm --filter @superagent-studio/agent-host build | 通过 |
| pnpm --filter @superagent-studio/agent-host exec vitest run tests/execution-ledger-ownership.spec.ts | 7 项通过（含跨多个 SQLite 参数批次的历史读取） |
| pnpm --filter dsh-superagent typecheck | 通过 |
| pnpm --filter dsh-superagent exec vitest run tests/execution-workspace-history.spec.ts tests/studio-bridge.spec.ts | 14 项通过 |
| pnpm --filter dsh-superagent exec vitest run tests/panel-workspaces.spec.tsx | 4 项通过（含主会话父入口与 Attempt 路由保留） |
| pnpm superagent:build | 通过 |
| pnpm --filter @superagent-studio/studio typecheck | 通过 |
| pnpm --filter @superagent-studio/studio exec vitest run tests/panel-proxy.test.ts tests/panel-token.test.ts tests/workbench/navigation.test.ts | 23 项通过 |
| pnpm --filter @superagent-studio/studio exec vitest run tests/workbench/activity.test.ts | 8 项通过，含轮询替换 Profile 对象时保持读取范围、按周期刷新且不重叠的回归用例 |
| git diff --check | 通过；输出只有既有 CRLF 转换提示 |

导航、项目列表、监控和面板控件的后续工作树改动已再次验证：`pnpm --filter @superagent-studio/studio typecheck` 通过；Studio 导航、项目生命周期、活动读取、面板代理与 token 定向测试合计 41 项通过；SuperAgent 工作区、执行历史和 Studio bridge 测试共 18 项通过。`pnpm studio:build` 全流程通过，包含 AgentHost、SuperAgent、Studio 前后端与随包运行包；没有启动或重启服务。活动读取 hook 后续改动另跑了 `pnpm --filter @superagent-studio/studio build:web`，通过。

本次最终生产网页构建的主 JS 约 990 KB 未压缩、287 KB gzip，Vite 因默认 500 KB 阈值发出 chunk 提示。当前没有真实网络冷启动或浏览器性能剖析数据证明需要进一步拆分；明日验收时应记录首次打开项目首页的 Network 耗时，若确有瓶颈再按路由延迟加载较重设置页。

没有运行 SuperAgent 全量测试，也没有做真实浏览器截图或跨平台 UI 验证。Gemini 同步修改的全局导航、项目导航和主区样式还需要在运行中的 Studio 做最终目视验收；我没有在那些文件上覆盖其修改。SuperAgent 的完整测试夹具含 POSIX 依赖，应按仓库说明在 Linux／WSL 跑；本轮 Windows 定向测试不替代该验证。

## 明日验收清单

1. 在手动启动的 Studio 项目中打开“工作区”，确认主会话按钮进入 DSH 的真实主会话，树下显示的是 Ticket 工作区，而非伪造的子会话。
2. 选中 DSH 内置 worker 和一个外部执行器的工单，检查执行器图标、状态、worktree／目录、轮次 transcript；展开旧轮次后确认右侧内容随选择变化。
3. 刷新页面或复制带工单与 attempt 参数的地址，确认选择保持；点“查看工单”确认只产生一次工单导航。
4. 缩窄窗口检查列表与 transcript 的纵向布局、滚动和操作按钮是否易于点击；检查列表多时左栏单独滚动。
5. 在 Studio 项目面板 DevTools 检查 manifest.webmanifest 是否成功；如果仍为 401，记录实际运行 Studio 版本及 Network 中该请求的 Cookie／响应状态，再判断是否是运行包旧版本或代理路径问题。
6. 若页面仍长时间停在连接提示，记录最终诊断类型（timeout、unavailable 等）、项目服务状态和项目日志；manifest 请求状态不能单独证明 iframe 握手失败。

## 尚未验证的边界

- 本轮未测量真实项目数量下的毫秒级性能；已验证的是查询调用次数从逐 Ticket 变为分批查询。工作区响应仍是全量列表，大型历史数据量下仍可能需要后续分页或 transcript 虚拟列表，需先用实际规模基准验证。
- Studio 的全局／项目导航布局仍应以正在合并的导航改动做用户现场视觉验收；本轮没有覆盖其最终截图，也未替用户重启开发环境。

## Gemini 导航改版之上的本轮收尾

本轮在 Gemini 已完成的全局／项目导航、项目首页和监控界面改动上继续优化，目标是减少切换与轮询产生的额外工作，同时保留完整功能入口。没有重写 Gemini 的信息架构，也没有把仍需业务信息密度的监控摘要一律改成空白留白。

- Studio 路由页面改为按需加载：管理、项目设置、技能、MCP、模板和监控等页面在进入对应路由时加载；主壳保留轻量加载反馈。首屏入口构建产物约 **235.29 KB（75.23 KB gzip）**，比本轮前记录的 654.18 KB（201.19 KB gzip）少约 64%（压缩后约 63%）。页面异步 chunk 由生产构建生成，构建没有大 chunk 警告。
- 项目面板 iframe 使用最近访问的最多 3 个可用项目缓存。每个 iframe 承载完整 DSH 界面；停止、删除或不可访问的项目会从缓存淘汰。这样在项目间切换仍保留近期面板状态，同时限制长期增长的 DOM 和内存占用。LRU 顺序、容量和不可用项目淘汰有单测覆盖。
- 项目列表去掉重复的“主会话”和“面板”入口；项目名称链接进入项目空间，项目菜单与概览仍提供会话及运行面板入口。列表保留服务状态操作、启停／重启和删除。
- 项目首页快捷入口改为轻量分隔式操作区，保留全局流转、主会话、路由和节点等高频路径；不再把每个入口都包成独立卡片。窄屏下入口按两列或单列排列。
- 手机导航在路由变化后清除旧的预览分区状态，避免再次打开抽屉时显示过期菜单；状态筛选使用显式 group 语义。
- SuperAgent 工作区轮询到新 transcript 时，为内容签名未变化的已完成轮次复用先前对象，避免对旧 Markdown 和工具记录重复渲染。运行中的轮次仍逐次更新；签名变化或状态变化时会替换对象。新增单测覆盖复用和活动轮次更新。主会话作为真实 DSH 协调入口、Ticket worktree 和 Attempt transcript 的既有关系保持不变。

## 本轮反思

1. **入口是否仍然完整**：减少项目列表与概览中的重复入口后，确认主会话、工作区、全局流转、节点接入、项目设置和面板仍能从导航或项目详情进入；没有把“减少按钮”变成移除能力。
2. **切换体验与资源是否平衡**：无限保活 iframe 会随着访问项目数线性累积；全都卸载则每次切换都重新加载。本轮采用最多 3 个近期且可访问项目的 LRU 缓存，给常用切换保留状态并设置资源上界。真实机器上的内存变化仍需明日验收记录。
3. **刷新成本是否落在真正变化的内容上**：transcript 轮询会重建轮次对象，旧轮次的 Markdown 和工具区也跟着重渲染。内容签名和引用复用让已完成轮次保持稳定；当前轮仍响应实时变化。若以后单个 transcript 达到数千条，分页之外可能还需虚拟列表，应先依据真实历史长度和浏览器剖析再决定。

## 本轮最新验证

| 检查 | 结果 |
|---|---|
| `pnpm --filter @superagent-studio/studio typecheck` | 通过 |
| Studio 定向测试：`project-frame-cache.test.ts`、`workbench/navigation.test.ts`、`profile-lifecycle/overview.test.ts` | 13 项通过 |
| SuperAgent 定向测试：`workspace-turn-cache.spec.ts`、`panel-workspaces.spec.tsx`、`execution-workspace-history.spec.ts` | 14 项通过 |
| `pnpm --filter @superagent-studio/studio build:web` | 通过；入口 235.29 KB、75.23 KB gzip，未出现 Vite 大 chunk 警告 |
| SuperAgent typecheck | 通过 |
| `git diff --check` | 通过；仅有 Git 对现有 LF／CRLF 转换的提示 |
| `pnpm studio:build` | 通过；完成 contracts/core/AgentHost/SuperAgent/Studio 构建并生成匹配的 `packages/studio/runtime` 运行包 |

本轮没有启动或重启 Studio／项目实例，没有发布或部署，也没有真实浏览器登录态可用于目视检查。因此 401 manifest 的实际线上状态、导航视觉细节、窄屏断点、iframe 缓存的真实内存占用仍要由明日手动运行验收；不能仅凭静态构建宣称这些真实环境表现已经验证。

## 本轮追加完成和最新验证

### 新建项目向导收尾

- 新建项目不再作为左侧一级菜单，项目列表中的“新建项目”按钮和空项目引导是主入口；创建页保留返回项目列表路径。
- 创建过程按“基本信息、插件、模型、消息来源、技能与环境”五步呈现，每次只展示一个阶段，底部固定操作栏承载上一步、下一步和提交，避免长页面把配置卡片全部平铺。
- 步骤条只允许回看已经进入过的阶段，未完成阶段按顺序进入，减少跳过仓库、身份或模型检查造成的失败创建。移动端步骤条自动改为纵向布局。
- 当前阶段使用轻量进入动画和统一的前置检查条，视觉上保持项目列表的工作区风格，同时保留所有原有表单字段和创建任务状态页。

本次对应提交：`65e079a feat(studio): turn project creation into guided flow`，后续步骤访问约束和样式收尾在当前工作树中验证。

- CLI 登录终端采用按需加载：本机智能体和远程执行器登录共用同一 lazy wrapper；终端模块和 xterm 样式只在打开登录终端时请求。加载中的对话框保留操作反馈和无障碍状态。
- 失效工作区深链接现在明确提示，不再把用户导向另一张工单或另一轮执行的 transcript。测试覆盖已清理工单和已清理 attempt 两种情形，并确认不会发错 transcript 请求。
- 工作区目录的全量 inventory 从每 5 秒轮询改为每 10 秒轮询；右侧选中 transcript 仍独立按原频率刷新，页面从隐藏恢复时仍即时刷新清单。这样减半的是昂贵的整份工单/执行历史投影请求，不延迟当前对话记录更新。
- npm pack 校验现在从首页入口递归检查本地 JS/CSS 引用，包括动态导入的懒加载 chunk；缺少终端异步 chunk 或配套样式会在隔离安装验证时明确失败。
- 最新网页构建的首屏入口为 654.18 KB（201.19 KB gzip）；登录终端另为 337.76 KB（86.42 KB gzip），其 CSS 为 6.30 KB（2.27 KB gzip）。与终端仍静态导入的上一构建 990.28 KB（287.22 KB gzip）相比，首屏入口减少 336.10 KB、gzip 减少 86.03 KB，约为 34% 和 30%。Vite 的 500 KB 警告仍存在，因为其他 Studio 页面还由 App 静态导入。
- 重新通过 `pnpm pack` 构建 AgentHost 与 Studio tgz，并运行 `node packages/studio/tests/verify-pack.mjs <studio.tgz> 0.4.0 <agent-host.tgz>`；隔离 npm 安装、AgentHost CLI 能力探测、Studio `--help`／`--version` 和运行包匹配校验均通过。递归 web 资源校验确认首页入口、登录终端懒加载 JS 以及两份 CSS 共 4 个引用均已打包。
- 最新执行的 Studio 类型检查通过；定向测试 41 项通过；网页构建通过。SuperAgent 类型检查通过，工作区、执行历史和 bridge 定向测试 19 项通过。git diff --check 通过，只有既有换行符转换提示。
- 更进一步按全局／项目路由拆分页面可以再减首屏脚本，但需要调整 App 对所有页面的装载方式；导航与项目页正由 Gemini 并行改动，本轮保留其工作树，不在 App 上叠加重构。没有冷启动网络瀑布、浏览器 CPU 或内存剖析数据；是否继续拆分应在导航改动稳定后测量。
- 明日视觉验收仍需在实际运行的 Studio 中检查 Gemini 改动后的全局／项目导航、主内容区留白与卡片层级、项目列表操作，以及 Orca 式工作区在窄屏下的滚动和 transcript 切换。本轮没有启动或重启 Studio，也没有把构建产物部署到用户环境。
