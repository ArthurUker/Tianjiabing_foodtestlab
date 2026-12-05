// 接入包 / 合成样例「生成器契约测试」（2026-09-16 依据外部评审新增）
//
// 目的：把评审提出的自动检查固化，防止"手改下载文件"式修复：
//   ① 场景名与输出结论必须一致（fail 场景必须真的推导出 fail）；
//   ② 样例字段必须全部在字段字典（含白名单）内，且不出现 emitted:false 字段；
//   ③ 含复检的场景，updated_at 必须 ≥ 复检时间（与"复检会刷新更新时间"的承诺一致）；
//   ④ 单位/缩放与语义必须在字典里写明（TPM 数值口径、colorLevel 是等级而非颜色、病原体 riskLevel/positiveDetails 边界）；
//   ⑤ 自动生成的接入包必须包含关键声明（授权快照、以 /profile 为准、next_cursor 语义、413 处理、整体替换、错误码动作列）。
//
// 运行：cd /opt/foodsentinel/backend && node --test tests/
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  listFieldDescriptors,
  allowedResultKeys,
  buildSyntheticSamples,
} from '../../lib/openApiFieldSchema.js'
import { buildOpenRecord, resolveGrantTypes } from '../../lib/openApiScope.js'
import { createAdminOpenApiRoutes } from '../../routes/adminOpenApiRoutes.js'

const GRANT = { visible_types: ['tableware', 'pesticide', 'oil', 'leanMeat', 'pathogen'], include_pathogen: true, include_inspector: false }
const CTX = { schoolCode: 'demo', schoolName: '示例学校' }

const projected = (type, scenario, grant = GRANT) => {
  const s = buildSyntheticSamples(type).find((x) => x.scenario === scenario)
  assert.ok(s, `缺少样例 ${type}/${scenario}`)
  return buildOpenRecord(s.record, grant, { ...CTX, allowedResultKeys: allowedResultKeys(type) })
}

/* ───────────── ① 场景 ↔ 结论一致 ───────────── */

test('样例：pass 场景初始与最终结论均为 pass', () => {
  for (const t of ['tableware', 'oil', 'pathogen']) {
    const it = projected(t, 'pass')
    assert.equal(it.initial_conclusion, 'pass', `${t}/pass`)
    assert.equal(it.final_conclusion, 'pass', `${t}/pass`)
    assert.equal(it.final_conclusion_basis, 'initial')
  }
})

test('样例：fail 场景必须真的推导出 fail（评审发现：食用油 fail 样例曾输出 pass）', () => {
  for (const t of ['tableware', 'oil']) {
    const it = projected(t, 'fail')
    assert.equal(it.initial_conclusion, 'fail', `${t}/fail 的 initial_conclusion 必须为 fail`)
    assert.equal(it.final_conclusion, 'fail', `${t}/fail 的 final_conclusion 必须为 fail`)
  }
})

test('样例：复检通过时未保存初检快照，初检 unknown、最终 pass', () => {
  for (const t of ['tableware', 'pathogen']) {
    const it = projected(t, 'recheck_passed')
    assert.equal(it.initial_conclusion, 'unknown', `${t}/recheck_passed 不得逆推初检`)
    assert.equal(it.final_conclusion, 'pass', `${t}/recheck_passed 最终应为合格`)
    assert.equal(it.final_conclusion_basis, 'recheck')
  }
})

test('样例：病原体 positive 场景 is_positive=true，pass 场景为 false', () => {
  assert.equal(projected('pathogen', 'positive').is_positive, true)
  assert.equal(projected('pathogen', 'pass').is_positive, false)
})

/* ───────────── ② 样例字段 ⊆ 字典；不下发字段不出现 ───────────── */

test('样例：result 内每个键都在字段字典/白名单内，且不含 emitted:false 字段', () => {
  for (const t of ['tableware', 'pesticide', 'oil', 'leanMeat', 'pathogen']) {
    const allowed = allowedResultKeys(t)
    for (const s of buildSyntheticSamples(t)) {
      const it = buildOpenRecord(s.record, GRANT, { ...CTX, allowedResultKeys: allowed })
      for (const k of Object.keys(it.result)) {
        assert.ok(allowed.has(k), `${t}/${s.scenario} 下发了未登记字段 result.${k}`)
      }
      assert.equal(JSON.stringify(it.result).includes('"inspector"'), false, `${t}/${s.scenario} 不得出现 result.inspector`)
    }
  }
})

