/**
 * @jest-environment jsdom
 */
import { jest } from '@jest/globals';
import {
    initPathogenOnlineAdminView,
    STATION_ENDPOINTS,
    onlineGuideTemplate,
    buildOnlineGuideMd,
    renderMdBlocks,
} from '../../frontend/js/modules/adminSchools/views/pathogenOnlineAdminView.js';

const flush = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); };

function mockFetch() {
    global.fetch = jest.fn(async (url) => {
        if (String(url).includes('/api/admin/schools')) {
            return {
                ok: true,
                json: async () => ({ data: [{ code: 's1', name: '第一中学', status: 'active', pathogen_online_enabled: true }] }),
            };
        }
        if (String(url).includes('/api/admin/pathogen-online/key')) {
            return {
                ok: true,
                json: async () => ({
                    success: true,
                    data: { exists: true, key: { id: 'k1', status: 'active', key_prefix: 'vhon_12345678', key_last4: 'abcd' } },
                }),
            };
        }
        if (String(url).includes('/api/admin/pathogen-online/devices')) {
            return {
                ok: true,
                json: async () => ({
                    success: true,
                    data: {
                        devices: [{
                            id: 'd1',
                            device_no: 'VH-ON-01',
                            school_code: 's1',
                            school_name: '第一中学',
                            school_online_enabled: true,
                            name: '一食堂联机',
                            binding_user_id: 'u1',
                            binding_user_name: '张三',
                            default_canteen: '一食堂',
                            status: 'active',
                            connection_state: 'ready',
                            result_count: 3,
                        }],
                        summary: { total: 1, active: 1, online_now: 1, disabled: 0, result_count: 3 },
                    },
                }),
            };
        }
        return { ok: true, json: async () => ({ success: true, data: {} }) };
    });
}

