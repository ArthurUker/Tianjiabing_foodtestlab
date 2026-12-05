// /v1/stats 日期口径 · 数据库级集成回归（必须使用隔离测试库；未设环境变量则整体跳过）
//
// 历史：2026-09-16 线上故障 —— `/stats` 带 start/end 必 500，根因是 `text >= date` 无隐式转换。
// 2026-09-17 P0/P1 修复后锁定以下**不变量**（全部在隔离库用真实 SQL 验证）：
//   ① 日期参数不再 500；非法 → 400；start>end → 400；交集空 → 200 且 0 条。
//   ② 统计只在「授权可见全集」内进行：授权业务日期范围外的记录**不出现在任何字段中**
//      （含数量也不可推断 —— 授权外数量侧信道，P1-1）。
//   ③ 桶互斥且数学自洽：universe_total = scope_total + request_out_of_range_total + excluded_total（P1-2）。
//   ④ 无任何日期范围时，日期缺失/非法/日历不存在的记录**不得**进入 scope_total（防 `inRangeSql || TRUE` 回归）。
//   ⑤ 日历脏值（2026-02-30 / 2026-13-01 / 2026-00-10）不得被判为有效，也不得触发 500。
//   ⑥ oil 判定走显式枚举（未识别等级不得默认合格），与 lib/openApiScope.deriveConclusion 一致。
//
// 启用：
//   TEST_DATABASE_URL='postgresql://<provisioner 派生 role>:<pw>@127.0.0.1:<port>/<derived db>' TEST_DB_CONTEXT_FILE=<provisioner 输出> \
//     node --test tests/openapi/stats-date.integration.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { require, loadIsolation, assertIsolated as gateAssert, cleanupScoped } from '../_isolation.mjs'

const isoInfo = loadIsolation()
const TENANT = isoInfo.ok ? isoInfo.tenant('a') : null   // 派生租户（slot a；不再硬编码 school_review*）
const TENANT_CODE = TENANT ? TENANT.tenantCode : null
const TENANT_SCHEMA = TENANT ? TENANT.schema : null
const enabled = isoInfo.ok

if (!enabled) {
  test('/v1/stats 日期口径：[T02C] 未配置显式 TEST_DATABASE_URL + TEST_DB_CONTEXT_FILE → 拒绝（fail-closed，不再 skip）', () => {
    assert.fail(`[T02C-ISOLATION-REFUSED] code=${isoInfo.code || 'UNKNOWN'} reason=${isoInfo.reason || 'n/a'}；本套件只认显式 TEST_* 配置（不回落 DATABASE_URL / 业务 dotenv）`)
  })
}

