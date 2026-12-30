# FoodSentinel 病原体检测联机检测 · Device Agent 设备守护与远程管理 V0.2

> 文档状态：**需求/接口设计已评审确认；平台侧 P1/P3 已实现（2026-12-22，见 §9.3）**
> 整理日期：2026-12-22
> 适用模块：病原体联机检测（`PathogenOnline`）、Device Agent（学校端守护程序）、现场检测软件 VirusHunter 2.0B
> 关联现状文档：[`PATHOGEN_DEVICE_INTEGRATION.md`](./PATHOGEN_DEVICE_INTEGRATION.md)（联机检测看板与现场工作站接口、病原体设备自动上传）

---

## 0. 结论速览

本次需求整理后的核心结论：

1. **拆成两个相互独立的接口，不合并、不互相代理业务报文：**
   - **接口一 · 检测软件接口（设备软件 ↔ FoodSentinel，既有）**：`/api/open/pathogen-online/*`，负责检测业务——领取任务、上报进度、结束归档、提交检测结果入库。本期**保持现有协议、鉴权与数据归属不变**。
   - **接口二 · Device Agent 接口（守护程序 ↔ FoodSentinel，新增）**：`/api/open/device-agent/*`（Agent 主动外连）+ `/api/admin/device-agents/*`（平台管理端，JWT 超管）。负责守护程序身份、学校绑定、心跳、检测软件运行状态、异常事件与远程指令。
2. **本次调整的唯一核心：Device Agent 绑定「学校」而不是「检测设备编号」。**
   - Agent 身份 = `agent_id`（平台签发）+ 归属 `school_id`（`School.id`，以数据库唯一 ID 为准，不用学校名称）。
   - Agent 表/接口**不出现 `device_no` 依赖**；学校更换检测设备、更换芯片仪器、变更 `PathogenOnlineDevice` 绑定，均不需要重新绑定 Agent。
   - 实际按 **一校一个 Agent** 交付与使用（一个学校只有一个食安检测实验室、一台检测电脑，现场不会出现多 Agent 场景）；数据表与接口仍保留 `agent_id` 维度以兼容未来多机，但运行流程不依赖多 Agent，每个 Agent 仍有独立 `agent_id`，互不影响。
3. **两项职责物理隔离**：
   - 检测数据（任务、样本、Ct、曲线、报告）仍只走接口一，继续写入租户 `TestRecord`（`source='device'`），与手动导入/病原体设备共用同一份记录；**Agent 不代领任务、不代理结果报文**。
   - Agent 只管理"学校工控机上检测软件的运行态"（进程、API 健康、安全启停、自动恢复、远程指令、钉钉通知）。
4. **Agent 全程主动外连平台的 HTTPS 接口**，学校端不需要公网 IP、不需要开放入站端口；钉钉通知**只由 FoodSentinel 服务端统一发送**，Agent 不保存钉钉密钥。
5. 本期**不涉及检测设备编号管理，不改现有检测设备业务接口、判读规则、`TestRecord` 数据归属逻辑**。

---

## 1. 背景、范围与现状核对

### 1.1 背景

现有联机检测由现场 VirusHunter 工作站直接按接口一与平台交互：看板录入样本 → 任务入队 → 工作站心跳领取 → 上报进度/事件 → 结果入库。该链路缺少"学校工控机上的检测软件挂了/卡死/没人管"的运维能力，也无法由平台统一远程启停、自动恢复并钉钉告警。

本次引入 **Device Agent 守护程序**（Windows 服务形态），补足：
- 守护程序自身运行状态、心跳、学校绑定与远程可观测；
- 检测软件进程与健康 API 双重监控、卡死识别、安全自动恢复；
- 平台远程唤醒/启动/关闭/重启检测软件；
- 复用平台现有钉钉通道做异常/恢复通知；
- 全流程离线可继续本地守护、恢复后补传。

### 1.2 与现有系统对齐的现状核对

| 现状项 | 实际情况（已核对仓库） | 本设计如何处理 |
|---|---|---|
| 学校唯一标识 | `School.id`（cuid 唯一），`School.code`（唯一、租户 schema 名，如 `test`）；现有平台表多存 `school_code` | **绑定判定以 `school_id = School.id` 为准**，避免学校改名/重名；接口同时返回 `school_code` 和 `school_name` 供展示/租户操作；`school_id/school_code` 一律由服务端从绑定/授权码解析，**不信任 Agent 请求体传入的学校字段** |
| 现有联机检测站端接口 | `/api/open/pathogen-online/*`，认证 `X-Online-Key`（全平台通用密钥 `vhon_...`）+ `X-Device-No`；6 个端点（connection/bootstrap/heartbeat/claim/events/results） | 作为**接口一**原样保留，不做协议破坏性改动（见 §3） |
| 现有联机检测相关表（public） | `PathogenOnlineKey`、`PathogenOnlineDevice`（`device_no + school_code`）、`PathogenOnlineStation`（心跳快照）、`PathogenOnlineRun`（任务/进度/回执） | 不改结构、不改语义；与新增 Agent 表**无外键强耦合**；关联仅靠学校归属与"同机实际运行" |
| 现有检测数据（租户 schema） | 结果写 `school_<code>."TestRecord"`，`source='device'`，`onlineMode=online_run/offline_backfill`；与手动导入/病原体设备同列表 | 本设计完全不改；Agent 接口**不写任何检测结果表** |
| 现有病原体设备自动上传 | `/api/open/pathogen-device/upload`（`X-API-Key`，按设备编号+检测时间匹配 `PathogenDevice` 绑定） | 不受影响；本期不涉及，密钥体系继续独立 |
| 现有钉钉通道 | 现有群机器人由环境变量 `DINGTALK_WEBHOOK_URL` + `DINGTALK_SECRET`（加签）配置，封装在反馈路由 `backend/routes/feedbackRoutes.js`；**当前没有独立的通知记录表**（反馈消息即存档 + `SystemLog`） | 复用同一套 webhook/加签算法，**抽出公共发送模块**；通知台账写入新增 `DeviceAgentEvent`（+ `SystemLog` 审计），不新建机器人、不在学校端存钉钉密钥；钉钉群机器人约 20 条/分钟，需在服务端限流去重、不刷屏 |
| 学校身份与授权 | 平台超管管理学校；目前没有"设备绑定授权码"概念 | 新增一次性「绑定授权码」，由超管在平台生成（见 §4.2）；超管操作走既有 JWT + 平台超管中间件 |

> 说明：需求原文中提到的"现有钉钉通知配置和通知记录表继续复用"——经核查 FoodSentinel **没有独立钉钉通知记录表**，只有环境变量配置 + 反馈模块发送封装。本设计按实际现状：配置复用、发送器抽公共、通知记录落在 `DeviceAgentEvent.notified_at/notification_level` 并写 `SystemLog`。如必须复用某张现存表，可在评审时指定。

### 1.3 本期范围

| 编号 | 功能模块 | 设计范围 |
|---|---|---|
| DA-01 | 守护程序状态上报 | 注册/绑定、心跳、检测软件进程/API/任务状态上报、状态阈值判定 |
| DA-02 | 检测软件远程控制 | 唤醒、启动、关闭、重启、查询状态、维护模式、指令幂等与安全约束 |
| DA-03 | 钉钉异常通知 | 复用现有通道，服务端统一发送；两类对象（守护程序、检测软件）事件分级、去重、限流 |
| DA-04 | 学校绑定管理 | 首次安装授权码绑定学校、改绑（保留历史）、多 Agent、注销旧 Agent；**不关联检测设备编号** |
| — | 管理端展示 | 超管学校管理列表状态列 + 学校详情「守护程序与检测软件」模块 |
| — | 与联机检测协同 | 接口一侧不动；平台在联机任务/唤醒流程中按学校下发 `WAKE_SOFTWARE`（见 §5.7） |
| — | 验收与稳定性 | 25 项验收清单逐项落点 + 72 小时无人值守稳定性测试方案 |

### 1.4 非目标（本次明确不做）

- 不改 `/api/open/pathogen-online/*` 协议、统一联机密钥、设备编号（`device_no`）体系与任务/结果字段。
- **不把检测设备编号绑定进 Agent 表/接口**；不维护「Agent ↔ 检测设备编号」映射。
- 不改变检测结果入库口径、判读规则、风险分级、复测轮次、曲线存储（仍由接口一链路写入租户 `TestRecord`）。
- 不改变病原体设备自动上传接口（`/api/open/pathogen-device/upload`）及其绑定/密钥。
- 不新开钉钉机器人，不在学校端保存钉钉 webhook/secret；Agent 不直接发钉钉。
- 不在本期改造 VirusHunter 检测软件业务功能；仅要求其提供/确认本机健康检查、任务状态查询、安全关闭等**本地控制能力**（见 §2.4 外部依赖）。

---

## 2. 双接口总体设计

### 2.1 架构与数据流

```
                        ┌───────────────────────────────┐
  学校/超管浏览器 ──────▶│        FoodSentinel 平台       │
     (JWT)             │  /api/pathogen-online (看板)    │
                        │  /api/admin/device-agents (管理)│
                        └───────┬──────────────┬────────┘
                                │ 接口一        │ 接口二
                检测业务(任务/进度/结果)     守护管理(心跳/状态/事件/指令)
                                │ HTTPS 外连   │ HTTPS 外连（均 Agent 主动发起）
                    ┌───────────▼────┐   ┌─────▼──────────────────┐
                    │ VirusHunter     │   │ Device Agent（守护程序）│
                    │ 检测软件/工作站  │◀──│ Windows Service         │
                    └────────────────┘   └─────┬──────────────────┘
                          本机控制/健康检查（同机本地接口，不经公网）│
                    ┌────────────────────────▼──────────────────┐
                    │ 学校工控机（Windows）：VirusHunter 进程 + 本地文件 │
                    └──────────────────────────────────────────┘
```

- 两条接口**都从学校端主动外连 FoodSentinel HTTPS**（Agent 无需入站）。
- 接口一侧：检测软件（或现场工作站组件）认证标识是 `X-Online-Key` + 设备编号；接口二侧：Agent 认证标识是 `X-Agent-Id` + `X-Agent-Key`（以及 `binding_version`）。**两套密钥完全独立**（`vhon_` 通用联机密钥 / `dga_` Agent 密钥 / `pdv_` 设备自动上传密钥不通用）。
- 浏览器只在接口二管理端（JWT）操作；Agent 不接收浏览器直连。

### 2.2 职责边界（两个接口各管什么）

| 维度 | 接口一 · 检测软件（既有） | 接口二 · Device Agent（新增） |
|---|---|---|
| 对接对象 | VirusHunter 现场检测软件/工作站 | 学校工控机上的守护程序（Windows Service） |
| 绑定对象 | 检测设备编号 `device_no`（`PathogenOnlineDevice` → 学校） | **学校 `school_id`** + 自身 `agent_id`（**不依赖 `device_no`**） |
| 认证 | `X-Online-Key`（全平台通用联机密钥 `vhon_...`）+ `X-Device-No` | 注册/改绑用一次性授权码；其余 `X-Agent-Id` + `X-Agent-Key`（`dga_...`，仅注册时明文返回一次） |
| 心跳/周期 | 工作站状态心跳约 2 秒（`state`: ready/fault…） | Agent 心跳 10 秒（`agent_status`/`uptime`），检测软件状态每 30 秒或变化即报 |
| 职责 | 联机任务领取、参数复核、进度事件、归档、结果上传入库、任务中止/复位 | Agent 自身存活、学校绑定、检测软件进程/API/任务状态监控、自动恢复、远程启停/唤醒、异常事件上报、离线队列补传 |
| 写入数据 | 租户 `TestRecord`、`PathogenOnlineRun`/`PathogenOnlineStation` 等既有表 | 仅平台级 Agent 台账表（`DeviceAgent*`，public schema）；**不写检测业务表** |
| 是否受本次改造影响 | **不变**（协议、数据口径、key 全部保持） | 全新（注册/心跳/状态/事件/指令） |
| 失败后果 | 联机检测任务停在既有超时/复核逻辑 | 只影响运维管理/自动唤醒；不影响已入库检测数据；离线期间本地守护继续 |

### 2.3 两接口如何协同（不互传业务数据）

1. **自动检测任务（看板开始 / 自动调度）**：
   - 业务任务仍由接口一创建并联机（看板 `POST /api/pathogen-online/devices/:id/runs` → `PathogenOnlineRun(status=queued)`）。
   - 若工作站当前未在线/未就绪，且该校存在在线且未处于"人工停用/维护"的 Agent，平台向该校 Agent 下发 `WAKE_SOFTWARE`（接口二），Agent 在本机安全调起 VirusHunter；工作站上线后照原流程经接口一 `heartbeat` 拿到 `run.command=claim` → `claim` → `events` → `results`。**平台不等待/代理接口一报文，Agent 不接触任务数据。**
   - 已有接口一的 `wakeRequest/wakeAck` 机制保留给"工作站已在线"的场景；Agent 唤醒是补充能力，不破坏原协议。
