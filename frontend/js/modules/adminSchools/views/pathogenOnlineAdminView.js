/*
 * 病原体联机管理视图（2026-12-17）
 * ------------------------------------------------------------
 * 控制台独立一级菜单「病原体联机」，与「病原体设备」（自动上传）完全隔离：
 *   1. 全平台通用联机密钥（方案 A，vhon_...）：创建 / 轮换 / 启停，一次性明文展示与复制；
 *   2. 独立联机接口参数：/api/open/pathogen-online/*（含 bootstrap 离线缓存与 results 入库/补传）；
 *   3. 联机设备绑定台账：设备编号 ↔ 学校、默认入库操作人、默认食堂、实时心跳状态、启停与删除。
 */
import { escapeHtml } from '../ui.js';

const CONNECTION_LABELS = {
    unregistered: ['未接入', 'bg-gray-100 text-gray-600'],
    offline: ['已离线', 'bg-gray-100 text-gray-600'],
    host_not_running: ['上位机未运行', 'bg-amber-50 text-amber-700'],
    device_disconnected: ['检测仪未连接', 'bg-amber-50 text-amber-700'],
    chip_missing: ['芯片未就绪', 'bg-amber-50 text-amber-700'],
    checking: ['检查中', 'bg-blue-50 text-blue-700'],
    ready: ['设备就绪', 'bg-emerald-50 text-emerald-700'],
    busy: ['检测中/忙', 'bg-indigo-50 text-indigo-700'],
    fault: ['设备故障', 'bg-red-50 text-red-700'],
};

function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
}

/* ─────────── 接口使用与对接说明（页面展示 + 生成最新说明 MD 文档的唯一事实源） ───────────
 * 口径与 backend/routes/pathogenOnlineRoutes.js、backend/lib/pathogenOnlineIngest.js、
 * docs/PATHOGEN_DEVICE_INTEGRATION.md「联机检测 · 看板与现场工作站接口」对齐。
 * 接口清单/状态/错误码由下面常量生成（与页面「独立联机接口参数」同源），
 * 点击「生成最新说明 MD 文档」时按当前最新模板实时替换 <平台域名> 并写入生成时间。
 * 管理页允许调整说明（本浏览器 localStorage 保存调整稿），导出即按调整后的最新说明生成。 */
const GUIDE_STORAGE_KEY = 'po_online_guide_md_v1';

const STATION_ENDPOINTS = [
    ['GET', '/connection', '检查 HTTPS 连通、设备绑定与学校开关（不产生心跳、不领取任务）'],
    ['GET', '/bootstrap', '拉取本校食堂名单、样本类型、默认食堂（断网离线缓存）'],
    ['POST', '/heartbeat', '约每 2 秒上报工作站状态，返回 wakeRequest / draft / 当前任务'],
    ['POST', '/runs/:id/claim', '领取开始指令并复核仪器实读芯片（15 秒内有效）'],
    ['POST', '/runs/:id/events', '上报进度（running）、完成归档（finished）、中止复位（stopped/reset）等事件'],
    ['POST', '/results', '提交正式检测结果入库（联网任务 online_run 或断网补传 offline_backfill）'],
];

const STATION_STATES = [
    ['host_not_running', 'VirusHunter 上位机未启动'],
    ['device_disconnected', '上位机已连接，检测设备未连接'],
    ['chip_missing', '检测设备已连接，芯片未识别'],
    ['checking', '正在核对设备和芯片'],
    ['ready', '检测设备就绪（须带 chipNumber、panel、projects、selectable）'],
    ['busy', '检测设备正在运行或复位'],
    ['fault', '检测设备报告故障'],
];

const RUN_STATES = [
    ['queued', '开始指令已提交，等待工作站领取（15 秒内未领取即过期）'],
    ['starting', '指令已领取，等待设备确认启动'],
    ['running', '检测进行中（持续上报进度）'],
    ['cancel_requested', '中止指令待现场确认'],
    ['reset_pending', '设备已停止，等待复位'],
    ['awaiting_result', '设备已完成，等待结果入库'],
    ['completed', '检测结果已入库'],
    ['aborted', '任务已中止'],
    ['failed', '检测未完成（设备故障 / 启动被拒等）'],
    ['expired', '开始指令过期，需重新开始'],
];

const ONLINE_ERROR_CODES = [
    ['INVALID_ONLINE_KEY', '401', '通用联机密钥缺失、无效或已停用'],
    ['MISSING_DEVICE_NO', '400', '缺少设备编号（X-Device-No 或报文 DeviceNo/deviceNo）'],
    ['INVALID_DEVICE_NO', '400', '设备编号格式非法（仅字母、数字、连字符、下划线，1~64 位）'],
    ['DEVICE_MISMATCH', '403', '请求头与报文中的设备编号不一致；结果报文设备与绑定不一致'],
    ['ONLINE_DEVICE_NOT_REGISTERED', '403', '设备编号未在平台「病原体联机」登记'],
    ['ONLINE_DEVICE_DISABLED', '403', '联机设备已停用'],
    ['IP_DENIED', '403', '来源 IP 不在联机设备白名单内'],
    ['SCHOOL_DISABLED', '403', '设备归属学校已停用或不存在'],
    ['（HTTP 403，error 文案）', '403', '本校未开放联机检测（学校开关 pathogen_online_enabled 未开启）'],
    ['VALIDATION_ERROR', '400/422', '报文或任务参数校验失败（可读原因见 message）'],
    ['ONLINE_RUN_UNAUTHORIZED', '403', '联机结果与当前设备绑定或任务不一致'],
    ['ONLINE_RESULT_BLOCKED', '409', '任务尚未正常结束或已中止，不接受结果'],
    ['ONLINE_CHIP_MISMATCH', '409', '报告芯片编号与联机任务不一致'],
    ['ONLINE_RESULT_CHANGED', '409', '同一联机任务重传的报告内容与首次提交不一致'],
    ['BINDING_USER_MISSING', '422', '默认入库操作人不存在或已停用，请在管理页改绑'],
    ['TENANT_WRITE_BARRIER', '503', '学校正在恢复数据，需稍后重传'],
    ['ONLINE_RUN_UNAVAILABLE', '503', '联机任务暂时无法核实，请重传原报文'],
    ['ONLINE_RECEIPT_PENDING', '503', '结果已处理但回执待确认，可重传原报文'],
    ['RECORD_BUSY', '409', '该档案正在被并发更新，请稍后重试'],
];