test('样例：emitted:false 字段与条件字段（开关关闭）都不得下发', () => {
  const notEmitted = listFieldDescriptors('pathogen').filter((f) => f.emitted === false).map((f) => f.path)
  const it = projected('pathogen', 'positive')
  for (const p of notEmitted) assert.equal(p in it.result, false)
  // result.inspector 为条件字段：GRANT 的 include_inspector=false，不得下发
  assert.equal('inspector' in it.result, false, 'include_inspector=false 时 result.inspector 不得下发')
})

/* ───────────── ③ 复检时间与 updated_at 自洽 ───────────── */

test('样例：含复检场景的 updated_at 必须不早于复检时间（评审发现的时间不自洽）', () => {
  for (const [t, path] of [['tableware', 'recheckRecords'], ['pathogen', 'recheckReports']]) {
    const s = buildSyntheticSamples(t).find((x) => x.scenario === 'recheck_passed')
    const it = buildOpenRecord(s.record, GRANT, { ...CTX, allowedResultKeys: allowedResultKeys(t) })
    const recheck = (it.result[path] || [])[0]
    assert.ok(recheck?.time, `${t} 复检样例应含复检时间`)
    const recheckMs = new Date(String(recheck.time).replace(' ', 'T') + '+08:00').getTime()
    const updatedMs = new Date(it.updated_at).getTime()
    assert.ok(Number.isFinite(recheckMs) && Number.isFinite(updatedMs), '时间应可解析')
    assert.ok(updatedMs >= recheckMs, `${t} updated_at(${it.updated_at}) 必须不早于复检时间(${recheck.time})`)
  }
})

/* ───────────── ④ 单位/语义已写明 ───────────── */

test('字典：TPM 写明数值口径与缩放（不得含糊），colorLevel 不得称为颜色', () => {
  const oil = listFieldDescriptors('oil')
  const tpm = oil.find((f) => f.path === 'result.tpmValue')
  assert.match(String(tpm.unit), /g\/100g/)
  assert.match(tpm.description, /0\.06/, '必须给出示例值口径')
  assert.match(tpm.description, /勿|不要/, '必须明确"不要再 ×100"')
  assert.match(tpm.description, /0\.13|0\.25/, '必须写明判定阈值')

  const color = oil.find((f) => f.path === 'result.colorLevel')
  assert.equal(color.label.includes('颜色'), false, 'colorLevel 实为综合品质等级，标签不得写"颜色"')
  assert.deepEqual(color.enum, ['合格', '警戒', '不合格'])
})

test('字典：病原体 riskLevel 枚举完整、positiveDetails 声明为检出依据、finalStatus 与当前写入兼容', () => {
  const p = listFieldDescriptors('pathogen')
  assert.deepEqual(p.find((f) => f.path === 'result.riskLevel').enum, ['无风险', '低风险', '极低风险', '中风险', '高风险'])
  assert.match(p.find((f) => f.path === 'result.positiveDetails').description, /权威依据|非空/)
  assert.ok(listFieldDescriptors('pathogen').some((f) => f.path === 'result.finalStatus'))
})

/* ───────────── ⑤ 接入包文本关键声明 ───────────── */

const makeRes = () => ({
  statusCode: 200, md: null, headers: {},
  status(c) { this.statusCode = c; return this },
  json(b) { this.md = b; return this },
  send(b) { this.md = b; return this },
  setHeader(k, v) { this.headers[k] = v },
})