2. **远程启停/查询/维护**：管理端 → 接口二管理 API → 创建指令（`START/STOP/RESTART/WAKE/QUERY_STATUS/SET_MAINTENANCE`）→ Agent 轮询领取并本地执行（受安全条件限制）→ `commands/result` 回执 + `software/status`/`events` 上报 → 平台更新状态、写台账、按规则发钉钉。
3. **一份"期望状态"，两个地方可见**：`desired_state`（running/stopped）与 `maintenance_mode` 以 **Agent 本地持久化**为运行依据，并随状态上报镜像到平台；离线/重启工控机后仍保持（主动关闭的软件不会被自动拉起，维护模式不会被自动唤醒绕过）。
4. **互不推诿**：Agent 挂了只影响 Agent 心跳/远程控制（服务端离线报警），不影响检测软件自身按接口一继续领任务/传结果；检测软件卡死由 Agent 上报 `software_status` 并触发钉钉，不影响 Agent 心跳。

### 2.4 外部依赖：检测软件本机控制能力（非 FoodSentinel 接口，需现场版本确认）

Agent 运行在同一台工控机上，通过**本机本地接口**（非公网）管理 VirusHunter：

| 能力 | 用途 | 现状/待确认 |
|---|---|---|
| 启动/唤醒（后台或无弹窗方式调起可执行文件） | `WAKE_SOFTWARE`/`START_SOFTWARE`/自动恢复 | 联机检测文档已注明"实物仪器由本机 VirusHunter 管理，后台运行方式由现场版本提供"；需确认可执行路径、参数、是否需桌面用户会话 |
| 运行状态 / 任务状态查询（idle/running、当前任务、是否留档） | 安全判断、`software/status` 上报 | 需提供本机 API/查询接口 |
| 健康检查（轻量心跳/就绪） | `api_status` 判定、卡死识别 | 需提供本机健康端点或约定 |
| 安全关闭/优雅退出（检测中禁止；等待/拒绝并返回原因） | `STOP_SOFTWARE`/`RESTART_SOFTWARE`/安全自动恢复 | 需提供安全退出入口；卡死时的强制/复位流程需现场确认 |
| 复位/初始化状态确认（如中止后） | 重启恢复前确认设备可再次启动 | 与既有联机任务 `stop/reset_pending` 回执逻辑对齐，由接口一业务侧继续负责 |

> 上述本地接口由现场 Agent 负责调用；本需求不要求 VirusHunter 改动业务数据上传逻辑，只要补齐/确认这些本机控制能力。**评审已确认**：VirusHunter 本机控制能力尚未确认不影响推进——现场 Agent 侧按**可插拔控制适配层**（健康检查、任务状态查询、安全关闭/复位、后台调起）实现，平台侧先用 **mock Agent / 测试替身**完成接口与协同验证，现场版本明确后仅补适配器实现。
>
> **交付边界（评审已确认）**：FoodSentinel 团队负责平台侧（数据库模型、`/api/open/device-agent/*` 与 `/api/admin/device-agents/*` 接口、服务端状态扫描与钉钉发送、管理页面及联机检测开始流程适配），并定义接口契约与提供测试替身；**学校端 Device Agent 守护程序与安装器不属于本次 Web 开发交付内容**，由设备/现场侧按本文接口契约实现。

### 2.5 接口路径与需求建议名映射

沿用 FoodSentinel 现有分区：`/api/open/*` 给外部设备/程序认证使用（独立于用户 JWT），`/api/admin/*` 给平台超管管理页（JWT）。**评审已确认**：正式路径只按 open/admin 分区落地（`/api/open/device-agent/*` + `/api/admin/device-agents/*`），**不保留**需求原文 `/api/agent/*` 作为别名。

| 需求建议路径（原文） | 本设计正式路径 | 说明 |
|---|---|---|
| `POST /api/agent/register` | `POST /api/open/device-agent/register` | Agent 主动外连，授权码认证 |
| `POST /api/agent/rebind` | `POST /api/open/device-agent/rebind` | Agent 凭新学校授权码改绑 |
| `POST /api/agent/heartbeat` | `POST /api/open/device-agent/heartbeat` | Agent 心跳（10s） |
| `POST /api/agent/software/status` | `POST /api/open/device-agent/software/status` | 检测软件运行状态 |
| `POST /api/agent/events` | `POST /api/open/device-agent/events` | 批量异常/恢复事件，支持断网补传 |
| `GET /api/agent/commands/pending` | `GET /api/open/device-agent/commands/pending` | Agent 轮询待执行指令 |
| `POST /api/agent/commands/result` | `POST /api/open/device-agent/commands/result` | 指令执行结果回执 |
| `GET /api/agent/{agent_id}/status` | `GET /api/admin/device-agents/{agent_id}`（列表 `GET /api/admin/device-agents`） | 管理端查询（超管 JWT），供学校列表/详情页使用 |
| `POST /api/agent/{agent_id}/start` | `POST /api/admin/device-agents/{agent_id}/start` | 等价于创建 `START_SOFTWARE` 指令 |
| `POST /api/agent/{agent_id}/stop` | `POST /api/admin/device-agents/{agent_id}/stop` | `STOP_SOFTWARE` |
| `POST /api/agent/{agent_id}/restart` | `POST /api/admin/device-agents/{agent_id}/restart` | `RESTART_SOFTWARE` |
| —（新增） | `POST /api/admin/device-agents/{agent_id}/wake`、`/query-status`、`/maintenance`、`/disable`、`/rebind` | 唤醒/查询/维护/注销/超管改绑 |
| —（新增） | `POST /api/admin/schools/{school_code}/device-agent/authorization-codes` | 生成学校绑定授权码 |

---

## 3. 接口一 · 检测软件（VirusHunter 联机检测）接口（现状，不改）

### 3.1 定位与认证

- 接口基址：`https://<平台域名>/api/open/pathogen-online`
- 认证头：`X-Online-Key: vhon_...`（全平台通用联机密钥，单活，库中只存 SHA-256）+ `X-Device-No: <设备编号>`（或报文 `DeviceNo`/`deviceNo`，二者必须一致）
- 归属判定：`X-Device-No` → `PathogenOnlineDevice`（`device_no` 唯一）→ 所属学校；服务端不信任客户端传入的学校。
- 与接口二密钥、`PathogenDevice` 自动上传密钥**互不通用**。

### 3.2 端点清单（与现有实现一致，摘要）

| 方法 | 相对路径 | 用途 |
|---|---|---|
| GET | `/connection` | HTTPS 自检与设备绑定检查（不产生心跳、不领任务） |
| GET | `/bootstrap` | 拉取本校食堂/样本类型/默认食堂/学校开关，供断网缓存 |
| POST | `/heartbeat` | 约每 2 秒上报工作站状态（`host_not_running`/`device_disconnected`/`chip_missing`/`checking`/`ready`/`busy`/`fault`）；就绪时带实读 `chipNumber`、`panel`(25/19/8)、`projects`、`selectable`；返回 `wakeRequest`、`draft`、`run`（含 `detectionNumber = VH-ONLINE-<runId>` 与 `command: claim/stop/reset`）、`blocked` |
| POST | `/runs/:id/claim` | 领取开始指令并复核实读芯片 `{chipNumber}`（15 秒未领取过期） |
| POST | `/runs/:id/events` | 上报 `running` / `finished` / `stopped` / `reset` / `start_rejected` / `failed` / `cancel_no_start` 等事件（`sequence` 递增幂等） |
| POST | `/results` | 提交正式结果入库（联网任务 `online_run` 或断网补传 `offline_backfill`），`DetectionNumber` 关联 `VH-ONLINE-<任务UUID>` |

> 完整字段、状态机与验收细节以 [`PATHOGEN_DEVICE_INTEGRATION.md`](./PATHOGEN_DEVICE_INTEGRATION.md) 「联机检测 · 看板与现场工作站接口」为准，本文不复制整套报文。

### 3.3 数据归属（不变）

- 任务/进度/回执：`PathogenOnlineRun`、`PathogenOnlineStation`；
- 检测结果：写入所属学校租户 `TestRecord`（`test_type=pathogen`，`source='device'`，`onlineMode=online_run|offline_backfill`），与手动导入、病原体设备自动采集**同表、同列表、同「设备」标签**；
- 幂等：同芯片号 + 内容指纹重复→ `duplicated: true`；同芯片不同数据→入库并人工复核标记；同档案新芯片→复测轮次。

### 3.4 本设计对接口一的唯一"外部新增"（不改协议）

平台侧在审批/发起联机任务或唤醒时，可以**额外**向该校在线 Agent 下发 `WAKE_SOFTWARE`（走接口二），用于先把检测软件调起来；`wakeRequest/wakeAck` 原机制仍保留给已在线工作站。接口一的 endpoint、header、字段、key、数据写入**零改动**。

---

## 4. 接口二 · Device Agent 守护程序接口（新增）

### 4.1 通用约定

- **Base URL**：
  - Agent 外连面：`https://<平台域名>/api/open/device-agent`
  - 管理端：`https://<平台域名>/api/admin/device-agents`（学校绑定授权码在 `/api/admin/schools/{school_code}/device-agent/authorization-codes`）
- **格式**：JSON UTF-8，所有时间字段 ISO-8601 UTC（如 `2026-12-22T05:48:00Z`）；请求体上限建议 64KB；HTTPS only。
- **响应风格**（与现有开放接口一致）：成功直接返回业务对象；失败返回 `{ "error": "可读中文说明", "code": "MACHINE_CODE" }` + 对应 HTTP 状态码。
- **认证**：
  - 授权码预览和首次注册使用 `Content-Type: application/json`，在 JSON 请求体中提供完整 `authorization_code`；
  - 改绑、心跳、软件状态、事件和指令接口使用请求头 `X-Agent-Id: <agent_id>` 和 `X-Agent-Key: <dga_...>`。改绑同时在 JSON 请求体中提供目标学校的 `rebind` 授权码；
  - 管理端接口：平台超管 JWT（现有 `requirePlatformSuperAdmin` 中间件）；
  - **学校身份不信任客户端**：注册/改绑由授权码决定目标学校；心跳/状态/事件/指令一律用服务端查到的 `agent.school_id`；请求体即使带 `school_id`/`school_code` 也忽略（或在严格模式下报 `SCHOOL_MISMATCH`）。
- **时钟**：所有响应带 `server_time`；过期/有效期以服务端时间为准。Agent 需根据 `server_time` 校正本地偏差（命令 TTL 120 秒，偏差过大不得执行并上报）。
- **幂等**：事件按 `event_id`、指令按 `command_id`、心跳/状态为覆盖快照语义；重复提交返回幂等成功，不重复执行、不重复通知。
- **绑定版本 `binding_version`**：Agent 每次注册/改绑后递增（注册=1）；心跳/状态/事件/指令均携带/校验该版本，改绑后旧指令自动失效。
- Agent 授权码/密钥安全：`authorization_code` 明文仅展示一次（库中存 SHA-256 + 前缀/后 4 位），一次性、有过期时间；`agent_key` 明文仅注册/改绑/轮换响应返回一次（库中存 SHA-256 + 前缀/后 4 位），建议前缀 `dga_`。

### 4.2 学校绑定授权码（管理端）

学校绑定授权码是"首次安装选择并绑定学校"和"授权改绑"的唯一入口，不直接暴露全部学校列表供未授权枚举。**仅限平台超管生成**（评审已确认）；默认有效期 **24 小时**（`ttl_seconds=86400`，评审已确认），一次性使用。

#### `POST /api/admin/schools/{school_code}/device-agent/authorization-codes`

超管为指定学校生成一把一次性授权码（body 可选）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `purpose` | `register` \| `rebind` | 用途（默认 `register`）；`rebind` 给已有 Agent 改绑到该校 |
| `ttl_seconds` | int | 有效期，**默认 86400（24 小时，评审已确认）**，可按需配置（建议上限 7 天） |
| `note` | string | 备注（如"机房工控机 2 安装"），可空 |

响应（**授权码明文仅本次返回**）：

```json
{
  "id": "dgc_01h...",
  "authorization_code": "dgc_7Qm2vX9k...（仅本次显示）",
  "prefix": "dgc_7Qm2",
  "school": { "id": "cuid-school", "code": "test", "name": "测试学校" },
  "purpose": "register",
  "expires_at": "2026-12-23T05:48:00Z",
  "created_at": "2026-12-22T05:48:00Z"
}
```

