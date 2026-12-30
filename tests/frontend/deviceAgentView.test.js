/**
 * 超管控制台「设备守护（维护程序）」一级视图测试（Device Agent V0.2）
 * 覆盖：平台级视图渲染（所有学校共用同一套接口）、守护程序列表/KPI、选中管理下发远程指令、
 *       绑定授权码按学校生成/展示明文/撤销、接口说明 MD 生成、空态。
 */
import { jest } from '@jest/globals';
import {
    initDeviceAgentAdminView,
    loadDeviceAgentAdminView,
    buildDeviceAgentGuideMd,
    DEVICE_AGENT_ENDPOINTS,
} from '../../frontend/js/modules/adminSchools/views/deviceAgentView.js';

const flush = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); };

const AGENT = {
    agent_id: 'AGT-12345678',
    school: { id: 's1', code: 'test', name: '测试学校' },
    agent_name: '食堂工控机-1',
    hostname: 'SCHOOL-PC-01',
    agent_version: '1.0.0',
    binding_version: 1,
    status: 'active',
    agent_status: 'online',
    last_heartbeat_at: new Date().toISOString(),
    uptime_seconds: 3661,
    maintenance_mode: false,
    software: {
        version: '2.0.0', status: 'running', desired_state: 'running',
        api_status: 'healthy', task_status: 'idle', process_id: 1234,
        restart_count: 0, last_error: null, reported_at: new Date().toISOString(),
    },
};
const EVENT = {
    id: 'e1', event_id: '6f0e2c4a-0e8c-4a7e-9a7b-3f9f6c5d1a2b',
    event_type: 'SOFTWARE_CRASHED', severity: 'warning',
    occurred_at: new Date().toISOString(), received_at: new Date().toISOString(),
    details: { reason: 'exit 1' }, notification_level: 'warning',
    notified_at: new Date().toISOString(), notification_result: { delivered: true }, created_at: new Date().toISOString(),
};
const COMMAND = {
    command_id: 'cmd_abcdef', agent_id: AGENT.agent_id, type: 'WAKE_SOFTWARE',
    payload: {}, status: 'succeeded', binding_version: 1,
    expires_at: new Date().toISOString(), created_at: new Date().toISOString(),
    result_code: 'SOFTWARE_STARTED', result_message: '已启动',
};
const BINDING = {
    id: 'b1', action: 'register', from_school_id: null, from_school_code: null,
    to_school_id: 's1', to_school_code: 'test', binding_version: 1,
    authorization_code_id: 'ac1', operated_by: 'admin-1', reason: null, created_at: new Date().toISOString(),
};
const CODE_ITEM = {
    id: 'ac1', prefix: 'dgc_abcdefgh', last4: 'wxyz', school_id: 's1', school_code: 'test',
    purpose: 'register', status: 'active', expires_at: new Date(Date.now() + 86400000).toISOString(),
    used_at: null, used_by_agent_id: null, issued_by: 'admin-1', note: '机房安装', created_at: new Date().toISOString(),
};

