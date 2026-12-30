// deviceAgentView.js — 超管控制台「设备守护（维护程序）」（Device Agent V0.2）
// 平台级一级菜单：所有学校共用同一套接口，按平台签发凭证绑定学校（School.id）区分归属；
// Agent 不绑定检测设备编号（检测设备编号仍由联机检测接口一按报文携带）。
// 页面包含：守护程序总览（按学校/状态筛选）、远程管理（启停/重启/唤醒/查询/维护/改绑/注销）、
// 绑定授权码管理（选择学校生成/列表/撤销）、运行日志/指令/绑定历史、接口说明与 MD 导出。
import { escapeHtml } from '../ui.js';
import {
    buildDeviceAgentExampleCommand,
    COMMAND_RESULT_BY_TYPE,
    COMMAND_RESULT_CODES,
    COMMAND_RESULT_FIELDS,
    COMMAND_RESULT_PAYLOADS,
    COMMAND_RESULT_RULES,
    COMMAND_STATUS_LABELS,
    DEVICE_AGENT_EXAMPLE_GROUPS,
    DEVICE_AGENT_EXAMPLE_INTRO,
    DEVICE_AGENT_PREVIEW_PATH as PREVIEW_PATH,
    DEVICE_AGENT_REGISTER_PATH as REGISTER_PATH,
    DEVICE_AGENT_SOFTWARE_STATUS_PATH as SOFTWARE_STATUS_PATH,
} from './deviceAgentGuideExamples.js';

const AGENT_STATUS = {
    online: ['在线', 'bg-emerald-50 text-emerald-700 border-emerald-200'],
    abnormal: ['连接异常', 'bg-amber-50 text-amber-700 border-amber-200'],
    offline: ['离线', 'bg-red-50 text-red-700 border-red-200'],
    never_seen: ['未上线', 'bg-gray-100 text-gray-600 border-gray-200'],
};
const SOFTWARE_STATUS = {
    running: ['正常', 'bg-emerald-50 text-emerald-700 border-emerald-200'],
    starting: ['启动中', 'bg-blue-50 text-blue-700 border-blue-200'],
    restarting: ['重启中', 'bg-blue-50 text-blue-700 border-blue-200'],
    stopped: ['已停止', 'bg-gray-100 text-gray-600 border-gray-200'],
    crashed: ['异常退出', 'bg-red-50 text-red-700 border-red-200'],
    unresponsive: ['卡死无响应', 'bg-orange-50 text-orange-700 border-orange-200'],
    unknown: ['未知', 'bg-gray-100 text-gray-500 border-gray-200'],
};
const CODE_STATUS = {
    active: ['未使用', 'bg-emerald-50 text-emerald-700'],
    used: ['已使用', 'bg-gray-100 text-gray-600'],
    revoked: ['已撤销', 'bg-red-50 text-red-700'],
    expired: ['已过期', 'bg-amber-50 text-amber-700'],
};
const ACTION_LABEL = {
    register: '首次安装绑定',
    rebind: '授权码改绑',
    admin_rebind: '超管直接改绑',
};
const SEVERITY_CLS = {
    info: 'bg-blue-50 text-blue-700',
    warning: 'bg-amber-50 text-amber-700',
    critical: 'bg-red-50 text-red-700',
    recovery: 'bg-emerald-50 text-emerald-700',
};
const COMMAND_STATUS_CLS = {
    pending: 'bg-blue-50 text-blue-700',
    succeeded: 'bg-emerald-50 text-emerald-700',
    failed: 'bg-red-50 text-red-700',
    rejected: 'bg-red-50 text-red-700',
    expired: 'bg-gray-100 text-gray-600',
    cancelled: 'bg-gray-100 text-gray-600',
};
const COMMAND_GUIDE_TITLE = '指令回传与结果解读';
const COMMAND_GUIDE_TABLES = [
    { headers: ['回传字段', '填写要求'], rows: COMMAND_RESULT_FIELDS.map(([field, rule]) => [`\`${field}\``, rule]) },
    { headers: ['指令', '成功判据', '可回传结果码'], rows: COMMAND_RESULT_BY_TYPE.map(([type, label, condition, codes]) => [
        `${label}（\`${type}\`）`, condition, codes.map(code => `\`${code}\``).join('、'),
    ]) },
    { headers: ['结果码', 'status', '页面显示说明'], rows: Object.entries(COMMAND_RESULT_CODES).map(([code, [status, description]]) => [
        `\`${code}\``, `\`${status}\`（${COMMAND_STATUS_LABELS[status]}）`, description,
    ]) },
];
const EVENT_LABEL = {
    AGENT_INSTALLED: '完成安装并绑定学校',
    AGENT_REBOUND: '绑定学校发生变更',
    AGENT_HEARTBEAT_ABNORMAL: '守护程序心跳异常',
    AGENT_OFFLINE: '守护程序离线',
    AGENT_RECOVERED: '守护程序重新上线',
    AGENT_RESTARTED_AFTER_CRASH: '守护程序异常退出后恢复',
    AGENT_AUTH_FAILED: '守护程序认证失败',
    MAINTENANCE_ENTERED: '进入维护模式',
    MAINTENANCE_EXITED: '退出维护模式',
    SOFTWARE_STARTED: '检测软件启动成功',
    SOFTWARE_STOPPED: '检测软件主动关闭',
    SOFTWARE_STOPPED_MANUAL: '检测软件主动关闭',
    SOFTWARE_CRASHED: '检测软件异常退出',
    SOFTWARE_UNRESPONSIVE: '检测软件无响应（卡死）',
    SOFTWARE_API_UNHEALTHY: '检测软件 API 不健康',
    SOFTWARE_AUTO_RECOVERED: '检测软件自动恢复成功',
    SOFTWARE_AUTO_RECOVERY_FAILED: '检测软件自动恢复失败',
    SOFTWARE_COMMAND_FAILED: '远程指令执行失败',
    SOFTWARE_TASK_INTERRUPTED: '检测过程中软件异常中断',
    SOFTWARE_TASK_RUNNING_BLOCKED: '任务执行中拒绝关闭/重启',
    SOFTWARE_NOT_STARTED: '检测软件未能启动',
};

const SOFTWARE_STATUS_EXAMPLE = '{"binding_version":1,"software_status":"stopped","desired_state":"running","process_id":null}';
const INITIAL_REQUEST = '设置 Content-Type: application/json，把完整的 dgc_ 授权码填入 JSON 请求体的 authorization_code 字段。';
const PREVIEW_RESPONSE = '预览返回 HTTP 200，显示学校、用途和过期时间，授权码仍可用于注册。';
const REGISTER_RESPONSE = '注册返回 HTTP 201，一次性授权码随即被消费。保存返回的 agent_id、agent_key 和 binding_version，其中密钥明文仅返回一次。';

const examples = DEVICE_AGENT_EXAMPLE_GROUPS.flatMap(group => group.examples);
const previewExample = examples.find(example => example.path === PREVIEW_PATH);
export const DEVICE_AGENT_ENDPOINTS = examples.map(({ method, path, title }) => [method, path, title]);