配套管理接口：
- `GET /api/admin/schools/{school_code}/device-agent/authorization-codes`：列表（不返回明文，只返回 prefix/last4/状态/使用情况/过期时间）；
- `POST /api/admin/device-agent/authorization-codes/{id}/revoke`：撤销未使用的授权码。

#### `POST /api/open/device-agent/authorization-codes/preview`（安装界面确认学校用，可选）

无 Agent 凭证；body `{ "authorization_code": "dgc_..." }` → 返回 `{ "school": {id, code, name}, "purpose": "register", "expires_at": ... }`。安装器用它把「绑定学校」字段显示出来供操作员确认（"首次安装时能够选择并绑定学校"：学校由管理员签发的授权码确定，安装界面展示并确认，避免未授权枚举全部学校；如产品坚持下拉列表，需另设安装会话令牌，本期不默认开放）。

超管在「设备守护（维护程序）→ 绑定授权码管理」选择目标学校，签发 `register` 授权码。用 Postman 时选 POST 和 Body → raw → JSON，或用以下命令，先将示例值换成完整授权码。

```bash
curl -i 'https://foodsentinel.digifluidic.com/api/open/device-agent/authorization-codes/preview' \
  -H 'Content-Type: application/json' \
  --data-raw '{"authorization_code":"替换为完整的 dgc_ 授权码"}'
```

预览成功返回 HTTP `200`，授权码仍可用。确认 `school.code` 和 `purpose=register` 后，将 URL 改为 `/api/open/device-agent/register` 并发送同一请求体。首次注册返回 HTTP `201` 并消耗一次性授权码。

#### 首次安装向导界面字段（Agent 安装器，非 FoodSentinel 接口）

| 字段 | 必填 | 校验/说明 |
|---|---|---|
| FoodSentinel 服务地址 | 是 | 默认平台地址，可修改；点「测试连接」调用 `preview`（或 HTTPS 连通性探针）验证可达与授权码有效 |
| 学校绑定授权码 | 是 | 超管生成的一次性授权码；输入后平台返回并显示「绑定学校」名称/ID |
| 绑定学校 | 仅展示确认 | 由授权码归属决定（只读展示，不允许手填学校 ID/名称，避免绑定错校与未授权枚举） |
| 检测软件安装路径 | 是（本机配置） | 本机 Agent 配置，仅用于本地启动/健康检查；**不上报为检测设备编号，不参与学校绑定** |
| 开机自动启动守护程序 | 默认勾选 | 安装为自动启动 Windows Service + 服务异常恢复（见 §5.7） |
| Agent 名称 | 否 | 默认主机名，可备注为「食堂工控机-1」；与 `agent_id` 分开（`agent_id` 平台签发） |
| 学校绑定状态 | 展示 | 未绑定 → 输入授权码确认 → 「保存并绑定」→ 成功显示已绑定学校、`agent_id`、`binding_version=1` |

### 4.3 Agent 外连接口（Agent → FoodSentinel）

#### 4.3.1 `POST /api/open/device-agent/register` — 首次安装注册并绑定学校

使用 JSON 请求体里的 `authorization_code` 认证，授权码用途为 `register`。同 IP 默认每分钟最多 10 次。

请求：

```json
{
  "authorization_code": "dgc_7Qm2vX9k...",
  "agent_name": "食堂工控机-1",
  "hostname": "SCHOOL-PC-01",
  "agent_version": "1.0.0",
  "os_version": "Windows 10 22H2 (19045)",
  "os_arch": "x64"
}
```

响应 `201`（**`agent_key` 仅本次返回，之后不可再取**）：

```json
{
  "agent_id": "AGT-7f3a9c2e",
  "agent_key": "dga_...（仅本次显示，请安全保存）",
  "school": { "id": "cuid-school", "code": "test", "name": "测试学校" },
  "binding_version": 1,
  "registered_at": "2026-12-22T05:48:00Z",
  "server_time": "2026-12-22T05:48:00Z",
  "config": {
    "heartbeat_interval_seconds": 10,
    "software_check_interval_seconds": 2,
    "api_health_interval_seconds": 5,
    "software_status_report_interval_seconds": 30,
    "command_poll_interval_seconds": 5,
    "command_ttl_seconds": 120
  }
}
```

规则：
- 授权码原子消费：过期/已用/已撤销分别返回 `AUTHORIZATION_CODE_EXPIRED` / `AUTHORIZATION_CODE_USED` / `AUTHORIZATION_CODE_REVOKED`；并发只允许一次成功；
- 每次注册生成新的不可变 `agent_id`（例如 `AGT-` + 随机 8 位十六进制；**不是设备编号**）；
- 写 `DeviceAgent`（`school_id`/`school_code` 来自授权码学校）+ `DeviceAgentBinding`（`action=register, binding_version=1`）+ `SystemLog` 审计 + 钉钉"完成安装并绑定学校"信息通知；
- 同一工控机重装/丢密钥：由超管为该学校重新生成授权码注册新 Agent（或提供后续"轮换密钥"运维接口），旧 Agent 由管理端注销；不允许重复使用旧授权码。

#### 4.3.2 `POST /api/open/device-agent/rebind` — 授权改绑学校

认证：`X-Agent-Id` + `X-Agent-Key`（Agent 仍持有原 key）；请求体带新学校授权码。

请求：

```json
{
  "authorization_code": "dgc_新学校码...",
  "reason": "学校校区调整"
}
```

响应 `200`：

```json
{
  "agent_id": "AGT-7f3a9c2e",
  "school": { "id": "cuid-new-school", "code": "school-b", "name": "新学校" },
  "binding_version": 2,
  "rebound_at": "2026-12-22T06:10:00Z",
  "server_time": "2026-12-22T06:10:00Z"
}
```

规则：
- 授权码必须 `purpose=rebind`、属于目标学校、未过期未使用；
- 事务内：`agent.school_id/school_code` 更新 → `binding_version += 1` → 写 `DeviceAgentBinding`（from → to、版本、操作人=授权码签发人、reason）→ **将旧 `binding_version` 的 pending 指令全部置为 `cancelled`（`CANCELLED_BY_REBIND`）并清掉旧心跳状态** → 通知（信息级：绑定学校变更）；
- 改绑后旧 `binding_version` 的指令不会返回给 Agent（Agent 校验指令版本不匹配也不执行）；历史检测数据/结果保留在原学校租户，不迁移（检测数据按提交时归属，属于既有接口一口径；本设计不做数据搬迁）；
- 超管也可通过管理端直接改绑（见 §4.4 `POST /api/admin/device-agents/{agent_id}/rebind`，需审计、写历史、同样递增版本并使旧指令失效）；Agent 在下次心跳得到 `409 BINDING_CHANGED`（带最新 `binding_version` 与 `school` 概要）后本地更新绑定摘要并继续工作。

#### 4.3.3 `POST /api/open/device-agent/heartbeat` — 守护程序心跳

认证：`X-Agent-Id` + `X-Agent-Key`。建议间隔 10 秒；单次请求不带检测设备编号。

请求：

```json
{
  "agent_version": "1.0.0",
  "binding_version": 1,
  "agent_status": "running",
  "hostname": "SCHOOL-PC-01",
  "uptime_seconds": 86400,
  "timestamp": "2026-12-22T05:48:00Z"
}
```

响应 `200`：

```json
{
  "server_time": "2026-12-22T05:48:00Z",
  "binding_version": 1,
  "school": { "id": "cuid-school", "code": "test", "name": "测试学校" },
  "config": {
    "heartbeat_interval_seconds": 10,
    "software_check_interval_seconds": 2,
    "api_health_interval_seconds": 5,
    "software_status_report_interval_seconds": 30,
    "command_poll_interval_seconds": 5,
    "command_ttl_seconds": 120,
    "safe_task_wait_seconds": 60
  }
}
```

规则：
- 校验 key 有效、`agent.status=active`、`binding_version` 一致（不一致返回 `409 BINDING_CHANGED` + 最新 `binding_version/school`）；
- 更新 `DeviceAgentRuntime.last_heartbeat_at`、`agent_version`、`hostname`、`uptime_seconds`、`agent_status`；
- 服务端按 `last_heartbeat_at` 计算在线状态：≤30s 在线；>30s 且 ≤60s 连接异常；>60s 离线并报警；收到有效心跳恢复在线（详见 §5.1）；阈值可后台配置；
- 心跳响应可带最新配置（间隔、超时、重试参数），Agent 以服务端下发为准；
- 正常心跳不触发钉钉；仅状态跃迁触发。

#### 4.3.4 `POST /api/open/device-agent/software/status` — 检测软件状态上报

认证：`X-Agent-Id` + `X-Agent-Key`。变化时立即上报，无变化至少 30 秒一次；请求可带 `binding_version`（同时校验）。

请求：

```json
{
  "binding_version": 1,
  "software_version": "2.0.0",
  "software_status": "running",
  "desired_state": "running",
  "maintenance_mode": false,
  "process_id": 12568,
  "api_status": "healthy",
  "task_status": "idle",
  "restart_count": 0,
  "last_error": null
}
```

字段枚举：

| 字段 | 取值 | 说明 |
|---|---|---|
| `software_status` | `running` / `starting` / `restarting` / `stopped` / `crashed` / `unresponsive` / `unknown` | 检测软件实际运行态。接受 `status` 作为兼容字段。两个字段同时存在且不同则返回 `400 VALIDATION_ERROR`。`unresponsive` 表示进程存在但健康检查连续失败（卡死） |
| `desired_state` | `running` / `stopped` | Agent 本地持久化的期望状态；平台指令执行后由 Agent 写回并上报（**以 Agent 本地持久化记录为准，平台镜像核对**） |
| `maintenance_mode` | bool | 是否处于维护模式（自动恢复/自动唤醒/远程启停均被禁止，直至退出维护） |
| `api_status` | `healthy` / `unhealthy` / `unreachable` / `unknown` | 检测软件本机健康 API 探测结果；不能只看进程存在 |
| `task_status` | `idle` / `running` / `unknown` | 是否有检测任务正在执行（安全关闭/重启的判据） |
| `restart_count` | int | 自动恢复重启计数（Agent 本地维护，稳定后清零） |
| `last_error` | string \| null | 最近错误摘要（供管理页与通知） |

响应 `200`：`{ "accepted": true, "server_time": "..." }`。

规则：
- 以服务端收到请求的时间更新 `software_reported_at`。`last_heartbeat_at` 由 `/heartbeat` 单独更新。即使检测软件已停止，守护程序也应继续每 10 秒发送心跳；
- 校验 `binding_version`；若与 Agent 当前绑定不一致返回 `409 BINDING_CHANGED`；
- 当状态变化或定期上报内容与上次相比发生关键跃迁时，触发事件与钉钉（去重见 §7.2），Agent 同时用 `events` 上报详细事件；服务端负责最终状态列与告警判定；
- `desired_state`/`maintenance_mode` 由 Agent 上报为准：平台管理操作通过指令修改，Agent 执行成功后更新本地并上报，防止离线/重启后状态不一致。

#### 4.3.5 `POST /api/open/device-agent/events` — 异常/恢复事件上报（支持断网补传）

认证：`X-Agent-Id` + `X-Agent-Key`。批量数组，单次建议 ≤50 条、总大小 ≤64KB；Agent 断网时本地持久化队列，恢复后按原 `occurred_at` 重放。

请求：

```json
{
  "binding_version": 1,
  "events": [
    {
      "event_id": "6f0e2c4a-0e8c-4a7e-9a7b-3f9f6c5d1a2b",
      "event_type": "SOFTWARE_CRASHED",
      "occurred_at": "2026-12-22T05:47:00Z",
      "details": {
        "process_id": 12568,
        "software_version": "2.0.0",
        "task_status": "idle",
        "reason": "process_exit_code=1",
        "attempt": 1,
        "recovery_action": "restart_software"
      }
    }
  ]
}
```

响应 `200`：

```json
{
  "accepted": ["6f0e2c4a-0e8c-4a7e-9a7b-3f9f6c5d1a2b"],
  "duplicates": [],
  "rejected": [],
  "server_time": "2026-12-22T05:48:05Z"
}
```

规则：
- `event_id` 为 Agent 生成的 UUID，服务端唯一约束去重；重复的 `event_id` 返回在 `duplicates`，不重复写事件、不重复钉钉；
- 事件类型、级别、通知映射见 §7.2；服务端记录到 `DeviceAgentEvent`（含 Agent 时间 `occurred_at` 与服务端接收时间 `received_at`，用于"恢复后补传"与异常持续时长计算）；
- Agent 不可信字段（如 `severity`）仅作参考，最终级别与是否通知由服务端规则决定；
- 心跳/状态快照是"当前态"，事件是"发生过的事实"；断网期间事件先落本地队列，网络恢复后先补传事件再上报最新状态。