async function renderPackage() {
  const prismaStub = {
    openApiClient: {
      findUnique: async () => ({
        id: 'client-demo-1', name: '示例对接方',
        grants: [
          { id: 'g1', client_id: 'client-demo-1', school_code: 'demo', status: 'active', scope_version: 1, visible_types: ['tableware', 'oil', 'pathogen'], include_pathogen: true, include_inspector: false, start_date: null, end_date: null },
          { id: 'g2', client_id: 'client-demo-1', school_code: 'other', status: 'disabled', scope_version: 2, visible_types: ['oil'], include_pathogen: false, include_inspector: false, start_date: null, end_date: null },
        ],
      }),
    },
    school: { findMany: async () => [{ code: 'demo', name: '示例学校' }] },
    schoolCustomization: { findMany: async () => [{ school_code: 'demo', custom_fields: {}, field_labels: {} }] },
  }
  const router = createAdminOpenApiRoutes({ prisma: prismaStub, authenticateUser: (r, s, n) => n(), requirePlatformSuperAdmin: (r, s, n) => n() })
  let handler = null
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === '/clients/:id/package' && layer.route.methods.get) {
      handler = layer.route.stack[layer.route.stack.length - 1].handle
    }
  }
  assert.ok(handler, '接入包路由未找到')
  const res = makeRes()
  await handler({ params: { id: 'client-demo-1' }, get: () => 'foodsentinel.digifluidic.com' }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(typeof res.md, 'string')
  return res.md
}

test('接入包：含快照声明、认证说明、快速开始与错误码动作列', async () => {
  const md = await renderPackage()
  for (const kw of [
    '授权快照',                 // 生成时快照声明
    '`GET /profile` 为准',      // 实际权限以 profile 为准
    '同一个密钥',               // 认证措辞（避免误读为"两种密钥"）
    '快速开始',                 // 可直接运行的请求示例
    '你方应做什么',             // 错误码动作列
  ]) {
    assert.ok(md.includes(kw), `接入包应包含「${kw}」`)
  }
  assert.equal(md.includes('## 0. 快速开始（可直接复制运行）'), true)
  assert.equal(md.includes('| HTTP | code | 含义 | 你方应做什么 |'), true)
})

test('接入包：含同步顺序、next_cursor 语义、413 处理与整体替换规则', async () => {
  const md = await renderPackage()
  for (const kw of ['不得当作空清单', 'next_cursor', '整体覆盖', '重试必须有上限', '当前有效范围内已不可见']) {
    assert.ok(md.includes(kw), `接入包应包含「${kw}」`)
  }
  // 删除/撤回判定必须排在 digest 二读之后（评审：顺序不能颠倒）
  const idxDigestSecondRead = md.indexOf('再取一次')
  const idxInvisible = md.indexOf('当前有效范围内已不可见')
  assert.ok(idxDigestSecondRead > 0 && idxInvisible > idxDigestSecondRead, '撤回/删除判定应出现在 digest 二读之后')
})

test('接入包：字段字典公共字段只列一次（不再按类型重复 5 遍），并给出专属字段分节', async () => {
  const md = await renderPackage()
  assert.ok(md.includes('公共字段只列一次'), '必须有"公共字段只列一次"的说明')
  // 公共字段行（顶层 test_type）只应出现一次
  const occurrences = md.split('\n').filter((l) => l.startsWith('| `test_type` |')).length
  assert.equal(occurrences, 1, `公共字段 test_type 应只出现一次，实际 ${occurrences}`)
  assert.ok(md.includes('· 专属字段'), '每类型应有专属字段分节')
  // 字段表总行数应显著小于"公共字段 × 类型数"的全量重复写法
  const rows = md.split('\n').filter((l) => /^\| `[a-z_]/i.test(l)).length
  assert.ok(rows < 90, `字段表行数应精简（当前 ${rows}）`)
})

test('接入包：字段表可见枚举取值、数组子结构与"不下发"标记', async () => {
  const md = await renderPackage()
  assert.ok(md.includes('取值：pass / fail / warning / unknown'), '枚举取值必须列出（不止写 enum）')
  assert.ok(md.includes('取值：initial / recheck'), 'final_conclusion_basis 枚举可见')
  assert.ok(md.includes('元素：'), '数组元素子结构必须列出（item_fields）')
  const inspectorRow = md.split('\n').find((l) => l.startsWith('| `result.inspector` |'))
  assert.ok(inspectorRow, 'result.inspector 应出现在字典表中（说明其不下发）')
  assert.ok(inspectorRow.includes('条件字段') || inspectorRow.includes('include_inspector'),
    'result.inspector 应标注为受 include_inspector 控制的条件字段')
  // 2026-09-23 验收 C6 修复：required 语义改为「服务端保证」（仅顶层字段），
  // result.* 恒为否，观察信息单独用 observed_present 表达并在表里渲染为「实测出现：…」。
  assert.ok(md.includes('**必现 = 服务端保证**'), '必须说明 required 是服务端保证（目前仅顶层字段）')
  assert.ok(md.includes('数据观察，不是输出保证'), '必须说明 observed_present 只是数据观察')
  assert.ok(md.includes('实测出现：'), '接入包必须渲染 observed_present')
  const sampleIdRow = md.split('\n').find((l) => l.startsWith('| `result.sampleId` |'))
  assert.ok(sampleIdRow, 'result.sampleId 应出现在字典表中')
  assert.ok(sampleIdRow.includes('| 否 |'), 'result.sampleId 的「必现」列必须为否（来自保存数据，非输出保证）')
  assert.ok(sampleIdRow.includes('实测出现：'), 'result.sampleId 必须保留数据观察说明')
})

test('接入包：TPM 单位核实状态必须可见（平台标注 / 设备单位未核实）', async () => {
  const md = await renderPackage()
  const row = md.split('\n').find((l) => l.startsWith('| `result.tpmValue` |'))
  assert.ok(row, '接入包应包含 result.tpmValue 行')
  assert.ok(row.includes('未核实'), `单位列必须标注未核实：${row}`)
  assert.ok(/平台标注|platform_label/.test(md), '读表须知必须说明"单位仅为平台标注"')
  assert.ok(md.includes('请勿自行换算'), '必须禁止读者自行换算')
  assert.ok(!/0\.06`.{0,20}表示 0\.06 g\/100g，等价/.test(md), '不得再出现"等价于 %"式的断言表述')
})