export const DEVICE_AGENT_ERRORS = [
    ['VALIDATION_ERROR', '400', 'JSON 格式无效，或字段缺失、类型不符、超长'],
    ['VALIDATION_ERROR', '413', '请求体超过 64 KB'],
    ['INVALID_COMMAND_TYPE', '400', '不支持的指令类型'],
    ['MISSING_AGENT_AUTH', '401', '缺少 X-Agent-Id / X-Agent-Key'],
    ['INVALID_AGENT_KEY', '401', 'Agent 凭据无效'],
    ['AGENT_DISABLED', '403', '守护程序已禁用/注销'],
    ['SCHOOL_DISABLED', '403', '学校已停用或不存在'],
    ['AGENT_NOT_FOUND', '404', '守护程序不存在'],
    ['COMMAND_NOT_FOUND', '404', '指令不存在'],
    ['BINDING_CHANGED', '409', 'binding_version 与当前绑定不一致（改绑后旧版本）'],
    ['COMMAND_RESULT_CONFLICT', '409', '同一指令重复回执且结果与首次不同'],
    ['AGENT_OFFLINE', '409', '守护程序不在线，无法下发远程指令'],
    ['TASK_RUNNING_BLOCKED', '409', '检测任务执行中，禁止不安全的关闭/重启'],
    ['MANUALLY_STOPPED', '409', '人工停用状态（desired_state=stopped）拒绝自动唤醒'],
    ['MAINTENANCE_BLOCKED', '409', '维护模式下禁止自动唤醒/远程启停'],
    ['AUTHORIZATION_CODE_USED', '410', '授权码已使用'],
    ['AUTHORIZATION_CODE_EXPIRED', '410', '授权码已过期'],
    ['AUTHORIZATION_CODE_REVOKED', '410', '授权码已撤销'],
    ['AUTHORIZATION_CODE_INVALID', '404', '格式有效的授权码没有对应签发记录'],
    ['AUTHORIZATION_CODE_INVALID', '410', '缺少 authorization_code、格式无效或用途不符'],
    ['RATE_LIMITED', '429', '请求过于频繁'],
];

export function buildDeviceAgentGuideMd({ origin = '' } = {}) {
    const base = origin || 'https://<平台域名>';
    const lines = [
        '# FoodSentinel 设备守护程序（Device Agent）接口使用与对接说明',
        '',
        `> 生成时间：${new Date().toISOString()}；平台地址：${base}`,
        '',
        '## 1. 总体约定',
        '',
        '- 全平台所有学校共用同一套接口，不按学校分路径。',
        '- open 接口基址：`' + base + '/api/open/device-agent`；admin 管理接口基址：`' + base + '/api/admin`。',
        '- 学校归属：由平台超管签发的授权码绑定到学校（`School.id`），运行时由 `X-Agent-Id` + `X-Agent-Key` 解析该 Agent 绑定的学校；服务端不信任客户端自报学校。',
        '- Agent 不绑定检测设备编号；检测设备编号仍由联机检测接口一（`/api/open/pathogen-online/*`，`X-Device-No`）按报文携带。',
        '- 认证：预览和首次注册使用 JSON 请求体的 `authorization_code`。改绑还需已有 Agent 的 `X-Agent-Id` 和 `X-Agent-Key` 请求头。心跳、状态、事件和指令接口使用这两个请求头。管理端使用平台超管 JWT。',
        '- 时间字段使用 ISO 8601 UTC。指令默认 120 秒有效。',
        '',
        '## 2. 接口清单',
        '',
        '| 方法 | 路径 | 说明 |',
        '|---|---|---|',
        ...DEVICE_AGENT_ENDPOINTS.map(([m, p, d]) => `| \`${m}\` | \`${p}\` | ${d} |`),
        '',
        '## 3. 接入流程',
        '',
        '1. 超管在控制台「设备守护（维护程序）」页的「绑定授权码管理」选择学校，生成 `register` 授权码（默认 24 小时有效、一次性）。',
        '2. 用 Postman 测试时，选择 POST 和 Body → raw → JSON。' + INITIAL_REQUEST,
        '',
        '```bash',
        buildDeviceAgentExampleCommand(base, previewExample),
        '```',
        '',
        PREVIEW_RESPONSE,
        '',
        '3. 确认学校与 `register` 用途后，把请求的 URL 换成 `' + base + REGISTER_PATH + '`，使用同一个 JSON 请求体。' + REGISTER_RESPONSE,
        '4. 首次心跳调用 `POST ' + base + '/api/open/device-agent/heartbeat`，在请求头设置 `X-Agent-Id` 和 `X-Agent-Key`，请求体发送注册返回的整数 `binding_version`，例如 `{"binding_version":1}`。成功返回 HTTP 200。',
        '5. 用相同的 Agent 请求头向 `' + base + SOFTWARE_STATUS_PATH + '` 发 POST。状态变化时立即发送，平时至少每 30 秒发送一次。请求示例：`' + SOFTWARE_STATUS_EXAMPLE + '`。返回 HTTP 200 和 `{"accepted":true}` 表示平台已接收。当前 Agent 使用的 `status` 字段同样可用。若同时发送 `software_status` 和 `status`，两个值必须一致。',
        '',
        '   Agent 在线状态由 `/heartbeat` 单独更新。检测软件停止时，守护程序也应继续按默认 10 秒间隔发心跳。事件可按原 `event_id` 和 `occurred_at` 补传。每 5 秒轮询指令，执行后提交回执。',
        '',
        '6. 更换绑定学校时，超管为目标学校生成 `rebind` 授权码供 Agent 改绑，也可在 Agent 详情中直接改绑。改绑后 `binding_version` 递增，旧版本未执行指令自动失效。',
        '',
        '## 4. 默认参数',
        '',
        '- 心跳间隔 10 秒；异常阈值 30 秒；离线阈值 60 秒；持续离线每 10 分钟重复提醒。',
        '- 软件检查 2 秒、API 健康检查 5 秒、状态上报周期 30 秒、指令轮询 5 秒、指令 TTL 120 秒。',
        '- 授权码默认 24 小时有效；事件/指令默认保留 90 天；离线事件队列建议 ≥1000 条/≥7 天。',
        '',
        '## 5. HTTP 请求错误码',
        '',
        '| 错误码 | HTTP | 说明 |',
        '|---|---|---|',
        ...DEVICE_AGENT_ERRORS.map(([c, s, d]) => `| \`${c}\` | ${s} | ${d} |`),
        '',
        '## 6. 钉钉通知（服务端统一发送）',
        '',
        '- 严重：`DINGTALK_DEVICE_AGENT_SEVERE_WEBHOOK_URL` / `_SECRET`；警告：`DINGTALK_DEVICE_AGENT_WARNING_WEBHOOK_URL` / `_SECRET`；信息/恢复：`DINGTALK_DEVICE_AGENT_INFO_WEBHOOK_URL` / `_SECRET`。',
        '- 未配置的级别自动回退现有单群机器人 `DINGTALK_WEBHOOK_URL` / `DINGTALK_SECRET`；超限时合并摘要，避免刷屏。',
        '',
        '## 7. 逐接口请求与回执示例',
        '',
        DEVICE_AGENT_EXAMPLE_INTRO,
        '',
        ...DEVICE_AGENT_EXAMPLE_GROUPS.flatMap(group => [
            `### ${group.title}`,
            '',
            ...group.examples.flatMap(example => [
                `#### ${example.title} · ${example.method} ${example.path}`,
                '',
                '```bash',
                buildDeviceAgentExampleCommand(base, example),
                '```',
                '',
                `HTTP ${example.status} 回执示例`,
                '',
                '```json',
                JSON.stringify(example.response, null, 2),
                '```',
                '',
                example.note,
                '',
            ]),
        ]),
        '',
        `## 8. ${COMMAND_GUIDE_TITLE}`,
        '',
        ...COMMAND_RESULT_RULES.map(rule => `- ${rule}`),
        '',
        ...COMMAND_GUIDE_TABLES.flatMap(({ headers, rows }) => [
            `| ${headers.join(' | ')} |`,
            `| ${headers.map(() => '---').join(' | ')} |`,
            ...rows.map(row => `| ${row.join(' | ')} |`),
            '',
        ]),
        ...COMMAND_RESULT_PAYLOADS.flatMap(([label, payload]) => [
            `**${label}的请求体**`, '', '```json', JSON.stringify(payload, null, 2), '```', '',
        ]),
        '完整设计见文档 `docs/PATHOGEN_DEVICE_AGENT_V0.2.md`。',
    ];
    return lines.join('\n');
}