#### 4.3.6 `GET /api/open/device-agent/commands/pending` — 获取待执行指令

认证：`X-Agent-Id` + `X-Agent-Key`；Agent 建议每 5 秒轮询一次。

响应 `200`：

```json
{
  "binding_version": 1,
  "commands": [
    {
      "command_id": "cmd_01h...",
      "type": "RESTART_SOFTWARE",
      "payload": {},
      "created_at": "2026-12-22T05:49:00Z",
      "expires_at": "2026-12-22T05:51:00Z",
      "binding_version": 1
    }
  ],
  "server_time": "2026-12-22T05:49:05Z"
}
```

规则：
- 仅返回：属于该 `agent_id`、`binding_version` 与 Agent 当前绑定一致、状态为 `pending`、且 `expires_at > now()` 的指令（按创建时间升序，单次建议 ≤20 条）；
- **不因被取走而删除**：在收到 `commands/result` 之前一直返回（同时记录 `delivery_attempts`/`last_delivered_at` 便于排障）；Agent 用本地已执行指令台账（`command_id` 集合，至少保留 7 天，落盘）保证同一 `command_id` 只执行一次；
- 过期未执行：服务端定时/读取时把过期指令置为 `expired`，不再返回；Agent 即使拿到过期指令（按 `server_time` 判断剩余 TTL 不足 1 秒或已过期）也**不得执行**，并回报 `status=expired`（见下）；
- 改绑后旧 `binding_version` 的指令已 `cancelled`，不会再返回；Agent 若在改绑瞬间拿到旧指令，执行前校验本地 `binding_version` 不匹配则丢弃并上报 `BINDING_CHANGED`。

#### 4.3.7 `POST /api/open/device-agent/commands/result` — 指令结果回执

认证：`X-Agent-Id` + `X-Agent-Key`。

请求：

```json
{
  "command_id": "cmd_01h...",
  "binding_version": 1,
  "status": "succeeded",
  "result_code": "SOFTWARE_RESTARTED",
  "message": "检测软件已重启并就绪",
  "executed_at": "2026-12-22T05:49:20Z",
  "details": {
    "process_id": 13002,
    "task_status": "idle"
  }
}
```

对接时每条指令回传 `command_id`、`binding_version`、`status`、`result_code` 和 `message`。前两个字段取自待执行指令。结果码使用 §4.5 约定的大写英文码（最长 64 字符），说明填写实际结果或失败环节（最长 300 字符）。建议带 `executed_at`（实际操作或核实结果的 ISO 8601 UTC 时间，未执行即过期时省略）和 `details`（最多 8000 字符的 JSON 对象，填写实测状态或诊断信息）。平台仍接收旧版缺少结果码或使用自定义码的回执。

Agent 回传终态为 `succeeded`（已确认达成目标）、`failed`（执行或上报失败）、`rejected`（现场保护条件阻止执行）或 `expired`（指令已过期，使用 `COMMAND_EXPIRED`）。`pending` 和 `cancelled` 由平台管理。

响应 `200`：`{ "accepted": true, "status": "succeeded", "server_time": "..." }`。以返回的 `status` 判断记录的终态。幂等重传还返回 `idempotent: true`。

规则：
- `command_id` 必须属于该 Agent；`binding_version` 必须与指令及 Agent 当前绑定一致，否则 `409`；
- 按 `command_id` 持久化执行记录，同一指令只执行一次，传输失败时重传原回执。已记录的终态按 `status` 和 `result_code` 判断是否幂等，已有 `expired` 时按状态判断。冲突回执返回 `409 COMMAND_RESULT_CONFLICT`，保留首次结果；已改绑取消的指令返回 `409 BINDING_CHANGED`；
- 超时后收到 `succeeded` 时，若指令仍是 `pending`，服务端记录 `expired` 和 `COMMAND_EXPIRED`。若已被平台标记过期，迟到的成功回执会与现有终态冲突。过期记录表示平台未确认在有效期内执行成功，结合投递次数和现场日志排查；
- 更新 `DeviceAgentCommand`（finished_at、result）→ 写审计 → 按指令类型触发钉钉（启动成功/失败、主动关闭等）；
- 指令状态以 `commands/result` 为准。操作引起的软件状态变化另用 `software/status` 立即上报。查询指令先提交当前状态快照，收到 `accepted: true` 后再回传 `succeeded` / `STATUS_REPORTED`，快照可以是运行、停止或异常。心跳继续独立发送。

### 4.4 管理端接口（平台内部，超管 JWT；供管理页使用）

> 需求原文中的 `/api/agent/{agent_id}/status|start|stop|restart` 映射到如下正式路径（见 §2.5）。所有管理操作写 `SystemLog` 审计（操作人、时间、agent、指令/结果/原因），并考虑管理页重复点击（`Idempotency-Key` 可选头，或相同内容活动指令去重）。