test('接入包：参数行为与 profile 字段说明与实现一致', async () => {
  const md = await renderPackage()
  assert.ok(md.includes('`limit` 默认 **100**、上限 **200**'), 'limit 行为必须写明')
  assert.ok(md.includes('INVALID_START') && md.includes('INVALID_RANGE'), '日期参数错误码必须写明')
  assert.ok(md.includes('两端含当天'), '日期边界语义必须写明（闭区间）')
  assert.ok(md.includes('**不含** projection_fingerprint'), '必须纠正 profile 含 projection_fingerprint 的错误说法')
})

test('接入包：业务口径 / FAQ / 自检清单三节齐备，且错误码覆盖实现里的全部 code', async () => {
  const md = await renderPackage()
  for (const kw of ['## 5. 业务口径与判定规则', '## 8. 常见错误与排查（FAQ）', '## 9. 接入自检清单', '复检记录的阶段语义', 'universe_total = scope_total + request_out_of_range_total + excluded_total', '不是复检结论']) {
    assert.ok(md.includes(kw), `接入包应包含「${kw}」`)
  }
  // 错误码必须覆盖实现实际返回的 code（漏一个就会让对接方无从判断）
  for (const code of ['NO_VISIBLE_TYPE', 'SCHOOL_NOT_FOUND', 'INVALID_SCHOOL_CODE', 'CURSOR_SCHOOL_MISMATCH', 'INVALID_START', 'INVALID_END', 'INVALID_RANGE', 'SCOPE_CHANGED', 'MANIFEST_TOO_LARGE', 'RATE_LIMITED', 'AUTH_ERROR']) {
    assert.ok(md.includes(code), `错误码表缺少 ${code}`)
  }
  // 自检清单必须给出可判定期望值（不能只有条目名）
  assert.ok(/期望：.{4,}/.test(md), '自检清单每项都要有「期望：…」')
})

test('接入包：授权快照段含限流 / IP 白名单 / 密钥展示片段 / 附件列', async () => {
  const md = await renderPackage()
  assert.ok(md.includes('限流：60 次/分钟'), '必须写明当前限流值')
  assert.ok(md.includes('IP 白名单：'), '必须写明 IP 白名单状态')
  assert.ok(md.includes('明文只在生成时显示一次'), '密钥只给展示片段并说明明文不可找回')
  assert.ok(md.includes('| 附件 |'), '授权表必须有附件列（include_attachments）')
  // 绝不出现明文密钥或哈希
  assert.equal(/key_hash/.test(md), false, '接入包不得出现 key_hash')
  assert.equal(/oap_[A-Za-z0-9_-]{20,}/.test(md), false, '接入包不得出现完整密钥')
})

