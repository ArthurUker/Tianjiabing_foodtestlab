const OPEN = '/api/open/device-agent';
const ADMIN = '/api/admin/device-agents';
const ADMIN_AGENT = `${ADMIN}/{agent_id}`;
const CODES = '/api/admin/schools/{school_code}/device-agent/authorization-codes';
const AGENT_ID = 'AGT_REPLACE_WITH_AGENT_ID';
const COMMAND_ID = 'cmd_REPLACE_WITH_COMMAND_ID';
const EVENT_ID = 'REPLACE_WITH_EVENT_UUID';
const SCHOOL_CODE = 'REPLACE_WITH_SCHOOL_CODE';
const CODE_ID = 'REPLACE_WITH_CODE_RECORD_ID';
const SCHOOL = { code: SCHOOL_CODE, name: '测试学校' };
const REBOUND = { agent_id: AGENT_ID, school: { code: 'REPLACE_WITH_TARGET_SCHOOL_CODE' }, binding_version: 2 };

export const DEVICE_AGENT_PREVIEW_PATH = `${OPEN}/authorization-codes/preview`;
export const DEVICE_AGENT_REGISTER_PATH = `${OPEN}/register`;
export const DEVICE_AGENT_SOFTWARE_STATUS_PATH = `${OPEN}/software/status`;

const OPEN_EXAMPLES = [
    {
        title: '预览授权码', method: 'POST', path: DEVICE_AGENT_PREVIEW_PATH, auth: 'code',
        body: { authorization_code: '替换为完整的 dgc_ 授权码' },
        status: 200, response: { school: SCHOOL, purpose: 'register' },
        note: '确认学校和用途后再注册。预览不消耗授权码；410 AUTHORIZATION_CODE_EXPIRED 时重新签发。',
    },
    {
        title: '首次注册', method: 'POST', path: DEVICE_AGENT_REGISTER_PATH, auth: 'code',
        body: { authorization_code: '替换为完整的 dgc_ 授权码', hostname: 'TEST-PC-01', agent_version: '1.0.0' },
        status: 201, response: { agent_id: AGENT_ID, agent_key: 'dga_REPLACE_WITH_AGENT_KEY', school: SCHOOL, binding_version: 1 },
        note: '使用 register 码。注册消耗一次性授权码；保存本次返回的 agent_id、agent_key 和 binding_version。410 AUTHORIZATION_CODE_USED 时检查首次回执或申请新码。',
    },
    {
        title: 'Agent 授权码改绑', method: 'POST', path: `${OPEN}/rebind`, auth: 'agent',
        body: { authorization_code: '替换为目标学校签发的 dgc_ 改绑码', reason: '测试工控机移交' },
        status: 200, response: REBOUND,
        note: '使用已有 Agent 凭据和目标学校的 rebind 码。根据回执更新学校和绑定版本；同校改绑返回 400。',
    },
    {
        title: '心跳', method: 'POST', path: `${OPEN}/heartbeat`, auth: 'agent',
        body: { binding_version: 1, agent_status: 'running', uptime_seconds: 120 },
        status: 200, response: { binding_version: 1, school: SCHOOL, config: { heartbeat_interval_seconds: 10 } },
        note: '检测软件停止时仍按服务端配置发送心跳。收到 409 BINDING_CHANGED 时，根据响应更新学校和绑定版本后重试。',
    },
    {
        title: '上报检测软件状态', method: 'POST', path: DEVICE_AGENT_SOFTWARE_STATUS_PATH, auth: 'agent',
        body: { binding_version: 1, software_status: 'stopped', desired_state: 'running', process_id: null, api_status: 'unknown', task_status: 'idle' },
        status: 200, response: { accepted: true },
        note: 'software_status 是实际状态，desired_state 是期望状态。兼容 status，两个字段同时传且不一致会返回 400。管理端可查状态和最近上报时间。',
    },
    {
        title: '批量上报事件', method: 'POST', path: `${OPEN}/events`, auth: 'agent',
        body: { binding_version: 1, events: [{ event_id: EVENT_ID, event_type: 'AGENT_RESTARTED_AFTER_CRASH', occurred_at: 'REPLACE_WITH_EVENT_TIME_UTC', details: { reason: '测试事件' } }] },
        status: 200, response: { accepted: [EVENT_ID], duplicates: [], rejected: [] },
        note: '填写真实事件发生时间（ISO 8601 UTC）和 UUID。重传沿用原 event_id，检查 accepted、duplicates、rejected；HTTP 200 也可能包含单条拒绝。',
    },
    {
        title: '轮询待执行指令', method: 'GET', path: `${OPEN}/commands/pending`, auth: 'agent',
        status: 200, response: { binding_version: 1, commands: [{ command_id: COMMAND_ID, type: 'QUERY_STATUS', payload: {}, binding_version: 1 }] },
        note: '可先由超管下发查询状态指令。commands 为空表示暂无待执行指令。尚未回执的指令可重复出现，按 command_id 去重执行。',
    },
    {
        title: '提交指令回执', method: 'POST', path: `${OPEN}/commands/result`, auth: 'agent',
        body: { command_id: COMMAND_ID, binding_version: 1, status: 'succeeded', result_code: 'STATUS_REPORTED' },
        status: 200, response: { accepted: true, status: 'succeeded' },
        note: 'command_id 和 binding_version 取自轮询响应。重传保持原结果，冲突回执返回 409 COMMAND_RESULT_CONFLICT。以回执返回的 status 为准。',
    },
];

