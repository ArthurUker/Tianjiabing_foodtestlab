/**
 * 联机检测独立一级菜单 · 交互与图形化回归（2026-12-18）
 *
 * 覆盖：availability 控制菜单显隐 / 设备就绪后点位靶标与开始按钮可用 /
 *       开始后显示运行状态、阶段、已运行与预计剩余倒计时、点位「检测中」/
 *       完成后读取同一条检测记录渲染点位阳性与 Ct、风险摘要与荧光曲线 /
 *       共享记录列表在两页间搬迁（UIHelper.syncSharedRecords）。
 */
import { jest } from '@jest/globals';
import { webcrypto } from 'node:crypto';
import { initPathogenOnline } from '../../frontend/js/modules/PathogenOnline.js';
import { UIHelper } from '../../frontend/js/utils/UIHelper.js';
import { authService } from '../../frontend/js/services/AuthService.js';
import { permissionService } from '../../frontend/js/services/PermissionService.js';

const flush = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); };

// jsdom 的 AbortSignal 未实现 timeout（浏览器均支持）；测试环境补的最小桩
if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout !== 'function') {
    AbortSignal.timeout = () => new AbortController().signal;
}
// jsdom 的 Crypto 未实现 randomUUID（生产 HTTPS 浏览器均支持）
if (typeof globalThis.crypto?.randomUUID !== 'function') {
    try {
        Object.defineProperty(globalThis.crypto, 'randomUUID', {
            value: (...args) => webcrypto.randomUUID(...args), configurable: true,
        });
    } catch { /* ignore */ }
}

const SECTION_HTML = `
    <button class="nav-btn" data-target="dashboard"></button>
    <button class="nav-btn hidden" data-target="pathogen-online-test"></button>
    <div id="pathogen-online-test" class="content-section">
        <select data-online="devices"></select>
        <button data-online="retry" type="button"></button>
        <p data-online="connection"></p>
        <p data-online="last-seen"></p>
        <section data-online="run" hidden>
            <p data-online="run-status"></p>
            <span data-online="percent"></span>
            <p data-online="run-context"></p>
            <progress data-online="progress" max="100"></progress>
            <div data-online="phase"></div>
            <div data-online="elapsed"></div>
            <div data-online="remaining"></div>
            <p data-online="result"></p>
            <button data-online="stop" type="button" hidden></button>
        </section>
        <form data-online="form">
            <fieldset data-online="inputs">
                <select name="canteen" required></select>
                <input name="sampleId" required>
                <input name="sampleInfo" required>
                <select name="sampleType" required></select>
                <input name="inspector" required>
                <input name="chipNumber" required>
                <p data-online="panel"></p>
                <div data-online="projects"></div>
                <textarea name="remarks"></textarea>
            </fieldset>
            <p data-online="message"></p>
            <button data-online="start" type="submit" disabled></button>
        </form>
        <span data-online="graph-hint"></span>
        <div data-online="chipmap"></div>
        <div data-online="resultSummary" hidden></div>
        <div data-online="curves" hidden>
            <div data-online="curveGrid"></div>
        </div>
    </div>
`;

const PARAMS = {
    canteen: '一食堂', sampleId: 'S-1', sampleType: '食品样本', chipNumber: 'CHIP-1',
    projects: ['p1', 'p2'], inspector: 'tester', remarks: '',
};

const DETAIL = {
    record_code: 'RC-1',
    riskLevel: '中风险',
    positiveItems: '沙门氏菌(Ct:27.4)',
    internalControlStatus: '内参: 阳性',
    rawDetection: {
        parms: { 'FAM-1': '沙门氏菌', 'HEX-1': '内参' },
        resultList: { 'FAM-1': true, 'HEX-1': true },
        ctList: { 'FAM-1': '27.4', 'HEX-1': '25.8' },
        optimizationDataLists: {
            'FAM-1': [0.1, 0.15, 0.3, 0.8, 1.6, 2.2],
            'HEX-1': [0.08, 0.12, 0.25, 0.6, 1.4, 2.0],
        },
    },
};

function deviceWith(run) {
    return [{
        id: 'd1', deviceNo: 'VH-02', name: '联机设备1', lastSeenAt: new Date().toISOString(),
        station: {
            state: 'ready', chipNumber: 'CHIP-1', panel: '8', selectable: true,
            projects: [{ id: 'p1', name: '沙门氏菌' }, { id: 'p2', name: '志贺氏菌' }],
        },
        run,
    }];
}

