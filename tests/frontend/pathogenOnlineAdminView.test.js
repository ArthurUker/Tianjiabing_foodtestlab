/**
 * @jest-environment jsdom
 */
import { jest } from '@jest/globals';
import { initPathogenOnlineAdminView } from '../../frontend/js/modules/adminSchools/views/pathogenOnlineAdminView.js';

describe('pathogenOnlineAdminView', () => {
    beforeEach(() => {
        document.body.innerHTML = '<section id="adminViewPathogenOnline"></section>';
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
    });

    afterEach(() => {
        jest.clearAllTimers();
    });

    test('renders standalone online key and device table', async () => {
        initPathogenOnlineAdminView({
            API_BASE: '',
            authHeaders: () => ({ Authorization: 'Bearer token' }),
            notify: jest.fn(),
        });
        await new Promise((r) => setTimeout(r, 20));
        const html = document.getElementById('adminViewPathogenOnline').innerHTML;
        expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/admin/schools'), expect.anything());
        expect(html).toContain('全平台通用联机密钥');
        expect(html).toContain('vhon_12345678');
        expect(html).toContain('VH-ON-01');
        expect(html).toContain('第一中学');
        expect(html).toContain('设备就绪');
    });
});