function onlineGuideTemplate() {
    return [
        '# 病原体联机检测接口 · 使用与对接说明',
        '',
        '> 面向现场 VirusHunter 工作站 / 联机检测对接方。本说明由「病原体联机」管理页按平台当前最新对接口径生成，与「生成最新说明 MD 文档」同源。',
        '',
        '## 1. 接口概况',
        '',
        '| 项 | 值 |',
        '|---|---|',
        '| 接口基址 | `<平台域名>/api/open/pathogen-online` |',
        '| 请求头 | `X-Online-Key: vhon_...`（全平台通用联机密钥）+ `X-Device-No: <设备编号>`（也可在报文/查询参数携带 `DeviceNo` 或 `deviceNo`） |',
        '| Content-Type | `application/json`（结果报文上限 2MB） |',
        '| 心跳间隔 | 建议约 2 秒一次；超过 12 秒无心跳，看板显示「与现场联机服务的通信已中断」 |',
        '| 任务领取窗口 | 开始指令入队后 15 秒内须领取，否则过期（`expired`） |',
        '| 数据归属 | 由设备编号在「病原体联机」台账查归属学校；通用联机密钥与「病原体设备」上传密钥 `X-API-Key` 完全独立、互不通用 |',
        '| 结果入库 | 写入所属学校租户 `TestRecord`（`source=device`，`onlineMode=online_run` 或 `offline_backfill`），与手动录入、设备自动采集同一份检测记录、同一列表 |',
        '',
        '## 2. 工作站接口清单',
        '',
        '| 方法 | 相对路径 | 说明 |',
        '|---|---|---|',
        ...STATION_ENDPOINTS.map(([method, path, desc]) => `| \`${method}\` | \`${path}\` | ${desc} |`),
        '',
        '## 3. 接入前准备（平台超管操作）',
        '',
        '1. 打开左侧「病原体联机」页，在「全平台通用联机密钥（方案 A）」卡片点击**创建/轮换密钥**，立即复制一次性展示的明文 `vhon_...`（库中仅保存 SHA-256）。',
        '2. 在同一页「联机设备绑定台账」点击**新增联机设备**：填写设备编号（字母/数字/连字符/下划线，1~64 位）、归属学校、默认入库操作人（校内 active 用户）、默认食堂（可选）、IP 白名单（可选，留空不限制）。',
        '3. 在「学校管理 → 对应学校 → 基本信息」勾选**开启联机检测（左侧一级菜单「联机检测」）**并保存；开关关闭后工作站可继续回传已领取任务，但学校账号无法发起新任务。',
        '4. 工作站端配置接口基址 `https://<平台域名>/api/open/pathogen-online`、通用联机密钥与设备编号（请求头 `X-Online-Key` / `X-Device-No`，或报文 `DeviceNo`）。',
        '',
        '## 4. 对接流程与状态回执',
        '',
        '1. `GET /connection` 自检 HTTPS 连通与设备绑定（不生成心跳、不领取任务）。',
        '2. `GET /bootstrap` 拉取本校食堂名单、样本类型、默认食堂与学校开关，缓存供断网使用。',
        '3. `POST /heartbeat`（约 2 秒/次）：`state` 为 `host_not_running` / `device_disconnected` / `chip_missing` / `checking` / `ready` / `busy` / `fault` 之一，可带 `message`；`ready` 时必须携带实读芯片 `chipNumber`、`panel`（`"25"`/`"19"`/`"8"`）、`projects: [{ id, name }]`、`selectable`。',
        '   - 心跳响应包含：`deviceNo`、`schoolOnlineEnabled`、`wakeRequest`（看板请求调起上位机，下次心跳用 `wakeAck` 回传同一 ID）、`draft`（看板录入草稿快照，以 `draft.id` 去重）、`run`（当前任务、`detectionNumber`、`command`：`claim` / `stop` / `reset`）、`blocked`。',
        '   - 收到 `run.command === "claim"` → 调用 `POST /runs/:id/claim` 提交复核后的 `{ "chipNumber": "..." }`；`wakeRequest` 需在本机调起 VirusHunter 后用 `wakeAck` 确认。',
        '4. `POST /runs/:id/events`（`sequence` 从 1 递增；相同序号重复提交幂等）：',
        '   - 设备确认启动后上报 `event: "running"`；之后继续用 `running` 推 `percent`、`elapsedSeconds`、`remainingSeconds`、`phase`、`message`（进度来自仪器实读）。',
        '   - 正常完成并本地归档后上报 `{ "event": "finished", "archiveRef": "现场归档路径" }` → 任务进入 `awaiting_result`。',
        '   - 收到 `command: "stop"` 后停止并归档，报 `{ "event": "stopped", "archiveRef": "..." }` → `reset_pending`；仪器确认复位后报 `{ "event": "reset", "resetConfirmed": true }` → `aborted`。',
        '   - 启动被拒（未开始且仪器空闲）：`event: "start_rejected"` + `confirmedIdle: true` + 原因；设备故障：`event: "failed"` + `archiveRef` + `resetConfirmed: true` + 原因；尚未启动即中止：`event: "cancel_no_start"` + `confirmedIdle: true`。',
        '   - 启动响应丢失或重连：先按 `run.id` 核对本地执行日志与仪器实际状态，勿重复启动；重复任务/停止/复位指令只返回此前状态。',
        '5. `POST /results` 提交正式结果：`DetectionNumber` 必须为领取回执的 `VH-ONLINE-<任务UUID>`（也可同时传 `runId`），`ChipNumber` 与任务参数一致；联网任务回传完整报文，断网本地运行后补传额外携带 `onlineParameters`。',
        '',
        '**任务状态**（看板轮询 `GET /api/pathogen-online/devices` 展示）：',
        '',
        '| 状态 | 含义 |',
        '|---|---|',
        ...RUN_STATES.map(([code, text]) => `| \`${code}\` | ${text} |`),
        '',
        '**工作站连接状态**（心跳快照，超过 12 秒未更新看板显示通信中断）：',
        '',
        '| 状态 | 含义 |',
        '|---|---|',
        ...STATION_STATES.map(([code, text]) => `| \`${code}\` | ${text} |`),
        '',
        '## 5. 报文示例',
        '',
        '### 5.1 心跳（就绪）',
        '',
        '`POST /heartbeat`（请求头 `X-Online-Key` + `X-Device-No`）：',
        '',
        '```json',
        '{',
        '  "state": "ready",',
        '  "message": "",',
        '  "chipNumber": "SIM-CHIP-0001",',
        '  "panel": "8",',
        '  "selectable": true,',
        '  "projects": [',
        '    { "id": "target-1", "name": "沙门氏菌" },',
        '    { "id": "target-2", "name": "单核细胞增生李斯特氏菌" }',
        '  ],',
        '  "wakeAck": "（若上次心跳返回 wakeRequest，则回传同一 ID）"',
        '}',
        '```',
        '',
        '### 5.2 领取开始指令',
        '',
        '`POST /runs/<runId>/claim`：',
        '',
        '```json',
        '{ "chipNumber": "SIM-CHIP-0001" }',
        '```',
        '',
        '### 5.3 进度 / 完成 / 中止事件',
        '',
        '`POST /runs/<runId>/events`：',
        '',
        '```json',
        '{ "event": "running", "sequence": 1, "percent": 35, "elapsedSeconds": 30, "remainingSeconds": 60, "phase": "扩增中", "message": "荧光 PCR 扩增中" }',
        '{ "event": "finished", "sequence": 2, "archiveRef": "C:/VH/runs/20261218001.vhfl" }',
        '```',
        '',
        '中止流程：`{ "event": "stopped", "sequence": 3, "archiveRef": "..." }` → `{ "event": "reset", "sequence": 4, "resetConfirmed": true }`。',
        '',
        '### 5.4 正式结果入库',
        '',
        '`POST /results` 请求体（字段口径同病原体设备上传报文，另以 `DetectionNumber` 关联联机任务）：',
        '',
        '```json',
        '{',
        '  "DeviceNo": "VH-ONLINE-001",',
        '  "ChipName": "四通道微流控芯片",',
        '  "ChipNumber": "SIM-CHIP-0001",',
        '  "DetectionNumber": "VH-ONLINE-<任务UUID>",',
        '  "DetectionDateTime": "2026-12-18 10:00:00",',
        '  "DetectionEndDateTime": "2026-12-18 10:02:00",',
        '  "SampleStr": "一食堂 餐盘涂抹样",',
        '  "DetectionPeopleStr": "张三",',
        '  "FileName": "online.vhfl",',
        '  "Parms": { "FAM-1": "沙门氏菌", "FAM-2": "单核细胞增生李斯特氏菌", "HEX-1": "内参" },',
        '  "ResultList": { "FAM-1": true, "FAM-2": true, "HEX-1": true },',
        '  "CTList": { "FAM-1": "27.4", "FAM-2": "32.6", "HEX-1": "25.8" },',
        '  "OptimizationDataLists": { "FAM-1": [0.1, 0.4, 1.2, 2.0], "FAM-2": [0.1, 0.3, 1.0, 1.8], "HEX-1": [0.1, 0.4, 1.1, 1.9] }',
        '}',
        '```',
        '',
        '断网本地运行后补传时，报文增加 `onlineParameters`：',
        '',
        '```json',
        '{',
        '  "onlineParameters": {',
        '    "canteen": "一食堂",',
        '    "sampleId": "SAMPLE-ON-01",',
        '    "sampleInfo": "一食堂 餐盘涂抹样",',
        '    "sampleType": "餐具·工用具涂抹样",',
        '    "inspector": "张三",',
        '    "remarks": "断网补传"',
        '  }',
        '}',
        '```',
        '',
        '### 5.5 错误码',
        '',
        '| 错误码 | HTTP | 说明 |',
        '|---|---|---|',
        ...ONLINE_ERROR_CODES.map(([code, http, desc]) => `| \`${code}\` | ${http} | ${desc} |`),
        '',
        '## 6. 数据入库与幂等口径',
        '',
        '- 结果写入所属学校租户 `TestRecord`（`test_type=pathogen`），来源 `source=device`，与手动导入 / 设备自动采集记录同表、同一列表、同一来源标签「设备」，不另起一套数据。',
        '- `onlineMode`：`online_run` 表示联网任务入库，`offline_backfill` 表示断网补传。',
        '- 幂等：同芯片编号 + 同内容指纹重传返回 `duplicated: true`（不重复入库）；同芯片编号不同数据会入库并标记人工复核；同一档案（食堂 / 样本描述 / 设备）更换新芯片为「复测轮次」。',
        '- 中止任务仅保留现场归档，不写入检测结果；带联机编号的迟到报文由平台拦截。',
        '- 看板「联机检测」页的运行状态 / 阶段 / 剩余时间来自进度事件；完成后按回执读取同一条记录 `rawDetection` 展示点位靶标、阳性/阴性、Ct 值与荧光扩增曲线。',
        '',
        '---',
        '',
        '本说明由平台「病原体联机」控制台按当前最新接口口径生成；如对接口径调整，请在本页更新说明后点击「生成最新说明 MD 文档」导出最新 Markdown。',
    ];
}

