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
const COMMAND_RESULT_PATH = `${OPEN}/commands/result`;

export const COMMAND_STATUS_LABELS = {
    pending: '待回执', succeeded: '执行成功', failed: '执行失败', rejected: '拒绝执行', expired: '已过期', cancelled: '已取消',
};

// 同时用于联调说明和指令记录。每条结果码与终态配对，避免将冲突的回执解读为成功。
export const COMMAND_RESULT_CODES = {
    SOFTWARE_STARTED: ['succeeded', '检测软件已启动且通过健康检查。'],
    ALREADY_RUNNING: ['succeeded', '检测软件原已运行且健康，本次无需再启动。'],
    SOFTWARE_STOPPED: ['succeeded', '检测软件已关闭，期望状态已设为停止。'],
    ALREADY_STOPPED: ['succeeded', '检测软件原已停止，期望状态已设为停止。'],
    SOFTWARE_RESTARTED: ['succeeded', '检测软件已完成重启，新进程已通过健康检查。'],
    STATUS_REPORTED: ['succeeded', '本次状态快照已上报。实际运行状态见软件状态和最近上报时间。'],
    MAINTENANCE_ENTERED: ['succeeded', '维护模式已生效。若指令要求同时停止软件，已确认软件停止。'],
    MAINTENANCE_EXITED: ['succeeded', '维护模式已退出，守护程序按当前期望状态恢复监控。'],
    TASK_RUNNING: ['rejected', '现场检测任务仍在执行，守护程序拒绝中断任务。待任务结束后再操作。'],
    MAINTENANCE_BLOCKED: ['rejected', '守护程序处于维护模式。退出维护后再发启停、重启或唤醒指令。'],
    STATE_BLOCKED: ['rejected', '检测软件处于人工停用状态，守护程序拒绝自动唤醒。需要恢复时使用「启动」。'],
    START_TIMEOUT: ['failed', '启动或重启的启动阶段未在期限内达到可用状态。检查进程和本机健康检查。'],
    STOP_TIMEOUT: ['failed', '关闭阶段未在期限内确认进程退出。检查进程；若是重启，核实当前软件状态。'],
    STATUS_REPORT_FAILED: ['failed', '本次查询的软件状态快照未能被平台接收。检查状态上报请求与响应。'],
    EXECUTION_ERROR: ['failed', '现场操作异常。根据回传说明和守护程序日志确认失败环节。'],
    COMMAND_EXPIRED: ['expired', '指令到期，平台未能确认在有效期内执行成功。'],
    CANCELLED_BY_REBIND: ['cancelled', '学校已改绑，旧绑定版本下的这条指令已失效。'],
    CANCELLED_BY_DISABLE: ['cancelled', '守护程序已注销，待处理指令已取消。'],
};

export const COMMAND_RESULT_FIELDS = [
    ['command_id', '必填。原样使用 GET /commands/pending 返回的指令 ID。'],
    ['binding_version', '必填。原样使用该指令的绑定版本，类型为正整数。改绑后丢弃旧版本指令与旧回执。'],
    ['status', '必填。succeeded 已确认达成指令目标；failed 执行或上报失败；rejected 因现场保护条件未执行；expired 已过期。pending、cancelled 由平台管理。'],
    ['result_code', '对接必填。按下表发送大写英文结果码，最长 64 字符。'],
    ['message', '对接必填。说明实际结果、拒绝或失败环节，最长 300 字符。'],
    ['executed_at', '建议发送。实际操作或核实结果的时间，使用 ISO 8601 UTC。过期未执行时省略。'],
    ['details', '建议发送。JSON 对象，序列化最长 8000 字符。可填 software_status、desired_state、api_status、task_status、process_id、maintenance_mode、stage 等实测字段。请勿填入密钥或凭据。'],
];