#### 4.4.1 查询

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/device-agents?school_code=&status=&page=&limit=` | 列表（含学校列表页所需状态字段：`agent_status`、`software_status`、`last_heartbeat_at`、`hostname`、`agent_version`、`binding_version`、`maintenance_mode`）；支持按学校筛选 |
| GET | `/api/admin/device-agents/{agent_id}` | 详情：身份、当前学校、绑定版本、runtime 快照（online/异常/offline 计算值、uptime、software/api/task 状态、desired_state、restart_count、last_error）、最近事件/指令摘要 |
| GET | `/api/admin/device-agents/{agent_id}/events?type=&severity=&from=&to=&page=` | 运行日志/事件时间线（`DeviceAgentEvent`） |
| GET | `/api/admin/device-agents/{agent_id}/commands?status=&page=` | 指令历史与执行结果 |
| GET | `/api/admin/device-agents/{agent_id}/bindings` | 学校绑定历史（`DeviceAgentBinding`） |

模型示例（列表行/详情状态）：

```json
{
  "agent_id": "AGT-7f3a9c2e",
  "school": { "id": "cuid-school", "code": "test", "name": "测试学校" },
  "agent_name": "食堂工控机-1",
  "hostname": "SCHOOL-PC-01",
  "agent_version": "1.0.0",
  "binding_version": 1,
  "agent_status": "online",            // online / abnormal / offline / never_seen
  "last_heartbeat_at": "2026-12-22T05:48:12Z",
  "uptime_seconds": 86400,
  "maintenance_mode": false,
  "software": {
    "version": "2.0.0",
    "status": "running",
    "desired_state": "running",
    "api_status": "healthy",
    "task_status": "idle",
    "process_id": 12568,
    "restart_count": 0,
    "last_error": null,
    "reported_at": "2026-12-22T05:48:05Z"
  }
}
```

#### 4.4.2 远程控制（创建指令）

| 方法 | 路径 | 创建的指令 | 备注 |
|---|---|---|---|
| POST | `/api/admin/device-agents/{agent_id}/wake` | `WAKE_SOFTWARE` | 看板/调度主动唤醒 |
| POST | `/api/admin/device-agents/{agent_id}/start` | `START_SOFTWARE` | 远程启动（写 `desired_state=running`） |
| POST | `/api/admin/device-agents/{agent_id}/stop` | `STOP_SOFTWARE` | 远程关闭（写 `desired_state=stopped`，持久化，不自动拉起） |
| POST | `/api/admin/device-agents/{agent_id}/restart` | `RESTART_SOFTWARE` | 远程重启（保持 desired_state=running） |
| POST | `/api/admin/device-agents/{agent_id}/query-status` | `QUERY_STATUS` | 立即回报状态 |
| POST | `/api/admin/device-agents/{agent_id}/maintenance` | `SET_MAINTENANCE` | body `{ "enabled": true, "stop_software": false }`；进入/退出维护模式 |
| POST | `/api/admin/device-agents/{agent_id}/disable`（或 `/unregister`） | 无指令 | 注销旧 Agent/不再使用的工控机：禁用 key（后续请求 403 `AGENT_DISABLED`）、取消 pending 指令、记录历史；记录保留只读可查，不物理删除（保留审计与事件） |
| POST | `/api/admin/device-agents/{agent_id}/rebind` | 无指令（直接绑定，或引导生成授权码） | body `{ "target_school_id": "...", "reason": "..." }`；超管直接改绑，递增 `binding_version`、旧指令失效、保留历史、通知/审计（见 §4.3.2 规则） |

统一指令创建响应 `201`（或返回已有等价的 pending 指令）：

```json
{
  "command_id": "cmd_01h...",
  "agent_id": "AGT-7f3a9c2e",
  "type": "RESTART_SOFTWARE",
  "status": "pending",
  "expires_at": "2026-12-22T05:51:00Z",
  "created_at": "2026-12-22T05:49:00Z"
}
```

创建指令前的服务端校验（**先拒绝，避免产生必然失败的指令**）：

| 校验 | 条件 | 错误 |
|---|---|---|
| Agent 存在/启用 | 不存在或 `status!=active` | `404 AGENT_NOT_FOUND` / `403 AGENT_DISABLED` |
| 在线可下达 | `last_heartbeat_at` 超过 30 秒（连接异常/离线）或未收到过心跳 | `409 AGENT_OFFLINE`（"守护程序不在线，无法下发远程指令"） |
| 指令类型允许 | 不支持的类型 | `400 INVALID_COMMAND_TYPE` |
| 维护模式 | `maintenance_mode=true` 且类型为 `START/STOP/RESTART/WAKE`（允许 `QUERY_STATUS` 与 `SET_MAINTENANCE`） | `409 MAINTENANCE_BLOCKED` |
| 任务运行保护 | `task_status=running` 且类型为 `STOP_SOFTWARE`/`RESTART_SOFTWARE` | `409 TASK_RUNNING_BLOCKED`（"检测任务执行中，禁止不安全的关闭/重启"） |
| 人工停用保护 | `WAKE_SOFTWARE` 且 `desired_state=stopped` | `409 MANUALLY_STOPPED`（需先显式 `START_SOFTWARE`） |
| 重复指令 | 相同 Agent 已存在同类型 `pending` 指令且未过期 | 返回已有指令（或 `409 COMMAND_IN_PROGRESS`，不新建；避免连点重复执行） |

> 服务端校验基于最近上报快照，可能滞后；**Agent 执行前必须再次本地校验**（功能、维护、任务运行、过期），不满足时上报 `rejected` 及原因。两道校验共同满足"任务执行期间禁止不安全的关闭和重启"。

### 4.5 指令类型语义

| 指令 | 成功判据 | `succeeded` | `rejected` | `failed` |
|---|---|---|---|---|
| `WAKE_SOFTWARE` | 软件已可用，沿用原期望状态 | `SOFTWARE_STARTED` / `ALREADY_RUNNING` | `STATE_BLOCKED`（人工停用） / `MAINTENANCE_BLOCKED` | `START_TIMEOUT` |
| `START_SOFTWARE` | 软件已可用，期望状态为 `running` | `SOFTWARE_STARTED` / `ALREADY_RUNNING` | `MAINTENANCE_BLOCKED` | `START_TIMEOUT` |
| `STOP_SOFTWARE` | 进程已停止，期望状态为 `stopped` | `SOFTWARE_STOPPED` / `ALREADY_STOPPED` | `TASK_RUNNING` / `MAINTENANCE_BLOCKED` | `STOP_TIMEOUT` |
| `RESTART_SOFTWARE` | 原进程已退出，新进程通过健康检查，期望运行 | `SOFTWARE_RESTARTED` | `TASK_RUNNING` / `MAINTENANCE_BLOCKED` | `STOP_TIMEOUT` / `START_TIMEOUT` |
| `QUERY_STATUS` | `/software/status` 已接受当前快照 | `STATUS_REPORTED` | — | `STATUS_REPORT_FAILED` |
| `SET_MAINTENANCE` | 已应用 `payload.enabled`。进入时若 `stop_software=true`，已确认停止且期望状态为 `stopped` | `MAINTENANCE_ENTERED` / `MAINTENANCE_EXITED` | `TASK_RUNNING`（要求停止且有任务） | `STOP_TIMEOUT` |

各类指令统一用 `failed` / `EXECUTION_ERROR` 报告没有专用码的执行异常，并在 `message` 说明失败环节。`START_TIMEOUT` 表示启动阶段未在期限内达到可用状态，`STOP_TIMEOUT` 表示关闭阶段未及时确认进程退出。管理端下发阶段的 `409 TASK_RUNNING_BLOCKED` 等见 §4.6；指令已下发后仍须由 Agent 按现场状态检查保护条件，拒绝时通过回执发送 `rejected` 和对应结果码。

- 指令 TTL 默认 120 秒（`command_ttl_seconds`，后台可配）。过期未执行 → 服务端置 `expired`，不再下发；Agent 也不执行。
- 指令状态机：`pending → succeeded | failed | rejected | expired | cancelled`。改绑或注销分别由平台写入 `CANCELLED_BY_REBIND`、`CANCELLED_BY_DISABLE`。管理页「指令记录」展示状态、原始结果码、中文解读和回传说明，可展开实测详情。网页对接说明和导出 MD 提供回传示例。
- `payload` 按类型约定（默认 `{}`），不允许携带任意 shell 命令/脚本；**只允许固定枚举指令**，避免远程执行任意代码。

### 4.6 错误码（接口二）

| HTTP | 错误码 | 触发场景 / 说明 | 调用方处理 |
|---|---|---|---|
| 400 | `VALIDATION_ERROR` | JSON 格式无效或字段缺失/类型不符/超长 | 修正请求 |
| 400 | `INVALID_COMMAND_TYPE` | 管理端创建未知指令类型 | 修正 |
| 401 | `MISSING_AGENT_AUTH` | 缺少 `X-Agent-Id`/`X-Agent-Key` | 检查配置/重新注册 |
| 401 | `INVALID_AGENT_KEY` | key 不匹配/已轮换 | 停止请求并告警；重新绑定/轮换 |
| 403 | `AGENT_DISABLED` | Agent 已注销/禁用 | 停止工作，提示重新安装 |
| 403 | `SCHOOL_DISABLED` | 学校已停用 | 上报本地事件，等待人工处理 |
| 403 | `BINDING_REQUIRED` | 未完成绑定状态异常 | 重新注册 |
| 404 | `AGENT_NOT_FOUND` | 管理端/Agent ID 不存在 | — |
| 404 | `COMMAND_NOT_FOUND` | 回执/取指令的 command 不存在 | 丢弃/告警 |
| 409 | `BINDING_CHANGED` | `binding_version` 与当前绑定不一致（改绑后旧凭证版本/旧指令） | 使用响应中最新的 `binding_version`/学校概要更新本地，重试 |
| 409 | `COMMAND_RESULT_CONFLICT` | 同一指令重复回执且结果与首次不同 | 保留首次结果，记录告警 |
| 409 | `COMMAND_IN_PROGRESS` | 同类型指令尚在 pending（可选去重策略） | 等待或查询 |
| 409 | `AGENT_OFFLINE` | 管理端下发指令时 Agent 不在线（>30s 无心跳） | 稍后重试/检查现场 |
| 409 | `TASK_RUNNING_BLOCKED` | 检测任务执行中禁止 STOP/RESTART | 等待任务结束或中止任务后再试 |
| 409 | `MANUALLY_STOPPED` | `desired_state=stopped` 时自动唤醒被拒 | 需显式 `START_SOFTWARE` |
| 409 | `MAINTENANCE_BLOCKED` | 维护模式下禁止自动唤醒/启停/重启 | 先退出维护模式 |
| 410 | `AUTHORIZATION_CODE_USED` | 授权码已使用 | 向超管重新申请 |
| 410 | `AUTHORIZATION_CODE_EXPIRED` | 授权码过期 | 重新申请 |
| 410 | `AUTHORIZATION_CODE_REVOKED` | 授权码被撤销 | 重新申请 |
| 404 | `AUTHORIZATION_CODE_INVALID` | 格式有效的授权码没有对应签发记录 | 核对平台域名和完整授权码 |
| 410 | `AUTHORIZATION_CODE_INVALID` | 缺少 `authorization_code`、格式无效或用途不符 | 检查 JSON 请求体和授权码用途 |
| 413 | `VALIDATION_ERROR` | 请求体超过 64 KB | 缩小报文，事件分批提交 |
| 429 | `RATE_LIMITED` | 注册/心跳/指令轮询过于频繁 | 按 `Retry-After` 退避 |
| 500 | `INTERNAL_ERROR` | 服务端异常（含审计写失败可告警） | 指数退避重试（幂等） |

---

## 5. 状态模型与守护策略

### 5.1 守护程序在线状态（服务端计算）

服务端定时任务（建议每 5 秒扫描）与查询时按 `last_heartbeat_at` 计算，**不要求 Agent 主动报"离线"**（Agent 崩溃/断电时无法上报）：

| 条件（当前时间 - 最近心跳） | 平台状态 | 钉钉动作（状态跃迁才触发） |
|---|---|---|
| 已注册但从未收到心跳 | `never_seen`（未上线） | 不立即报警（可配首次等待阈值） |
| ≤ 30 秒 | `online` | 正常心跳不发；若此前为 abnormal/offline → 发「守护程序重新上线/恢复」通知（恢复级） |
| > 30 秒且 ≤ 60 秒 | `abnormal`（连接异常） | 跃迁到 abnormal 时发「心跳异常」警告（仅一次，直到状态再变） |
| > 60 秒 | `offline`（离线） | 跃迁到 offline 时发「守护程序离线」严重报警；持续离线按配置的 `offline_repeat_seconds`（默认 10 分钟）重复提醒（同事件去重） |
| 重新收到有效心跳 | `online`（恢复） | 发恢复通知（见上） |

- 三个阈值/周期（10s 心跳、30s 异常、60s 离线、10min 重复提醒）均可在平台后台配置（服务端配置；Agent 通过心跳响应拿到上报间隔）。
- 补充：Agent 侧记录"异常退出标记"（服务启动时发现上次非正常结束），启动恢复后通过 `events` 上报 `AGENT_RESTARTED_AFTER_CRASH`（警告级，含上次退出时间/重启原因），与网络恢复区分；服务端按 `event_id` 去重。
- 认证失败告警：服务端对 `INVALID_AGENT_KEY`/`MISSING_AGENT_AUTH` 按 agent_id/IP 计数，阀值（如 10 分钟内 ≥5 次）触发"守护程序认证失败"严重事件；避免刷屏（去重窗口）。

### 5.2 检测软件状态、期望状态与维护模式

**状态判定（不能只看进程存在）：**

| 概念 | 判定 |
|---|---|
| 进程存在 | Windows 进程列表命中 VirusHunter 可执行进程（`process_id` 真实存在） |
| API 健康 | 本机健康接口/控制接口在超时内正常响应（`api_status=healthy`） |
| 正常（`running`） | 进程存在 **且** API 健康 **且** 最近检查通过 |
| 异常退出（`crashed`） | 上次为运行/启动中，本次进程不存在（非本 Agent 主动关闭且非人工停用）|
| 卡死（`unresponsive`） | 进程存在，但连续 N 次（默认 3 次、间隔 5s）API 健康检查失败/超时；或进程无响应超过阈值 |
| 已关闭（`stopped`） | 进程不存在且属于主动关闭/人工停用/维护状态 |
| 恢复中（`starting`/`restarting`） | Agent 已发起启动/重启，等待进程+API 就绪（启动超时默认 60s） |
| 任务状态 `running` | 本机检测软件报告正在执行检测任务（用于安全关闭/重启保护） |

**`desired_state` / `maintenance_mode`：**

- `desired_state`：`running` 表示"期望软件保持运行，异常时允许自动恢复"；`stopped` 表示"人工主动关闭，禁止自动拉起/自动唤醒"；**由 Agent 本地持久化保存（例如 ProgramData\FoodSentinel\agent\state.json，原子写入），平台镜像**。Agent 重启/工控机重启后先加载本地状态。
- `STOP_SOFTWARE` 成功后置 `stopped`；即使之后 Agent 重启、电脑重启、平台自动任务发起 `WAKE_SOFTWARE`，也不得自动启动；只有显式 `START_SOFTWARE`（远程或现场人工）才改回 `running`。
- `maintenance_mode=true`：自动恢复、自动唤醒（含自动任务/看板唤醒）、`START/STOP/RESTART` 远程指令均拒绝（`MAINTENANCE_BLOCKED`）；可执行 `QUERY_STATUS` 与 `SET_MAINTENANCE(enabled:false)`。进入维护模式需管理端指令（或现场 Agent 配置），写本地持久化并上报；退出同样。
- 维护模式下自动检测任务调度：平台在分发任务/唤醒前检查 runtime 的 `maintenance_mode` 与 `desired_state`，不向维护/人工停用学校发起自动唤醒；即使进入，Agent 侧仍二次拒绝，满足"不得绕过"。

### 5.3 自动恢复策略（Agent 本地执行）

阈值均为默认建议值，后台/响应配置可调，Agent 通过心跳响应接收服务端下发参数：

| 项 | 默认值 | 说明 |
|---|---|---|
| 进程检查周期 | 2 秒 | 检查进程是否存在/变化 |
| API 健康检查周期 | 5 秒 | 本机 HTTP/控制接口探测；失败计数 |
| 卡死判定 | 连续 3 次（约 15 秒）失败且进程存在 | → `unresponsive`，上报事件；进入安全恢复判定 |
| 软件状态上报 | 变化立即 + 每 30 秒 | 心跳间隔 10 秒 |
| 自动恢复等待间隔 | 5 / 15 / 60 秒 | 第一次失败后 5s、第二次 15s、第三次 60s 重试 |
| 10 分钟内最大自动恢复次数 | 3 次 | 超过后停止自动重启，上报「连续重启失败」严重，等待人工处理 |
| 稳定重置计数 | 连续正常运行 10 分钟 | 将 `restart_count` 归零，避免长期运行后历史失败累积 |
| 软件启动超时 | 60 秒 | 启动后超过该时间进程/API 仍未就绪 → 失败事件与计数 |
| 远程指令有效期 | 120 秒 | 见 §4.5 |
| 异常持续提醒周期 | 10 分钟 | 离线/严重状态未恢复时的重复通知间隔 |

**自动恢复流程（仅当 `desired_state=running` 且 `maintenance_mode=false` 且安全条件满足）：**

1. 检测到 `crashed` / `unresponsive`（进程不存在或进程存在但 API 连续无响应）→ 先上报 `software/status` + `events`（如 `SOFTWARE_CRASHED` / `SOFTWARE_UNRESPONSIVE`）→ 钉钉警告；
2. 判定安全条件：
   - 若 `task_status=idle` / 无检测任务 → 安全，可直接恢复（进程缺失则启动；卡死则按安全关闭流程，先在安全窗口内复位，再启动）；
   - 若 `task_status=running`：
     - 进程已崩溃/被杀：任务必然中断——先记录严重事件 `SOFTWARE_TASK_INTERRUPTED`（"检测过程中软件异常中断"），按本机安全流程确认/复位后恢复启动；不恢复任务数据（联机任务由接口一既有超时/中止/重测逻辑处理，Agent 不碰业务数据）；
     - 进程还在但卡死：**禁止直接强杀**；等待 `safe_task_wait_seconds`（默认 60 秒）确认任务结束或检测软件/仪器复位留档后再重启；等待期间持续上报并避免多次重复通知；若始终无法安全确认，保持 `unresponsive` 并严重告警，提示现场人工检查（不无限尝试强杀）；
   - 若 `desired_state=stopped` 或 `maintenance_mode=true` → 不自动恢复（停止/维护状态优先）。
3. 执行恢复（启动软件）→ 等待进程+API 就绪（≤60s）→ 上报 `running` + `events(SOFTWARE_AUTO_RECOVERED)` → 钉钉恢复通知；失败则 `restart_count++`，按 5/15/60s 等待重试；10 分钟内超过 3 次 → 停止重试，上报 `SOFTWARE_AUTO_RECOVERY_FAILED` 严重；
4. 主动关闭场景与异常退出严格区分（见 §5.5 表）：平台 `STOP_SOFTWARE` 成功后写 `desired_state=stopped`，Agent 不会自动拉起；进入维护同理。

### 5.4 断网/重连与离线补传

**Agent 断网期间（本地守护不能停）：**

- 心跳失败仅记录网络状态，不阻塞本地进程监控、状态检测、自动恢复、安全判断；本地状态/期望状态/命令台账/事件队列落盘持久化；
- 关键本地行为（检测软件崩溃恢复、维护模式、人工停用）完全依据本地持久化与本地检测，不依赖平台在线；
- `events`（异常/恢复/命令执行结果等）与未确认的失败记录写入本地队列（建议容量 ≥1000 条/至少保留 7 天，超限按策略丢弃最旧并记录 overflow 事件）；远程指令在离线期间无法到达（无法执行），平台侧 `AGENT_OFFLINE` 不创建指令；
- 心跳/状态：保留最新快照即可（不堆积历史心跳），恢复后立即上报最新 `software/status` 与心跳。

**网络恢复后：**

1. 立即发送心跳（带 `binding_version`）；若被 `BINDING_CHANGED`/`AGENT_DISABLED`/`SCHOOL_DISABLED` 按错误处理；
2. 顺序/批量补传本地队列中的 `events`（保留原 `occurred_at`，`event_id` 不变，服务端幂等去重，返回 `duplicates` 也视为成功并从队列移除）；
3. 上报最新 `software/status` 快照；
4. 继续 5 秒轮询 `commands/pending`（断网期间过期的指令服务端已 `expired`，不会执行）；
5. `commands/result` 若网络失败，同样进入本地重试队列（幂等）。

### 5.5 不同关闭/异常场景矩阵（Agent 必须区分）

| 场景 | 自动拉起 | 钉钉 | 说明/实现要点 |
|---|---|---|---|
| 检测软件意外崩溃 | 是（满足安全条件后） | 异常 + 恢复通知 | `desired_state=running` 且非维护；记录 `SOFTWARE_CRASHED`；若任务中中断则额外严重事件 |
| 软件被任务管理器/进程被杀 | 是（满足安全条件后） | 异常 + 恢复通知 | 与崩溃同路径（进程消失且非 Agent 主动关闭） |
| 软件被意外关闭（非平台/非人工） | 是（满足安全条件后） | 异常 + 恢复通知 | 以 `desired_state` 区分：人工/平台 STOP 会先置 stopped，不会误判为异常恢复 |
| 软件卡死（进程在、API 无响应） | 安全判定后重启 | 异常 + 恢复通知（或持续失败严重） | 先等安全窗口/任务结束或留档确认，不强杀运行中任务 |
| FoodSentinel 主动关闭（`STOP_SOFTWARE`） | **否** | 操作通知（信息） | `desired_state=stopped` 持久化；重启 Agent/工控机后仍不拉起 |
| 维护模式（`maintenance_mode=true`） | **否** | 维护通知（信息） | 阻止自动恢复/自动唤醒/远程启停；可查询状态；退出维护需显式操作 |
| FoodSentinel 主动启动（`START_SOFTWARE`） | 是（执行指令） | 执行结果通知（成功信息/失败严重） | 同时置 `desired_state=running`（维护模式下拒绝） |
| 检测中软件异常退出 | 记录中断严重告警后按安全流程恢复 | 严重事件 `SOFTWARE_TASK_INTERRUPTED` | 不伪造/修改检测结果；任务由接口一既有逻辑收尾；Agent 只在安全确认后恢复软件 |
| 自动恢复连续失败 | 停止重试 | 严重报警 `SOFTWARE_AUTO_RECOVERY_FAILED` | 10 分钟内达 3 次失败上限，等人工处理 |
| 守护程序自身崩溃/被停 | Windows Service 自动恢复（SCM 恢复策略）+ 平台离线报警 | 离线报警 + 恢复上线通知 | Agent 不能自己报自己崩溃；由服务管理器和服务端超时共同处理 |

### 5.6 与联机检测模块的协同时序（唤醒/自动任务）

```
看板点击开始 / 自动调度
  │
  ├─ 接口一：工作站在线且就绪？ ── 是 → 创建/领取任务（原流程，接口一不变）
  │
  └─ 否：平台查该校可唤醒 Agent（online、非 maintenance、desired_state=running）
        ├─ 无可用 Agent → 按现有联机逻辑提示工作站离线/不可用（原流程）
        └─ 有 → 接口二创建 WAKE_SOFTWARE 指令（按学校查其当前 Agent 下发；实际一校仅一个 Agent，
                 若历史存在多个则发给全部符合条件的 Agent，管理端也可指定单个 agent_id；
                 不按 device_no 反查）
               Agent 轮询 → 本地校验（非维护/非人工停用/无冲突）→ 调起 VirusHunter → 回执
               VirusHunter 启动 → 接口一 heartbeat(ready) → 领取 run（claim）→ 进度/结果
