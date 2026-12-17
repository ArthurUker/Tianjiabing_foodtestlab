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
            const resp = await fetch(`${API_BASE}/api/schools?includeDisabled=1`, { headers: authHeaders() });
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
                        <div>GET /api/open/pathogen-online/connection</div>
                        <div>GET /api/open/pathogen-online/bootstrap</div>
                        <div>POST /api/open/pathogen-online/heartbeat</div>
                        <div>POST /api/open/pathogen-online/runs/:id/claim</div>
                        <div>POST /api/open/pathogen-online/runs/:id/events</div>
                        <div>POST /api/open/pathogen-online/results</div>
                    </div>
                </div>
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

    renderSkeleton();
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