describe('pathogenOnline (独立一级菜单 / 图形化)', () => {
    let controller;
    let fetchCalls;

    beforeEach(() => {
        document.body.innerHTML = SECTION_HTML;
        controller = new AbortController();
        fetchCalls = [];
        jest.spyOn(authService, 'getToken').mockReturnValue('token');
        jest.spyOn(authService, 'getUser').mockReturnValue({ username: 'tester' });
        jest.spyOn(permissionService, 'hasPermission').mockReturnValue(true);
    });

    afterEach(() => {
        controller.abort();
        jest.restoreAllMocks();
        jest.clearAllTimers();
    });

    test('availability 开启 → 菜单/点位靶标可见；开始后状态与倒计时；完成后渲染 Ct 与荧光曲线', async () => {
        let phase = 'ready';
        global.fetch = jest.fn(async (url) => {
            const u = String(url);
            fetchCalls.push(u);
            const ok = (body) => ({ ok: true, status: 200, json: async () => body });
            if (u.includes('/api/pathogen-online/availability')) return ok({ enabled: true });
            if (u.includes('/api/test-records')) return ok({ success: true, data: [DETAIL] });
            if (u.includes('/api/pathogen-online/devices') && u.endsWith('/devices')) {
                const run = phase === 'ready' ? null
                    : phase === 'running'
                        ? { id: 'r1', status: 'running', parameters: PARAMS, progress: { percent: 40, phase: '扩增中', elapsedSeconds: 60, remainingSeconds: 120, at: new Date().toISOString() }, receipt: null }
                        : { id: 'r1', status: 'completed', parameters: PARAMS, progress: { percent: 100, phase: '完成', elapsedSeconds: 180, remainingSeconds: 0, at: new Date().toISOString() }, receipt: { reportId: 'RC-1', round: 1 } };
                return ok({ devices: deviceWith(run), canteens: ['一食堂'], sampleTypes: ['食品样本'] });
            }
            if (u.includes('/runs') && u.endsWith('/runs')) {
                phase = 'running';
                return ok({ run: { id: 'r1', status: 'running', parameters: PARAMS, progress: { percent: 40, phase: '扩增中', elapsedSeconds: 60, remainingSeconds: 120, at: new Date().toISOString() }, receipt: null } });
            }
            return ok({ accepted: true });
        });

        const onCompleted = jest.fn();
        initPathogenOnline({ signal: controller.signal, onCompleted });
        await flush();

        const menu = document.querySelector('[data-target="pathogen-online-test"]');
        expect(menu.classList.contains('hidden')).toBe(false);

        menu.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await flush(40);

        const deviceSelect = document.querySelector('[data-online="devices"]');
        expect(deviceSelect.value).toBe('d1');
        expect(document.querySelector('[data-online="connection"]').textContent).toContain('检测设备已就绪');
        expect(document.querySelector('[data-online="panel"]').textContent).toContain('食源性 8 项');
        expect(document.querySelector('[data-online="chipmap"]').textContent).toContain('沙门氏菌');
        expect(document.querySelector('[data-online="chipmap"]').textContent).toContain('待检测');
        expect(document.querySelector('[data-online="graph-hint"]').textContent).toContain('设备就绪');
        expect(document.querySelector('[name="chipNumber"]').value).toBe('CHIP-1');
        const start = document.querySelector('[data-online="start"]');
        expect(start.disabled).toBe(false);

        // 填写样本参数并开始
        document.querySelector('[name="canteen"]').value = '一食堂';
        document.querySelector('[name="sampleId"]').value = 'S-1';
        document.querySelector('[name="sampleInfo"]').value = '样品描述';
        document.querySelector('[name="sampleType"]').value = '食品样本';
        document.querySelector('[name="inspector"]').value = 'tester';
        const form = document.querySelector('[data-online="form"]');
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flush(40);

        expect(document.querySelector('[data-online="run-status"]').textContent).toBe('检测进行中');
        expect(document.querySelector('[data-online="percent"]').textContent).toBe('40%');
        expect(document.querySelector('[data-online="phase"]').textContent).toBe('扩增中');
        expect(document.querySelector('[data-online="elapsed"]').textContent).toBe('01:00');
        expect(document.querySelector('[data-online="remaining"]').textContent).toMatch(/^01:5\d$|^02:00$/);
        expect(document.querySelector('[data-online="chipmap"]').textContent).toContain('检测中');
        expect(document.querySelector('[data-online="start"]').hidden).toBe(true);
        expect(document.querySelector('[data-online="inputs"]').classList.contains('hidden')).toBe(true);
        expect(document.querySelector('[data-online="curves"]').hidden).toBe(true);

        // 模拟工作站完成 → 刷新看到结果回执并加载记录详情做图形化
        phase = 'completed';
        document.querySelector('[data-online="retry"]').click();
        await flush(60);
        expect(document.querySelector('[data-online="run-status"]').textContent).toBe('检测结果已入库');
        expect(document.querySelector('[data-online="result"]').textContent).toContain('报告编号 RC-1');
        expect(onCompleted).toHaveBeenCalled();

        expect(fetchCalls.some((u) => u.includes('/api/test-records'))).toBe(true);
        const chipText = document.querySelector('[data-online="chipmap"]').textContent;
        expect(chipText).toContain('沙门氏菌');
        expect(chipText).toContain('阳性');
        expect(chipText).toContain('27.4');
        expect(chipText).toContain('内参');
        expect(document.querySelector('[data-online="resultSummary"]').hidden).toBe(false);
        expect(document.querySelector('[data-online="resultSummary"]').textContent).toContain('中风险');
        const curves = document.querySelector('[data-online="curves"]');
        expect(curves.hidden).toBe(false);
        expect(curves.querySelectorAll('svg').length).toBe(2);
        expect(document.querySelector('[data-online="graph-hint"]').textContent).toContain('检测完成');
    });

    test('工作站离线点开始 → 先经 Agent 唤醒，设备心跳就绪后自动创建任务', async () => {
        let ready = false;
        let createdRun = null;
        const calls = [];
        global.fetch = jest.fn(async (url, opts = {}) => {
            const u = String(url);
            const method = opts.method || 'GET';
            calls.push({ u, method, body: opts.body ? JSON.parse(opts.body) : null });
            const ok = (body) => ({ ok: true, status: 200, json: async () => body });
            if (u.includes('/availability')) return ok({ enabled: true });
            if (u.includes('/wake-agent') && method === 'POST') {
                return ok({ ready: false, waking: true, command_id: 'cmd_wake_1', message: '正在唤醒检测软件，等待设备就绪后自动开始' });
            }
            if (u.includes('/wake-status')) {
                ready = true;
                return ok({ ready: true, state: 'ready', message: '检测软件已就绪，正在开始检测' });
            }
            if (u.endsWith('/api/pathogen-online/devices')) {
                const station = ready
                    ? { state: 'ready', chipNumber: 'CHIP-1', panel: '8', selectable: true, projects: [{ id: 'p1', name: '沙门氏菌' }] }
                    : { state: 'offline' };
                return ok({
                    devices: [{
                        id: 'd1', deviceNo: 'VH-02', name: '联机设备1', lastSeenAt: new Date().toISOString(),
                        station, guard: { installed: true, agent_status: 'online', software_status: 'running', desired_state: 'running', maintenance_mode: false, can_wake: true },
                        run: createdRun,
                    }],
                    canteens: ['一食堂'], sampleTypes: ['食品样本'],
                });
            }
            if (u.includes('/runs') && method === 'POST') {
                const body = JSON.parse(opts.body);
                createdRun = {
                    id: body.id, status: 'queued',
                    parameters: {
                        canteen: '一食堂', sampleId: 'S-1', sampleInfo: '描述', sampleType: '食品样本',
                        inspector: 'tester', chipNumber: 'CHIP-1', panel: '8',
                        projects: [{ id: 'p1', name: '沙门氏菌' }],
                    },
                    progress: null, receipt: null,
                };
                return ok({ run: createdRun });
            }
            return ok({ accepted: true });
        });
        initPathogenOnline({ signal: controller.signal, onCompleted: jest.fn() });
        await flush();
        document.querySelector('[data-target="pathogen-online-test"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await flush(40);

        document.querySelector('[name="canteen"]').value = '一食堂';
        document.querySelector('[name="sampleId"]').value = 'S-1';
        document.querySelector('[name="sampleInfo"]').value = '描述';
        document.querySelector('[name="sampleType"]').value = '食品样本';
        document.querySelector('[name="inspector"]').value = 'tester';
        document.querySelector('[name="chipNumber"]').value = 'CHIP-1';
        const form = document.querySelector('[data-online="form"]');
        form.dispatchEvent(new Event('input', { bubbles: true }));
        await flush();
        const start = document.querySelector('[data-online="start"]');
        expect(start.disabled).toBe(false);

        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flush(80);

        expect(calls.some((c) => c.u.includes('/wake-agent') && c.method === 'POST')).toBe(true);
        expect(calls.some((c) => c.u.includes('/wake-status'))).toBe(true);
        const runPost = calls.find((c) => c.u.includes('/runs') && c.method === 'POST');
        expect(runPost).toBeTruthy();
        expect(runPost.body.projectIds).toEqual(['p1']);
        expect(document.querySelector('[data-online="run-status"]').textContent).toBe('开始指令已提交，等待工作站领取');
    });

    test('唤醒后设备未启动/未上报运行心跳 → 页面提示问题，不创建无效任务', async () => {
        const calls = [];
        global.fetch = jest.fn(async (url, opts = {}) => {
            const u = String(url);
            const method = opts.method || 'GET';
            calls.push({ u, method });
            const ok = (body) => ({ ok: true, status: 200, json: async () => body });
            if (u.includes('/availability')) return ok({ enabled: true });
            if (u.includes('/wake-agent') && method === 'POST') {
                return ok({ ready: false, waking: true, command_id: 'cmd_wake_2', message: '正在唤醒检测软件，等待设备就绪后自动开始' });
            }
            if (u.includes('/wake-status')) {
                return ok({ ready: false, state: 'timeout', message: '检测软件未能启动：等待 60 秒仍未收到检测软件运行心跳（已插入芯片但设备未启动），请检查现场设备' });
            }
            if (u.endsWith('/api/pathogen-online/devices')) {
                return ok({
                    devices: [{
                        id: 'd1', deviceNo: 'VH-02', name: '联机设备1', lastSeenAt: new Date().toISOString(),
                        station: { state: 'offline' },
                        guard: { installed: true, agent_status: 'online', can_wake: true }, run: null,
                    }],
                    canteens: ['一食堂'], sampleTypes: ['食品样本'],
                });
            }
            return ok({ accepted: true });
        });
        initPathogenOnline({ signal: controller.signal, onCompleted: jest.fn() });
        await flush();
        document.querySelector('[data-target="pathogen-online-test"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await flush(40);
        document.querySelector('[name="canteen"]').value = '一食堂';
        document.querySelector('[name="sampleId"]').value = 'S-1';
        document.querySelector('[name="sampleInfo"]').value = '描述';
        document.querySelector('[name="sampleType"]').value = '食品样本';
        document.querySelector('[name="inspector"]').value = 'tester';
        document.querySelector('[name="chipNumber"]').value = 'CHIP-1';
        const form = document.querySelector('[data-online="form"]');
        form.dispatchEvent(new Event('input', { bubbles: true }));
        await flush();
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flush(80);
        expect(document.querySelector('[data-online="message"]').textContent).toContain('检测软件未能启动');
        expect(calls.some((c) => c.u.includes('/runs') && c.method === 'POST')).toBe(false);
    });

    test('availability 关闭 → 菜单保持隐藏且不拉取设备', async () => {
        const fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ enabled: false }) }));
        global.fetch = fetchMock;
        initPathogenOnline({ signal: controller.signal, onCompleted: jest.fn() });
        await flush();
        const menu = document.querySelector('[data-target="pathogen-online-test"]');
        expect(menu.classList.contains('hidden')).toBe(true);
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/devices'))).toBe(false);
    });
});

describe('共享检测记录列表搬迁', () => {
    test('病原体检测 ↔ 联机检测 复用同一份列表节点', () => {
        document.body.innerHTML = `
            <div id="pathogenRecordsHostPathogen"><div id="pathogenRecordsSection"></div></div>
            <div id="pathogenOnlineRecordsHost"></div>
        `;
        const records = document.getElementById('pathogenRecordsSection');
        UIHelper.syncSharedRecords('pathogen-online-test');
        expect(records.parentElement.id).toBe('pathogenOnlineRecordsHost');
        UIHelper.syncSharedRecords('pathogen-test');
        expect(records.parentElement.id).toBe('pathogenRecordsHostPathogen');
        UIHelper.syncSharedRecords('dashboard');
        expect(records.parentElement.id).toBe('pathogenRecordsHostPathogen');
    });
});