describe('pathogenOnlineAdminView', () => {
    beforeEach(() => {
        localStorage.clear();
        document.body.innerHTML = '<section id="adminViewPathogenOnline"></section>';
        mockFetch();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.clearAllTimers();
    });

    test('renders standalone online key and device table, guide card with MD button', async () => {
        initPathogenOnlineAdminView({
            API_BASE: '',
            authHeaders: () => ({ Authorization: 'Bearer token' }),
            notify: jest.fn(),
        });
        await flush();
        const view = document.getElementById('adminViewPathogenOnline');
        const html = view.innerHTML;
        expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/admin/schools'), expect.anything());
        expect(html).toContain('全平台通用联机密钥');
        expect(html).toContain('vhon_12345678');
        expect(html).toContain('VH-ON-01');
        expect(html).toContain('第一中学');
        expect(html).toContain('设备就绪');

        // 接口使用与对接说明已展示，含生成最新说明 MD 文档按钮
        expect(html).toContain('接口使用与对接说明');
        expect(document.getElementById('poGuideCard')).toBeTruthy();
        expect(view.querySelector('[data-po-act="guide-download"]')?.textContent).toContain('生成最新说明 MD 文档');
        const guideText = document.getElementById('poGuideBody').textContent;
        for (const key of ['接口概况', '工作站接口清单', '接入前准备', '对接流程与状态回执', '报文示例', '错误码', '数据入库与幂等口径']) {
            expect(guideText).toContain(key);
        }
        expect(guideText).toContain('X-Online-Key');
        expect(guideText).toContain('VH-ONLINE-<任务UUID>');
        expect(guideText).toContain('INVALID_ONLINE_KEY');
        expect(document.getElementById('poGuideMeta').textContent).toContain('平台最新内置说明');
    });

    test('接口展示卡片与说明文档均由同一 STATION_ENDPOINTS 生成', async () => {
        expect(STATION_ENDPOINTS.length).toBe(6);
        const template = onlineGuideTemplate().join('\n');
        for (const [method, path] of STATION_ENDPOINTS) {
            expect(template).toContain(`| \`${method}\` | \`${path}\` |`);
        }
        initPathogenOnlineAdminView({ API_BASE: '', authHeaders: () => ({}), notify: jest.fn() });
        await flush();
        const paramCard = document.getElementById('poGuideCard').previousElementSibling?.textContent || '';
        // 上一张卡片是「独立联机接口参数」，包含同一端点列表
        const all = document.getElementById('adminViewPathogenOnline').textContent;
        for (const [method, path] of STATION_ENDPOINTS) {
            expect(all).toContain(`${method} /api/open/pathogen-online${path}`);
        }
        void paramCard;
    });

    test('生成最新说明 MD 文档：替换域名并写入生成时间与来源', () => {
        const now = new Date(2026, 11, 18, 9, 30, 5);
        const md = buildOnlineGuideMd({ origin: 'https://foodsentinel.example', now });
        expect(md).toContain('https://foodsentinel.example/api/open/pathogen-online');
        expect(md).not.toContain('<平台域名>');
        expect(md).toContain('生成时间：2026-12-18 09:30:05');
        expect(md).toContain('说明来源：平台最新内置说明');
        expect(md).toContain('INVALID_ONLINE_KEY');
        expect(md).toContain('VH-ONLINE-<任务UUID>');
        expect(md.startsWith('# 病原体联机检测接口')).toBe(true);

        const edited = buildOnlineGuideMd({
            origin: 'https://foodsentinel.example',
            now,
            template: '# 调整后的说明\n\n- 使用 <平台域名>/api/open/pathogen-online',
            source: '管理台本机调整稿',
        });
        expect(edited).toContain('调整后的说明');
        expect(edited).toContain('https://foodsentinel.example/api/open/pathogen-online');
        expect(edited).not.toContain('<平台域名>');
        expect(edited).toContain('说明来源：管理台本机调整稿');
    });

    test('renderMdBlocks 全量渲染终止、表格/代码块产出且 HTML 被转义', () => {
        const lines = onlineGuideTemplate();
        const html = renderMdBlocks(lines);
        expect(html.length).toBeGreaterThan(2000);
        expect(html).toContain('<pre');
        expect(html).toContain('<table');
        expect(html).toContain('INVALID_ONLINE_KEY');
        const xss = renderMdBlocks(['> <script>alert(1)</script>', '', '| a | b |', '|---|---|', '| <img src=x onerror=alert(1)> | ok |', '', '正文 <b>x</b>']);
        expect(xss).not.toContain('<script>');
        expect(xss).not.toContain('<img');
        expect(xss).toContain('&lt;script&gt;');
    });

    test('编辑说明后按最新调整稿渲染与生成，可恢复最新默认', async () => {
        const notify = jest.fn();
        initPathogenOnlineAdminView({ API_BASE: '', authHeaders: () => ({}), notify });
        await flush();

        const host = document.getElementById('adminViewPathogenOnline');
        host.querySelector('[data-po-act="guide-edit"]').click();
        const editor = document.getElementById('poGuideEditor');
        expect(editor).toBeTruthy();
        expect(editor.value).toContain('病原体联机检测接口');
        editor.value = '# 最新调整说明\n\n自定义对接内容 <平台域名>/api/open/pathogen-online';
        host.querySelector('[data-po-act="guide-save"]').click();
        await flush(5);

        expect(document.getElementById('poGuideBody').textContent).toContain('最新调整说明');
        expect(document.getElementById('poGuideMeta').textContent).toContain('本机调整稿');
        expect(host.querySelector('[data-po-act="guide-reset"]')).toBeTruthy();

        // 生成按钮按调整稿导出
        const revoke = jest.fn();
        URL.createObjectURL = jest.fn(() => 'blob:mock');
        URL.revokeObjectURL = revoke;
        const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        host.querySelector('[data-po-act="guide-download"]').click();
        await flush(5);
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
        expect(clickSpy).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('已按最新说明生成 MD 文档'), 'success');

        // 恢复最新默认
        host.querySelector('[data-po-act="guide-reset"]').click();
        await flush(5);
        expect(document.getElementById('poGuideBody').textContent).toContain('接口概况');
        expect(document.getElementById('poGuideMeta').textContent).toContain('平台最新内置说明');
        expect(localStorage.getItem('po_online_guide_md_v1')).toBeNull();
    });
});