const state = {
    agents: [],
    total: 0,
    schools: [],
    filterSchool: '',
    filterStatus: '',
    selectedAgentId: null,
    detail: null,
    events: [],
    commands: [],
    bindings: [],
    codesSchool: '',
    codes: [],
    lastCode: null,
    codePurpose: 'register',
    codeTtlHours: 24,
    codeNote: '',
    tab: 'events',
    loading: false,
    detailLoading: false,
    initialized: false,
    error: '',
    pollTimer: null,
};

let notifyFn = null;
let apiBase = '';
let authHeadersFn = null;

function notify(message, type = 'success') {
    if (typeof notifyFn === 'function') notifyFn(message, type);
    else if (typeof window !== 'undefined') window.alert(message);
}

async function api(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(authHeadersFn ? authHeadersFn() : {}) };
    const resp = await fetch(`${apiBase}/api/admin${path}`, {
        method: options.method || 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        cache: 'no-store',
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
        const err = new Error(json.error || `请求失败（HTTP ${resp.status}）`);
        err.status = resp.status;
        err.code = json.code || null;
        throw err;
    }
    return json;
}

function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { hour12: false });
}
function fmtDuration(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return '—';
    const total = Math.max(0, Math.round(Number(seconds)));
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return d ? `${d} 天 ${h} 小时` : (h ? `${h} 小时 ${m} 分` : (m ? `${m} 分 ${s} 秒` : `${s} 秒`));
}
function badge(map, key, extra = '') {
    const [label, cls] = map[key] || map.unknown || [key || '未知', 'bg-gray-100 text-gray-500 border-gray-200'];
    return `<span class="inline-flex items-center px-2 py-0.5 rounded-full border text-xs ${cls}">● ${escapeHtml(label)}${extra ? ` ${escapeHtml(extra)}` : ''}</span>`;
}

function filteredAgents() {
    return state.agents.filter((a) => {
        if (state.filterSchool && a.school?.code !== state.filterSchool) return false;
        if (state.filterStatus && a.status !== state.filterStatus) return false;
        return true;
    });
}

function renderKpis() {
    const host = document.getElementById('daKpiGrid');
    if (!host) return;
    const items = state.agents;
    const online = items.filter((a) => a.status === 'active' && a.agent_status === 'online').length;
    const offline = items.filter((a) => a.status === 'active' && ['offline', 'never_seen', 'abnormal'].includes(a.agent_status)).length;
    const swBad = items.filter((a) => a.status === 'active' && ['crashed', 'unresponsive'].includes(a.software?.status)).length;
    host.innerHTML = `
        <div class="admin-kpi-card"><div class="admin-kpi-label">已绑定守护程序</div><div class="admin-kpi-value">${items.length}</div><div class="admin-kpi-sub">全平台（所有学校共用同一接口）</div></div>
        <div class="admin-kpi-card"><div class="admin-kpi-label">当前在线</div><div class="admin-kpi-value">${online}</div><div class="admin-kpi-sub">30 秒内收到心跳</div></div>
        <div class="admin-kpi-card"><div class="admin-kpi-label">离线/连接异常/未上线</div><div class="admin-kpi-value">${offline}</div><div class="admin-kpi-sub">需关注现场电脑或网络</div></div>
        <div class="admin-kpi-card"><div class="admin-kpi-label">检测软件异常</div><div class="admin-kpi-value">${swBad}</div><div class="admin-kpi-sub">异常退出 / 卡死无响应</div></div>`;
}

function renderGuide() {
    const host = document.getElementById('daGuideContent');
    if (!host) return;
    const origin = window.location.origin;
    host.innerHTML = `
        <div class="text-xs text-gray-500 mb-3">
            全平台所有学校共用同一套接口：open 面 <code class="font-mono">${escapeHtml(apiBase)}/api/open/device-agent/*</code>，
            管理面 <code class="font-mono">${escapeHtml(apiBase)}/api/admin/device-agents/*</code>。
            学校归属由平台签发的授权码绑定并在运行时按 Agent 凭证解析（不信任客户端自报）；Agent 不绑定检测设备编号。
        </div>
        <div class="mb-3 text-sm text-gray-700">
            <p>用 Postman 测试时，选择 POST 和 Body → raw → JSON。${INITIAL_REQUEST}</p>
            <pre class="my-2 overflow-x-auto rounded border border-gray-200 bg-gray-50 p-3 text-xs"><code>${escapeHtml(buildDeviceAgentExampleCommand(origin, previewExample))}</code></pre>
            <p>${PREVIEW_RESPONSE} 确认学校和用途后，把 URL 改为 <code>${escapeHtml(origin + REGISTER_PATH)}</code>，同一个 JSON 请求体可直接用于首次注册。${REGISTER_RESPONSE}</p>
            <p class="mt-2">检测软件状态用 POST <code>${escapeHtml(SOFTWARE_STATUS_PATH)}</code>，JSON 示例 <code>${escapeHtml(SOFTWARE_STATUS_EXAMPLE)}</code>。<code>status</code> 也可用，两个字段同时发送时须一致。守护进程即使发现检测软件已停止，仍应每 10 秒发送 <code>/heartbeat</code>。</p>
        </div>
        <section class="my-4 text-sm text-gray-700" aria-labelledby="daCommandGuideTitle">
            <h4 id="daCommandGuideTitle" class="mb-2 font-semibold">${COMMAND_GUIDE_TITLE}</h4>
            <ul class="list-disc pl-5 space-y-1">
                ${COMMAND_RESULT_RULES.map(rule => `<li>${escapeHtml(rule)}</li>`).join('')}
            </ul>
            ${COMMAND_GUIDE_TABLES.map(({ headers, rows }) => `
                <div class="my-3 overflow-x-auto"><table class="glass-table">
                    <thead><tr>${headers.map(header => `<th scope="col">${escapeHtml(header)}</th>`).join('')}</tr></thead>
                    <tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${escapeHtml(cell).replace(/\x60([^\x60]+)\x60/g, '<code>$1</code>')}</td>`).join('')}</tr>`).join('')}</tbody>
                </table></div>`).join('')}
            ${COMMAND_RESULT_PAYLOADS.map(([label, payload]) => `
                <details class="my-2 rounded border border-gray-200 p-2">
                    <summary class="cursor-pointer">${escapeHtml(label)}的请求体</summary>
                    <pre class="my-2 overflow-x-auto rounded bg-gray-50 p-3 text-xs"><code>${escapeHtml(JSON.stringify(payload, null, 2))}</code></pre>
                </details>`).join('')}
        </section>
        <div class="text-sm text-gray-700">
            <p class="my-2">${DEVICE_AGENT_EXAMPLE_INTRO}</p>
            ${DEVICE_AGENT_EXAMPLE_GROUPS.map(group => `
                <h4 class="mt-4 mb-2 font-semibold">${escapeHtml(group.title)}</h4>
                ${group.examples.map(example => `
                    <details class="my-2 rounded border border-gray-200 p-2" data-da-example>
                        <summary class="cursor-pointer">${escapeHtml(example.title)} <code>${escapeHtml(`${example.method} ${example.path}`)}</code></summary>
                        <pre class="my-2 overflow-x-auto rounded bg-gray-50 p-3 text-xs"><code>${escapeHtml(buildDeviceAgentExampleCommand(origin, example))}</code></pre>
                        <p>HTTP ${example.status} 回执示例</p>
                        <pre class="my-2 overflow-x-auto rounded bg-gray-50 p-3 text-xs"><code>${escapeHtml(JSON.stringify(example.response, null, 2))}</code></pre>
                        <p>${escapeHtml(example.note)}</p>
                    </details>`).join('')}
            `).join('')}
        </div>
        <details class="my-3 rounded border border-gray-200 p-2 text-sm text-gray-700">
            <summary class="cursor-pointer font-semibold">HTTP 请求错误码</summary>
            <div class="mt-2 overflow-x-auto"><table class="glass-table">
                <thead><tr><th scope="col">错误码</th><th scope="col">HTTP</th><th scope="col">说明</th></tr></thead>
                <tbody>${DEVICE_AGENT_ERRORS.map(([code, status, description]) => `<tr><td><code>${escapeHtml(code)}</code></td><td>${escapeHtml(status)}</td><td>${escapeHtml(description)}</td></tr>`).join('')}</tbody>
            </table></div>
        </details>
        <div class="mt-3 text-xs text-gray-500">
            心跳、状态、事件、指令和改绑需要 <code>X-Agent-Id</code> 与 <code>X-Agent-Key</code> 请求头。改绑还需在 JSON 请求体中提供授权码。超管接口使用登录 JWT。
            默认：心跳 10s、异常 30s、离线 60s、重复提醒 10min、指令 TTL 120s、授权码 24h、事件/指令保留 90 天。
        </div>`;
}