test('管理端 guide：与接入包同源、结构化返回、且不含密钥明文或哈希', async () => {
  const prisma = {
    openApiClient: {
      findUnique: async () => ({
        id: 'client-demo-1', name: '示例对接方', rate_limit_per_min: 120, ip_whitelist: ['203.0.113.7'],
        credentials: [{ status: 'active', key_prefix: 'oap_demo1234', key_last4: 'abcd', key_hash: 'DEADBEEF'.repeat(8) }],
        grants: [{ id: 'g1', client_id: 'client-demo-1', school_code: 'demo', status: 'active', scope_version: 3, visible_types: ['oil'], include_pathogen: false, include_inspector: true, include_attachments: false, start_date: null, end_date: null }],
      }),
    },
  }
  const router = createAdminOpenApiRoutes({ prisma, authenticateUser: () => {}, requirePlatformSuperAdmin: () => {} })
  const res = makeRes()
  await adminHandler(router, '/clients/:id/guide', 'get')({ params: { id: 'client-demo-1' }, get: () => 'foodsentinel.digifluidic.com' }, res)
  assert.equal(res.statusCode, 200, JSON.stringify(res.md))
  const d = res.md.data
  for (const k of ['quick_start', 'endpoints', 'param_rules', 'dict_notes', 'business_rules', 'sync_rules', 'error_rows', 'faq', 'self_check', 'sample_scenarios', 'credential_summary', 'client_summary', 'active_grants']) {
    assert.ok(d[k] !== undefined, `guide 缺少 ${k}`)
  }
  // 同步规则（分页/对账/撤回）必须与接入包逐字同源
  assert.ok(d.sync_rules.some((l) => l.includes('当前有效范围内已不可见')), 'guide 必须带撤回语义说明')
  assert.ok(d.sync_rules.some((l) => l.includes('next_cursor')), 'guide 必须带游标语义说明')
  assert.equal(d.client_summary.rate_limit_per_min, 120)
  assert.deepEqual(d.client_summary.ip_whitelist, ['203.0.113.7'])
  assert.deepEqual(d.credential_summary.display_list, ['oap_demo1234…abcd'])
  assert.equal(d.active_grants[0].scope_version, 3)
  assert.equal(d.active_grants[0].include_attachments, false)
  assert.ok(d.base_url.endsWith('/api/open/v1'))
  // 安全：不得带出哈希/明文
  const raw = JSON.stringify(res.md)
  assert.equal(raw.includes('key_hash'), false, 'guide 不得返回 key_hash')
  assert.equal(raw.includes('DEADBEEF'), false, 'guide 不得返回哈希值')
})

test('管理端接入说明 UI 与 guide 接口同源（界面不重复手写长文）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../../../frontend/js/modules/adminSchools/views/openApiView.js', import.meta.url), 'utf8')
  assert.ok(src.includes('/clients/${c.id}/guide'), '界面必须从 guide 接口取长文（避免与导出文档两套说法）')
  for (const key of ['gd.quick_start', 'gd.param_rules', 'gd.sync_rules', 'gd.error_rows', 'gd.business_rules', 'gd.faq', 'gd.self_check', 'gd.dict_notes', 'gd.sample_scenarios']) {
    assert.ok(src.includes(key), `界面应渲染 ${key}`)
  }
  // 界面只允许展示"前缀…后四位"，不得回显哈希或明文（导入页的说明文字提及 key_hash 属正常）
  assert.ok(src.includes('key_prefix') && src.includes('key_last4'), '密钥只展示前缀与后四位')
  assert.equal(/\.key_hash\b/.test(src), false, '界面不得读取 key_hash 字段值')
})

test('接入包：合成样例段落中，fail 场景的结论与场景名一致', async () => {
  const md = await renderPackage()
  const blocks = md.split('### ')
  for (const b of blocks) {
    const head = b.split('\n')[0]
    if (!/\/ (fail|pass|recheck_passed|positive)$/.test(head.trim())) continue
    const scenario = head.trim().split('/').pop()
    const finalMatch = b.match(/"final_conclusion": "([a-z]+)"/)
    assert.ok(finalMatch, `${head} 应包含 final_conclusion`)
    if (scenario === 'fail') assert.equal(finalMatch[1], 'fail', `${head} 结论必须为 fail`)
    if (scenario === 'pass') assert.equal(finalMatch[1], 'pass', `${head} 结论必须为 pass`)
    if (scenario === 'recheck_passed') assert.equal(finalMatch[1], 'pass', `${head} 复检后应合格`)
  }
})