const ADMIN_COMMANDS = [
    ['start', '启动软件', 'START_SOFTWARE', {}, 'Agent 执行启动后回执，并通过 software/status 上报实际状态。'],
    ['stop', '停止软件', 'STOP_SOFTWARE', {}, '有检测任务时返回 409 TASK_RUNNING_BLOCKED。'],
    ['restart', '重启软件', 'RESTART_SOFTWARE', {}, '有检测任务时返回 409 TASK_RUNNING_BLOCKED。'],
    ['wake', '唤醒软件', 'WAKE_SOFTWARE', {}, '人工停用时返回 409 MANUALLY_STOPPED。'],
    ['query-status', '查询现场状态', 'QUERY_STATUS', {}, '先下发本命令，再用 Agent 的轮询、状态上报和回执示例。'],
    ['maintenance', '进入维护模式', 'SET_MAINTENANCE', { enabled: true, stop_software: false }, '退出维护时将 enabled 改成 false。'],
];

const ADMIN_EXAMPLES = [
    {
        title: '签发学校授权码', method: 'POST', path: CODES,
        body: { purpose: 'register', ttl_seconds: 600, note: '守护程序联调' },
        status: 201, response: { id: CODE_ID, authorization_code: 'dgc_REPLACE_WITH_AUTHORIZATION_CODE', purpose: 'register', school: SCHOOL },
        note: '示例有效期 10 分钟。为目标学校签发改绑码时把 purpose 改为 rebind。明文只在签发时返回。',
    },
    {
        title: '查询授权码列表', method: 'GET', path: CODES,
        status: 200, response: { school: SCHOOL, items: [{ id: CODE_ID, purpose: 'register', status: 'active' }], total: 1 },
        note: '用 items 中的 id 进行撤销操作。列表只返回凭据摘要和状态。',
    },
    {
        title: '撤销未使用授权码', method: 'POST', path: '/api/admin/device-agent/authorization-codes/{id}/revoke', body: {},
        status: 200, response: { id: CODE_ID, status: 'revoked' },
        note: '路径填写授权码记录 ID。已消耗的码会返回 410 AUTHORIZATION_CODE_USED。',
    },
    {
        title: '查询守护程序列表', method: 'GET', path: ADMIN, query: `?school_code=${SCHOOL_CODE}&status=active&limit=10`,
        status: 200, response: { items: [{ agent_id: AGENT_ID, status: 'active', agent_status: 'online' }], total: 1 },
        note: 'status 过滤绑定记录的 active 或 disabled；agent_status 是在线状态。',
    },
    {
        title: '查看守护程序详情', method: 'GET', path: ADMIN_AGENT,
        status: 200, response: { agent_id: AGENT_ID, agent_status: 'online', binding_version: 1, last_heartbeat_at: '2026-12-29T07:30:00.000Z', software: { status: 'stopped', desired_state: 'running', reported_at: '2026-12-29T07:30:01.000Z' } },
        note: '排查未知状态时分别查看 last_heartbeat_at 和 software.reported_at。',
    },
    {
        title: '查看事件历史', method: 'GET', path: `${ADMIN_AGENT}/events`, query: '?limit=10',
        status: 200, response: { items: [{ event_id: EVENT_ID, event_type: 'AGENT_RESTARTED_AFTER_CRASH', severity: 'warning' }], total: 1 },
        note: '用 event_id 对照上报；用 notified_at 和 notification_result 查看通知处理。',
    },
    {
        title: '查看指令历史', method: 'GET', path: `${ADMIN_AGENT}/commands`, query: '?limit=10',
        status: 200, response: { items: [{ command_id: COMMAND_ID, type: 'QUERY_STATUS', status: 'succeeded' }], total: 1 },
        note: '下发成功时指令为 pending，现场执行结果由状态和回执确认。',
    },
    {
        title: '查看绑定历史', method: 'GET', path: `${ADMIN_AGENT}/bindings`,
        status: 200, response: { items: [{ action: 'register', to_school_code: SCHOOL_CODE, binding_version: 1 }], total: 1 },
        note: '用于核对注册和历次改绑后的学校与版本。',
    },
    ...ADMIN_COMMANDS.map(([action, title, type, body, note]) => ({
        title, method: 'POST', path: `${ADMIN_AGENT}/${action}`, body,
        status: 201, response: { command_id: COMMAND_ID, type, status: 'pending', deduplicated: false },
        note: `201 表示已入队；重复下发同一待执行指令可能返回 200。${note}`,
    })),
    {
        title: '注销守护程序', method: 'POST', path: `${ADMIN_AGENT}/disable`, body: { reason: '测试结束' },
        status: 200, response: { agent_id: AGENT_ID, status: 'disabled' },
        note: '注销后旧密钥返回 403 AGENT_DISABLED，待执行指令取消。请核对测试 Agent ID。',
    },
    {
        title: '超管直接改绑', method: 'POST', path: `${ADMIN_AGENT}/rebind`,
        body: { target_school_code: 'REPLACE_WITH_TARGET_SCHOOL_CODE', reason: '测试工控机移交' },
        status: 200, response: REBOUND,
        note: '使用另一个测试学校。改绑后旧版本指令失效，Agent 用心跳收到的新绑定版本继续上报。',
    },
].map(example => ({ ...example, auth: 'admin' }));