function renderSchoolOptions() {
    const options = state.schools.map((s) => `<option value="${escapeHtml(s.code)}" ${s.code === state.filterSchool ? 'selected' : ''}>${escapeHtml(s.name || s.code)}（${escapeHtml(s.code)}）</option>`).join('');
    const filter = document.getElementById('daFilterSchool');
    if (filter && filter.dataset.options !== options) {
        filter.dataset.options = options;
        filter.innerHTML = `<option value="">全部学校</option>${options}`;
    }
    const codeSelect = document.getElementById('daCodeSchool');
    if (codeSelect && codeSelect.dataset.options !== options) {
        codeSelect.dataset.options = options;
        codeSelect.innerHTML = `<option value="">选择学校…</option>${options}`;
        codeSelect.value = state.codesSchool;
    }
}

function renderAgents() {
    const wrap = document.getElementById('daAgentsWrap');
    if (!wrap) return;
    if (state.loading && !state.agents.length) {
        wrap.innerHTML = '<div class="text-sm text-gray-400 py-6 text-center"><i class="fas fa-spinner fa-spin mr-2"></i>加载守护程序列表...</div>';
        return;
    }
    const list = filteredAgents();
    if (!list.length) {
        wrap.innerHTML = '<div class="text-sm text-gray-400 py-6 text-center">暂无守护程序。请先在下方「绑定授权码管理」为学校生成绑定授权码，由现场检测电脑安装 Agent 后注册绑定。</div>';
        return;
    }
    wrap.innerHTML = `<div class="overflow-x-auto"><table class="glass-table"><thead><tr>
        <th>学校</th><th>Agent ID</th><th>主机名 / 名称</th><th>守护程序</th><th>检测软件</th><th>绑定版本</th><th>最后心跳</th><th>维护模式</th><th>操作</th>
    </tr></thead><tbody>${list.map((a) => `
        <tr>
            <td><div class="text-sm text-gray-800">${escapeHtml(a.school?.name || '—')}</div><div class="text-xs font-mono text-gray-500">${escapeHtml(a.school?.code || '—')}</div></td>
            <td class="font-mono text-xs">${escapeHtml(a.agent_id)}</td>
            <td><div class="text-sm text-gray-800">${escapeHtml(a.hostname || '—')}</div><div class="text-xs text-gray-500">${escapeHtml(a.agent_name || '')}</div></td>
            <td>${badge(AGENT_STATUS, a.agent_status)}${a.status === 'disabled' ? ' <span class="px-2 py-0.5 rounded-full text-xs bg-gray-100 text-gray-500">已注销</span>' : ''}</td>
            <td>${badge(SOFTWARE_STATUS, a.software?.status)}</td>
            <td class="font-mono text-xs">v${escapeHtml(String(a.binding_version ?? '—'))}</td>
            <td class="text-xs text-gray-500">${escapeHtml(fmtTime(a.last_heartbeat_at))}</td>
            <td class="text-xs">${a.maintenance_mode ? '<span class="px-2 py-0.5 rounded-full bg-orange-50 border border-orange-200 text-orange-700">维护中</span>' : '<span class="text-gray-400">否</span>'}</td>
            <td><button type="button" data-da-act="select-agent" data-id="${escapeHtml(a.agent_id)}" class="px-2 py-1 text-xs rounded border border-blue-300 text-blue-700 hover:bg-blue-50"><i class="fas fa-sliders-h mr-1"></i>管理</button></td>
        </tr>`).join('')}</tbody></table></div>
        <div class="text-xs text-gray-400 mt-2">共 ${state.total || list.length} 个守护程序${state.filterSchool || state.filterStatus ? `（当前筛选 ${list.length} 个）` : ''}</div>`;
}