function mockFetch(extra = {}) {
    const calls = [];
    const fn = jest.fn(async (url, opts = {}) => {
        const u = String(url);
        const method = opts.method || 'GET';
        calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
        const ok = (body, status = 200) => ({ ok: true, status, json: async () => body });
        const bad = (body, status = 400) => ({ ok: false, status, json: async () => body });
        if (extra.handle) {
            const hit = await extra.handle(u, method, opts);
            if (hit) return hit;
        }
        if (u.endsWith('/api/admin/schools')) {
            return ok({ data: [
                { code: 'test', name: '测试学校', status: 'active' },
                { code: 'hhzx', name: '惠华中学', status: 'active' },
            ] });
        }
        if (u.includes('/authorization-codes') && method === 'POST') {
            return ok({
                id: 'ac_new', authorization_code: 'dgc_plain_new_code_123456', prefix: 'dgc_plain',
                last4: '3456', school: { id: 's1', code: 'test', name: '测试学校' },
                purpose: 'register', expires_at: new Date(Date.now() + 86400000).toISOString(),
                created_at: new Date().toISOString(),
            }, 201);
        }
        if (u.includes('/authorization-codes') && method === 'GET') {
            return ok({ school: { id: 's1', code: 'test', name: '测试学校' }, items: [CODE_ITEM], total: 1 });
        }
        if (u.includes('/device-agent/authorization-codes/') && u.includes('/revoke')) {
            return ok({ ...CODE_ITEM, status: 'revoked' });
        }
        if (u.includes('/api/admin/device-agents?limit=100')) {
            return ok({ items: [AGENT], total: 1, page: 1, limit: 100 });
        }
        if (u.includes('/events')) return ok({ items: [EVENT], total: 1 });
        if (u.includes('/commands')) return ok({ items: [COMMAND], total: 1 });
        if (u.includes('/bindings')) return ok({ items: [BINDING], total: 1 });
        if (method === 'POST') return ok({ command_id: 'cmd_1', type: 'START_SOFTWARE', status: 'pending', deduplicated: false }, 201);
        if (u.endsWith('/device-agents/AGT-12345678')) return ok({ ...AGENT, bindings: [BINDING], recent_events: [], recent_commands: [] });
        return bad({ error: 'not mocked ' + u }, 404);
    });
    return { fn, calls };
}

function mountPage() {
    document.body.innerHTML = `
        <button class="admin-sidebar__item" data-view="deviceagent"></button>
        <section id="adminViewDeviceAgent" class="admin-view hidden" data-view="deviceagent"></section>
    `;
}