```

- 联机任务 `queued` 15 秒领取窗口不变：为兼容唤醒耗时，看板开始流程在"工作站当前超过心跳阈值未在线"时，先下发 `WAKE_SOFTWARE` 并显示"正在唤醒检测软件，等待设备就绪后自动开始"。**评审已确认：必须等到设备确实唤醒成功、工作站/检测软件上报心跳并进入可运行状态（接口一 heartbeat 就绪 + 软件状态 running）后，才创建/入队任务**；若等待上限（默认 60 秒）内仍未收到设备心跳/软件运行上报（例如芯片已插入但设备一直未启动），按**未启动问题上报**：页面提示失败原因、不创建无效任务、写 `DeviceAgentEvent` 异常事件并发送钉钉告警，操作员可重新发起或联系管理员。若唤醒被拒绝（维护/人工停用）或超时同样提示原因且不创建无效任务。若工作站已在线，维持原 `wakeRequest`/直接创建流程。
- Agent 与检测设备的对应关系**不落库**：实际按一校一个 Agent 运行，唤醒直接发给该校当前（唯一）在线且符合条件的 Agent；若历史存在多个，则发给全部符合条件的 Agent，管理端也可按 `agent_id` 定点唤醒（现场可据主机名/IP 辨认），不由设备编号推导。
- 检测数据仍只由接口一写入，Agent 仅上报软件"运行态/任务是否在执行"，**不写任务进度、不写检测结果、不写样本参数**。

### 5.7 Windows Service 运行形态（Agent 交付要求）

- Agent 以 **Windows Service** 安装，启动类型「自动」（开机自动运行，不需要人工登录桌面）；配置服务失败恢复策略（Windows SCM recovery：如首次/二次/后续失败自动重启，重置失败计数），服务启动后先加载本地持久化状态并立即尝试心跳/上报（异常退出恢复后上报 `AGENT_RESTARTED_AFTER_CRASH`）。
- Windows Service 运行在 Session 0；若 VirusHunter 带桌面 GUI 或依赖桌面会话/仪器驱动，Service 不能直接创建可见窗口。需现场版本确认启动方式后二选一：① VirusHunter 提供后台/无窗口启动参数（优先）；② Service + 同机用户会话 helper（登录计划任务/托盘程序），由 Service 通过本机 IPC 触发，避免"进程启动成功但界面不可用"。
- 本地持久化文件（状态/台账/事件队列，原子写入、仅服务账号与管理员可改）：
  - `desired_state`、`maintenance_mode`、`binding_version`、学校/Agent 绑定摘要；
  - 已执行 `command_id` 台账（至少 7 天，防重复执行）与未确认结果；
  - 离线事件队列（建议 ≥1000 条/≥7 天）；
  - 运行日志（滚动，避免 72h 占满磁盘）。

---

## 6. 数据模型设计（新增平台级表，public schema）

- 所有新增表位于 **public schema（平台级）**，不改动任何租户 `school_<code>` schema、不改 `TestRecord`、不改 `PathogenOnline*` / `PathogenDevice*` 结构；按项目既有 Prisma 工作流落地（不在生产工作树直接改迁移）。
- 表名/模型名对应需求原文：`device_agents`→`DeviceAgent`、`agent_school_bindings`→`DeviceAgentBinding`、`agent_runtime_status`→`DeviceAgentRuntime`、`agent_commands`→`DeviceAgentCommand`、`agent_events`→`DeviceAgentEvent`；另增 `DeviceAgentAuthorizationCode`（授权码，必要支撑）。
- 所有表均带 `agent_id`，`school_id` 权威字段来自当前绑定/事件发生时的绑定快照；事件/绑定历史保留所属学校，改绑不迁移历史检测数据。

```
model DeviceAgent {
  id               String   @id            // 平台签发，如 AGT-7f3a9c2e；≠ device_no
  school_id        String                 // 权威：School.id
  school_code      String                 // 冗余：当前学校 code（便于租户查询/展示，服务端写入）
  name             String?                // 设备备注名（安装时填）
  hostname         String?
  agent_version    String?
  os_version       String?
  os_arch          String?
  key_hash         String   @unique       // SHA-256(dga_明文)，明文仅注册/轮换时返回一次
  key_prefix       String
  key_last4        String
  binding_version  Int      @default(1)   // 注册=1；每次改绑 +1；旧版本指令失效
  status           String   @default("active") // active / disabled
  registered_by    String?                // 签发授权码的超管（或授权码 id 关联）
  disabled_at      DateTime?
  created_at       DateTime @default(now())
  updated_at       DateTime @updatedAt

  @@index([school_id])
  @@index([school_code])
  @@index([status])
}

model DeviceAgentBinding {
  id                 String   @id @default(cuid())
  agent_id           String
  action             String                // register / rebind / admin_rebind
  from_school_id     String?
  from_school_code   String?
  to_school_id       String
  to_school_code     String
  binding_version    Int
  authorization_code_id String?
  operated_by        String?               // 超管 user id 或 agent 自证
  reason             String?
  created_at         DateTime @default(now())

  @@index([agent_id, created_at])
  @@unique([agent_id, binding_version])
}

model DeviceAgentRuntime {
  agent_id               String   @id      // 1:1 DeviceAgent
  last_heartbeat_at      DateTime?
  agent_status           String?           // running / error（沟通存活用；在线状态由 last_heartbeat_at 计算）
  agent_version          String?
  hostname               String?
  uptime_seconds         Int?
  software_version       String?
  software_status        String?           // running/starting/restarting/stopped/crashed/unresponsive/unknown
  desired_state          String   @default("running") // running / stopped（镜像自 Agent 本地持久化）
  maintenance_mode       Boolean  @default(false)
  process_id             Int?
  api_status             String?           // healthy / unhealthy / unreachable / unknown
  task_status            String?           // idle / running / unknown
  restart_count          Int      @default(0)
  last_error             String?
  software_reported_at   DateTime?
  updated_at             DateTime @updatedAt

  @@index([last_heartbeat_at])
}

model DeviceAgentCommand {
  id               String   @id @default(cuid()) // cmd_...
  agent_id         String
  school_id        String                 // 创建时 Agent 当前学校
  binding_version  Int                    // 创建时绑定版本；执行结果必须匹配
  type             String                 // WAKE_SOFTWARE/START_SOFTWARE/STOP_SOFTWARE/RESTART_SOFTWARE/QUERY_STATUS/SET_MAINTENANCE
  payload          Json?
  status           String   @default("pending") // pending/succeeded/failed/rejected/expired/cancelled
  expires_at       DateTime
  delivery_attempts Int     @default(0)
  last_delivered_at DateTime?
  executed_at      DateTime?
  finished_at      DateTime?
  result_code      String?
  result_message   String?
  result           Json?
  issued_by        String?                // 超管 user id；自动唤醒为 "system"
  idempotency_key  String?
  created_at       DateTime @default(now())
  updated_at       DateTime @updatedAt

  @@index([agent_id, status, created_at])
  @@index([expires_at])
}

model DeviceAgentEvent {
  id               String   @id @default(cuid())
  event_id         String   @unique         // Agent 生成 UUID（服务端生成事件用随机 UUID）
  agent_id         String
  school_id        String                 // 事件发生时的归属学校快照
  binding_version  Int?
  event_type       String                 // 见 §7.2 事件表
  severity         String                 // info / warning / critical / recovery
  occurred_at      DateTime               // Agent 侧发生时间（UTC；补传保留原值）
  received_at      DateTime @default(now())
  details          Json?
  notification_level String?              // info/warning/critical/recovery（服务端判定）
  dedupe_key       String?                // 服务端去重键（agent_id+type+异常周期）
  notified_at      DateTime?              // 钉钉成功发送时间
  notification_result Json?               // 发送结果/失败原因（不阻塞主流程）
  created_at       DateTime @default(now())

  @@index([agent_id, occurred_at])
  @@index([school_id, event_type, occurred_at])
  @@index([dedupe_key])
}

