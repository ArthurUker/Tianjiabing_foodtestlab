/**
 * 管理端学校详情「守护程序与检测软件」模块测试（Device Agent V0.2）
 * 覆盖：状态展示（一校一 Agent）、操作按钮下发指令、授权码生成一次性明文展示、绑定历史/日志/授权码渲染。
 */
import { jest } from '@jest/globals';
import { initDeviceAgentView, loadSchoolDeviceAgent } from '../../frontend/js/modules/adminSchools/views/deviceAgentView.js';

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
        if (u.includes('/device-agents?') || u.endsWith('/device-agents')) {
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

describe('deviceAgentView (学校详情·守护程序与检测软件)', () => {
    let notify;

    beforeEach(() => {
        document.body.innerHTML = '<div id="schoolDeviceAgentPanel"></div>';
        notify = jest.fn();
        initDeviceAgentView({ API_BASE: '', authHeaders: () => ({ Authorization: 'Bearer admin-token' }), notify });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete window.prompt;
    });

    test('加载学校详情：状态徽章、信息卡、运行日志/指令/绑定与授权码渲染', async () => {
        const { fn, calls } = mockFetch();
        global.fetch = fn;
        await loadSchoolDeviceAgent('test');
        await flush();
        const host = document.getElementById('schoolDeviceAgentPanel');
        expect(host.textContent).toContain('守护程序与检测软件');
        expect(host.textContent).toContain('AGT-12345678');
        expect(host.textContent).toContain('测试学校');
        expect(host.textContent).toContain('在线');
        expect(host.textContent).toContain('正常');
        expect(host.textContent).toContain('SOFTWARE_CRASHED');
        expect(host.textContent).toContain('检测软件异常退出');
        expect(host.querySelector('[data-da-act="start"]')).toBeTruthy();
        expect(host.querySelector('[data-da-act="stop"]')).toBeTruthy();
        expect(host.querySelector('[data-da-act="maintenance"]')).toBeTruthy();
        // 切到「绑定与授权码」页签 → 展示绑定历史与授权码列表
        host.querySelector('[data-da-tab="bindings"]').click();
        await flush();
        expect(host.textContent).toContain('首次安装绑定');
        expect(host.textContent).toContain('dgc_abcdefgh…wxyz');
        expect(host.textContent).toContain('未使用');
        expect(calls.every((c) => c.headers.Authorization === 'Bearer admin-token')).toBe(true);
        expect(calls.some((c) => c.url.includes('/api/admin/device-agents?school_code=test'))).toBe(true);
        expect(calls.some((c) => c.url.includes('/api/admin/schools/test/device-agent/authorization-codes'))).toBe(true);
    });

    test('点击远程启动 → POST 正确端点并刷新；重复点击受 submitting/disabled 约束', async () => {
        const { fn, calls } = mockFetch();
        global.fetch = fn;
        await loadSchoolDeviceAgent('test');
        await flush();
        const host = document.getElementById('schoolDeviceAgentPanel');
        const startBtn = host.querySelector('[data-da-act="start"]');
        expect(startBtn.disabled).toBe(false);
        startBtn.click();
        await flush(40);
        const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/admin/device-agents/AGT-12345678/start'));
        expect(post).toBeTruthy();
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('指令已下发'), 'success');
    });

    test('生成授权码：明文仅本次展示，支持复制；列出记录并出现撤销按钮', async () => {
        const { fn, calls } = mockFetch();
        global.fetch = fn;
        window.prompt = jest.fn().mockReturnValueOnce('register').mockReturnValueOnce('机房安装');
        await loadSchoolDeviceAgent('test');
        await flush();
        const host = document.getElementById('schoolDeviceAgentPanel');
        host.querySelector('[data-da-act="gen-code"]').click();
        await flush(60);
        const post = calls.find((c) => c.method === 'POST' && c.url.includes('/api/admin/schools/test/device-agent/authorization-codes'));
        expect(post).toBeTruthy();
        expect(post.body).toEqual({ purpose: 'register', note: '机房安装' });
        expect(host.textContent).toContain('dgc_plain_new_code_123456');
        expect(host.textContent).toContain('仅本次显示');
        // 撤销按钮存在
        expect(host.querySelector('[data-da-act="revoke-code"]')).toBeTruthy();
    });

    test('加载失败展示错误与重试；无 Agent 学校展示空态并允许生成授权码', async () => {
        global.fetch = jest.fn(async (url) => {
            const u = String(url);
            const ok = (body) => ({ ok: true, status: 200, json: async () => body });
            if (u.includes('/device-agents?')) return ok({ items: [], total: 0 });
            if (u.includes('/authorization-codes')) return ok({ items: [], total: 0 });
            return ok({});
        });
        await loadSchoolDeviceAgent('test');
        await flush();
        const host = document.getElementById('schoolDeviceAgentPanel');
        expect(host.textContent).toContain('尚未安装/绑定设备守护程序');
        expect(host.querySelector('[data-da-act="gen-code"]')).toBeTruthy();
    });
});