function renderDetail() {
    const host = document.getElementById('daDetailPanel');
    if (!host) return;
    const detail = state.detail;
    if (!state.selectedAgentId) {
        host.classList.add('hidden');
        host.innerHTML = '';
        return;
    }
    host.classList.remove('hidden');
    if (state.detailLoading && !detail) {
        host.innerHTML = '<div class="text-sm text-gray-400 py-6 text-center"><i class="fas fa-spinner fa-spin mr-2"></i>加载守护程序详情...</div>';
        return;
    }
    if (!detail) {
        host.innerHTML = '<div class="text-sm text-red-600 py-4">未找到守护程序详情</div>';
        return;
    }
    const sw = detail.software || {};
    const disabled = detail.status !== 'active';
    const taskRunning = sw.task_status === 'running';
    const maintenance = detail.maintenance_mode === true;
    const offline = detail.agent_status !== 'online';
    const btn = (act, label, cls, extraDisabled = false, title = '') => `
        <button type="button" data-da-act="${act}" data-id="${escapeHtml(detail.agent_id)}" class="px-3 py-1.5 text-sm rounded-lg border transition ${cls} disabled:opacity-40 disabled:cursor-not-allowed" ${extraDisabled || disabled || offline ? 'disabled' : ''} title="${escapeHtml(title || '')}">${label}</button>`;
    const tabs = [
        ['events', `运行日志（${state.events.length}）`],
        ['commands', `指令记录（${state.commands.length}）`],
        ['bindings', `绑定历史（${state.bindings.length}）`],
    ];
    const openReceipts = new Set(Array.from(host.querySelectorAll('[data-da-receipt][open]'), el => el.dataset.daReceipt));
    const tabBody = state.tab === 'commands' ? renderCommands(state.commands, openReceipts)
        : state.tab === 'bindings' ? renderBindings(state.bindings)
            : renderEvents(state.events);
    host.innerHTML = `
    <div class="space-y-4">
        <div class="flex items-center justify-between flex-wrap gap-2">
            <div>
                <h3 class="font-semibold text-gray-800"><i class="fas fa-shield-alt mr-2 text-indigo-600"></i>守护程序详情 <span class="font-mono text-sm text-gray-500">${escapeHtml(detail.agent_id)}</span></h3>
                <p class="text-xs text-gray-500 mt-1">${escapeHtml(detail.school?.name || '')}（${escapeHtml(detail.school?.code || '')}）· 绑定版本 v${escapeHtml(String(detail.binding_version))} · Agent 版本 ${escapeHtml(detail.agent_version || '—')}</p>
            </div>
            <div class="flex items-center gap-2">
                <button type="button" data-da-act="refresh-detail" class="px-3 py-1.5 text-sm bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition"><i class="fas fa-sync-alt mr-1"></i>刷新</button>
                <button type="button" data-da-act="close-detail" class="px-3 py-1.5 text-sm bg-gray-100 text-gray-600 rounded-lg hover:bg-gray-200 transition">关闭详情</button>
            </div>
        </div>
        <div class="rounded border border-gray-200 p-3 flex flex-wrap items-center gap-2">
            ${badge(AGENT_STATUS, detail.agent_status)}
            ${badge(SOFTWARE_STATUS, sw.status)}
            ${maintenance ? '<span class="px-2 py-0.5 rounded-full bg-orange-50 border border-orange-200 text-orange-700 text-xs">维护模式</span>' : ''}
            ${disabled ? '<span class="px-2 py-0.5 rounded-full bg-gray-100 text-gray-500 text-xs">已注销</span>' : ''}
        </div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">所属学校</div><div class="font-medium text-gray-800 mt-1">${escapeHtml(detail.school?.name || '—')} <span class="font-mono text-xs text-gray-500">(${escapeHtml(detail.school?.code || '—')})</span></div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">Agent ID</div><div class="font-mono text-xs text-gray-800 mt-1 break-all">${escapeHtml(detail.agent_id)}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">主机名 / 名称</div><div class="text-gray-800 mt-1 break-all">${escapeHtml(detail.hostname || '—')}${detail.agent_name ? ` · ${escapeHtml(detail.agent_name)}` : ''}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">绑定版本</div><div class="font-mono text-gray-800 mt-1">v${escapeHtml(String(detail.binding_version))}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">Agent 版本</div><div class="text-gray-800 mt-1">${escapeHtml(detail.agent_version || '—')}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">最后心跳</div><div class="text-gray-800 mt-1">${escapeHtml(fmtTime(detail.last_heartbeat_at))}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">运行时长</div><div class="text-gray-800 mt-1">${escapeHtml(fmtDuration(detail.uptime_seconds))}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">期望状态 / 维护模式</div><div class="text-gray-800 mt-1">${escapeHtml(sw.desired_state || '—')} · 维护 ${maintenance ? '是' : '否'}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">API / 任务状态</div><div class="text-gray-800 mt-1">${escapeHtml(sw.api_status || '—')} · ${escapeHtml(sw.task_status || '—')}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">进程 PID / 重启次数</div><div class="text-gray-800 mt-1">${sw.process_id == null ? '—' : escapeHtml(String(sw.process_id))} · ${escapeHtml(String(sw.restart_count ?? 0))} 次</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">最近软件上报时间</div><div class="text-gray-800 mt-1">${escapeHtml(fmtTime(sw.reported_at))}</div></div>
            <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">最近错误</div><div class="text-gray-800 mt-1 break-all">${escapeHtml(sw.last_error || '—')}</div></div>
        </div>
        <div class="rounded border border-gray-200 p-3">
            <div class="flex flex-wrap items-center gap-2">
                ${btn('start', '<i class="fas fa-play mr-1"></i>启动', 'border-emerald-300 text-emerald-700 hover:bg-emerald-50', maintenance, '远程启动检测软件（desired_state→running）')}
                ${btn('stop', '<i class="fas fa-stop mr-1"></i>关闭', 'border-red-300 text-red-700 hover:bg-red-50', maintenance || taskRunning, '远程安全关闭检测软件（desired_state→stopped）')}
                ${btn('restart', '<i class="fas fa-redo mr-1"></i>重启', 'border-indigo-300 text-indigo-700 hover:bg-indigo-50', maintenance || taskRunning, '远程安全重启检测软件')}
                ${btn('wake', '<i class="fas fa-bolt mr-1"></i>唤醒', 'border-amber-300 text-amber-700 hover:bg-amber-50', maintenance || sw.desired_state === 'stopped', '唤醒检测软件（不改变人工停用语义）')}
                ${btn('query-status', '<i class="fas fa-sync mr-1"></i>刷新状态', 'border-gray-300 text-gray-700 hover:bg-gray-50', false, '立即回报一次完整状态快照')}
                <button type="button" data-da-act="maintenance" data-id="${escapeHtml(detail.agent_id)}" class="px-3 py-1.5 text-sm rounded-lg border transition border-orange-300 text-orange-700 hover:bg-orange-50 disabled:opacity-40 disabled:cursor-not-allowed" ${disabled || offline ? 'disabled' : ''}><i class="fas fa-wrench mr-1"></i>${maintenance ? '退出维护模式' : '进入维护模式'}</button>
                <button type="button" data-da-act="rebind" data-id="${escapeHtml(detail.agent_id)}" class="px-3 py-1.5 text-sm rounded-lg border transition border-purple-300 text-purple-700 hover:bg-purple-50"><i class="fas fa-exchange-alt mr-1"></i>改绑学校</button>
                <button type="button" data-da-act="disable" data-id="${escapeHtml(detail.agent_id)}" class="px-3 py-1.5 text-sm rounded-lg border transition border-red-300 text-red-700 hover:bg-red-50 disabled:opacity-40 disabled:cursor-not-allowed" ${disabled ? 'disabled' : ''}><i class="fas fa-ban mr-1"></i>注销旧 Agent</button>
            </div>
            <p class="text-xs text-gray-500 mt-2">${offline ? '守护程序当前不在线，远程指令不可下发（校验 30 秒内有效心跳）。' : (maintenance ? '维护模式中：禁止自动恢复/自动唤醒/远程启停，允许查询状态与退出维护。' : (taskRunning ? '检测任务执行中：禁止不安全的关闭/重启。' : '指令默认 120 秒内有效；重复点击自动复用未过期同类型指令。'))}</p>
        </div>
        <div class="rounded border border-gray-200 p-3">
            <div class="flex flex-wrap items-center gap-2 mb-3">
                ${tabs.map(([key, label]) => `<button type="button" data-da-tab="${key}" class="px-3 py-1.5 text-sm rounded-lg ${state.tab === key ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">${label}</button>`).join('')}
            </div>
            ${tabBody}
        </div>
    </div>`;
}

function renderEvents(events) {
    if (!events.length) return '<div class="text-sm text-gray-400 py-4 text-center">暂无运行事件</div>';
    return `<div class="space-y-2">${events.map((e) => `
        <div class="rounded border border-gray-200 p-3 text-sm">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                    <span class="px-2 py-0.5 rounded text-xs ${SEVERITY_CLS[e.severity] || 'bg-gray-100 text-gray-600'}">${escapeHtml(e.severity || 'info')}</span>
                    <span class="font-medium text-gray-800">${escapeHtml(EVENT_LABEL[e.event_type] || e.event_type)}</span>
                    <span class="text-xs font-mono text-gray-400">${escapeHtml(e.event_type)}</span>
                </div>
                <span class="text-xs text-gray-500">${escapeHtml(fmtTime(e.occurred_at))}</span>
            </div>
            ${e.details ? `<pre class="mt-2 text-xs text-gray-600 whitespace-pre-wrap break-all bg-gray-50 rounded p-2">${escapeHtml(JSON.stringify(e.details, null, 2))}</pre>` : ''}
            <div class="text-xs text-gray-400 mt-1">通知：${e.notified_at ? `已发送（${escapeHtml(fmtTime(e.notified_at))}）` : (e.notification_result?.reason ? `未发送（${escapeHtml(e.notification_result.reason)}）` : '—')}</div>
        </div>`).join('')}</div>`;
}