function adminHandler(router, path, method) {
  for (const layer of router.stack) {
    if (layer.route?.path === path && layer.route.methods[method]) return layer.route.stack.at(-1).handle
  }
  throw new Error(`管理路由缺失：${method} ${path}`)
}

test('管理端 dict：有效授权（含 school_id/generation 身份）返回字典与投影指纹', async () => {
  // B-5（P3-LIFECYCLE-CONTRACT-R7）：管理端读路径与对外同源，**先判身份后下发字典** ⇒ 替身必须提供
  //   当前学校 id/generation 与 grant 的 school_id/school_generation（值一致），否则按产品语义 403
  //   GRANT_IDENTITY_MISSING。此处**不放宽**产品读时闸门，只把替身补成"真实授权"的形状。
  const school = { id: 'sch-demo-1', code: 'demo', name: '示例学校', status: 'active', generation: 1 }
  const grant = {
    id: 'g-dict', school_code: 'demo', status: 'active', scope_version: 1,
    visible_types: ['oil'], include_pathogen: false,
    school_id: school.id, school_generation: school.generation,
  }
  const prisma = {
    openApiClient: { findUnique: async () => ({ id: 'client', grants: [grant] }) },
    school: { findUnique: async () => school },
    schoolCustomization: { findUnique: async () => ({ custom_fields: {}, field_labels: {} }) },
  }
  const router = createAdminOpenApiRoutes({ prisma, authenticateUser: () => {}, requirePlatformSuperAdmin: () => {} })
  const res = makeRes()
  await adminHandler(router, '/clients/:id/dict', 'get')({ params: { id: 'client' }, query: { schoolCode: 'demo' } }, res)
  assert.equal(res.statusCode, 200, JSON.stringify(res.md))
  assert.ok(res.md.data.field_schema.oil.fields.length > 0)
  assert.equal(typeof res.md.data.projection_fingerprint, 'string')
})

test('管理端 dict 负例：缺身份/错实体/旧世代授权 → 403 + 就地隔离，**不静默补值**', async () => {
  const school = { id: 'sch-demo-1', code: 'demo', name: '示例学校', status: 'active', generation: 3 }
  const cases = [
    ['缺身份', { school_id: null, school_generation: null }, 'GRANT_IDENTITY_MISSING'],
    ['错实体', { school_id: 'sch-other', school_generation: 3 }, 'GRANT_IDENTITY_MISMATCH'],
    ['旧世代', { school_id: 'sch-demo-1', school_generation: 2 }, 'GRANT_IDENTITY_STALE_GENERATION'],
  ]
  for (const [label, identity, expectCode] of cases) {
    const quarantined = []
    const grant = {
      id: `g-${expectCode}`, school_code: 'demo', status: 'active', scope_version: 1,
      visible_types: ['oil'], include_pathogen: false, ...identity,
    }
    const prisma = {
      openApiClient: { findUnique: async () => ({ id: 'client', grants: [grant] }) },
      school: { findUnique: async () => school },
      schoolCustomization: { findUnique: async () => ({ custom_fields: {}, field_labels: {} }) },
      openApiGrant: { update: async ({ where, data }) => { quarantined.push({ where, data }); return { ...grant, ...data } } },
    }
    const router = createAdminOpenApiRoutes({ prisma, authenticateUser: () => {}, requirePlatformSuperAdmin: () => {} })
    const res = makeRes()
    await adminHandler(router, '/clients/:id/dict', 'get')({ params: { id: 'client' }, query: { schoolCode: 'demo' } }, res)
    assert.equal(res.statusCode, 403, `${label}：必须 403（实际 ${res.statusCode}）`)
    assert.equal(res.md.code, expectCode, `${label}：错误码可解释`)
    assert.equal(res.md.data, undefined, `${label}：拒绝时不得下发任何字典/schema 数据`)
    assert.equal(quarantined.length, 1, `${label}：必须就地隔离（禁用 + 原因 + scope_version+1）`)
    assert.equal(quarantined[0].data.status, 'disabled')
    assert.match(String(quarantined[0].data.revoked_reason), new RegExp(expectCode))
    assert.equal(quarantined[0].data.scope_version, 2, '隔离须 bump scope_version（旧游标失效）')
  }
})