describe('deviceAgentView (超管一级菜单·设备守护/维护程序)', () => {
    let notify;

    beforeEach(() => {
        mountPage();
        notify = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete window.prompt;
    });

    test('平台级视图：统一接口说明、KPI、跨学校守护程序列表与状态', async () => {
        const { fn, calls } = mockFetch();
        global.fetch = fn;
        initDeviceAgentAdminView({ API_BASE: '', authHeaders: () => ({ Authorization: 'Bearer admin-token' }), notify });
        await flush(60);
        const host = document.getElementById('adminViewDeviceAgent');
        expect(host.textContent).toContain('设备守护（维护程序）');
        expect(host.textContent).toContain('全平台所有学校共用同一套接口');
        expect(host.querySelector('#daKpiGrid').textContent).toContain('已绑定守护程序');
        expect(host.textContent).toContain('测试学校');
        expect(host.textContent).toContain('AGT-12345678');
        expect(host.textContent).toContain('在线');
        expect(host.textContent).toContain('正常');
        expect(host.querySelector('#daGuideContent').textContent).toContain('/api/open/device-agent/register');
        expect(host.querySelector('#daGuideContent pre').textContent).toContain('{"authorization_code":"替换为完整的 dgc_ 授权码"}');
        expect(host.querySelector('#daGuideContent').textContent).toContain('HTTP 201');
        expect(host.querySelectorAll('[data-da-example]')).toHaveLength(24);
        expect(calls.every((c) => !c.url.includes('/device-agent') || c.headers.Authorization === 'Bearer admin-token')).toBe(true);
        expect(calls.some((c) => c.url.endsWith('/api/admin/schools'))).toBe(true);
        expect(calls.some((c) => c.url.includes('/api/admin/device-agents?limit=100'))).toBe(true);
    });

    test('点击管理 → 详情操作下发远程启动指令，日志/指令/绑定页签正常切换', async () => {
        const { fn, calls } = mockFetch();
        global.fetch = fn;
        initDeviceAgentAdminView({ API_BASE: '', authHeaders: () => ({ Authorization: 'Bearer admin-token' }), notify });
        await flush(60);
        const host = document.getElementById('adminViewDeviceAgent');
        host.querySelector('[data-da-act="select-agent"]').click();
        await flush(60);
        const detail = host.querySelector('#daDetailPanel');
        expect(detail.classList.contains('hidden')).toBe(false);
        expect(detail.textContent).toContain('守护程序详情');
        expect(detail.textContent).toContain('SOFTWARE_CRASHED');
        expect(detail.querySelector('[data-da-act="start"]')).toBeTruthy();

        detail.querySelector('[data-da-act="start"]').click();
        await flush(80);
        const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/admin/device-agents/AGT-12345678/start'));
        expect(post).toBeTruthy();
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('指令已下发'), 'success');

        detail.querySelector('[data-da-tab="commands"]').click();
        await flush(20);
        expect(host.querySelector('#daDetailPanel').textContent).toContain('WAKE_SOFTWARE');
        expect(host.querySelector('#daDetailPanel').textContent).toContain('cmd_abcdef');
    });

    test('指令记录解读成功、拒绝、失败、过期和历史回执，并保留回传详情', async () => {
        const cases = [
            ['succeeded', 'SOFTWARE_STARTED', {}, '检测软件已启动且通过健康检查'],
            ['rejected', 'TASK_RUNNING', { result: { details: { task_status: 'running', reason: '<img src=x>' } } }, '守护程序拒绝中断任务'],
            ['failed', 'START_TIMEOUT', {}, '未在期限内达到可用状态'],
            ['expired', 'COMMAND_EXPIRED', { delivery_attempts: 0, result_message: '指令过期未执行' }, '平台无投递记录'],
            ['expired', 'COMMAND_EXPIRED', { delivery_attempts: 1 }, '检查 Agent 的执行日志与回执请求'],
            ['cancelled', 'CANCELLED_BY_REBIND', {}, '旧绑定版本下的这条指令已失效'],
            ['succeeded', 'LEGACY_RESULT', {}, '未收录此结果码'],
            ['succeeded', null, {}, '未记录结果码'],
            ['failed', 'SOFTWARE_STARTED', {}, '结果码与状态不一致'],
            ['pending', null, { delivery_attempts: 1 }, '平台有投递记录，等待 Agent 回执'],
        ];
        const items = cases.map(([status, result_code, extra], index) => ({
            ...COMMAND, command_id: `cmd_${index}`, status, result_code, result_message: '现场原说明', ...extra,
        }));
        global.fetch = mockFetch({ handle: async url => url.includes('/commands?') ? {
            ok: true, status: 200, json: async () => ({ items, total: items.length }),
        } : null }).fn;
        initDeviceAgentAdminView({ API_BASE: '', authHeaders: () => ({}), notify });
        await flush(60);
        const host = document.getElementById('adminViewDeviceAgent');
        host.querySelector('[data-da-act="select-agent"]').click();
        await flush(60);
        const detail = host.querySelector('#daDetailPanel');
        detail.querySelector('[data-da-tab="commands"]').click();
        const rows = detail.querySelectorAll('tbody tr');
        expect(rows).toHaveLength(cases.length);
        cases.forEach(([, code, , expected], index) => {
            expect(rows[index].cells[3].textContent).toBe(code || '—');
            expect(rows[index].cells[4].textContent).toContain(expected);
        });
        expect(rows[0].cells[2].textContent).toBe('执行成功');
        expect(rows[3].textContent).not.toContain('指令过期未执行');
        expect(rows[6].cells[4].textContent).toContain('现场原说明');
        const receipt = rows[1].querySelector('details');
        expect(receipt.textContent).toContain('<img src=x>');
        expect(receipt.querySelector('img')).toBeNull();
        receipt.open = true;
        detail.querySelector('[data-da-act="refresh-detail"]').click();
        await flush(60);
        expect(detail.querySelector('[data-da-receipt="cmd_1"]').open).toBe(true);
    });

    test('绑定授权码：选择学校加载列表、提交生成（默认 24h）展示一次性明文并支持撤销', async () => {
        const { fn, calls } = mockFetch();
        global.fetch = fn;
        initDeviceAgentAdminView({ API_BASE: '', authHeaders: () => ({ Authorization: 'Bearer admin-token' }), notify });
        await flush(60);
        const host = document.getElementById('adminViewDeviceAgent');
        const schoolSelect = host.querySelector('#daCodeSchool');
        schoolSelect.value = 'test';
        schoolSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flush(50);
        expect(host.querySelector('#daCodesWrap').textContent).toContain('dgc_abcdefgh…wxyz');

        host.querySelector('#daCodeNote').value = '机房安装';
        const form = host.querySelector('#daCodeForm');
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flush(80);
        const post = calls.find((c) => c.method === 'POST' && c.url.includes('/api/admin/schools/test/device-agent/authorization-codes'));
        expect(post).toBeTruthy();
        expect(post.body).toEqual({ purpose: 'register', ttl_seconds: 86400, note: '机房安装' });
        expect(host.querySelector('#daCodesWrap').textContent).toContain('dgc_plain_new_code_123456');
        expect(host.querySelector('#daCodesWrap').textContent).toContain('仅本次显示');
        expect(host.querySelector('[data-da-act="revoke-code"]')).toBeTruthy();
    });

    test('无守护程序时展示空态；接口说明 MD 生成包含统一接口与错误码', async () => {
        global.fetch = jest.fn(async (url) => {
            const u = String(url);
            const ok = (body) => ({ ok: true, status: 200, json: async () => body });
            if (u.endsWith('/api/admin/schools')) return ok({ data: [{ code: 'test', name: '测试学校', status: 'active' }] });
            if (u.includes('/api/admin/device-agents?limit=100')) return ok({ items: [], total: 0 });
            if (u.includes('/authorization-codes')) return ok({ items: [], total: 0 });
            return ok({});
        });
        await loadDeviceAgentAdminView();
        await flush(50);
        const host = document.getElementById('adminViewDeviceAgent');
        expect(host.querySelector('#daAgentsWrap').textContent).toContain('暂无守护程序');
        const md = buildDeviceAgentGuideMd({ origin: 'https://foodsentinel.digifluidic.com' });
        expect(md).toContain('https://foodsentinel.digifluidic.com/api/open/device-agent');
        expect(md).toContain('/api/open/device-agent/register');
        expect(md).toContain("curl -i -X POST 'https://foodsentinel.digifluidic.com/api/open/device-agent/authorization-codes/preview'");
        expect(md).toContain("-H 'Content-Type: application/json'");
        expect(md).toContain("--data-raw '{\"authorization_code\":\"替换为完整的 dgc_ 授权码\"}'");
        expect(md).toContain('注册返回 HTTP 201');
        expect(md).toContain('{"binding_version":1,"software_status":"stopped","desired_state":"running","process_id":null}');
        expect(md).toContain('Agent 在线状态由 `/heartbeat` 单独更新');
        expect(md).toContain('| `VALIDATION_ERROR` | 413 |');
        expect(md).toContain('AUTHORIZATION_CODE_USED');
        expect(md).toContain('## 8. 指令回传与结果解读');
        expect(md).toContain('`TASK_RUNNING` | `rejected`（拒绝执行）');
        expect(md).toContain('`STATUS_REPORT_FAILED` | `failed`（执行失败）');
        expect(md).toContain('"result_code": "SOFTWARE_RESTARTED"');
        const blocks = md.split(/^#### /m).slice(1);
        expect(blocks).toHaveLength(24);
        for (const [method, path, title] of DEVICE_AGENT_ENDPOINTS) {
            const example = blocks.find(block => block.startsWith(`${title} · ${method} ${path}\n`));
            expect(example).toBeDefined();
            expect(example).toContain(`curl -i -X ${method}`);
            expect(example).toMatch(/HTTP (200|201) 回执示例/);
            const request = example.split('```bash\n')[1].split('```')[0];
            expect(request.includes('--data-raw')).toBe(method === 'POST');
            expect(request.includes('Authorization: Bearer')).toBe(path.startsWith('/api/admin/'));
            expect(request.includes('X-Agent-Key:')).toBe(path.startsWith('/api/open/') && !path.endsWith('/preview') && !path.endsWith('/register'));
        }
    });
});