function describeCommandResult(command) {
    const { status, result_code: code, result, delivery_attempts: attempts } = command;
    if (status === 'pending') {
        return attempts > 0 ? '平台有投递记录，等待 Agent 回执。' : '等待 Agent 轮询并回执。';
    }
    if (status === 'expired' && (!code || code === 'COMMAND_EXPIRED')) {
        const description = COMMAND_RESULT_CODES.COMMAND_EXPIRED[1];
        if (result) return `${description} 平台已收到结果回传，按过期处理。`;
        if (attempts === 0) return `${description} 平台无投递记录，请检查 Agent 的待执行指令轮询。`;
        if (attempts > 0) return `${description} 平台记录了 ${attempts} 次投递，请检查 Agent 的执行日志与回执请求。`;
        return description;
    }
    if (!code) return '未记录结果码。';
    const known = Object.hasOwn(COMMAND_RESULT_CODES, code) && COMMAND_RESULT_CODES[code];
    if (!known) return '未收录此结果码，请核对现场说明或守护程序日志。';
    if (known[0] !== status) return '结果码与状态不一致，请核对现场回执。';
    return known[1];
}

function renderCommandReceipt(command, openReceipts) {
    const { result_message: message, result, executed_at: executedAt, status } = command;
    // 旧的服务端超时文案无法证明现场没有执行，以投递记录和回执为准。
    const showMessage = message && !(status === 'expired' && !result && message === '指令过期未执行');
    const time = result?.executed_at || executedAt;
    const details = result?.details;
    return `${escapeHtml(describeCommandResult(command))}
        ${showMessage ? `<p class="mt-1 text-gray-500">${escapeHtml(message)}</p>` : ''}
        ${details || time ? `<details class="mt-1" data-da-receipt="${escapeHtml(command.command_id)}" ${openReceipts.has(command.command_id) ? 'open' : ''}>
            <summary class="cursor-pointer text-indigo-700">回传详情</summary>
            ${time ? `<p class="mt-1">执行时间 ${escapeHtml(fmtTime(time))}</p>` : ''}
            ${details ? `<pre class="mt-1 whitespace-pre-wrap break-all rounded bg-gray-50 p-2">${escapeHtml(JSON.stringify(details, null, 2))}</pre>` : ''}
        </details>` : ''}`;
}

function renderCommands(commands, openReceipts) {
    if (!commands.length) return '<div class="text-sm text-gray-400 py-4 text-center">暂无远程指令记录</div>';
    return `<div class="overflow-x-auto"><table class="glass-table"><thead><tr>
        <th>时间</th><th>类型</th><th>状态</th><th>结果码</th><th>结果说明</th><th>过期时间</th><th>指令 ID</th>
    </tr></thead><tbody>${commands.map((c) => `
        <tr>
            <td class="text-xs text-gray-500">${escapeHtml(fmtTime(c.created_at))}</td>
            <td class="font-mono text-xs">${escapeHtml(c.type)}</td>
            <td><span title="${escapeHtml(c.status)}" class="whitespace-nowrap px-2 py-0.5 rounded text-xs ${COMMAND_STATUS_CLS[c.status] || 'bg-gray-100 text-gray-600'}">${escapeHtml(Object.hasOwn(COMMAND_STATUS_LABELS, c.status) ? COMMAND_STATUS_LABELS[c.status] : c.status)}</span></td>
            <td class="font-mono text-xs">${escapeHtml(c.result_code || '—')}</td>
            <td class="text-xs text-gray-700 break-words">${renderCommandReceipt(c, openReceipts)}</td>
            <td class="text-xs text-gray-500">${escapeHtml(fmtTime(c.expires_at))}</td>
            <td class="font-mono text-xs text-gray-400">${escapeHtml(c.command_id)}</td>
        </tr>`).join('')}</tbody></table></div>`;
}

function renderBindings(bindings) {
    if (!bindings.length) return '<div class="text-sm text-gray-400 py-4 text-center">暂无绑定历史</div>';
    return `<div class="overflow-x-auto"><table class="glass-table"><thead><tr>
        <th>版本</th><th>动作</th><th>原学校</th><th>新学校</th><th>操作人</th><th>原因</th><th>时间</th>
    </tr></thead><tbody>${bindings.map((b) => `
        <tr>
            <td class="font-mono text-xs">v${escapeHtml(String(b.binding_version))}</td>
            <td class="text-sm">${escapeHtml(ACTION_LABEL[b.action] || b.action)}</td>
            <td class="font-mono text-xs">${escapeHtml(b.from_school_code || '—')}</td>
            <td class="font-mono text-xs">${escapeHtml(b.to_school_code || '—')}</td>
            <td class="text-xs text-gray-600">${escapeHtml(b.operated_by || '—')}</td>
            <td class="text-xs text-gray-600 break-all">${escapeHtml(b.reason || '—')}</td>
            <td class="text-xs text-gray-500">${escapeHtml(fmtTime(b.created_at))}</td>
        </tr>`).join('')}</tbody></table></div>`;
}

function renderCodes() {
    const host = document.getElementById('daCodesWrap');
    if (!host) return;
    const last = state.lastCode;
    const school = state.schools.find((s) => s.code === state.codesSchool);
    host.innerHTML = `
        ${last ? `
        <div class="rounded border border-emerald-300 bg-emerald-50 p-3 mb-3">
            <div class="text-sm font-medium text-emerald-800">新授权码（仅本次显示，请立即复制并交给现场安装/改绑人员）</div>
            <div class="mt-2 flex flex-wrap items-center gap-2">
                <code class="px-2 py-1 bg-white rounded border border-emerald-200 text-xs font-mono break-all">${escapeHtml(last.authorization_code)}</code>
                <button type="button" data-da-act="copy-code" class="px-2 py-1 text-xs rounded bg-emerald-600 text-white hover:bg-emerald-700"><i class="fas fa-copy mr-1"></i>复制</button>
            </div>
            <div class="text-xs text-emerald-700 mt-1">用途：${escapeHtml(last.purpose)} · 学校：${escapeHtml(last.school?.name || last.school?.code || '')} · 有效期至 ${escapeHtml(fmtTime(last.expires_at))}</div>
        </div>` : ''}
        <div class="text-xs text-gray-500 mb-2">${state.codesSchool ? `当前学校：${escapeHtml(school?.name || state.codesSchool)}（${escapeHtml(state.codesSchool)}）` : '请选择学校查看/生成该校绑定授权码（默认 24 小时有效、一次性使用）。'}</div>
        ${state.codesSchool ? (state.codes.length ? `<div class="overflow-x-auto"><table class="glass-table"><thead><tr>
            <th>前缀 / 末 4 位</th><th>用途</th><th>状态</th><th>过期时间</th><th>使用信息</th><th>备注</th><th>操作</th>
        </tr></thead><tbody>${state.codes.map((c) => {
            const [label, cls] = CODE_STATUS[c.status] || CODE_STATUS.active;
            return `<tr>
                <td class="font-mono text-xs">${escapeHtml(c.prefix)}…${escapeHtml(c.last4)}</td>
                <td class="text-xs">${escapeHtml(c.purpose)}</td>
                <td><span class="px-2 py-0.5 rounded text-xs ${cls}">${escapeHtml(label)}</span></td>
                <td class="text-xs text-gray-500">${escapeHtml(fmtTime(c.expires_at))}</td>
                <td class="text-xs text-gray-600">${c.used_at ? `${escapeHtml(fmtTime(c.used_at))}${c.used_by_agent_id ? ` · ${escapeHtml(c.used_by_agent_id)}` : ''}` : '—'}</td>
                <td class="text-xs text-gray-600 break-all">${escapeHtml(c.note || '—')}</td>
                <td>${c.status === 'active' ? `<button type="button" data-da-act="revoke-code" data-id="${escapeHtml(c.id)}" class="px-2 py-1 text-xs rounded border border-red-300 text-red-700 hover:bg-red-50">撤销</button>` : '—'}</td>
            </tr>`;
        }).join('')}</tbody></table></div>` : '<div class="text-sm text-gray-400 py-3 text-center">该校暂无授权码</div>') : ''}`;
}