if (enabled) {
  // 配置级门禁（F8）：解析连接串后校验**库名**（不是整串匹配）+ 专用测试 schema
  const iso = { url: isoInfo.url, db: isoInfo.db, schema: TENANT_SCHEMA }   // 共享门禁派生值
  const DB_NAME = iso.db

  // ⚠️ 安全要点：`lib/tenantClient.js` 的 baseDatabaseUrl() 读的是 **process.env.DATABASE_URL**
  // （不是传入的 prisma 实例）——测试进程若带着生产 DATABASE_URL，路由内的 createTenantClient
  // 会连到生产库。这里必须先把它指向隔离库，再创建任何客户端。
  process.env.DATABASE_URL = isoInfo.url

  const { PrismaClient } = require('@prisma/client')
  const { createOpenApiRoutes } = await import('../../routes/openApiRoutes.js')
  const { buildOpenRecord } = await import('../../lib/openApiScope.js')

  const prisma = new PrismaClient({ datasources: { db: { url: isoInfo.url } } })
  const tenant = new PrismaClient({ datasources: { db: { url: TENANT.urlWithSchema } } })

  /** 运行时安全断言（F8）：真实库名必须等于配置解析出的隔离库；租户客户端还需确认 current_schema。 */
  async function localAssert(client, label, expectSchema) {
    const res = await gateAssert(client, expectSchema || (String(label).includes('public') ? 'public' : TENANT_SCHEMA), label)
    const schema = res && res.identity ? res.identity.schema : null
    if (expectSchema) assert.equal(schema, expectSchema, `安全校验失败：${label} 的 current_schema 不是 ${expectSchema}`)
  }

  const CLIENT_ID = 'stats-test-client'
  // 固定数据集：6 条有效日期（含 oil 四种等级形态）+ 5 条日期脏数据
  const FIXTURES = [
    { code: 'RC-stats-1', type: 'oil', day: '2026-01-15', result: { colorLevel: '合格', tpmValue: '0.06' } },              // 已知合格 → pass
    { code: 'RC-stats-2', type: 'oil', day: '2026-01-31', result: { colorLevel: '不合格', tpmValue: '0.31' } },             // 已知不合格 → 不计入 pass
    { code: 'RC-stats-3', type: 'oil', day: '2026-02-01', result: { colorLevel: '警戒', tpmValue: '0.20' } },               // 授权范围外（授权 1 月时）
    { code: 'RC-stats-4', type: 'oil', day: '2026-01-25', result: { colorLevel: '深绿色', result: '合格' } },               // 未识别等级（unknown 非空）→ 不计入合格（P3-CONS-T01 口径修正；原"回退 result 文本"为 AUD-025 fail-open 残留）
    { code: 'RC-stats-5', type: 'tableware', day: '2026-01-20', result: { result: '合格 (<200)' } },
    { code: 'RC-stats-6', type: 'pathogen', day: '2026-01-10', result: { riskLevel: '无风险' } },
    { code: 'RC-stats-7', type: 'tableware', day: '2026-1-5', result: { result: '合格 (<200)' } },                          // 格式非法
    { code: 'RC-stats-8', type: 'tableware', day: '2026-02-30', result: { result: '合格 (<200)' } },                        // 日历不存在
    { code: 'RC-stats-9', type: 'tableware', day: '2026-13-01', result: { result: '合格 (<200)' } },                        // 月份非法
    { code: 'RC-stats-10', type: 'tableware', day: '2026-00-10', result: { result: '合格 (<200)' } },                       // 月份 00
    { code: 'RC-stats-11', type: 'tableware', day: null, result: { result: '不合格 (>500)' } },                             // 日期缺失
  ]
  const VALID_TOTAL = 6
  const INVALID_TOTAL = 5
  const TOTAL_ROWS = VALID_TOTAL + INVALID_TOTAL

  const res0 = () => ({
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this },
    json(b) { this.body = b; return this },
    setHeader() {},
  })

  function handlerOf(router, path) {
    for (const layer of router.stack) {
      if (layer.route && layer.route.path === path && layer.route.methods.get) {
        return layer.route.stack[layer.route.stack.length - 1].handle
      }
    }
    throw new Error(`未找到路由 ${path}`)
  }

  async function callGet(path, query) {
    const router = createOpenApiRoutes({ prisma })
    const res = res0()
    await handlerOf(router, path)({ openApi: { client: { id: CLIENT_ID }, credential: {} }, query }, res)
    return res
  }
  const callStats = (query) => callGet('/v1/stats', query)

  async function setGrant({ start = null, end = null, includeInspector } = {}) {
    const data = {
      start_date: start ? new Date(`${start}T00:00:00Z`) : null,
      end_date: end ? new Date(`${end}T00:00:00Z`) : null,
    }
    if (typeof includeInspector === 'boolean') data.include_inspector = includeInspector
    await prisma.openApiGrant.updateMany({
      where: { client_id: CLIENT_ID },
      data,
    })
  }

  test.before(async () => {
    await localAssert(prisma, 'public 客户端')
    await localAssert(tenant, '租户客户端', TENANT_SCHEMA)
    // B-5（P3-LIFECYCLE-CONTRACT-R7）：授权必须绑定**当前**学校实体与世代 —— 从 upsert 返回的 School 行读取
    //   id/generation（产品读时闸门不放宽：缺身份的历史 grant 一律 403，不由产品侧自动补值）。
    const schoolRow = await prisma.school.upsert({
      where: { code: TENANT_CODE },
      update: { status: 'active' },
      create: { code: TENANT_CODE, name: '回归测试学校', status: 'active' },
    })
    await prisma.openApiClient.upsert({
      where: { id: CLIENT_ID },
      update: {},
      create: { id: CLIENT_ID, name: 'stats 回归测试', status: 'active', ip_whitelist: [], rate_limit_per_min: 600 },
    })
    const identity = { school_id: schoolRow.id, school_generation: schoolRow.generation }
    const existing = await prisma.openApiGrant.findFirst({ where: { client_id: CLIENT_ID, school_code: TENANT_CODE } })
    if (!existing) {
      await prisma.openApiGrant.create({
        data: {
          client_id: CLIENT_ID, school_code: TENANT_CODE, status: 'active',
          visible_types: ['tableware', 'pesticide', 'oil', 'leanMeat', 'pathogen'],
          include_pathogen: true, include_inspector: false, scope_version: 1,
          ...identity,
        },
      })
    } else if (existing.school_id == null || existing.school_generation == null) {
      // 旧缺身份测试记录：**显式删除后重授**（不依赖产品读时补值/不放宽闸门；仅处置本测试 client 的记录）
      await prisma.openApiGrant.delete({ where: { id: existing.id } })
      await prisma.openApiGrant.create({
        data: {
          client_id: CLIENT_ID, school_code: TENANT_CODE, status: 'active',
          visible_types: ['tableware', 'pesticide', 'oil', 'leanMeat', 'pathogen'],
          include_pathogen: true, include_inspector: false, scope_version: 1,
          ...identity,
        },
      })
    } else if (existing.school_id !== schoolRow.id || Number(existing.school_generation) !== Number(schoolRow.generation)) {
      // 错实体/旧世代（同 code 重建后遗留）：显式重授到当前实体（等价于人工重新授权）
      await prisma.openApiGrant.update({
        where: { id: existing.id },
        data: { status: 'active', ...identity, revoked_at: null, revoked_reason: null },
      })
    }
    await tenant.user.upsert({
      where: { id: 'u-stats-test' },
      update: {},
      create: { id: 'u-stats-test', username: 'stats-test', password_hash: 'x', role: 'manager', full_name: '统计回归' },
    })
    await tenant.testRecord.deleteMany({ where: { record_code: { startsWith: 'RC-stats-' } } })
    for (const f of FIXTURES) {
      const sample = f.day === null
        ? { canteen: '回归食堂', inspector: '测试员' }
        : { testDate: f.day, canteen: '回归食堂', inspector: '测试员' }
      await tenant.testRecord.create({
        data: {
          record_code: f.code, test_type: f.type, test_name: f.type,
          sample_info: sample, result_data: f.result, status: 'completed', version: 1,
          created_by: 'u-stats-test',
        },
      })
    }
  })

  /* ───────── ⑦ B-5：grant 身份合同（缺身份/错实体/旧世代 → 403 + 隔离；恢复授权 → 200） ───────── */

  test('grant 身份：缺身份/错实体/旧世代 → 403 + 就地隔离；重授到当前实体 → 200（产品闸门不放宽）', async () => {
    const schoolRow = await prisma.school.findUnique({ where: { code: TENANT_CODE }, select: { id: true, generation: true } })
    assert.ok(schoolRow?.id, '前置：当前学校行存在（身份来源）')
    const grantRow = await prisma.openApiGrant.findFirst({ where: { client_id: CLIENT_ID, school_code: TENANT_CODE } })
    assert.ok(grantRow?.id, '前置：测试授权行存在')
    const good = { school_id: schoolRow.id, school_generation: schoolRow.generation }
    // 对外 HTTP 层统一以 SCHOOL_NOT_AUTHORIZED 拒绝（不向调用方泄露内部判定细节）；
    // 具体身份原因落在**隔离记录** revoked_reason（可审计）——下面对两者分别断言。
    const cases = [
      ['缺身份', { school_id: null, school_generation: null }, 'GRANT_IDENTITY_MISSING'],
      ['错实体', { school_id: 'sch-not-this-one', school_generation: good.school_generation }, 'GRANT_IDENTITY_MISMATCH'],
      ['旧世代', { school_id: good.school_id, school_generation: Number(good.school_generation) + 1 }, 'GRANT_IDENTITY_STALE_GENERATION'],
    ]
    try {
      for (const [label, identity, expectCode] of cases) {
        const pre = await prisma.openApiGrant.findUnique({ where: { id: grantRow.id } })
        await prisma.openApiGrant.update({
          where: { id: grantRow.id },
          data: { status: 'active', ...identity, revoked_at: null, revoked_reason: null },
        })
        const r = await callStats({ school_code: TENANT_CODE })
        assert.equal(r.statusCode, 403, `${label}：必须 403（实际 ${r.statusCode}），不得静默补值放行`)
        assert.equal(r.body.code, 'SCHOOL_NOT_AUTHORIZED', `${label}：对外统一拒绝码（不区分具体身份缺陷）`)
        assert.match(String(r.body.error || ''), new RegExp(expectCode), `${label}：错误说明须可解释且与隔离记录同因`)
        assert.equal(r.body.data, undefined, `${label}：拒绝时不得返回任何统计（含数量侧信道）`)
        const after = await prisma.openApiGrant.findUnique({ where: { id: grantRow.id } })
        assert.equal(after.status, 'disabled', `${label}：必须就地隔离（禁用授权）`)
        assert.match(String(after.revoked_reason), new RegExp(expectCode), `${label}：隔离原因可追溯`)
        assert.equal(Number(after.scope_version), Number(pre.scope_version) + 1, `${label}：隔离须 bump scope_version（旧游标失效）`)
        assert.ok(after.revoked_at != null, `${label}：隔离须记录时间`)
      }
    } finally {
      // 恢复：显式重授到**当前**学校实体（测试记录，非产品自动补值）
      await prisma.openApiGrant.update({
        where: { id: grantRow.id },
        data: { status: 'active', ...good, revoked_at: null, revoked_reason: null },
      })
    }
    const restored = await prisma.openApiGrant.findUnique({ where: { id: grantRow.id } })
    assert.equal(restored.status, 'active')
    assert.equal(restored.school_id, good.school_id)
    assert.equal(Number(restored.school_generation), Number(good.school_generation))
    const ok = await callStats({ school_code: TENANT_CODE, start: '2026-01-01', end: '2026-12-31' })
    assert.equal(ok.statusCode, 200, '重授到当前实体后必须 200（有效授权路径保持可用）')
    assert.ok(ok.body.data.total >= 0)
  })

  test.after(async () => {
    await tenant.testRecord.deleteMany({ where: { record_code: { startsWith: 'RC-stats-' } } })
    await setGrant({})
    await prisma.$disconnect()
  })

  /* ───────── ① 复现修复点：带日期不再 500 ───────── */

  test('start+end（远期空结果）返回 200 且为 0 条，不再 500', async () => {
    const r = await callStats({ school_code: TENANT_CODE, start: '2099-01-01', end: '2099-01-02' })
    assert.equal(r.statusCode, 200, `期望 200，实际 ${r.statusCode}（旧实现此处 500: operator does not exist: text >= date）`)
    assert.equal(r.body.data.total, 0)
    assert.equal(r.body.data.pass_rate, null, '分母为 0 时必须返回 null，不得返回 0')
    assert.equal(r.body.data.request_out_of_range_total, VALID_TOTAL, '有效日期记录全部落在请求范围外')
    assert.equal(r.body.data.universe_total, TOTAL_ROWS, '全集 = scope + 请求范围外 + 排除')
  })

  test('仅 start / 仅 end / 同一天（闭区间）均可正常返回', async () => {
    const a = await callStats({ school_code: TENANT_CODE, start: '2026-01-16' })
    assert.equal(a.statusCode, 200)
    assert.equal(a.body.data.scope_total, 4, '01-20 / 01-25 / 01-31 / 02-01')

    const b = await callStats({ school_code: TENANT_CODE, end: '2026-01-15' })
    assert.equal(b.statusCode, 200)
    assert.equal(b.body.data.scope_total, 2, '01-10 / 01-15')

    const c = await callStats({ school_code: TENANT_CODE, start: '2026-01-31', end: '2026-01-31' })
    assert.equal(c.body.data.scope_total, 1, '上边界当天必须计入（闭区间）')
    assert.equal(c.body.data.pass_count, 0, 'colorLevel=不合格 不计入 pass')
  })

  test('非法日期 → 400（可解释），不再是 500；start>end → 400', async () => {
    for (const [q, code] of [
      [{ start: 'abc' }, 'INVALID_START'],
      [{ start: '2026-02-30' }, 'INVALID_START'],
      [{ end: '2026-13-01' }, 'INVALID_END'],
      [{ start: '2026/01/15' }, 'INVALID_START'],
    ]) {
      const r = await callStats({ school_code: TENANT_CODE, ...q })
      assert.equal(r.statusCode, 400, `${JSON.stringify(q)} 应 400`)
      assert.equal(r.body.code, code)
    }
    const bad = await callStats({ school_code: TENANT_CODE, start: '2026-02-01', end: '2026-01-01' })
    assert.equal(bad.statusCode, 400)
    assert.equal(bad.body.code, 'INVALID_RANGE')
  })

  /* ───────── ③④⑤ 集合互斥 / 无范围不得双计 / 日历脏值 ───────── */

  test('无任何日期参数：scope_total 只含日期合法的记录（防 inRangeSql||TRUE 双计回归）', async () => {
    const r = await callStats({ school_code: TENANT_CODE })
    const d = r.body.data
    assert.equal(d.scope_total, VALID_TOTAL, `scope_total 必须是 ${VALID_TOTAL}（6 条有效日期），而不是全部 ${TOTAL_ROWS} 行`)
    assert.equal(d.request_out_of_range_total, 0, '未限定请求范围 → 不存在"请求范围外"')
    assert.equal(d.excluded_total, INVALID_TOTAL, '日期缺失/格式非法/日历不存在 = 5')
    assert.equal(d.universe_total, TOTAL_ROWS, '恒等式：6 + 0 + 5 = 11')
    assert.equal(d.included_total, d.scope_total)
    assert.equal(d.pass_rate_detail.denominator, d.scope_total)
    // 桶互斥：excluded 的记录不得出现在 scope_total 里
    assert.equal(d.scope_total + d.request_out_of_range_total + d.excluded_total, d.universe_total)
  })

  test('日历脏值（2026-02-30/13-01/00-10）不被判为有效，且不触发 500', async () => {
    const r = await callStats({ school_code: TENANT_CODE })
    assert.equal(r.statusCode, 200)
    const d = r.body.data
    assert.equal(d.excluded_total, INVALID_TOTAL)
    assert.equal(d.excluded[0].count, INVALID_TOTAL)
    assert.match(d.excluded[0].label, /日历不存在|格式非法/)
    // 逐条确认：这 4 条脏日期既不在 scope_total，也不在 request_out_of_range_total
    assert.ok(d.scope_total === VALID_TOTAL && d.request_out_of_range_total === 0)
  })

  test('投影侧：日历脏值的 test_date 必须为 null（不得当作正常日期下发）', async () => {
    const rows = await tenant.$queryRawUnsafe(
      `SELECT "sample_info" FROM "${TENANT_SCHEMA}"."TestRecord" WHERE "record_code" IN ('RC-stats-8','RC-stats-9','RC-stats-7')`,
    )
    const grant = { visible_types: ['tableware'], include_inspector: false, scope_version: 1 }
    for (const row of rows) {
      const out = buildOpenRecord({ id: 'x', record_code: 'x', test_type: 'tableware', sample_info: row.sample_info, result_data: {}, status: 'completed', version: 1 }, grant, { schoolCode: TENANT_CODE })
      assert.equal(out.test_date, null, '日历不存在/格式非法的 testDate 不得作为 test_date 下发')
    }
  })

  test('oil 判定走显式枚举：已知等级按裁定，未识别等级不计入合格（不得默认合格/回退 result）', async () => {
    const r = await callStats({ school_code: TENANT_CODE, start: '2026-01-15', end: '2026-01-31' })
    assert.equal(r.statusCode, 200)
    const oil = r.body.data.by_type.find((t) => t.test_type === 'oil')
    assert.ok(oil, '应包含 oil 分型')
    assert.equal(oil.scope_total, 3, '01-15 合格 / 01-25 深绿色+result合格 / 01-31 不合格')
    // P3-CONS-T01（总控裁决 P3-PARALLEL-R1_REVIEW.md / U1）：/v1/stats 的 oil 分支改调
    // lib/conclusionVerdict.oilVerdictSql() 同一判定源后，未识别非空等级（深绿色）→ unknown，
    // 不再经 result 文本回退为合格 → pass 2→1（按本次实测修正；RC-stats-4 即该场景）。
    assert.equal(oil.pass_count, 1, '仅 01-15 合格计入 pass；01-25 深绿色（unknown）与 01-31 不合格均不计入')
  })

  /* ───────── ② 授权边界：授权范围外的记录数量不可推断（P1-1） ───────── */

  test('Test F：授权日期范围外的记录数量变化，不得影响任何返回值', async () => {
    await setGrant({ start: '2026-01-01', end: '2026-01-31' })
    try {
      const baseline = await callStats({ school_code: TENANT_CODE })
      assert.equal(baseline.statusCode, 200)
      const b = baseline.body.data
      assert.equal(b.universe_total, 5, '授权 1 月内有效日期记录 = 5（02-01 在授权外）')
      assert.equal(b.scope_total, 5)
      assert.equal(b.request_out_of_range_total, 0)
      assert.equal(b.excluded_total, 0, '授权带日期范围时，无法归属的脏日期不计入任何字段')

      // 注入 999 条授权范围外（2025-06）的记录
      const tpl = FIXTURES[0]
      const vals = []
      for (let i = 0; i < 999; i++) {
        vals.push(`('out-${i}','RC-stats-out-${i}','oil','oil','{"testDate":"2025-06-01","canteen":"范围外","inspector":"测试员"}'::jsonb,'{"colorLevel":"合格"}'::jsonb,'completed',1,'u-stats-test',now(),now())`)
      }
      await tenant.$executeRawUnsafe(
        `INSERT INTO "${TENANT_SCHEMA}"."TestRecord" ("id","record_code","test_type","test_name","sample_info","result_data","status","version","created_by","created_at","updated_at") VALUES ${vals.join(',')}`,
      )
      const after = await callStats({ school_code: TENANT_CODE })
      const a = after.body.data
      for (const k of ['universe_total', 'scope_total', 'included_total', 'request_out_of_range_total', 'excluded_total', 'total', 'pass_count', 'pass_rate']) {
        assert.equal(a[k], b[k], `授权外记录不得影响 ${k}（该字段会形成授权外数量侧信道）`)
      }
      assert.deepEqual(a.by_type, b.by_type, 'by_type 也不得受影响')
      assert.equal(a.range.grant.start, '2026-01-01')

      await tenant.testRecord.deleteMany({ where: { record_code: { startsWith: 'RC-stats-out-' } } })
      const restored = await callStats({ school_code: TENANT_CODE })
      assert.equal(restored.body.data.universe_total, 5)
    } finally {
      await setGrant({})
    }
  })

  test('授权范围 ∩ 请求范围：请求不得越权扩大；交集空 → 200 且 0 条', async () => {
    await setGrant({ start: '2026-01-01', end: '2026-01-31' })
    try {
      const narrowed = await callStats({ school_code: TENANT_CODE, start: '2026-01-16', end: '2026-02-28' })
      assert.equal(narrowed.statusCode, 200)
      assert.equal(narrowed.body.data.range.effective.start, '2026-01-16', '取较晚者')
      assert.equal(narrowed.body.data.range.effective.end, '2026-01-31', '不得越过授权上界')
      assert.equal(narrowed.body.data.scope_total, 3, '01-20 / 01-25 / 01-31')
      assert.equal(narrowed.body.data.request_out_of_range_total, 2, '01-10 / 01-15 在授权内但超出请求')
      assert.equal(narrowed.body.data.universe_total, 5)
      assert.equal(narrowed.body.data.range.authorization_boundary !== undefined, true, '必须显式声明授权边界语义')

      const empty = await callStats({ school_code: TENANT_CODE, start: '2026-03-01', end: '2026-03-31' })
      assert.equal(empty.statusCode, 200, '交集为空是合法请求')
      assert.equal(empty.body.data.scope_total, 0)
      assert.equal(empty.body.data.pass_rate, null)
      assert.equal(empty.body.data.range.empty, true)
      assert.equal(empty.body.data.request_out_of_range_total, 5, '授权内记录都超出请求范围（仍是授权内数据，可返回）')
      assert.equal(empty.body.data.universe_total, 5)
    } finally {
      await setGrant({})
    }
  })

  test('Test G：桶互斥与 by_type 汇总一致（含授权范围场景）', async () => {
    await setGrant({ start: '2026-01-01', end: '2026-01-31' })
    try {
      const r = await callStats({ school_code: TENANT_CODE, start: '2026-01-16', end: '2026-01-20' })
      const d = r.body.data
      assert.equal(d.universe_total, d.scope_total + d.request_out_of_range_total + d.excluded_total)
      const sum = (k) => d.by_type.reduce((s, t) => s + t[k], 0)
      for (const k of ['scope_total', 'included_total', 'universe_total', 'excluded_total', 'request_out_of_range_total', 'pass_count']) {
        assert.equal(sum(k), d[k], `by_type 汇总 ${k} 必须等于顶层 ${k}`)
      }
      // 每个分型的桶也必须互斥
      for (const t of d.by_type) {
        assert.equal(t.universe_total, t.scope_total + t.request_out_of_range_total + t.excluded_total, `${t.test_type} 桶不自洽`)
      }
    } finally {
      await setGrant({})
    }
  })

  /* ───────── 其他 ───────── */

  test('接受 ISO8601 日期时间（取日期部分）', async () => {
    const r = await callStats({ school_code: TENANT_CODE, start: '2026-01-15T10:00:00+08:00', end: '2026-01-20T23:59:59+08:00' })
    assert.equal(r.statusCode, 200)
    assert.equal(r.body.data.scope_total, 2, '2026-01-15 与 2026-01-20')
  })

  test('时区无关：业务日期按文本比较，会话时区改变不改变结果', async () => {
    const sql = `SELECT count(*)::int AS n FROM "${TENANT_SCHEMA}"."TestRecord"
                 WHERE substring(COALESCE("sample_info"->>'testDate','') from 1 for 10) >= '2026-01-16'
                   AND substring(COALESCE("sample_info"->>'testDate','') from 1 for 10) <= '2026-01-20'
                   AND substring(COALESCE("sample_info"->>'testDate','') from 1 for 10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`
    const utc = await tenant.$transaction([tenant.$executeRawUnsafe(`SET TIME ZONE 'UTC'`), tenant.$queryRawUnsafe(sql)])
    const sh = await tenant.$transaction([tenant.$executeRawUnsafe(`SET TIME ZONE 'Asia/Shanghai'`), tenant.$queryRawUnsafe(sql)])
    assert.equal(Number(utc[1][0].n), Number(sh[1][0].n))
    assert.equal(Number(utc[1][0].n), 1)
  })

  test('同源缺陷已修：授权带日期范围时 /test-records 与 /sync/manifest 不再 500 且只返回授权范围内记录', async () => {
    await setGrant({ start: '2026-01-01', end: '2026-01-31' })
    try {
      const q = { school_code: TENANT_CODE, limit: '10' }
      const records = await callGet('/v1/test-records', q)
      assert.equal(records.statusCode, 200)
      assert.equal(records.body.data.count, 5, '授权 1 月内 5 条有效日期记录（02-01 与脏日期除外）')
      const manifest = await callGet('/v1/sync/manifest', { school_code: TENANT_CODE, detail: '1' })
      assert.equal(manifest.statusCode, 200)
      assert.equal(manifest.body.data.total, 5)
    } finally {
      await setGrant({})
    }
  })

  /* ───────── 2026-11-20 全量修复回归：test_type / 分布 / 零填充 / 日期窗口 / 状态过滤 / 游标签名 ───────── */

  test('F-01：/stats?test_type= 只统计该类型；未知/空串 400，已知未授权 403', async () => {
    const r = await callStats({ school_code: TENANT_CODE, test_type: 'oil' })
    assert.equal(r.statusCode, 200)
    const d = r.body.data
    assert.equal(d.test_type_filter, 'oil')
    assert.equal(d.by_type.length, 1, 'by_type 只含请求类型')
    assert.equal(d.by_type[0].test_type, 'oil')
    assert.equal(d.scope_total, 4, 'oil 有效日期记录 4 条（01-15/01-25/01-31/02-01）')
    assert.equal(d.total, d.scope_total)

    const bad = await callStats({ school_code: TENANT_CODE, test_type: 'nope' })
    assert.equal(bad.statusCode, 400)
    assert.equal(bad.body.code, 'INVALID_TEST_TYPE')
    const empty = await callStats({ school_code: TENANT_CODE, test_type: '' })
    assert.equal(empty.statusCode, 400)
    assert.equal(empty.body.code, 'INVALID_TEST_TYPE')

    const g = await prisma.openApiGrant.findFirst({ where: { client_id: CLIENT_ID, school_code: TENANT_CODE } })
    await prisma.openApiGrant.update({ where: { id: g.id }, data: { visible_types: ['tableware', 'pesticide', 'oil', 'leanMeat'] } })
    try {
      const deny = await callStats({ school_code: TENANT_CODE, test_type: 'pathogen' })
      assert.equal(deny.statusCode, 403, '已知但未授权必须 403（不得静默忽略）')
      assert.equal(deny.body.code, 'TYPE_NOT_AUTHORIZED')
    } finally {
      await prisma.openApiGrant.update({ where: { id: g.id }, data: { visible_types: ['tableware', 'pesticide', 'oil', 'leanMeat', 'pathogen'] } })
    }
  })

  test('F-03：conclusion_distribution 与明细同源，四项之和 = scope_total；by_type 覆盖 0 条类型', async () => {
    const r = await callStats({ school_code: TENANT_CODE })
    const d = r.body.data
    const c = d.conclusion_distribution
    assert.deepEqual(Object.keys(c).sort(), ['fail', 'pass', 'unknown', 'warning'])
    assert.equal(c.pass + c.fail + c.warning + c.unknown, d.scope_total, '分布必须可加总到分母')
    assert.equal(c.pass, 4, '01-15 合格 / 02-01 警戒 / 01-20 餐具合格 / 01-10 病原体无风险')
    assert.equal(c.fail, 1, '01-31 oil 不合格')
    assert.equal(c.unknown, 1, '01-25 深绿色未识别等级 → unknown')
    const lean = d.by_type.find((t) => t.test_type === 'leanMeat')
    assert.ok(lean, 'by_type 必须包含 0 条记录的授权类型')
    assert.equal(lean.scope_total, 0)
    assert.equal(lean.pass_rate, null)
  })

  test('F-02：/test-records 支持 start/end（业务日期窗口）并回显；非法 → 400', async () => {
    const r = await callGet('/v1/test-records', { school_code: TENANT_CODE, start: '2026-01-16', end: '2026-01-31', limit: '10' })
    assert.equal(r.statusCode, 200)
    assert.equal(r.body.data.count, 3, '窗口内 01-20 / 01-25 / 01-31')
    assert.equal(r.body.data.start, '2026-01-16', '必须回显生效窗口')
    assert.equal(r.body.data.end, '2026-01-31')

    for (const [q, code] of [
      [{ start: 'abc' }, 'INVALID_START'],
      [{ end: '2026-13-01' }, 'INVALID_END'],
      [{ start: '2026-02-01', end: '2026-01-01' }, 'INVALID_RANGE'],
    ]) {
      const bad = await callGet('/v1/test-records', { school_code: TENANT_CODE, ...q })
      assert.equal(bad.statusCode, 400, JSON.stringify(q))
      assert.equal(bad.body.code, code, JSON.stringify(q))
    }
  })

  test('S-07/N-07：limit 小数向下取整、负数按 1；test_type 未知 → 400', async () => {
    const a = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '3.9' })
    assert.equal(a.statusCode, 200)
    assert.equal(a.body.data.count, 3, '小数向下取整为 3')
    const b = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '-5' })
    assert.equal(b.statusCode, 200)
    assert.equal(b.body.data.count, 1, '负数按 1 处理')
    const c = await callGet('/v1/test-records', { school_code: TENANT_CODE, test_type: 'zzz' })
    assert.equal(c.statusCode, 400)
    assert.equal(c.body.code, 'INVALID_TEST_TYPE')
  })

  test('N-10：pending 记录不进入 test-records / manifest / stats', async () => {
    const before = (await callGet('/v1/sync/manifest', { school_code: TENANT_CODE })).body.data.total
    await tenant.testRecord.create({
      data: {
        record_code: 'RC-stats-pending', test_type: 'tableware', test_name: 'tableware',
        sample_info: { testDate: '2026-01-22', canteen: '回归食堂', inspector: '测试员' },
        result_data: { result: '合格 (<200)' }, status: 'pending', version: 1, created_by: 'u-stats-test',
      },
    })
    try {
      const records = await callGet('/v1/test-records', { school_code: TENANT_CODE, start: '2026-01-22', end: '2026-01-22', limit: '10' })
      assert.equal(records.body.data.count, 0, 'pending 不得下发')
      const manifest = await callGet('/v1/sync/manifest', { school_code: TENANT_CODE })
      assert.equal(manifest.body.data.total, before, 'pending 不计入清单')
      const stats = await callStats({ school_code: TENANT_CODE, start: '2026-01-22', end: '2026-01-22' })
      assert.equal(stats.body.data.scope_total, 0, 'pending 不进入统计')
    } finally {
      await tenant.testRecord.deleteMany({ where: { record_code: 'RC-stats-pending' } })
    }
  })

  test('S-04/F-02：游标签名与筛选绑定——篡改 → 409、换业务日期复用 → 400', async () => {
    const prev = process.env.OPEN_API_CURSOR_SECRET
    process.env.OPEN_API_CURSOR_SECRET = 'integration-cursor-secret'
    try {
      const p1 = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '2' })
      assert.equal(p1.statusCode, 200)
      assert.equal(p1.body.data.has_more, true)
      const cur = p1.body.data.next_cursor
      assert.ok(cur.includes('.'), 'v3 游标必须带签名段')

      const p2 = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '2', cursor: cur })
      assert.equal(p2.statusCode, 200, '同条件续页必须可用')

      const [b64, sig] = cur.split('.')
      const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'))
      payload.u = '2099-01-01T00:00:00.000Z'
      const forged = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') + '.' + sig
      const bad = await callGet('/v1/test-records', { school_code: TENANT_CODE, cursor: forged })
      assert.equal(bad.statusCode, 409, '伪造水位必须被签名拦截')
      assert.equal(bad.body.code, 'SCOPE_CHANGED')

      const mismatch = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '2', cursor: cur, start: '2026-01-01' })
      assert.equal(mismatch.statusCode, 400, '换业务日期后复用游标必须拒绝')
      assert.equal(mismatch.body.code, 'CURSOR_FILTER_MISMATCH')
    } finally {
      if (prev === undefined) delete process.env.OPEN_API_CURSOR_SECRET
      else process.env.OPEN_API_CURSOR_SECRET = prev
    }
  })

  test('K-03：limit=0 / 00 回退默认 100（不是 1）', async () => {
    const z = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '0' })
    assert.equal(z.statusCode, 200)
    assert.ok(z.body.data.count > 1, 'limit=0 应按默认 100，而不是夹到 1')
    const zz = await callGet('/v1/test-records', { school_code: TENANT_CODE, limit: '00' })
    assert.equal(zz.body.data.count, z.body.data.count, 'limit=00 与 0 同义')
  })

  test('K-04：pass_count 为最终结论口径，metric_pass_count 保留旧指标口径', async () => {
    const r = await callStats({ school_code: TENANT_CODE })
    const d = r.body.data
    assert.equal(d.pass_count, d.conclusion_distribution.pass, '主指标必须与 conclusion 分布一致')
    assert.equal(typeof d.metric_pass_count, 'number', '必须保留旧指标口径')
    assert.equal(d.metric_basis, 'conclusion')
    assert.equal(d.legacy_metric_basis, 'stored_current_result')
    for (const t of d.by_type) {
      assert.equal(t.pass_count, t.conclusion_distribution.pass, `${t.test_type} 的 by_type 主指标必须与结论一致`)
    }
  })

  test('K-04 复检口径：复检不合格但 riskLevel=无风险 → 主指标不计合格，旧指标仍计', async () => {
    await tenant.testRecord.create({ data: {
      record_code: 'RC-stats-recheck-fail', test_type: 'pathogen', test_name: 'pathogen',
      sample_info: { testDate: '2026-01-18', canteen: '回归食堂', inspector: '测试员' },
      result_data: { riskLevel: '无风险', finalStatus: '复检不合格', recheckReports: [{ id: 1, isPassed: false }] },
      status: 'completed', version: 1, created_by: 'u-stats-test',
    } })
    try {
      const r = await callStats({ school_code: TENANT_CODE })
      const d = r.body.data
      assert.equal(d.pass_count, d.conclusion_distribution.pass, '主指标必须与结论分布一致')
      assert.ok(d.metric_pass_count > d.pass_count, '旧指标口径应把该条算作合格（复检不合格被算合格）')
    } finally {
      await tenant.testRecord.deleteMany({ where: { record_code: 'RC-stats-recheck-fail' } })
    }
  })

  test('姓名开关：include_inspector 统一控制顶层与复检内姓名', async () => {
    await tenant.testRecord.create({ data: {
      record_code: 'RC-stats-name', test_type: 'pathogen', test_name: 'pathogen',
      sample_info: { testDate: '2026-01-18', canteen: '回归食堂', inspector: '检测员甲' },
      result_data: { riskLevel: '无风险', recheckReports: [{ id: 1, isPassed: true, inspector: '复检员乙', prevInspector: '上一轮丙' }] },
      status: 'completed', version: 1, created_by: 'u-stats-test',
    } })
    try {
      await setGrant({ includeInspector: true })
      const on = await callGet('/v1/test-records', { school_code: TENANT_CODE, start: '2026-01-18', end: '2026-01-18', limit: '10' })
      const recOn = (on.body.data.items || []).find((x) => x.record_code === 'RC-stats-name')
      assert.ok(recOn, '应能取到姓名测试记录')
      assert.equal(recOn.inspector, '检测员甲', '开启时顶层 inspector 下发')
      assert.equal(recOn.result.recheckReports[0].inspector, '复检员乙', '开启时复检 inspector 下发')
      assert.equal(recOn.result.recheckReports[0].prevInspector, '上一轮丙', '开启时 prevInspector 下发')

      await setGrant({ includeInspector: false })
      const off = await callGet('/v1/test-records', { school_code: TENANT_CODE, start: '2026-01-18', end: '2026-01-18', limit: '10' })
      const recOff = (off.body.data.items || []).find((x) => x.record_code === 'RC-stats-name')
      assert.equal(recOff.inspector, undefined, '关闭时顶层 inspector 不下发')
      assert.equal(recOff.result.recheckReports[0].inspector, undefined, '关闭时复检 inspector 不下发')
      assert.equal(recOff.result.recheckReports[0].prevInspector, undefined, '关闭时 prevInspector 不下发')
    } finally {
      await setGrant({ includeInspector: false })
      await tenant.testRecord.deleteMany({ where: { record_code: 'RC-stats-name' } })
    }
  })
}