model DeviceAgentAuthorizationCode {
  id           String   @id @default(cuid())
  code_hash    String   @unique           // SHA-256(dgc_明文)，明文仅生成时展示一次
  code_prefix  String
  code_last4   String
  school_id    String
  school_code  String
  purpose      String                     // register / rebind
  status       String   @default("active") // active / used / revoked / expired
  expires_at   DateTime
  used_at      DateTime?
  used_by_agent_id String?
  issued_by    String?                    // 超管 user id
  note         String?
  created_at   DateTime @default(now())

  @@index([school_id, status])
  @@index([expires_at])
}
```

补充：
- 现有钉钉配置复用环境变量；**评审已确认按级别分群并保留回退**：新增三组配置 `DINGTALK_DEVICE_AGENT_SEVERE_WEBHOOK_URL`/`_SECRET`（严重）、`DINGTALK_DEVICE_AGENT_WARNING_WEBHOOK_URL`/`_SECRET`（警告）、`DINGTALK_DEVICE_AGENT_INFO_WEBHOOK_URL`/`_SECRET`（信息/恢复），未配置的级别自动回退现有单群机器人 `DINGTALK_WEBHOOK_URL`/`DINGTALK_SECRET`；不新建机器人配置表；通知发送记录落在 `DeviceAgentEvent.notified_at/notification_result` + `SystemLog` 审计。
- 事件/指令保留策略（评审已确认）：事件与指令默认保留 **≥ 90 天**，由服务端定时任务自动清理超期记录（可配置）；绑定历史 `DeviceAgentBinding` 长期保留；Agent 本机离线队列保留 ≥7 天/≥1000 条。
- `DeviceAgent` 与 `PathogenOnlineDevice` **无外键**；服务端关联仅通过 `school_id`（看板触发唤醒时查该校 Agent）。这是"Agent 不依赖设备编号"的结构保证。

---

## 7. 管理页面与钉钉通知设计

### 7.1 平台超管管理页调整（沿用现有 admin-schools 风格）

1. **学校列表**（`admin-schools.html#view=schools` 学校表格）新增两列：
   - **守护程序**：`● 在线`（绿）/ `● 连接异常`（黄）/ `● 离线`（红）/ `未绑定`（灰）；可按学校关联列表聚合：无 Agent=未绑定；任一在线=在线；无在线但有异常=连接异常；全部离线=离线；多 Agent hover 显示明细。
   - **检测软件**：`● 正常`（绿）/ `● 异常退出` / `● 卡死无响应` / `● 主动关闭` / `● 恢复中` / `● 未知`（灰）；多 Agent 时显示最严重状态并计数。
   - 操作列：已有"管理"或新增"查看"跳转到学校详情对应模块；不改变既有学校管理流程。
2. **超管左侧一级菜单「设备守护（维护程序）」（2026-12-22 调整，不放在学校详情内）**：
   - 原因：全平台所有学校共用同一套维护程序接口（`/api/open/device-agent/*` + `/api/admin/device-agents/*`），学校由平台签发的授权码/凭证绑定解析，不按学校分路径；管理入口必须是平台超管级一级菜单，不能嵌在学校配置里。
   - 页面结构：KPI 总览（已绑定/在线/离线或异常/检测软件异常）→ 维护程序接口使用与对接说明（可展开 + 「生成接口说明 MD」导出）→ 绑定授权码管理（选择学校生成 register/rebind 一次性授权码、默认 24 小时、列表与撤销、明文仅展示一次并复制）→ 全平台守护程序列表（按学校/状态筛选、跨学校展示）→ 选中 Agent 的详情与操作（启动/关闭/重启/唤醒/刷新状态/维护模式/改绑学校/注销旧 Agent、运行日志/指令记录/绑定历史）。
   - 信息卡字段：所属学校、`agent_id`、工控机主机名、Agent 版本、最后心跳、绑定版本、运行时长、`desired_state`、`maintenance_mode`、`process_id`、`api_status`、`task_status`、`restart_count`、`last_error`、最近状态上报时间。
   - 学校列表保留「守护程序」「检测软件」只读状态列作为总览，不提供学校内管理入口；页面数据接口用 §4.4，仅视图可见时每 6 秒刷新。
3. 权限：平台超管（现有超管鉴权中间件）；所有危险操作二次确认并写审计日志；普通学校账号本期不开放远程启停（后续如需可在学校端只读查看，另评审）。
4. 与联机检测页（学校端）：保持左侧一级菜单「联机检测」与现有交互；增加"唤醒"能力调用后的等待提示（§5.6）；不改变联机录入/运行状态/结果图形化页面本身。

### 7.2 钉钉通知规则（服务端统一发送）

- **通道**：钉钉群机器人加签（把现有发送逻辑抽出公共发送器，反馈模块与 Agent 通知共用，不在 Agent 端保存任何钉钉配置）。**评审已确认按级别分群**：严重/警告/信息（含恢复）各对应一组 webhook+secret 环境变量（见 §6 补充），**未配置的级别回退到现有 `DINGTALK_WEBHOOK_URL` + `DINGTALK_SECRET`**，平滑上线；发送失败不阻塞业务受理（写 `SystemLog` 告警，可在后续心跳/扫描重试或由运维处理，参考现有反馈路由做法）。
- **发送主体**：FoodSentinel 服务端。Agent 自身崩溃无法通知自己的离线，因此"守护程序离线"由服务端独立定时任务（建议 5 秒扫描）基于心跳超时判定并发送；软件异常/恢复可由 Agent 上报事件触发或服务端状态跃迁触发（以服务端最终判定为准）。
- **事件通知矩阵**（级别：信息 / 警告 / 严重 / 恢复）：

| 对象 | 事件（`event_type` 建议） | 级别 | 触发方/条件 | 去重/频率 |
|---|---|---|---|---|
| 守护程序 | 首次安装并绑定学校成功 | 信息 | 服务端 register 成功 | 每 Agent 一次 |
| 守护程序 | 绑定学校发生变更（rebind/admin_rebind） | 信息 | 服务端改绑成功（旧校/新校均可见或发一条含 from→to） | 每次改绑一次 |
| 守护程序 | 心跳异常（>30s 未收到） | 警告 | 服务端扫描状态跃迁 online→abnormal | 每异常周期一次 |
| 守护程序 | 持续离线 / 离线（>60s 未收到） | 严重 | 服务端扫描 abnormal/online→offline | 首次立即 + 每 10 分钟（可配）重复提醒 |
| 守护程序 | 异常退出后恢复（服务重启/崩溃恢复） | 警告 | Agent 启动检测到非正常退出标记并上报 `AGENT_RESTARTED_AFTER_CRASH` | 每事件一次 |
| 守护程序 | 重新上线（从 abnormal/offline 恢复） | 恢复 | 服务端收到有效心跳状态跃迁→online | 每次恢复一次 |
| 守护程序 | 认证失败 | 严重 | 服务端 `INVALID_AGENT_KEY` 等计数达阈值 | 阈值/窗口去重 |
| 守护程序 | 进入维护模式 / 退出维护 | 信息 | 指令结果/状态跃迁 | 每次操作一次 |
| 检测软件 | 启动成功（远程/自动） | 信息 | Agent 上报/指令结果 `SOFTWARE_STARTED` | 每次启动一次（自动重复恢复只发恢复级/或按首次） |
| 检测软件 | 主动关闭成功（平台远程关闭） | 信息 | `STOP_SOFTWARE` 结果 | 每次操作一次 |
| 检测软件 | 异常退出（崩溃/被杀） | 警告 | Agent 事件 `SOFTWARE_CRASHED` | 每次异常周期一次 |
| 检测软件 | 进程无响应 / 卡死 | 警告 | Agent 事件 `SOFTWARE_UNRESPONSIVE` | 每次异常周期一次 |
| 检测软件 | API 无响应/不健康 | 警告 | Agent 事件 `SOFTWARE_API_UNHEALTHY` | 去重窗口内一次 |
| 检测软件 | 自动恢复成功 | 恢复 | Agent 事件 `SOFTWARE_AUTO_RECOVERED` | 每次恢复一次 |
| 检测软件 | 自动恢复失败/连续重启失败 | 严重 | `SOFTWARE_AUTO_RECOVERY_FAILED`（重试耗尽） | 每次耗尽一次 |
| 检测软件 | 远程启动失败 / 远程重启失败 | 严重 | 指令结果 `failed`/`rejected`（如超时、启动失败、任务中拒绝），告知管理员 | 每次指令结果一次 |
| 检测软件 | 检测过程中软件异常中断 | 严重 | Agent 事件 `SOFTWARE_TASK_INTERRUPTED` | 每次中断一次 |
| 检测软件 | 进入维护模式 | 信息（软件随维护停用则告知） | 状态/指令 | 每次 |

- **去重/限流**：
  - 只在状态跃迁/异常首次/操作结果时发送；正常周期心跳、正常重复状态上报**不发**。
  - 服务端维护 `dedupe_key`（如 `agent_id:event_type:异常周期起算点`）与 `notified_at`，同一异常持续只发一次（离线持续按 `offline_repeat_seconds` 例外）；恢复后下一周期重新计数。
  - 钉钉群机器人限流约 20 条/分钟：超过时合并摘要或排队（例如 1 分钟内同级别事件合并为一条汇总，严重事件优先），避免刷屏；不阻塞主 API（异步队列/发送失败记录）。
- **消息模板示例**（与需求一致，字段全部来自服务端记录的 runtime/event，不信任 Agent 自定义文案）：

**守护程序离线（严重）**

```
【FoodSentinel 守护程序监控】严重
【守护程序离线】
学校名称：测试学校
守护程序：AGT-7f3a9c2e（SCHOOL-PC-01）
异常时间：2026-12-22 13:48:00
最后心跳：2026-12-22 13:47:00
守护程序状态：离线
检测软件状态：未知
异常描述：连续 60 秒未收到心跳
处理建议：检查学校端电脑、网络及守护程序服务
```

**检测软件异常退出（警告）**

```
【FoodSentinel 检测软件监控】警告
【检测软件异常退出】
学校名称：测试学校
守护程序：AGT-7f3a9c2e（SCHOOL-PC-01）
异常时间：2026-12-22 13:48:00
守护程序状态：在线
检测软件状态：异常退出
处理措施：尝试自动启动检测软件
恢复次数：第 1 次
```

**检测软件自动恢复成功（恢复）**

```
【FoodSentinel 检测软件监控】已恢复
【检测软件自动恢复成功】
学校名称：测试学校
守护程序：AGT-7f3a9c2e（SCHOOL-PC-01）
异常时间：2026-12-22 13:48:00
恢复时间：2026-12-22 13:48:25
异常持续时间：25 秒
守护程序状态：在线
检测软件状态：正常运行
检测 API 状态：正常
```

- 通知发送结果写入事件（`notified_at`/`notification_result`）与 `SystemLog`；失败重试策略可参照现有反馈通道（超时 5 秒，不阻塞主接口）。

---

## 8. 验收清单逐项对齐（25 项）

> 状态：设计落点已定义；实现与实机验证在开发阶段完成。

| # | 验收项 | 设计/接口落点 | 验证方式 |
|---|---|---|---|
| 1 | 首次安装时能够选择并绑定学校 | 超管生成授权码（§4.2）；`authorization-codes/preview` + `register`（§4.3.1）；安装器展示并确认学校 | 有效/过期/已用/撤销授权码；界面显示学校并注册成功 |
| 2 | 守护程序不依赖任何检测设备编号 | Agent 表/接口无 `device_no`；身份=`agent_id`+`school_id` | 不带任何设备编号注册/心跳/指令全通过 |
| 3 | 学校更换检测设备后无需重新绑定 | Agent 绑定仅学校；不改 `PathogenOnlineDevice`/接口一 | 更换/新增设备编号绑定后 Agent 心跳与远程控制仍正常 |
| 4 | 支持授权修改所属学校并保留历史 | `rebind`（授权码）+ 超管 `rebind`；`DeviceAgentBinding` 记录 from/to/版本/操作人/原因 | 改绑成功；历史可查；通知记录 |
| 5 | 修改学校绑定后旧指令自动失效 | `binding_version+1`；旧版本 pending 指令 `cancelled`；接口版本校验 | 改绑前建指令→改绑→旧指令不返回/不被执行 |
| 6 | 同一学校多个 Agent 可以独立识别及控制 | `agent_id` 唯一，1 校 N Agent；管理/指令按 `agent_id` | 同校 2 Agent 各自心跳/状态/启停互不影响 |
| 7 | 守护程序开机自动运行 | Agent 交付为 Windows Service（自动启动） | 重启工控机后无需人工登录即上报心跳 |
| 8 | 守护程序异常退出后自动恢复 | Windows SCM 恢复策略 + Agent 启动检测/事件上报 | 杀进程后自动恢复服务；平台告警并恢复在线 |
| 9 | 守护程序心跳正常上报 | `heartbeat` 10s；响应 `server_time/config` | 抓包/日志核对间隔与状态计算 |
| 10 | 守护程序离线后钉钉报警 | 服务端扫描 >60s → offline 事件 + 钉钉严重 | 停服务 >60s 收到报警（去重/重复周期） |
| 11 | 守护程序恢复在线后钉钉通知 | 有效心跳使状态回到 online → 恢复通知 | 恢复后收到"重新上线/恢复"通知 |
| 12 | 检测软件状态正常上报 | `software/status` 变化即时 + 30s 周期；进程+API+task 字段 | 状态变化/周期上报与台账一致 |
| 13 | FoodSentinel 自动唤醒检测软件 | 联机开始/自动调度触发 `WAKE_SOFTWARE`（§5.6）；状态限制校验 | 软件关闭但 desired=running 时被唤醒，设备上报心跳/运行后再入队并完成任务；维护/人工停用不唤醒；唤醒后未上报心跳/未启动则页面提示+事件+钉钉告警且不创建任务 |
| 14 | FoodSentinel 远程启动检测软件 | 管理端 `start` → `START_SOFTWARE` | 启动成功/失败回执与钉钉 |
| 15 | FoodSentinel 远程关闭检测软件 | `stop` → `STOP_SOFTWARE`；`desired_state=stopped` | 关闭后状态、持久化与通知正确 |
| 16 | FoodSentinel 远程重启检测软件 | `restart` → `RESTART_SOFTWARE` | 重启成功/失败；任务中拒绝 |
| 17 | 主动关闭后不会被自动拉起 | `desired_state=stopped` 本地持久化；`WAKE` 拒绝 `MANUALLY_STOPPED`；重启 Agent/工控机不自动启动 | 远程关闭→重启电脑/Agent→软件保持关闭；自动任务不能绕过；需显式 START |
| 18 | 软件异常退出后安全自动恢复 | 崩溃检测 + 安全条件 + 5/15/60s 重试（§5.3） | 杀软件进程自动恢复；超 3 次停止重试并严重告警 |
| 19 | 软件卡死时能够识别异常 | 进程存在 + API 连续无响应 → `unresponsive`/事件 | 模拟 API 挂起，15s 内报异常并进入安全恢复判定 |
| 20 | 检测任务执行期间禁止不安全的关闭和重启 | 服务端 `TASK_RUNNING_BLOCKED` + Agent 本地二次校验；卡死等待安全窗口 | 任务中发 STOP/RESTART 被拒（服务端不建指令；直接下发也被 Agent 拒绝）；任务结束可操作 |
| 21 | 检测软件异常及恢复通过钉钉通知 | §7.2 事件矩阵 + 去重/限流 + 模板 | 逐一触发事件核对级别/内容/不刷屏 |
| 22 | 重复指令及过期指令不会误执行 | 指令唯一 ID+TTL 120s；Agent 本地已执行台账；同结果幂等；过期不执行 | 重发同指令/超时后取指令/重复回执/同类型 pending 去重 |
| 23 | 断网期间本地守护功能继续运行 | Agent 本地持久化 desired_state/维护/台账/队列；本地监控恢复不依赖平台 | 断网时杀软件仍本地恢复、维护/人工停用保持；断网时无平台指令 |
| 24 | 网络恢复后自动重连及补传异常事件 | 心跳重连 + 事件队列按原 `event_id/occurred_at` 批量补传 + 服务端幂等 | 断网产生多条事件→恢复后全部到达且不重复；过期指令不执行 |
| 25 | 连续 72 小时无人值守稳定性测试 | 见 §8.1 方案 | 通过标准见下 |