/** 管理页本机调整稿（localStorage；仅本浏览器生效，未调整时使用平台最新内置说明） */
function readGuideOverride() {
    try {
        const raw = localStorage.getItem(GUIDE_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed.md === 'string' && parsed.md.trim()
            ? { md: parsed.md, savedAt: parsed.savedAt || null }
            : null;
    } catch {
        return null;
    }
}

function writeGuideOverride(md) {
    try {
        localStorage.setItem(GUIDE_STORAGE_KEY, JSON.stringify({ md, savedAt: new Date().toISOString() }));
    } catch { /* 存储不可用则仅本次页面内生效 */ }
}

function clearGuideOverride() {
    try { localStorage.removeItem(GUIDE_STORAGE_KEY); } catch { /* ignore */ }
}

/** 生成最新说明 MD：替换 <平台域名> 并在末尾写入生成时间与来源（默认/调整稿）。 */
function buildOnlineGuideMd({ template, origin = '', now = new Date(), source = '平台最新内置说明' } = {}) {
    const raw = typeof template === 'string' && template.trim() ? template : onlineGuideTemplate().join('\n');
    const md = raw.replace(/<平台域名>/g, origin);
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    return `${md.trimEnd()}\n\n---\n\n> 生成时间：${stamp}（站点 ${origin}）；说明来源：${source}；如需最新说明请在管理台「病原体联机」页点击「生成最新说明 MD 文档」。\n`;
}

/** 极简 Markdown → HTML（服务页面内嵌说明；每分支必须推进 i，防死循环）。 */
function mdInline(s) {
    return escapeHtml(s)
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/`([^`]+)`/g, '<code class="font-mono text-xs bg-gray-100 px-1 rounded">$1</code>');
}

function renderMdBlocks(lines) {
    const out = [];
    const src = Array.isArray(lines) ? lines : [];
    let i = 0;
    while (i < src.length) {
        const line = String(src[i]);
        if (line.startsWith('```')) {
            const buf = [];
            i += 1;
            while (i < src.length && !String(src[i]).startsWith('```')) buf.push(src[i++]);
            if (i < src.length) i += 1;
            out.push(`<pre class="text-xs rounded-lg p-3 mb-2" style="overflow:auto;max-height:320px;background:#111827;color:#f3f4f6">${escapeHtml(buf.join('\n'))}</pre>`);
            continue;
        }
        if (line.startsWith('|')) {
            const rows = [];
            while (i < src.length && String(src[i]).startsWith('|')) rows.push(src[i++]);
            const head = rows[0] || '';
            const body = rows.slice(2);
            const cells = (r) => String(r).split('|').slice(1, -1).map((x) => x.trim());
            out.push(`<div class="mb-2" style="overflow:auto"><table class="w-full text-xs">
                <thead><tr class="text-left text-gray-500 border-b">${cells(head).map((h) => `<th class="py-1 px-2">${mdInline(h)}</th>`).join('')}</tr></thead>
                <tbody>${body.map((r) => `<tr class="border-b last:border-0">${cells(r).map((x) => `<td class="py-1 px-2 align-top">${mdInline(x)}</td>`).join('')}</tr>`).join('')}</tbody>
            </table></div>`);
            continue;
        }
        if (/^#{1,4}\s/.test(line)) {
            out.push(`<p class="text-sm font-bold text-gray-800 mt-4 mb-1 border-b border-gray-200 pb-1">${mdInline(line.replace(/^#{1,4}\s/, ''))}</p>`);
            i += 1;
            continue;
        }
        if (line.startsWith('> ')) {
            out.push(`<p class="text-xs text-gray-600 border-l-2 border-gray-300 pl-2 mb-1">${mdInline(line.slice(2))}</p>`);
            i += 1;
            continue;
        }
        if (/^- /.test(line)) {
            out.push(`<p class="text-xs text-gray-600 mb-1 pl-2">• ${mdInline(line.slice(2))}</p>`);
            i += 1;
            continue;
        }
        if (/^\d+\.\s/.test(line)) {
            out.push(`<p class="text-xs text-gray-600 mb-1 pl-2">${mdInline(line)}</p>`);
            i += 1;
            continue;
        }
        if (line.trim() === '') { i += 1; continue; }
        out.push(`<p class="text-xs text-gray-600 mb-1">${mdInline(line)}</p>`);
        i += 1;
    }
    return out.join('');
}