function render() {
    renderKpis();
    renderSchoolOptions();
    renderAgents();
    renderDetail();
    renderCodes();
}

function renderSkeleton() {
    const host = document.getElementById('adminViewDeviceAgent');
    if (!host) return;
    if (host.dataset.daRendered === '1') return;
    host.dataset.daRendered = '1';
    host.innerHTML = `
    <div class="container mx-auto px-4 py-6 max-w-[2000px] space-y-5">
        <div class="flex items-center justify-between flex-wrap gap-3">
            <div>
                <h2 class="text-xl font-semibold text-gray-800"><i class="fas fa-shield-alt text-indigo-600 mr-2"></i>设备守护（维护程序）</h2>
                <p class="text-xs text-gray-500 mt-1">平台级管理：全平台所有学校共用同一套维护程序接口（open <code>/api/open/device-agent/*</code> / admin <code>/api/admin/device-agents/*</code>），学校通过平台签发的授权码绑定并在凭证中解析，不由请求体自报；Agent 不绑定检测设备编号。</p>
            </div>
            <div class="flex items-center gap-2">
                <button type="button" data-da-act="download-guide" class="px-3 py-1.5 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition shadow"><i class="fas fa-file-download mr-1"></i>生成接口说明 MD</button>
                <button type="button" data-da-act="refresh" class="px-3 py-1.5 text-sm bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition"><i class="fas fa-sync-alt mr-1"></i>刷新</button>
            </div>
        </div>
        <div id="daKpiGrid" class="admin-kpi-grid"></div>

        <details class="glass rounded-2xl p-5" id="daGuideCard">
            <summary class="cursor-pointer font-semibold text-gray-800 select-none"><i class="fas fa-book mr-2 text-blue-600"></i>维护程序接口使用与对接说明（点击展开）</summary>
            <div id="daGuideContent" class="mt-4"></div>
        </details>

        <div class="glass rounded-2xl p-5">
            <h3 class="font-semibold text-gray-700 mb-3"><i class="fas fa-key mr-2 text-blue-600"></i>绑定授权码管理</h3>
            <form id="daCodeForm" class="flex flex-wrap items-end gap-3">
                <label class="text-sm">学校
                    <select id="daCodeSchool" required class="block mt-1 rounded border border-gray-300 px-2 py-1.5 text-sm bg-white min-w-[200px]"></select>
                </label>
                <label class="text-sm">用途
                    <select id="daCodePurpose" class="block mt-1 rounded border border-gray-300 px-2 py-1.5 text-sm bg-white">
                        <option value="register">register（首次安装绑定）</option>
                        <option value="rebind">rebind（已有 Agent 改绑）</option>
                    </select>
                </label>
                <label class="text-sm">有效期（小时）
                    <input id="daCodeTtl" type="number" min="1" max="168" value="24" class="block mt-1 rounded border border-gray-300 px-2 py-1.5 text-sm w-28">
                </label>
                <label class="text-sm">备注
                    <input id="daCodeNote" type="text" maxlength="200" placeholder="如：机房工控机安装" class="block mt-1 rounded border border-gray-300 px-2 py-1.5 text-sm w-64">
                </label>
                <button type="submit" class="px-4 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"><i class="fas fa-plus mr-1"></i>生成绑定授权码</button>
            </form>
            <div id="daCodesWrap" class="mt-4"></div>
        </div>

        <div class="glass rounded-2xl p-5">
            <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
                <h3 class="font-semibold text-gray-700"><i class="fas fa-server mr-2 text-blue-600"></i>守护程序列表</h3>
                <div class="flex flex-wrap items-center gap-2">
                    <select id="daFilterSchool" class="rounded border border-gray-300 px-2 py-1.5 text-sm bg-white"><option value="">全部学校</option></select>
                    <select id="daFilterStatus" class="rounded border border-gray-300 px-2 py-1.5 text-sm bg-white">
                        <option value="">全部状态</option>
                        <option value="active">启用中</option>
                        <option value="disabled">已注销</option>
                    </select>
                </div>
            </div>
            <div id="daAgentsWrap"></div>
        </div>

        <div id="daDetailPanel" class="glass rounded-2xl p-5 hidden"></div>
    </div>`;
    renderGuide();
}

async function loadSchools() {
    try {
        const resp = await fetch(`${apiBase}/api/admin/schools`, { headers: { ...(authHeadersFn ? authHeadersFn() : {}) }, cache: 'no-store' });
        const json = await resp.json().catch(() => ({}));
        const rows = Array.isArray(json.data) ? json.data : (Array.isArray(json.schools) ? json.schools : []);
        state.schools = rows.map((s) => ({ code: s.code, name: s.name || s.code, status: s.status }));
    } catch {
        state.schools = [];
    }
}

async function loadAgents() {
    state.loading = true;
    renderAgents();
    try {
        const list = await api('/device-agents?limit=100');
        state.agents = Array.isArray(list.items) ? list.items : [];
        state.total = list.total ?? state.agents.length;
        state.error = '';
    } catch (e) {
        state.error = e.message || '加载守护程序失败';
        if (e.status === 401 || e.status === 403) state.agents = [];
    } finally {
        state.loading = false;
    }
    renderKpis();
    renderAgents();
}

async function loadAgentDetail(agentId = state.selectedAgentId) {
    if (!agentId) {
        renderDetail();
        return;
    }
    state.selectedAgentId = agentId;
    state.detailLoading = true;
    renderDetail();
    try {
        const id = encodeURIComponent(agentId);
        const [detail, eventsRes, commandsRes, bindingsRes] = await Promise.all([
            api(`/device-agents/${id}`),
            api(`/device-agents/${id}/events?limit=20`),
            api(`/device-agents/${id}/commands?limit=20`),
            api(`/device-agents/${id}/bindings`),
        ]);
        state.detail = detail;
        state.events = Array.isArray(eventsRes.items) ? eventsRes.items : [];
        state.commands = Array.isArray(commandsRes.items) ? commandsRes.items : [];
        state.bindings = Array.isArray(bindingsRes.items) ? bindingsRes.items : [];
        if (detail?.school?.code && state.codesSchool !== detail.school.code) {
            state.codesSchool = detail.school.code;
            const codeSelect = document.getElementById('daCodeSchool');
            if (codeSelect) codeSelect.value = state.codesSchool;
            await loadCodes();
        }
    } catch (e) {
        state.detail = null;
        state.events = [];
        state.commands = [];
        state.bindings = [];
        if (e.status === 404) state.selectedAgentId = null;
        else notify(`加载详情失败：${e.message}`, 'error');
    } finally {
        state.detailLoading = false;
        renderDetail();
    }
}

async function loadCodes() {
    if (!state.codesSchool) {
        state.codes = [];
        renderCodes();
        return;
    }
    try {
        const res = await api(`/schools/${encodeURIComponent(state.codesSchool)}/device-agent/authorization-codes`);
        state.codes = Array.isArray(res.items) ? res.items : [];
    } catch {
        state.codes = [];
    }
    renderCodes();
}

async function refreshAll() {
    await loadSchools();
    await loadAgents();
    if (state.selectedAgentId) await loadAgentDetail(state.selectedAgentId);
    render();
}