### 8.1 72 小时无人值守稳定性测试方案（待执行）

- **环境**：Windows 工控机（或等价 VM）+ Device Agent（Windows Service）+ VirusHunter（或按本机控制协议实现的测试替身，能模拟进程/健康 API/任务状态/响应延迟）；平台使用隔离测试环境（数据盘副本 + 独立库/测试学校，不写生产检测数据）。
- **持续时长**：≥72 小时无人值守，期间不人工干预（仅脚本注入故障与采集指标）。
- **故障注入**（错开时间、每轮可重复）：
  1. 杀 Agent 进程（验证服务自动拉起、恢复上报、离线/恢复通知）；
  2. 杀 VirusHunter 进程（空闲/任务中两种）；
  3. 使 VirusHunter API 无响应/卡死（模拟 30s~3min）；
  4. 断网 5~30 分钟（验证本地守护继续、事件队列、恢复补传与去重）；
  5. 远程指令：正常启动/关闭/重启/唤醒/查询/维护；在任务中下 STOP/RESTART（应被拒）；重复点击/重复指令；过期指令（下发后制造网络延迟/Agent 离线跨过 120s）；
  6. 改绑学校（授权码 rebind / 超管 rebind）与旧指令冲突；注销旧 Agent；
  7. 工控机重启（保留 desired_state=stopped 与 maintenance 场景）；
  8. 观察钉钉通知：数量、级别、去重、重复离线按周期、恢复通知。
- **采集与通过标准**：
  - 心跳持续稳定（在线率 ≥99.9%，正常无断网期间无 >30s 心跳缺口）；
  - 自动恢复成功率 100%（在限次内），恢复耗时符合 5/15/60s 间隔 + 60s 启动超时；
  - 全部事件不丢不重（断网补传后 `DeviceAgentEvent` 条数与事件队列对账一致）；
  - 指令零误执行（过期/重复/改绑后旧指令均未执行；结果幂等）；
  - 人工停用/维护状态未被自动任务绕过（全程验证）；
  - 资源无持续泄漏（Agent 进程内存/句柄、本地队列与日志文件大小在 72h 内稳定上界）；
  - 钉钉无刷屏（同一异常窗口内不重复，离线重复间隔符合配置），模板字段完整。

---

## 9. 实施拆分与待确认事项

### 9.1 实施拆分（供排期；平台侧交付）

1. **P1 平台接口与数据**：新增 Prisma 模型/迁移（public）、`/api/open/device-agent/*`（注册/改绑/心跳/软件状态/事件/待执行指令/指令结果）、`/api/admin/device-agents/*` 与授权码管理、服务端状态/超时扫描、钉钉公共发送器（三级分群+回退）与 90 天清理任务；接口自动化测试（mock Agent 测试替身，覆盖 25 项验收中平台侧条目）。
2. **P2 接口契约与联调支持（配合现场侧）**：冻结接口契约与错误码；提供 mock Agent/模拟检测软件用于联调；现场/设备侧实现 Windows Service Agent 与 VirusHunter 控制适配层（**不属于本次 Web 开发交付**），平台侧仅提供联调环境与问题定位。
3. **P3 平台管理 UI + 联机协同**：学校列表状态列、学校详情「守护程序与检测软件」模块、指令/改绑/授权码交互；联机检测看板开始流程接入按学校 `WAKE_SOFTWARE`，实现"确实唤醒并上报心跳就绪后才入队、未启动则提示+事件+钉钉告警"；72 小时稳定性验收与上线。

### 9.2 评审结论（2026-12-22 全部确认，接口契约冻结依据）

1. **路径命名**：落地为 `/api/open/device-agent/*`（Agent 外连）+ `/api/admin/device-agents/*`（超管），与现有 open/admin 分区一致；**不设** `/api/agent/*` 别名。
2. **授权码签发与有效期**：仅平台超管可在学校管理/学校详情生成；一次性使用，**默认 24 小时有效**（`ttl_seconds=86400`）。
3. **多 Agent 场景**：**一校暂定一个 Agent**（一个学校只有一个食安检测实验室、一台检测电脑，不会有多个 Agent 场景）；数据模型/接口保留 `agent_id` 维度但不作依赖，唤醒默认发往该校当前 Agent。
4. **直接改绑权限**：**授权码改绑 + 超管直改** 两种方式均保留（§4.3.2 与 §4.4 `/api/admin/device-agents/{agent_id}/rebind`），超管直改强制写 `DeviceAgentBinding` 历史与审计、递增 `binding_version` 并使旧指令失效。
5. **钉钉配置**：按级别分群（严重/警告/信息三组独立 webhook+secret 环境变量），**未配置的级别自动回退现有单群机器人**；保留去重与限流（超限合并摘要）策略。
6. **维护模式语义**：进入维护后默认**不自动关闭软件**，仅禁止自动恢复/自动唤醒/远程启停（`START/STOP/RESTART`）；管理端可勾选"同时安全关闭软件"；维护模式下允许 `QUERY_STATUS` 与退出维护。
7. **VirusHunter 本机控制与 Agent 交付边界**：平台侧只负责接口、数据、管理页面与联机流程；Agent 守护程序/安装器及 VirusHunter 本地控制适配由现场/设备侧实现，按**可插拔适配层**推进，平台先用 mock Agent 测试替身验证，不阻塞开发。
8. **数据保留与审计**：事件/指令保留 ≥90 天并定时自动清理，绑定历史长期保留；通知/操作写 `SystemLog` 审计。
9. **联机检测看板开始流程**：工作站离线时先下发 `WAKE_SOFTWARE`，必须等设备确实唤醒并上报心跳/进入可运行状态后才创建入队任务；等待上限（默认 60 秒）内未启动（如已插芯片但设备未起来）则页面提示 + `DeviceAgentEvent` 落库 + 钉钉告警，不创建无效任务。

---

## 9.3 实现记录（平台侧 P1/P3，2026-12-22）

按本文件 §9.2 评审结论实现；**学校端 Device Agent 守护程序/安装器不在本次交付范围**（由现场/设备侧按本契约实现，平台侧提供接口与测试替身/mock 验证）。

- **数据模型与迁移**：`backend/prisma/schema.prisma` 新增 6 个模型（`DeviceAgent` / `DeviceAgentBinding` / `DeviceAgentRuntime` / `DeviceAgentCommand` / `DeviceAgentEvent` / `DeviceAgentAuthorizationCode`）；迁移 `backend/prisma/migrations/20261222120000_device_agent_tables`（`-- @scope: both`，public 权威表 + 租户同名空表对齐）。无外键、无 `device_no` 依赖。
- **平台接口**：`backend/routes/deviceAgentRoutes.js` + `backend/lib/deviceAgent.js` / `deviceAgentService.js`。
  - open 面 `/api/open/device-agent/*`：`authorization-codes/preview`、`register`、`rebind`、`heartbeat`、`software/status`、`events`、`commands/pending`、`commands/result`（请求体 64KB 上限）。
  - admin 面 `/api/admin`：`/schools/:schoolCode/device-agent/authorization-codes`（GET/POST）、`/device-agent/authorization-codes/:id/revoke`、`/device-agents` 列表/详情/events/commands/bindings、指令 `/start|/stop|/restart|/wake|/query-status|/maintenance`、`/disable`、`/rebind`（全部超管 JWT + 审计）。
  - 默认值按评审结论：授权码默认 86400 秒（24h）、一次性；维护模式禁止自动/远程启停（允许查询与退出维护）；任务执行中拒绝 STOP/RESTART；人工停用 `desired_state=stopped` 拒绝 WAKE；改绑（授权码或超管直改）递增 `binding_version` 并取消旧版本 pending 指令。
- **通知与扫描**：`backend/lib/deviceAgentNotifier.js`（钉钉三级分群环境变量 + 未配级别回退现有 `DINGTALK_WEBHOOK_URL/SECRET`，超限合并摘要）；`backend/lib/deviceAgentScanner.js`（5 秒扫描：abnormal/offline/重复离线提醒去重、过期指令/授权码处理、事件/指令 90 天保留清理）；在 `server.js` 启动。
- **联机检测协同**：`backend/routes/pathogenOnlineRoutes.js` 新增 `POST /api/pathogen-online/devices/:deviceId/wake-agent` 与 `GET /api/pathogen-online/devices/:deviceId/wake-status`，`GET /devices` 附带 `guard` 概览；`frontend/js/modules/PathogenOnline.js` 工作站离线/上位机未运行时先唤醒并显示等待，待设备心跳就绪 + 软件 running 后自动入队；等待上限 60 秒未启动则页面提示 + `SOFTWARE_NOT_STARTED` 事件 + 钉钉告警，不创建无效任务。
- **管理端**：超管左侧新增一级菜单「设备守护（维护程序）」，`frontend/js/modules/adminSchools/views/deviceAgentView.js` 实现平台级统一管理页（全平台守护程序列表按学校/状态筛选、远程启停/维护/改绑/注销、绑定授权码按学校生成/撤销、运行日志/指令记录/绑定历史、统一接口说明与 MD 导出）；学校详情不放入口；`schoolsListView.js` + `admin-schools.html` 学校列表保留「守护程序」「检测软件」只读状态列。
- **测试**：`backend/tests/device-agent/deviceAgent.unit.test.mjs`（11 项）、`backend/tests/device-agent/deviceAgent.integration.test.mjs`（隔离库全流程）、`tests/frontend/deviceAgentView.test.js`（4 项）、`tests/frontend/pathogenOnline.test.js`（新增唤醒流程 2 项）；`npm run build` 通过；隔离库验证新迁移逐租户回放与 `syncAllTenantSchemas` 门禁通过。
- **部署注记**：发布需执行 `prisma migrate deploy`（public）+ `npm run db:sync`（各租户空表对齐，新迁移为 `@scope: both`）+ `prisma generate`，并同步 `dist/` 与重建后的 `frontend/css/tailwind.css`。

---

*本文件为需求整理与接口设计评审稿（§9.3 为平台侧已实现记录）。学校端 Agent 守护程序由现场/设备侧按本文接口契约实现。*
