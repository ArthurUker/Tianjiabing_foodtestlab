// deviceAgentView.js — 学校详情「守护程序与检测软件」模块（Device Agent V0.2）
// 契约：docs/PATHOGEN_DEVICE_AGENT_V0.2.md §7.1
// 默认按一校一个 Agent 呈现；若历史存在多个 Agent 时显示选择下拉。
import { escapeHtml } from '../ui.js';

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
    stopped: ['主动关闭', 'bg-gray-100 text-gray-600 border-gray-200'],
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
function shortEventLabel(type) {
    const map = {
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
    return map[type] || type;
}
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

const state = {
    schoolCode: null,
    agents: [],
    selectedAgentId: null,
    detail: null,
    events: [],
    commands: [],
    bindings: [],
    codes: [],
    lastCode: null,
    loading: false,
    refreshing: false,
    tab: 'events',
    error: '',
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

function renderBool(val) {
    return val === true ? '是' : '否';
}

function renderAgentInfo(detail) {
    const sw = detail.software || {};
    return `
    <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">所属学校</div><div class="font-medium text-gray-800 mt-1">${escapeHtml(detail.school?.name || '—')} <span class="font-mono text-xs text-gray-500">(${escapeHtml(detail.school?.code || '—')})</span></div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">Agent ID</div><div class="font-mono text-xs text-gray-800 mt-1 break-all">${escapeHtml(detail.agent_id)}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">主机名 / 名称</div><div class="text-gray-800 mt-1 break-all">${escapeHtml(detail.hostname || '—')}${detail.agent_name ? ` · ${escapeHtml(detail.agent_name)}` : ''}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">绑定版本</div><div class="font-mono text-gray-800 mt-1">v${escapeHtml(String(detail.binding_version))}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">Agent 版本</div><div class="text-gray-800 mt-1">${escapeHtml(detail.agent_version || '—')}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">最后心跳</div><div class="text-gray-800 mt-1">${escapeHtml(fmtTime(detail.last_heartbeat_at))}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">运行时长</div><div class="text-gray-800 mt-1">${escapeHtml(fmtDuration(detail.uptime_seconds))}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">守护程序状态</div><div class="mt-1">${badge(AGENT_STATUS, detail.agent_status)}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">检测软件状态</div><div class="mt-1">${badge(SOFTWARE_STATUS, sw.status)}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">期望状态 / 维护模式</div><div class="text-gray-800 mt-1">${escapeHtml(sw.desired_state || '—')} · 维护 ${renderBool(detail.maintenance_mode)}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">API / 任务状态</div><div class="text-gray-800 mt-1">${escapeHtml(sw.api_status || '—')} · ${escapeHtml(sw.task_status || '—')}</div></div>
        <div class="rounded border border-gray-200 p-3"><div class="text-xs text-gray-500">进程 PID / 重启次数</div><div class="text-gray-800 mt-1">${sw.process_id == null ? '—' : escapeHtml(String(sw.process_id))} · ${escapeHtml(String(sw.restart_count ?? 0))} 次</div></div>
        <div class="rounded border border-gray-200 p-3 md:col-span-2"><div class="text-xs text-gray-500">最近软件上报时间</div><div class="text-gray-800 mt-1">${escapeHtml(fmtTime(sw.reported_at))}</div></div>
        <div class="rounded border border-gray-200 p-3 md:col-span-2"><div class="text-xs text-gray-500">最近错误</div><div class="text-gray-800 mt-1 break-all">${escapeHtml(sw.last_error || '—')}</div></div>
    </div>`;
}

function renderActions(detail) {
    const sw = detail.software || {};
    const disabled = detail.status !== 'active';
    const taskRunning = sw.task_status === 'running';
    const maintenance = detail.maintenance_mode === true;
    const offline = detail.agent_status !== 'online';
    const btn = (act, label, cls, extraDisabled = false, title = '') => `
        <button type="button" data-da-act="${act}" class="px-3 py-1.5 text-sm rounded-lg border transition ${cls} disabled:opacity-40 disabled:cursor-not-allowed" ${extraDisabled || disabled || offline ? 'disabled' : ''} title="${escapeHtml(title || '')}">${label}</button>`;
    return `
    <div class="rounded border border-gray-200 p-3">
        <div class="flex flex-wrap items-center gap-2">
            ${btn('start', '<i class="fas fa-play mr-1"></i>启动', 'border-emerald-300 text-emerald-700 hover:bg-emerald-50', maintenance, '远程启动检测软件（desired_state→running）')}
            ${btn('stop', '<i class="fas fa-stop mr-1"></i>关闭', 'border-red-300 text-red-700 hover:bg-red-50', maintenance || taskRunning, '远程安全关闭检测软件（desired_state→stopped）')}
            ${btn('restart', '<i class="fas fa-redo mr-1"></i>重启', 'border-indigo-300 text-indigo-700 hover:bg-indigo-50', maintenance || taskRunning, '远程安全重启检测软件')}
            ${btn('wake', '<i class="fas fa-bolt mr-1"></i>唤醒', 'border-amber-300 text-amber-700 hover:bg-amber-50', maintenance || sw.desired_state === 'stopped', '唤醒检测软件（不改变人工停用语义）')}
            ${btn('query-status', '<i class="fas fa-sync mr-1"></i>刷新状态', 'border-gray-300 text-gray-700 hover:bg-gray-50', false, '立即回报一次完整状态快照')}
            <button type="button" data-da-act="maintenance" class="px-3 py-1.5 text-sm rounded-lg border transition border-orange-300 text-orange-700 hover:bg-orange-50 disabled:opacity-40" ${disabled || offline ? 'disabled' : ''}><i class="fas fa-wrench mr-1"></i>${maintenance ? '退出维护模式' : '进入维护模式'}</button>
            <button type="button" data-da-act="gen-code" class="px-3 py-1.5 text-sm rounded-lg border transition border-blue-300 text-blue-700 hover:bg-blue-50"><i class="fas fa-key mr-1"></i>生成绑定授权码</button>
            <button type="button" data-da-act="rebind" class="px-3 py-1.5 text-sm rounded-lg border transition border-purple-300 text-purple-700 hover:bg-purple-50"><i class="fas fa-exchange-alt mr-1"></i>改绑学校</button>
            <button type="button" data-da-act="disable" class="px-3 py-1.5 text-sm rounded-lg border transition border-red-300 text-red-700 hover:bg-red-50" ${disabled ? 'disabled' : ''}><i class="fas fa-ban mr-1"></i>注销旧 Agent</button>
        </div>
        <p class="text-xs text-gray-500 mt-2">${offline ? '守护程序当前不在线，远程指令不可下发（校验 30 秒内有效心跳）。' : (maintenance ? '维护模式中：禁止自动恢复/自动唤醒/远程启停，允许查询状态与退出维护。' : (taskRunning ? '检测任务执行中：禁止不安全的关闭/重启。' : '指令默认 120 秒内有效；重复点击自动复用未过期同类型指令。'))}</p>
    </div>`;
}

function renderEvents(events) {
    if (!events.length) return '<div class="text-sm text-gray-400 py-4 text-center">暂无运行事件</div>';
    return `<div class="space-y-2">${events.map((e) => `
        <div class="rounded border border-gray-200 p-3 text-sm">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                    <span class="px-2 py-0.5 rounded text-xs ${SEVERITY_CLS[e.severity] || 'bg-gray-100 text-gray-600'}">${escapeHtml(e.severity || 'info')}</span>
                    <span class="font-medium text-gray-800">${escapeHtml(shortEventLabel(e.event_type))}</span>
                    <span class="text-xs font-mono text-gray-400">${escapeHtml(e.event_type)}</span>
                </div>
                <span class="text-xs text-gray-500">${escapeHtml(fmtTime(e.occurred_at))}</span>
            </div>
            ${e.details ? `<pre class="mt-2 text-xs text-gray-600 whitespace-pre-wrap break-all bg-gray-50 rounded p-2">${escapeHtml(JSON.stringify(e.details, null, 2))}</pre>` : ''}
            <div class="text-xs text-gray-400 mt-1">通知：${e.notified_at ? `已发送（${escapeHtml(fmtTime(e.notified_at))}）` : (e.notification_result?.reason ? `未发送（${escapeHtml(e.notification_result.reason)}）` : '—')}</div>
        </div>`).join('')}</div>`;
}

function renderCommands(commands) {
    if (!commands.length) return '<div class="text-sm text-gray-400 py-4 text-center">暂无远程指令记录</div>';
    return `<div class="overflow-x-auto"><table class="glass-table"><thead><tr>
        <th>时间</th><th>类型</th><th>状态</th><th>结果码</th><th>说明</th><th>过期时间</th><th>指令 ID</th>
    </tr></thead><tbody>${commands.map((c) => `
        <tr>
            <td class="text-xs text-gray-500">${escapeHtml(fmtTime(c.created_at))}</td>
            <td class="font-mono text-xs">${escapeHtml(c.type)}</td>
            <td><span class="px-2 py-0.5 rounded text-xs ${COMMAND_STATUS_CLS[c.status] || 'bg-gray-100 text-gray-600'}">${escapeHtml(c.status)}</span></td>
            <td class="font-mono text-xs">${escapeHtml(c.result_code || '—')}</td>
            <td class="text-xs text-gray-600 break-all">${escapeHtml(c.result_message || '')}</td>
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

function renderCodes(codes, schoolCode) {
    const last = state.lastCode && state.lastCode.school?.code === schoolCode ? state.lastCode : null;
    return `
    <div class="space-y-3">
        ${last ? `
        <div class="rounded border border-emerald-300 bg-emerald-50 p-3">
            <div class="text-sm font-medium text-emerald-800">新授权码（仅本次显示，请立即复制并交给现场安装/改绑人员）</div>
            <div class="mt-2 flex flex-wrap items-center gap-2">
                <code class="px-2 py-1 bg-white rounded border border-emerald-200 text-xs font-mono break-all">${escapeHtml(last.authorization_code)}</code>
                <button type="button" data-da-act="copy-code" class="px-2 py-1 text-xs rounded bg-emerald-600 text-white hover:bg-emerald-700"><i class="fas fa-copy mr-1"></i>复制</button>
            </div>
            <div class="text-xs text-emerald-700 mt-1">用途：${escapeHtml(last.purpose)} · 有效期至 ${escapeHtml(fmtTime(last.expires_at))}</div>
        </div>` : ''}
        <div class="flex flex-wrap items-center gap-2">
            <button type="button" data-da-act="gen-code" class="px-3 py-1.5 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700"><i class="fas fa-plus mr-1"></i>生成授权码</button>
            <span class="text-xs text-gray-500">默认 24 小时有效、一次性使用；注册用途用于首次安装绑定学校，改绑用途用于已有 Agent 授权改绑。</span>
        </div>
        ${codes.length ? `<div class="overflow-x-auto"><table class="glass-table"><thead><tr>
            <th>前缀 / 末 4 位</th><th>用途</th><th>状态</th><th>过期时间</th><th>使用信息</th><th>备注</th><th>操作</th>
        </tr></thead><tbody>${codes.map((c) => {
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
        }).join('')}</tbody></table></div>` : '<div class="text-sm text-gray-400 py-3 text-center">暂无授权码</div>'}
    </div>`;
}

function renderPanel() {
    const host = document.getElementById('schoolDeviceAgentPanel');
    if (!host) return;
    if (!state.schoolCode) {
        host.innerHTML = '<div class="text-sm text-gray-400 py-6 text-center">请选择学校</div>';
        return;
    }
    if (state.loading && !state.detail && !state.agents.length) {
        host.innerHTML = '<div class="text-sm text-gray-400 py-6 text-center"><i class="fas fa-spinner fa-spin mr-2"></i>加载守护程序状态...</div>';
        return;
    }
    if (state.error) {
        host.innerHTML = `<div class="text-sm text-red-600 py-4">${escapeHtml(state.error)} <button type="button" data-da-act="refresh" class="ml-2 px-2 py-1 rounded border border-gray-300 text-gray-600">重试</button></div>`;
        return;
    }
    const schoolCodes = state.schoolCode;
    if (!state.agents.length) {
        host.innerHTML = `
        <div class="space-y-4">
            <div class="flex items-center justify-between flex-wrap gap-2">
                <div>
                    <h3 class="font-semibold text-gray-800"><i class="fas fa-shield-alt mr-2 text-indigo-600"></i>守护程序与检测软件</h3>
                    <p class="text-xs text-gray-500 mt-1">学校端 Device Agent 绑定学校（不绑定检测设备编号）；当前学校尚未绑定守护程序。</p>
                </div>
                <button type="button" data-da-act="refresh" class="px-3 py-1.5 text-sm rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200"><i class="fas fa-sync-alt mr-1"></i>刷新</button>
            </div>
            <div class="rounded border border-dashed border-gray-300 p-5 text-center text-sm text-gray-500">
                <p>尚未安装/绑定设备守护程序。请在超管生成「绑定授权码」，在现场检测电脑的 Agent 安装向导中输入授权码完成注册绑定。</p>
                <div class="mt-3">
                    <button type="button" data-da-act="gen-code" class="px-3 py-1.5 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700"><i class="fas fa-key mr-1"></i>生成绑定授权码</button>
                </div>
            </div>
            <div class="rounded border border-gray-200 p-4">
                <h4 class="font-medium text-gray-700 text-sm mb-2">授权码记录</h4>
                ${renderCodes(state.codes, schoolCodes)}
            </div>
        </div>`;
        return;
    }
    const detail = state.detail;
    const active = state.agents.find((a) => a.agent_id === state.selectedAgentId) || null;
    const partial = detail || active || state.agents[0];
    const tabs = [
        ['events', `运行日志（${state.events.length}）`],
        ['commands', `指令记录（${state.commands.length}）`],
        ['bindings', `绑定与授权码（${state.bindings.length}）`],
    ];
    const tabBody = state.tab === 'commands' ? renderCommands(state.commands)
        : state.tab === 'bindings' ? `${renderBindings(state.bindings)}<div class="mt-4 pt-3 border-t border-gray-200"><h4 class="font-medium text-gray-700 text-sm mb-2">授权码</h4>${renderCodes(state.codes, schoolCodes)}</div>`
        : renderEvents(state.events);
    host.innerHTML = `
    <div class="space-y-4">
        <div class="flex items-center justify-between flex-wrap gap-2">
            <div>
                <h3 class="font-semibold text-gray-800"><i class="fas fa-shield-alt mr-2 text-indigo-600"></i>守护程序与检测软件</h3>
                <p class="text-xs text-gray-500 mt-1">Agent 绑定学校（一校暂定一个）；学校更换检测设备无需重新绑定。远程指令需守护程序 30 秒内有心跳且满足安全约束。</p>
            </div>
            <div class="flex items-center gap-2">
                <button type="button" data-da-act="refresh" class="px-3 py-1.5 text-sm bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition"><i class="fas fa-sync-alt mr-1"></i>刷新</button>
            </div>
        </div>

        <div class="rounded border border-gray-200 p-3 flex flex-wrap items-center gap-2">
            ${state.agents.length > 1 ? `<label class="text-xs text-gray-500">选择 Agent：
                <select data-da-change="agent" class="ml-1 rounded border border-gray-300 px-2 py-1 text-sm bg-white">${state.agents.map((a) => `<option value="${escapeHtml(a.agent_id)}" ${a.agent_id === state.selectedAgentId ? 'selected' : ''}>${escapeHtml(a.agent_id)}${a.hostname ? ` · ${escapeHtml(a.hostname)}` : ''}</option>`).join('')}</select></label>` : `<span class="text-xs font-mono text-gray-500">${escapeHtml(partial.agent_id || '')}</span>`}
            ${badge(AGENT_STATUS, partial.agent_status)}
            ${badge(SOFTWARE_STATUS, detail?.software?.status || partial.software?.status)}
            ${partial.maintenance_mode ? '<span class="px-2 py-0.5 rounded-full bg-orange-50 border border-orange-200 text-orange-700 text-xs">维护模式</span>' : ''}
            <span class="text-xs text-gray-500">Agent 版本 ${escapeHtml(partial.agent_version || '—')}</span>
        </div>

        ${detail ? renderAgentInfo(detail) : ''}
        ${renderActions(detail || partial)}

        <div class="rounded border border-gray-200 p-3">
            <div class="flex flex-wrap items-center gap-2 mb-3">
                ${tabs.map(([key, label]) => `<button type="button" data-da-tab="${key}" class="px-3 py-1.5 text-sm rounded-lg ${state.tab === key ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">${label}</button>`).join('')}
            </div>
            ${tabBody}
        </div>
    </div>`;
}

export function initDeviceAgentView({ API_BASE, authHeaders, notify: notifyImpl }) {
    apiBase = API_BASE || '';
    authHeadersFn = authHeaders;
    notifyFn = notifyImpl;
    const host = document.getElementById('schoolDeviceAgentPanel');
    if (host && !host.dataset.daBound) {
        host.dataset.daBound = '1';
        host.addEventListener('click', async (event) => {
            const tabBtn = event.target.closest('[data-da-tab]');
            if (tabBtn) {
                state.tab = tabBtn.getAttribute('data-da-tab');
                renderPanel();
                return;
            }
            const btn = event.target.closest('[data-da-act]');
            if (!btn || btn.disabled) return;
            await handleAction(btn.getAttribute('data-da-act'), btn.getAttribute('data-id'));
        });
        host.addEventListener('change', async (event) => {
            const sel = event.target.closest('[data-da-change="agent"]');
            if (!sel) return;
            state.selectedAgentId = sel.value;
            await loadAgent();
        });
    }
}

async function handleAction(action, id) {
    const detail = state.detail;
    const agentId = detail?.agent_id || state.selectedAgentId;
    try {
        if (action === 'refresh') {
            await loadSchoolDeviceAgent(state.schoolCode, { keepTab: true });
            return;
        }
        if (action === 'gen-code') {
            const purposeInput = window.prompt('授权码用途：输入 register（首次安装绑定）或 rebind（授权改绑），默认 register', 'register');
            if (purposeInput === null) return;
            const purpose = (purposeInput || '').trim() || 'register';
            if (!['register', 'rebind'].includes(purpose)) throw new Error('用途只能是 register 或 rebind');
            const note = window.prompt('授权码备注（可留空）', '') || '';
            const res = await api(`/schools/${encodeURIComponent(state.schoolCode)}/device-agent/authorization-codes`, {
                method: 'POST',
                body: { purpose, note: note.trim() || undefined },
            });
            state.lastCode = res;
            state.tab = 'bindings';
            notify('✅ 授权码已生成（仅本次显示，请立即复制）', 'success');
            await refreshCodes();
            renderPanel();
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
            await refreshCodes();
            renderPanel();
            return;
        }
        if (!agentId) throw new Error('尚未选择守护程序');
        if (['start', 'stop', 'restart', 'wake', 'query-status', 'maintenance', 'disable', 'rebind'].includes(action)) {
            if (action === 'stop' && !window.confirm('确定远程安全关闭检测软件？关闭后将持久化为人工停用，不会自动拉起。')) return;
            if (action === 'restart' && !window.confirm('确定远程重启检测软件？检测任务执行中会被拒绝。')) return;
            if (action === 'disable' && !window.confirm('确定注销该旧 Agent？注销后其密钥立即失效、未执行指令全部取消，历史仍保留可查。')) return;
            let body = {};
            if (action === 'maintenance') {
                if (detail?.maintenance_mode === true) {
                    if (!window.confirm('确定退出维护模式？退出后恢复正常自动守护与远程控制。')) return;
                    body = { enabled: false };
                } else {
                    if (!window.confirm('进入维护模式后将禁止自动恢复、自动唤醒与远程启停（仍可查询状态与退出维护）。确定进入吗？')) return;
                    const stopSoftware = window.confirm('是否同时安全关闭检测软件？\n\n确定=同时安全关闭（任务执行中会被拒绝）；取消=仅进入维护模式，不关闭软件。');
                    body = { enabled: true, stop_software: stopSoftware };
                }
            }
            if (action === 'rebind') {
                const target = window.prompt(`输入目标学校代码（当前 ${state.schoolCode}）：`, '');
                if (!target) return;
                const reason = window.prompt('改绑原因（写入绑定历史与审计）', '') || '';
                body = { target_school_code: target.trim(), reason: reason.trim() || undefined };
            }
            const res = await api(`/device-agents/${encodeURIComponent(agentId)}/${action}`, { method: 'POST', body });
            if (action === 'rebind') {
                notify(`✅ 已改绑到 ${res.school?.code || ''}（绑定版本 v${res.binding_version}）`, 'success');
                state.lastCode = null;
                await loadSchoolDeviceAgent(state.schoolCode);
                return;
            }
            if (action === 'disable') {
                notify('✅ 守护程序已注销', 'success');
                await loadSchoolDeviceAgent(state.schoolCode);
                return;
            }
            if (res.command_id) {
                notify(`✅ 指令已下发（${res.type} · ${res.status}${res.deduplicated ? ' · 复用未过期指令' : ''}）`, 'success');
            } else {
                notify('✅ 操作成功', 'success');
            }
            await loadAgent();
        }
    } catch (e) {
        notify(`操作失败：${e.message}`, 'error');
    }
}

async function refreshCodes() {
    if (!state.schoolCode) return;
    try {
        const res = await api(`/schools/${encodeURIComponent(state.schoolCode)}/device-agent/authorization-codes`);
        state.codes = Array.isArray(res.items) ? res.items : [];
    } catch {
        state.codes = [];
    }
}

async function loadAgent() {
    if (!state.selectedAgentId) return;
    try {
        const id = encodeURIComponent(state.selectedAgentId);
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
    } catch (e) {
        state.detail = null;
        state.events = [];
        state.commands = [];
        state.bindings = [];
        if (e.status === 404) {
            state.selectedAgentId = null;
        } else {
            throw e;
        }
    }
    renderPanel();
}

export async function loadSchoolDeviceAgent(schoolCode, opts = {}) {
    if (!schoolCode) return;
    const changed = state.schoolCode !== schoolCode;
    state.schoolCode = schoolCode;
    if (changed) {
        state.agents = [];
        state.selectedAgentId = null;
        state.detail = null;
        state.events = [];
        state.commands = [];
        state.bindings = [];
        state.lastCode = null;
        state.error = '';
        if (!opts.keepTab) state.tab = 'events';
    }
    state.loading = true;
    state.refreshing = true;
    renderPanel();
    try {
        const list = await api(`/device-agents?school_code=${encodeURIComponent(schoolCode)}&limit=100`);
        state.agents = Array.isArray(list.items) ? list.items : [];
        if (!state.agents.some((a) => a.agent_id === state.selectedAgentId)) {
            const activeAgent = state.agents.find((a) => a.status === 'active') || state.agents[0];
            state.selectedAgentId = activeAgent ? activeAgent.agent_id : null;
        }
        await refreshCodes();
        state.error = '';
        state.detail = null;
        if (state.selectedAgentId) {
            await loadAgent();
        } else {
            renderPanel();
        }
    } catch (e) {
        state.error = e.message || '加载设备守护状态失败';
    } finally {
        state.loading = false;
        state.refreshing = false;
        renderPanel();
    }
}

export default { initDeviceAgentView, loadSchoolDeviceAgent };