export const DEVICE_AGENT_EXAMPLE_GROUPS = [
    { title: 'Agent 外连接口', examples: OPEN_EXAMPLES },
    { title: '平台超管管理接口', examples: ADMIN_EXAMPLES },
];

export const DEVICE_AGENT_EXAMPLE_INTRO = '示例中的 REPLACE_WITH 值和授权码文字均需替换。首次联调请选择测试学校和测试 Agent。事件上报可能触发通知，改绑、启停和注销会修改测试设备状态。回执示例仅展示关键字段。';

const PATH_VALUES = { '{agent_id}': AGENT_ID, '{school_code}': SCHOOL_CODE, '{id}': CODE_ID };

export function buildDeviceAgentExampleCommand(origin, example) {
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const path = example.path.replace(/\{[^}]+\}/g, key => PATH_VALUES[key]);
    const lines = [`curl -i -X ${example.method} ${quote(origin + path + (example.query || ''))}`];
    if (example.auth === 'agent') {
        lines.push(`  -H ${quote(`X-Agent-Id: ${AGENT_ID}`)}`, "  -H 'X-Agent-Key: dga_REPLACE_WITH_AGENT_KEY'");
    } else if (example.auth === 'admin') {
        lines.push("  -H 'Authorization: Bearer REPLACE_WITH_PLATFORM_ADMIN_JWT'");
    }
    if (example.body !== undefined) {
        lines.push("  -H 'Content-Type: application/json'", `  --data-raw ${quote(JSON.stringify(example.body))}`);
    }
    return lines.join(' \\\n');
}