async function handleAction(action, id) {
    try {
        if (action === 'refresh') {
            await refreshAll();
            return;
        }
        if (action === 'download-guide') {
            const md = buildDeviceAgentGuideMd({ origin: typeof window !== 'undefined' ? window.location.origin : '' });
            const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `device-agent-api-guide-${new Date().toISOString().slice(0, 10)}.md`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            notify('已生成维护程序接口说明 MD 文档', 'success');
            return;
        }
        if (action === 'select-agent') {
            state.tab = 'events';
            await loadAgentDetail(id);
            return;
        }
        if (action === 'close-detail') {
            state.selectedAgentId = null;
            state.detail = null;
            state.events = [];
            state.commands = [];
            state.bindings = [];
            renderDetail();
            return;
        }
        if (action === 'refresh-detail') {
            await loadAgentDetail();
            await loadAgents();
            return;
        }
        if (action === 'copy-code') {
            const code = state.lastCode?.authorization_code;
            if (!code) return;
            try {
                await navigator.clipboard.writeText(code);
                notify('✅ 授权码已复制', 'success');
            } catch {
                notify('复制失败，请手动选择授权码文本复制', 'error');
            }
            return;
        }
        if (action === 'revoke-code') {
            if (!id) return;
            if (!window.confirm('确定撤销该授权码？撤销后无法再用于安装或改绑。')) return;
            await api(`/device-agent/authorization-codes/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: {} });
            notify('✅ 授权码已撤销', 'success');
            state.lastCode = null;
            await loadCodes();
            return;
        }
        const agentId = id || state.selectedAgentId;
        if (!agentId) throw new Error('未选择守护程序');
        if (['start', 'stop', 'restart', 'wake', 'query-status', 'maintenance', 'disable', 'rebind'].includes(action)) {
            if (action === 'stop' && !window.confirm('确定远程安全关闭检测软件？关闭后将持久化为人工停用，不会自动拉起。')) return;
            if (action === 'restart' && !window.confirm('确定远程重启检测软件？检测任务执行中会被拒绝。')) return;
            if (action === 'disable' && !window.confirm('确定注销该旧 Agent？注销后其密钥立即失效、未执行指令全部取消，历史仍保留可查。')) return;
            let body = {};
            if (action === 'maintenance') {
                if (state.detail?.maintenance_mode === true) {
                    if (!window.confirm('确定退出维护模式？退出后恢复正常自动守护与远程控制。')) return;
                    body = { enabled: false };
                } else {
                    if (!window.confirm('进入维护模式后将禁止自动恢复、自动唤醒与远程启停（仍可查询状态与退出维护）。确定进入吗？')) return;
                    const stopSoftware = window.confirm('是否同时安全关闭检测软件？\n\n确定=同时安全关闭（任务执行中会被拒绝）；取消=仅进入维护模式，不关闭软件。');
                    body = { enabled: true, stop_software: stopSoftware };
                }
            }
            if (action === 'rebind') {
                const target = window.prompt(`输入目标学校代码（当前 ${state.detail?.school?.code || ''}）：`, '');
                if (!target) return;
                const reason = window.prompt('改绑原因（写入绑定历史与审计）', '') || '';
                body = { target_school_code: target.trim(), reason: reason.trim() || undefined };
            }
            const res = await api(`/device-agents/${encodeURIComponent(agentId)}/${action}`, { method: 'POST', body });
            if (action === 'rebind') {
                notify(`✅ 已改绑到 ${res.school?.code || ''}（绑定版本 v${res.binding_version}）`, 'success');
                await refreshAll();
                await loadAgentDetail(agentId);
                return;
            }
            if (action === 'disable') {
                notify('✅ 守护程序已注销', 'success');
                await refreshAll();
                await loadAgentDetail(agentId);
                return;
            }
            notify(res.command_id
                ? `✅ 指令已下发（${res.type} · ${res.status}${res.deduplicated ? ' · 复用未过期指令' : ''}）`
                : '✅ 操作成功', 'success');
            await loadAgentDetail(agentId);
            await loadAgents();
        }
    } catch (e) {
        notify(`操作失败：${e.message}`, 'error');
    }
}

function bindHostEvents(host) {
    if (!host || host.dataset.daBound === '1') return;
    host.dataset.daBound = '1';
    host.addEventListener('click', async (event) => {
        const tabBtn = event.target.closest('[data-da-tab]');
        if (tabBtn) {
            state.tab = tabBtn.getAttribute('data-da-tab');
            renderDetail();
            return;
        }
        const btn = event.target.closest('[data-da-act]');
        if (!btn || btn.disabled) return;
        await handleAction(btn.getAttribute('data-da-act'), btn.getAttribute('data-id'));
    });
    host.addEventListener('change', async (event) => {
        if (event.target.id === 'daFilterSchool') {
            state.filterSchool = event.target.value;
            renderAgents();
        } else if (event.target.id === 'daFilterStatus') {
            state.filterStatus = event.target.value;
            renderAgents();
        } else if (event.target.id === 'daCodeSchool') {
            state.codesSchool = event.target.value;
            state.lastCode = null;
            await loadCodes();
        }
    });
    host.addEventListener('submit', async (event) => {
        if (event.target.id !== 'daCodeForm') return;
        event.preventDefault();
        const schoolCode = document.getElementById('daCodeSchool')?.value || '';
        if (!schoolCode) {
            notify('请先选择学校', 'error');
            return;
        }
        const purpose = document.getElementById('daCodePurpose')?.value || 'register';
        const ttlHours = Number(document.getElementById('daCodeTtl')?.value || '24');
        const note = (document.getElementById('daCodeNote')?.value || '').trim();
        if (!Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > 168) {
            notify('有效期需为 1~168 小时', 'error');
            return;
        }
        try {
            const res = await api(`/schools/${encodeURIComponent(schoolCode)}/device-agent/authorization-codes`, {
                method: 'POST',
                body: { purpose, ttl_seconds: Math.round(ttlHours * 3600), note: note || undefined },
            });
            state.codesSchool = schoolCode;
            state.lastCode = res;
            const noteInput = document.getElementById('daCodeNote');
            if (noteInput) noteInput.value = '';
            await loadCodes();
            notify('✅ 授权码已生成（仅本次显示，请立即复制）', 'success');
        } catch (e) {
            notify(`生成失败：${e.message}`, 'error');
        }
    });
}

export async function loadDeviceAgentAdminView() {
    renderSkeleton();
    const host = document.getElementById('adminViewDeviceAgent');
    bindHostEvents(host);
    await refreshAll();
}

export function initDeviceAgentAdminView({ API_BASE, authHeaders, notify: notifyImpl }) {
    apiBase = API_BASE || '';
    authHeadersFn = authHeaders;
    notifyFn = notifyImpl;
    renderSkeleton();
    const host = document.getElementById('adminViewDeviceAgent');
    if (!host) return;
    bindHostEvents(host);
    // 一级菜单点击后立即刷新；页面加载时也预载（视图隐藏不影响）
    const navBtn = document.querySelector('.admin-sidebar__item[data-view="deviceagent"]');
    if (navBtn && navBtn.dataset.daNavBound !== '1') {
        navBtn.dataset.daNavBound = '1';
        navBtn.addEventListener('click', () => {
            setTimeout(() => { loadDeviceAgentAdminView().catch(() => {}); }, 0);
        });
    }
    loadDeviceAgentAdminView().catch(() => {});
    if (!state.pollTimer) {
        state.pollTimer = setInterval(() => {
            if (host.classList.contains('hidden')) return;
            if (state.detailLoading) return;
            loadAgents().then(() => {
                if (state.selectedAgentId) loadAgentDetail(state.selectedAgentId).catch(() => {});
            }).catch(() => {});
        }, 6000);
    }
}

export default { initDeviceAgentAdminView, loadDeviceAgentAdminView, buildDeviceAgentGuideMd, DEVICE_AGENT_ENDPOINTS, DEVICE_AGENT_ERRORS };