test('管理端授权：空类型为零权限；第二学校失败回滚；非法日历日期写前拒绝', async () => {
  let saved = []
  let transactionCalls = 0
  let failSecond = false
  const prisma = {
    openApiClient: { findUnique: async () => ({ id: 'client', name: '示例对接方', grants: saved }) },
    school: { findUnique: async ({ where }) => ({ code: where.code, status: 'active' }) },
    $transaction: async (fn) => {
      transactionCalls++
      const draft = [...saved]
      const tx = {
        openApiGrant: {
          findMany: async () => draft,
          create: async ({ data }) => {
            if (failSecond && draft.length === 1) throw new Error('第二学校模拟失败')
            const row = { id: `g${draft.length}`, ...data }
            draft.push(row)
            return row
          },
          update: async ({ where, data }) => {
            const i = draft.findIndex((g) => g.id === where.id)
            draft[i] = { ...draft[i], ...data }
            return draft[i]
          },
        },
        systemLog: { create: async () => ({}) },
      }
      const out = await fn(tx)
      saved = draft
      return out
    },
  }
  const router = createAdminOpenApiRoutes({ prisma, authenticateUser: () => {}, requirePlatformSuperAdmin: () => {} })
  const put = adminHandler(router, '/clients/:id/grants', 'put')
  const req = (grants) => ({ params: { id: 'client' }, body: { grants }, user: { userId: 'admin', username: 'admin', role: 'admin' }, ip: '127.0.0.1' })
  const g = (schoolCode, visibleTypes, startDate = null) => ({ schoolCode, visibleTypes, startDate, status: 'active' })
  let res = makeRes()
  await put(req([g('one', [])]), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(saved[0].visible_types, [])
  assert.deepEqual(resolveGrantTypes(saved[0]), [])
  const baseline = structuredClone(saved)
  failSecond = true
  res = makeRes()
  await put(req([g('one', ['oil']), g('two', ['oil'])]), res)
  assert.equal(res.statusCode, 500)
  assert.deepEqual(saved, baseline, '事务失败不能留下第一学校改动')
  const before = transactionCalls
  res = makeRes()
  await put(req([g('one', ['oil'], '2026-02-30')]), res)
  assert.equal(res.statusCode, 400)
  assert.equal(transactionCalls, before, '非法日期不得进入写事务')
  assert.deepEqual(saved, baseline)
  for (const invalid of [
    g('one', ['oil'], '2025-02-29'),
    { ...g('one', ['oil'], '2026-03-02'), endDate: '2026-03-01' },
    g('one', ['unknown-type']),
    g('one', ['pathogen']),
    { schoolCode: 'one', status: 'active' },
  ]) {
    res = makeRes()
    await put(req([invalid]), res)
    assert.equal(res.statusCode, 400, JSON.stringify(invalid))
    assert.equal(transactionCalls, before, '无效配置不得进入写事务')
    assert.deepEqual(saved, baseline)
  }
  failSecond = false
  res = makeRes()
  await put(req([{ ...g('one', ['pathogen']), includePathogen: true }]), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(resolveGrantTypes(saved[0]), ['pathogen'])
})

test('配置导入：非法日期或类型在任何写入前返回 400，历史 null 与显式空数组可区分', async () => {
  let writes = 0
  const prisma = {
    openApiClient: { upsert: async ({ create }) => { writes++; return { id: create.id } } },
    openApiGrant: { upsert: async () => { writes++ } },
    openApiCredential: { findUnique: async () => null },
    systemLog: { create: async () => ({}) },
  }
  const router = createAdminOpenApiRoutes({ prisma, authenticateUser: () => {}, requirePlatformSuperAdmin: () => {} })
  const handler = adminHandler(router, '/import', 'post')
  for (const grant of [
    { school_code: 'one', visible_types: [], start_date: '2026-02-30' },
    { school_code: 'one', visible_types: ['invalid'] },
    { school_code: 'one', visible_types: null, start_date: '2025-02-29' },
  ]) {
    const res = makeRes()
    await handler({ body: { clients: [{ id: 'one', grants: [grant] }] }, user: { username: 'admin' } }, res)
    assert.equal(res.statusCode, 400, JSON.stringify(grant))
    assert.equal(writes, 0)
  }
})