export function initPathogenOnlineAdminView({ API_BASE, authHeaders, notify }) {
    const state = {
        schools: [],
        devices: [],
        summary: { total: 0, active: 0, online_now: 0, disabled: 0, result_count: 0 },
        key: null,
        issuedPlainKey: '',
        schoolFilter: '',
        statusFilter: '',
        editingId: null,
        pollTimer: null,
        guideEditing: false,
        guideDraft: '',
    };

    const el = (id) => document.getElementById(id);
    const origin = typeof window !== 'undefined' ? window.location.origin : '';

    async function api(path, opts = {}) {
        const resp = await fetch(`${API_BASE}/api/admin/pathogen-online${path}`, {
            method: opts.method || 'GET',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: opts.body ? JSON.stringify(opts.body) : undefined,
        });
        const j = await resp.json().catch(() => ({}));
        if (!resp.ok || j.success === false) throw new Error(j.error || `HTTP ${resp.status}`);
        return j.data;
    }

    async function loadSchools() {
        try {
            const resp = await fetch(`${API_BASE}/api/admin/schools`, { headers: authHeaders() });
            const j = await resp.json().catch(() => ({}));
            const rows = Array.isArray(j.data) ? j.data : (Array.isArray(j.schools) ? j.schools : []);
            state.schools = rows.map((s) => ({
                code: s.code,
                name: s.name || s.code,
                status: s.status,
                pathogen_online_enabled: s.pathogen_online_enabled === true,
            }));
        } catch {
            state.schools = [];
        }
    }

    function renderSkeleton() {
        const host = el('adminViewPathogenOnline');
        if (!host) return;
        host.innerHTML = `
        <div class="container mx-auto px-4 py-6 max-w-[2000px] space-y-5">
            <div class="flex items-center justify-between flex-wrap gap-3">
                <div>
                    <h2 class="text-xl font-semibold text-gray-800"><i class="fas fa-satellite-dish text-indigo-600 mr-2"></i>病原体联机</h2>
                    <p class="text-xs text-gray-500 mt-1">
                        面向联机检测客户：使用全平台通用联机密钥（<code>X-Online-Key</code>）配合设备编号（<code>X-Device-No</code>）识别学校与设备，与「病原体设备」自动上传完全独立、密钥互不通用。
                    </p>
                </div>
                <div class="flex items-center gap-2">
                    <button type="button" data-po-act="refresh" class="px-3 py-1.5 text-sm bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition"><i class="fas fa-sync-alt mr-1"></i>刷新</button>
                    <button type="button" data-po-act="new" class="px-3 py-1.5 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition shadow"><i class="fas fa-plus mr-1"></i>新增联机设备</button>
                </div>
            </div>

            <div class="admin-kpi-grid">
                <div class="admin-kpi-card">
                    <div class="admin-kpi-label">联机设备总数</div>
                    <div id="poKpiTotal" class="admin-kpi-value">0</div>
                    <div class="admin-kpi-sub">已登记绑定设备</div>
                </div>
                <div class="admin-kpi-card">
                    <div class="admin-kpi-label">启用中</div>
                    <div id="poKpiActive" class="admin-kpi-value">0</div>
                    <div class="admin-kpi-sub">允许联机与补传</div>
                </div>
                <div class="admin-kpi-card">
                    <div class="admin-kpi-label">当前在线</div>
                    <div id="poKpiOnline" class="admin-kpi-value">0</div>
                    <div class="admin-kpi-sub">12 秒内有工作站心跳</div>
                </div>
                <div class="admin-kpi-card">
                    <div class="admin-kpi-label">累计联机入库</div>
                    <div id="poKpiResults" class="admin-kpi-value">0</div>
                    <div class="admin-kpi-sub">含实时联机与断网补传</div>
                </div>
            </div>

            <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div class="admin-card space-y-3">
                    <div class="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                            <h3 class="text-base font-semibold text-gray-800"><i class="fas fa-key text-amber-500 mr-1.5"></i>全平台通用联机密钥（方案 A）</h3>
                            <p class="text-xs text-gray-500 mt-0.5">所有联机工作站共用此密钥，仅用于 <code>/api/open/pathogen-online/*</code>，与原「病原体设备」上传密钥互不通用。</p>
                        </div>
                        <div class="flex items-center gap-2">
                            <button type="button" data-po-act="key-create" class="px-3 py-1.5 text-xs bg-indigo-600 text-white rounded hover:bg-indigo-700">创建/轮换密钥</button>
                            <button type="button" id="poKeyToggleBtn" data-po-act="key-toggle" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200 hidden">停用</button>
                        </div>
                    </div>
                    <div id="poKeyStatus" class="text-sm text-gray-700 bg-gray-50 border border-gray-200 rounded p-3">加载中…</div>
                    <div id="poKeyIssuedBox" class="hidden rounded border border-amber-200 bg-amber-50 p-3 space-y-2">
                        <div class="text-xs font-medium text-amber-900">本次签发的通用联机密钥（明文仅展示一次，请立即复制保存）：</div>
                        <div class="flex items-center gap-2">
                            <input id="poKeyIssuedInput" readonly class="flex-1 rounded border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-mono">
                            <button type="button" data-po-act="key-copy" class="px-3 py-1.5 text-xs bg-amber-600 text-white rounded hover:bg-amber-700">复制密钥</button>
                        </div>
                    </div>
                </div>

                <div class="admin-card space-y-3">
                    <div class="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                            <h3 class="text-base font-semibold text-gray-800"><i class="fas fa-plug text-blue-500 mr-1.5"></i>独立联机接口参数</h3>
                            <p class="text-xs text-gray-500 mt-0.5">请求头固定携带 <code>X-Online-Key</code> 与 <code>X-Device-No</code>（或报文 <code>DeviceNo</code>）。</p>
                        </div>
                        <button type="button" data-po-act="copy-endpoints" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200">复制接口参数 JSON</button>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs font-mono text-gray-600 bg-gray-50 border border-gray-200 rounded p-3">
                        ${STATION_ENDPOINTS.map(([method, path]) => `<div>${method} /api/open/pathogen-online${escapeHtml(path)}</div>`).join('')}
                    </div>
                </div>
            </div>

            <div class="admin-card space-y-3" id="poGuideCard">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                        <h3 class="text-base font-semibold text-gray-800"><i class="fas fa-book-open text-indigo-500 mr-1.5"></i>接口使用与对接说明</h3>
                        <p class="text-xs text-gray-500 mt-0.5">工作站对接流程、接口清单、状态回执、错误码与报文示例；与「生成最新说明 MD 文档」同源。</p>
                    </div>
                    <div id="poGuideActions" class="flex items-center gap-2 flex-wrap"></div>
                </div>
                <div id="poGuideMeta" class="text-xs text-gray-500"></div>
                <div id="poGuideBody" class="border border-gray-200 rounded p-3 bg-gray-50" style="max-height: 520px; overflow-y: auto;"></div>
                <div id="poGuideEditBox" class="hidden space-y-2">
                    <textarea id="poGuideEditor" rows="18" spellcheck="false" class="w-full rounded border border-gray-300 p-2 text-xs font-mono"></textarea>
                    <div class="flex items-center justify-between gap-2 flex-wrap">
                        <p class="text-xs text-gray-500">支持 Markdown；<code>&lt;平台域名&gt;</code> 会在生成 MD 时替换为当前站点。调整仅保存在本浏览器，可随时恢复最新默认说明。</p>
                        <div class="flex items-center gap-2">
                            <button type="button" data-po-act="guide-reset" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200">恢复最新默认</button>
                            <button type="button" data-po-act="guide-cancel" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200">取消</button>
                            <button type="button" data-po-act="guide-save" class="px-3 py-1.5 text-xs bg-indigo-600 text-white rounded hover:bg-indigo-700">保存调整</button>
                        </div>
                    </div>
                </div>
                <p class="text-xs text-gray-400">说明按平台当前最新接口口径展示；调整说明后点击「生成最新说明 MD 文档」即可按最新说明导出 Markdown 对接文档。</p>
            </div>

            <div class="admin-card space-y-3">
                <div class="flex items-center justify-between flex-wrap gap-3">
                    <h3 class="text-base font-semibold text-gray-800"><i class="fas fa-server text-slate-500 mr-1.5"></i>联机设备绑定台账</h3>
                    <div class="flex items-center gap-2 flex-wrap text-sm">
                        <select id="poFilterSchool" class="rounded border border-gray-300 px-2.5 py-1.5 text-xs">
                            <option value="">全部学校</option>
                        </select>
                        <select id="poFilterStatus" class="rounded border border-gray-300 px-2.5 py-1.5 text-xs">
                            <option value="">全部状态</option>
                            <option value="active">仅启用</option>
                            <option value="disabled">仅停用</option>
                        </select>
                    </div>
                </div>
                <div class="overflow-x-auto">
                    <table class="glass-table w-full text-sm">
                        <thead>
                            <tr>
                                <th>设备编号</th>
                                <th>归属学校</th>
                                <th>设备备注</th>
                                <th>默认入库操作人 / 食堂</th>
                                <th>实时连接状态</th>
                                <th>台账状态</th>
                                <th class="text-right">累计入库</th>
                                <th class="text-center">操作</th>
                            </tr>
                        </thead>
                        <tbody id="poTbody"><tr><td colspan="8" class="text-center py-6 text-gray-400">加载中…</td></tr></tbody>
                    </table>
                </div>
            </div>
        </div>

        <div id="poModal" class="hidden fixed inset-0 z-[100]">
            <div class="absolute inset-0 bg-black/50" data-po-close></div>
            <div class="relative z-10 w-[min(94vw,560px)] mx-auto mt-12 bg-white rounded-xl shadow-2xl overflow-hidden">
                <div class="flex items-center justify-between px-5 py-3 border-b border-gray-200 bg-gray-50">
                    <h3 id="poModalTitle" class="font-medium text-gray-800">新增联机设备</h3>
                    <button type="button" data-po-close class="text-gray-400 hover:text-gray-600"><i class="fas fa-times"></i></button>
                </div>
                <form id="poForm" class="p-5 space-y-3 text-sm">
                    <div>
                        <label class="block text-xs font-medium text-gray-700 mb-1">设备编号 (DeviceNo) *</label>
                        <input id="poDeviceNo" required maxlength="64" placeholder="如 VH-ONLINE-001" class="w-full rounded border border-gray-300 px-3 py-1.5 font-mono">
                    </div>
                    <div>
                        <label class="block text-xs font-medium text-gray-700 mb-1">归属学校 *</label>
                        <select id="poSchoolCode" required class="w-full rounded border border-gray-300 px-3 py-1.5"></select>
                        <p id="poSchoolOnlineHint" class="text-xs text-gray-500 mt-1"></p>
                    </div>
                    <div>
                        <label class="block text-xs font-medium text-gray-700 mb-1">设备备注名</label>
                        <input id="poName" maxlength="60" placeholder="如 一食堂联机工作站" class="w-full rounded border border-gray-300 px-3 py-1.5">
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                            <label class="block text-xs font-medium text-gray-700 mb-1">默认入库操作人 *</label>
                            <select id="poBindingUser" required class="w-full rounded border border-gray-300 px-3 py-1.5"></select>
                        </div>
                        <div>
                            <label class="block text-xs font-medium text-gray-700 mb-1">默认食堂</label>
                            <select id="poDefaultCanteen" class="w-full rounded border border-gray-300 px-3 py-1.5"></select>
                        </div>
                    </div>
                    <div>
                        <label class="block text-xs font-medium text-gray-700 mb-1">IP 白名单（可选，逗号或换行分隔）</label>
                        <textarea id="poIpWhitelist" rows="2" placeholder="留空表示不限制来源 IP" class="w-full rounded border border-gray-300 px-3 py-1.5 font-mono text-xs"></textarea>
                    </div>
                    <div class="flex justify-end gap-2 pt-2">
                        <button type="button" data-po-close class="px-4 py-1.5 rounded bg-gray-100 text-gray-700">取消</button>
                        <button type="submit" class="px-4 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700">保存</button>
                    </div>
                </form>
            </div>
        </div>`;
    }

    function renderSchoolFilters() {
        const filterSel = el('poFilterSchool');
        if (filterSel) {
            const cur = filterSel.value;
            filterSel.innerHTML = `<option value="">全部学校</option>${state.schools.map((s) =>
                `<option value="${escapeHtml(s.code)}">${escapeHtml(s.name)}（${escapeHtml(s.code)}）</option>`).join('')}`;
            filterSel.value = cur;
        }
    }

    function renderKey() {
        const box = el('poKeyStatus');
        const toggleBtn = el('poKeyToggleBtn');
        const issuedBox = el('poKeyIssuedBox');
        const issuedInput = el('poKeyIssuedInput');
        if (!box) return;
        const k = state.key;
        if (!k) {
            box.innerHTML = '尚未创建通用联机密钥。请点击右上角「创建/轮换密钥」。';
            toggleBtn?.classList.add('hidden');
        } else {
            const active = k.status === 'active';
            box.innerHTML = `
                <div class="flex items-center justify-between flex-wrap gap-2">
                    <span>当前密钥：<code class="font-mono">${escapeHtml(k.key_prefix)}…${escapeHtml(k.key_last4)}</code></span>
                    <span class="px-2 py-0.5 rounded-full text-xs ${active ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-200 text-gray-700'}">${active ? '启用中' : '已停用'}</span>
                </div>
                <div class="text-xs text-gray-500 mt-1">创建时间：${fmtTime(k.created_at)} · 最近使用：${fmtTime(k.last_used_at)}</div>`;
            if (toggleBtn) {
                toggleBtn.classList.remove('hidden');
                toggleBtn.textContent = active ? '停用密钥' : '启用密钥';
            }
        }
        if (issuedBox && issuedInput) {
            if (state.issuedPlainKey) {
                issuedInput.value = state.issuedPlainKey;
                issuedBox.classList.remove('hidden');
            } else {
                issuedInput.value = '';
                issuedBox.classList.add('hidden');
            }
        }
    }

    function renderDevices() {
        const s = state.summary;
        if (el('poKpiTotal')) el('poKpiTotal').textContent = String(s.total ?? 0);
        if (el('poKpiActive')) el('poKpiActive').textContent = String(s.active ?? 0);
        if (el('poKpiOnline')) el('poKpiOnline').textContent = String(s.online_now ?? 0);
        if (el('poKpiResults')) el('poKpiResults').textContent = String(s.result_count ?? 0);

        const tbody = el('poTbody');
        if (!tbody) return;
        if (!state.devices.length) {
            tbody.innerHTML = '<tr><td colspan="8" class="text-center py-6 text-gray-400">暂无联机设备绑定</td></tr>';
            return;
        }
        tbody.innerHTML = state.devices.map((d) => {
            const [connText, connCls] = CONNECTION_LABELS[d.connection_state] || ['未知', 'bg-gray-100 text-gray-600'];
            const active = d.status === 'active' && !d.disabled_at;
            return `<tr>
                <td class="font-mono font-medium text-gray-800">${escapeHtml(d.device_no)}</td>
                <td>
                    <div class="font-medium text-gray-800">${escapeHtml(d.school_name || d.school_code)}</div>
                    <div class="text-xs text-gray-500">${escapeHtml(d.school_code)} · ${d.school_online_enabled ? '<span class="text-emerald-600">入口已开放</span>' : '<span class="text-amber-600">入口未开放</span>'}</div>
                </td>
                <td>${escapeHtml(d.name || '—')}</td>
                <td>
                    <div>${escapeHtml(d.binding_user_name || d.binding_user_id)}</div>
                    <div class="text-xs text-gray-500">食堂：${escapeHtml(d.default_canteen || '不指定')}</div>
                </td>
                <td>
                    <span class="px-2 py-0.5 rounded-full text-xs ${connCls}">${escapeHtml(connText)}</span>
                    <div class="text-xs text-gray-500 mt-0.5">${fmtTime(d.last_seen_at)}</div>
                </td>
                <td><span class="px-2 py-0.5 rounded-full text-xs ${active ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-200 text-gray-600'}">${active ? '启用' : '停用'}</span></td>
                <td class="text-right font-mono">${Number(d.result_count || 0)}</td>
                <td class="text-center whitespace-nowrap space-x-1">
                    <button type="button" data-po-act="edit" data-id="${escapeHtml(d.id)}" class="px-2 py-1 text-xs bg-blue-50 text-blue-700 rounded hover:bg-blue-100">编辑</button>
                    <button type="button" data-po-act="toggle" data-id="${escapeHtml(d.id)}" class="px-2 py-1 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200">${active ? '停用' : '启用'}</button>
                    <button type="button" data-po-act="copy-device" data-id="${escapeHtml(d.id)}" class="px-2 py-1 text-xs bg-indigo-50 text-indigo-700 rounded hover:bg-indigo-100">复制参数</button>
                    <button type="button" data-po-act="del" data-id="${escapeHtml(d.id)}" class="px-2 py-1 text-xs bg-red-50 text-red-700 rounded hover:bg-red-100">删除</button>
                </td>
            </tr>`;
        }).join('');
    }

    async function load() {
        const qs = new URLSearchParams();
        if (state.schoolFilter) qs.set('school_code', state.schoolFilter);
        if (state.statusFilter) qs.set('status', state.statusFilter);
        const [keyData, devData] = await Promise.all([
            api('/key'),
            api(`/devices${qs.toString() ? `?${qs}` : ''}`),
        ]);
        state.key = keyData?.key || null;
        state.devices = Array.isArray(devData?.devices) ? devData.devices : [];
        state.summary = devData?.summary || state.summary;
        renderKey();
        renderDevices();
    }

    async function loadSchoolMeta(schoolCode, selectedUserId = '', selectedCanteen = '') {
        const userSel = el('poBindingUser');
        const canteenSel = el('poDefaultCanteen');
        const hint = el('poSchoolOnlineHint');
        if (!schoolCode) {
            if (userSel) userSel.innerHTML = '<option value="">请先选择学校</option>';
            if (canteenSel) canteenSel.innerHTML = '<option value="">不指定</option>';
            if (hint) hint.textContent = '';
            return;
        }
        const meta = await api(`/school-meta?school_code=${encodeURIComponent(schoolCode)}`);
        if (hint) {
            hint.textContent = meta.pathogenOnlineEnabled
                ? '该校已开放「病原体联机检测」入口'
                : '提示：该校尚未在「学校管理 → 基本信息」勾选开放联机入口';
        }
        if (userSel) {
            const users = Array.isArray(meta.users) ? meta.users : [];
            userSel.innerHTML = users.length
                ? users.map((u) => `<option value="${escapeHtml(u.id)}">${escapeHtml(u.full_name || u.username)}（${escapeHtml(u.username)}）</option>`).join('')
                : '<option value="">该校暂无可用用户</option>';
            if (selectedUserId && users.some((u) => u.id === selectedUserId)) userSel.value = selectedUserId;
        }
        if (canteenSel) {
            const canteens = Array.isArray(meta.canteens) ? meta.canteens : [];
            canteenSel.innerHTML = `<option value="">不指定</option>${canteens.map((c) =>
                `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}`;
            if (selectedCanteen && canteens.includes(selectedCanteen)) canteenSel.value = selectedCanteen;
        }
    }

    async function openModal(row = null) {
        state.editingId = row?.id || null;
        el('poModalTitle').textContent = row ? `编辑联机设备 · ${row.device_no}` : '新增联机设备';
        const schoolSel = el('poSchoolCode');
        schoolSel.innerHTML = state.schools.map((s) =>
            `<option value="${escapeHtml(s.code)}">${escapeHtml(s.name)}（${escapeHtml(s.code)}）</option>`).join('');
        el('poDeviceNo').value = row?.device_no || '';
        el('poDeviceNo').disabled = Boolean(row);
        el('poName').value = row?.name || '';
        el('poIpWhitelist').value = Array.isArray(row?.ip_whitelist) ? row.ip_whitelist.join('\n') : '';
        const targetSchool = row?.school_code || state.schoolFilter || state.schools[0]?.code || '';
        schoolSel.value = targetSchool;
        el('poModal').classList.remove('hidden');
        await loadSchoolMeta(targetSchool, row?.binding_user_id || '', row?.default_canteen || '');
    }

    function closeModal() {
        el('poModal')?.classList.add('hidden');
        state.editingId = null;
    }

    function connectionPayload(deviceNo = '') {
        return {
            ...(deviceNo ? { deviceNo } : {}),
            platformUrl: origin,
            connectionCheckUrl: `${origin}/api/open/pathogen-online/connection`,
            bootstrapUrl: `${origin}/api/open/pathogen-online/bootstrap`,
            heartbeatUrl: `${origin}/api/open/pathogen-online/heartbeat`,
            claimUrlTemplate: `${origin}/api/open/pathogen-online/runs/{runId}/claim`,
            eventsUrlTemplate: `${origin}/api/open/pathogen-online/runs/{runId}/events`,
            resultsUrl: `${origin}/api/open/pathogen-online/results`,
            ...(state.issuedPlainKey ? { onlineKey: state.issuedPlainKey } : {}),
        };
    }

    async function copyJson(obj, okMsg) {
        try {
            await navigator.clipboard.writeText(JSON.stringify(obj, null, 2));
            notify(okMsg, 'success');
        } catch {
            notify('浏览器未能复制，请手动复制', 'error');
        }
    }

    /* ─────────── 接口使用与对接说明（页面展示 + 生成最新说明 MD 文档） ─────────── */
    function renderGuide() {
        const actions = el('poGuideActions');
        const body = el('poGuideBody');
        const box = el('poGuideEditBox');
        const meta = el('poGuideMeta');
        const editor = el('poGuideEditor');
        if (!actions || !body || !box || !meta) return;
        const override = readGuideOverride();
        if (state.guideEditing) {
            actions.innerHTML = `
                <button type="button" data-po-act="guide-cancel" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200">取消</button>
                <button type="button" data-po-act="guide-save" class="px-3 py-1.5 text-xs bg-indigo-600 text-white rounded hover:bg-indigo-700">保存调整</button>`;
            body.classList.add('hidden');
            box.classList.remove('hidden');
            if (editor) editor.value = state.guideDraft;
            meta.textContent = '正在编辑说明（Markdown；<平台域名> 生成时替换为当前站点；保存后本机生效）';
            return;
        }
        actions.innerHTML = `
            ${override ? '<button type="button" data-po-act="guide-reset" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200">恢复最新默认</button>' : ''}
            <button type="button" data-po-act="guide-edit" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-700 rounded hover:bg-gray-200"><i class="fas fa-pen mr-1"></i>编辑说明</button>
            <button type="button" id="poGuideDownload" data-po-act="guide-download" class="px-3 py-1.5 text-xs bg-indigo-600 text-white rounded hover:bg-indigo-700"><i class="fas fa-file-code mr-1"></i>生成最新说明 MD 文档</button>`;
        box.classList.add('hidden');
        body.classList.remove('hidden');
        const template = override ? override.md : onlineGuideTemplate().join('\n');
        body.innerHTML = renderMdBlocks(template.replace(/<平台域名>/g, origin).split('\n'));
        meta.textContent = `说明来源：${override ? `本机调整稿（保存于 ${fmtTime(override.savedAt)}）` : '平台最新内置说明'} · 当前站点 ${origin} · 页面生成于 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
    }

    function downloadGuide() {
        const override = readGuideOverride();
        const now = new Date();
        const text = buildOnlineGuideMd({
            template: override ? override.md : undefined,
            origin,
            now,
            source: override ? '管理台本机调整稿' : '平台最新内置说明',
        });
        const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `pathogen-online-api-guide-${now.toISOString().slice(0, 10)}.md`;
        a.click();
        URL.revokeObjectURL(a.href);
        notify(`已按最新说明生成 MD 文档：${a.download}`, 'success');
    }

    renderSkeleton();
    renderGuide();
    const host = el('adminViewPathogenOnline');
    if (!host) return;

    host.addEventListener('click', async (event) => {
        if (event.target.closest('[data-po-close]')) { closeModal(); return; }
        const btn = event.target.closest('[data-po-act]');
        if (!btn) return;
        const act = btn.dataset.poAct;
        const id = btn.dataset.id;
        try {
            if (act === 'refresh') {
                await loadSchools();
                renderSchoolFilters();
                await load();
                renderGuide();
            } else if (act === 'guide-edit') {
                const override = readGuideOverride();
                state.guideDraft = override ? override.md : onlineGuideTemplate().join('\n');
                state.guideEditing = true;
                renderGuide();
                el('poGuideEditor')?.focus();
            } else if (act === 'guide-cancel') {
                state.guideEditing = false;
                state.guideDraft = '';
                renderGuide();
            } else if (act === 'guide-save') {
                const text = String(el('poGuideEditor')?.value || '').trim();
                if (!text) { notify('说明内容不能为空', 'error'); return; }
                writeGuideOverride(text);
                state.guideEditing = false;
                state.guideDraft = '';
                renderGuide();
                notify('说明已更新；点击「生成最新说明 MD 文档」将按最新说明导出', 'success');
            } else if (act === 'guide-reset') {
                clearGuideOverride();
                state.guideEditing = false;
                state.guideDraft = '';
                renderGuide();
                notify('已恢复平台最新默认说明', 'success');
            } else if (act === 'guide-download') {
                downloadGuide();
            } else if (act === 'new') {
                await openModal(null);
            } else if (act === 'edit') {
                const row = state.devices.find((d) => d.id === id);
                if (row) await openModal(row);
            } else if (act === 'key-create') {
                if (state.key && !window.confirm('轮换后旧通用联机密钥将立即失效，确认轮换？')) return;
                const data = await api('/key', { method: 'POST' });
                state.issuedPlainKey = data.onlineKey || '';
                state.key = data.key;
                renderKey();
                notify('已签发通用联机密钥，请立即复制保存', 'success');
            } else if (act === 'key-toggle') {
                if (!state.key) return;
                const nextStatus = state.key.status === 'active' ? 'disabled' : 'active';
                state.key = await api('/key', { method: 'PATCH', body: { status: nextStatus } });
                renderKey();
                notify(nextStatus === 'active' ? '已启用通用联机密钥' : '已停用通用联机密钥', 'success');
            } else if (act === 'key-copy') {
                if (!state.issuedPlainKey) return;
                await navigator.clipboard.writeText(state.issuedPlainKey);
                notify('已复制通用联机密钥', 'success');
            } else if (act === 'copy-endpoints') {
                await copyJson(connectionPayload(), '已复制联机接口参数');
            } else if (act === 'copy-device') {
                const row = state.devices.find((d) => d.id === id);
                if (row) await copyJson(connectionPayload(row.device_no), `已复制 ${row.device_no} 连接参数`);
            } else if (act === 'toggle') {
                const row = state.devices.find((d) => d.id === id);
                if (!row) return;
                const nextStatus = row.status === 'active' ? 'disabled' : 'active';
                await api(`/devices/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status: nextStatus } });
                await load();
                notify(nextStatus === 'active' ? '已启用联机设备' : '已停用联机设备', 'success');
            } else if (act === 'del') {
                const row = state.devices.find((d) => d.id === id);
                if (!row || !window.confirm(`确认删除联机设备 ${row.device_no}？`)) return;
                await api(`/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
                await load();
                notify('已删除联机设备', 'success');
            }
        } catch (err) {
            notify(err.message, 'error');
        }
    });

    el('poFilterSchool')?.addEventListener('change', (e) => {
        state.schoolFilter = e.target.value;
        load().catch((err) => notify(err.message, 'error'));
    });
    el('poFilterStatus')?.addEventListener('change', (e) => {
        state.statusFilter = e.target.value;
        load().catch((err) => notify(err.message, 'error'));
    });
    el('poSchoolCode')?.addEventListener('change', (e) => {
        loadSchoolMeta(e.target.value).catch((err) => notify(err.message, 'error'));
    });
    el('poForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const ips = el('poIpWhitelist').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
        const body = {
            device_no: el('poDeviceNo').value.trim(),
            school_code: el('poSchoolCode').value,
            name: el('poName').value.trim(),
            binding_user_id: el('poBindingUser').value,
            default_canteen: el('poDefaultCanteen').value,
            ip_whitelist: ips,
        };
        try {
            if (state.editingId) {
                await api(`/devices/${encodeURIComponent(state.editingId)}`, { method: 'PATCH', body });
                notify('已更新联机设备', 'success');
            } else {
                await api('/devices', { method: 'POST', body });
                notify('已新增联机设备', 'success');
            }
            closeModal();
            await load();
        } catch (err) {
            notify(err.message, 'error');
        }
    });

    (async () => {
        await loadSchools();
        renderSchoolFilters();
        await load().catch(() => {});
    })();

    state.pollTimer = setInterval(() => {
        const view = el('adminViewPathogenOnline');
        if (view && !view.classList.contains('hidden')) {
            load().catch(() => {});
        }
    }, 6000);
}

/* 说明口径与生成器导出（供 tests/frontend 回归：章节/错误码/域名替换/渲染终止/转义）。 */
export {
    STATION_ENDPOINTS,
    STATION_STATES,
    RUN_STATES,
    ONLINE_ERROR_CODES,
    onlineGuideTemplate,
    buildOnlineGuideMd,
    renderMdBlocks,
};