export const COMMAND_RESULT_BY_TYPE = [
    ['START_SOFTWARE', '启动', '确认软件已可用且期望状态为 running。', ['SOFTWARE_STARTED', 'ALREADY_RUNNING', 'MAINTENANCE_BLOCKED', 'START_TIMEOUT', 'EXECUTION_ERROR']],
    ['STOP_SOFTWARE', '关闭', '确认进程已停止且期望状态为 stopped。', ['SOFTWARE_STOPPED', 'ALREADY_STOPPED', 'TASK_RUNNING', 'MAINTENANCE_BLOCKED', 'STOP_TIMEOUT', 'EXECUTION_ERROR']],
    ['RESTART_SOFTWARE', '重启', '确认原进程已退出、新进程通过健康检查。', ['SOFTWARE_RESTARTED', 'TASK_RUNNING', 'MAINTENANCE_BLOCKED', 'STOP_TIMEOUT', 'START_TIMEOUT', 'EXECUTION_ERROR']],
    ['WAKE_SOFTWARE', '唤醒', '确认软件已可用，沿用原期望状态。', ['SOFTWARE_STARTED', 'ALREADY_RUNNING', 'STATE_BLOCKED', 'MAINTENANCE_BLOCKED', 'START_TIMEOUT', 'EXECUTION_ERROR']],
    ['QUERY_STATUS', '刷新状态', '先调用 /software/status 并确认 accepted: true，再回执。快照可报告软件已停止或异常。', ['STATUS_REPORTED', 'STATUS_REPORT_FAILED', 'EXECUTION_ERROR']],
    ['SET_MAINTENANCE', '进入或退出维护', '按 payload.enabled 确认维护标记。进入且 stop_software=true 时，还须确认软件已停止且期望状态为 stopped。', ['MAINTENANCE_ENTERED', 'MAINTENANCE_EXITED', 'TASK_RUNNING', 'STOP_TIMEOUT', 'EXECUTION_ERROR']],
];

export const COMMAND_RESULT_RULES = [
    'Agent 用 X-Agent-Id 和 X-Agent-Key 轮询 GET /commands/pending，执行或拒绝后立即向 POST /commands/result 回传终态。超管下发返回 HTTP 200 或 201 时，查看响应中的状态；pending 表示等待回执。',
    '收到过期指令时跳过执行；如需回传，使用 expired + COMMAND_EXPIRED。平台也会把到期未确认的指令置为 expired。改绑或注销取消的结果码由平台写入。',
    'HTTP 200 和 accepted: true 表示平台已接收回执，管理页按响应中的 status 展示。超时的成功回执可能被记为 expired，已结束指令的冲突回执返回 409 COMMAND_RESULT_CONFLICT。超管下发被拒绝时，查看「HTTP 请求错误码」。',
    '按 command_id 持久化执行记录和原回执，网络重试时原样重传，避免重复操作。启停、重启或维护状态变化后，另发 /software/status 更新页面当前状态；/heartbeat 继续独立发送。',
    '管理页同时显示中文状态、原始结果码和说明。旧版回执缺少结果码，或回传了未收录的结果码时，页面仍展示平台状态和原始说明。',
];

export const COMMAND_RESULT_PAYLOADS = [
    ['重启成功', { command_id: COMMAND_ID, binding_version: 1, status: 'succeeded', result_code: 'SOFTWARE_RESTARTED', message: '新进程已启动，API 健康检查通过', details: { software_status: 'running', api_status: 'healthy', process_id: 13002 } }],
    ['关闭被拒绝', { command_id: COMMAND_ID, binding_version: 1, status: 'rejected', result_code: 'TASK_RUNNING', message: '检测任务进行中，未关闭软件', details: { task_status: 'running' } }],
    ['启动超时', { command_id: COMMAND_ID, binding_version: 1, status: 'failed', result_code: 'START_TIMEOUT', message: '等待本机 API 就绪超时', details: { stage: 'start', api_status: 'unreachable' } }],
];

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
        title: '提交指令回执', method: 'POST', path: COMMAND_RESULT_PATH, auth: 'agent',
        body: { command_id: COMMAND_ID, binding_version: 1, status: 'succeeded', result_code: 'STATUS_REPORTED', message: '现场状态快照已被平台接收', details: { software_status: 'stopped', process_id: null, task_status: 'idle' } },
        status: 200, response: { accepted: true, status: 'succeeded' },
        note: '本例先完成 /software/status 上报，再回传 QUERY_STATUS 的结果。其他指令请按「指令回传与结果解读」选择 status 和 result_code。',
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
        status: 200, response: { items: [{ command_id: COMMAND_ID, type: 'QUERY_STATUS', status: 'succeeded', result_code: 'STATUS_REPORTED', result_message: '现场状态快照已被平台接收', delivery_attempts: 1 }], total: 1 },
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
