// openApiRoutes.js — 开放接口（第三方只读数据拉取）
//
// 挂载：server.js `app.use('/api/open', openApiRoutes)`，认证走 createOpenApiAuth
// （API Key，见 middleware/openApiAuth.js），**不经过人类 JWT / req.db**。
//
// 端点（全部只读，无任何写入路径）：
//   GET /api/open/v1/ping                      — 连通性 + 服务器时间（接入自检、时钟对齐）
//   GET /api/open/v1/profile                   — 当前 Key 的身份与授权范围（含 scope_version）
//   GET /api/open/v1/schools                   — 授权范围内的学校列表
//   GET /api/open/v1/dict?school_code=         — 字典：开放类型 / 食堂列表 / 结论枚举
//   GET /api/open/v1/test-records?...          — 检测记录**增量拉取**（游标分页）
//   GET /api/open/v1/sync/manifest?...         — 全量清单（对账/删除感知：本地有、清单无 = 已删除）
//   GET /api/open/v1/stats?...                 — 合格率统计（对账用，口径同员工端 /api/test-records/stats）
//
// 同步协议（与对接文档一致）：
//   ① 每轮同步先调 manifest（默认只回 total+digest），digest 一致即结束；
//   ② digest 变化 → detail=1 拉全量清单，本地 diff 出「新增/变更/删除」；
//   ③ 变更明细用 test-records 的游标增量拉取（游标内含授权指纹，授权变更必然 409 → 重新同步）；
//   ④ 游标水位基于 (updated_at, id)：**不用 created_at**（历史导入数据的 created_at 是业务日期）。
//
// 安全边界：school_code 必须命中该对接方的 grant（active），否则 403；类型必须命中 grant 白名单。

import express from 'express'
import { createOpenApiAuth } from '../middleware/openApiAuth.js'
import { createTenantClient, schemaNameOf, isValidSchoolCode, assertSafeSchemaName } from '../lib/tenantClient.js'
// P3-LIFECYCLE-AB-R3（M1）：grant 身份读时 fail-closed（缺失/错配/世代过期/孤儿 ⇒ 403 + 就地隔离）
import { classifyGrantIdentity, quarantineGrant } from '../lib/openApiGrantIdentity.js'
import {
  resolveGrantTypes,
  grantAllowsType,
  grantDateRange,
  grantDateSqlClause,
  buildOpenRecord,
  encodeCursor,
  decodeCursor,
  computeManifestDigest,
  computeFiltersFingerprint,
  computeProjectionFingerprint,
  recordChangeToken,
  CURRENT_CURSOR_VERSION,
  toIsoShanghai,
  BUSINESS_DATE_TEXT_EXPR,
  businessDateValidSql,
  parseDayParam,
  maxDay,
  minDay,
  deriveConclusion,
} from '../lib/openApiScope.js'
import { DEFAULT_OPEN_TYPES } from '../lib/openApiScope.js'
// 已知检测类型全集：用于区分「未知类型（400）」与「已知但未授权（403）」
import { RECORD_ROUTE_TYPES } from '../lib/recordNormalize.js'
import { OPEN_API_CONTRACT_VERSION, listFieldDescriptors, buildSyntheticSamples, extractCustomFieldMeta, buildAllowedResultKeyMap, allowedKeysFingerprint } from '../lib/openApiFieldSchema.js'
// 餐具记录级结论规则（与员工端统计、对外明细同一条规则，定义见 lib/tablewareVerdict.js）
import { TABLEWARE_PASS_SQL } from '../lib/tablewareVerdict.js'
// P3-CONS-T01（总控裁决 U1，P3-PARALLEL-R1_REVIEW.md）：oil 结论判定收敛到唯一事实源
// lib/conclusionVerdict.js（四出口同源）；本文件的 oil 统计分支不再内联 CASE。
import { oilVerdictSql } from '../lib/conclusionVerdict.js'

const TAG = '[openApiRoutes]'
const MAX_PAGE_SIZE = 200
const DEFAULT_PAGE_SIZE = 100
const MANIFEST_ITEM_CAP = 20000   // 单校清单条数上限（超出需改分页，见对接文档阈值说明）

const CONCLUSION_ENUM = [
  { code: 'pass', label: '合格' },
  { code: 'fail', label: '不合格' },
  { code: 'warning', label: '警戒' },
  { code: 'unknown', label: '未判定' },
]

/**
 * 把 Date 转成「UTC 墙钟字符串」（'YYYY-MM-DD HH:mm:ss.SSS'），用于与 `timestamp`(无时区) 列比较。
 *
 * ⚠️ 必须这样传：TestRecord.updated_at 是 `timestamp without time zone`，Prisma 写入/读出的是
 * UTC 墙钟值（读回为 Date 时按 UTC 解释）。若直接把 JS Date 作为 SQL 参数绑定，PostgreSQL 会
 * 按 timestamptz 语义与会话时区（生产为 Asia/Shanghai）比较，等于把列值整体 +8h，
 * 造成 `updated_at > 水位` 每页跳过 8 小时窗口的数据（2026-09-15 实测：1129 条只翻出 407 条）。
 * 传无时区字符串 + `::timestamp` 强转即可消除该偏移。
 */
function toUtcWallClock(d) {
  const dt = d instanceof Date ? d : new Date(d)
  if (Number.isNaN(dt.getTime())) return null
  return dt.toISOString().slice(0, 23).replace('T', ' ')
}

function ok(res, data) {
  return res.json({ code: 0, data: { ...data, server_time: toIsoShanghai(new Date()) } })
}

function fail(res, status, code, message) {
  return res.status(status).json({ code, error: message, server_time: toIsoShanghai(new Date()) })
}

/**
 * 把日期范围翻译成 SQL 条件（业务检测日期，取 sample_info.testDate 前 10 位）。
 *
 * ⚠️ 只做**文本比较**，绝不与 `::date` 混用：业务日期在库内是文本，PostgreSQL 没有 text→date
 * 隐式转换，`substring(...) >= $N::date` 会直接报 `operator does not exist: text >= date`（2026-09-16 线上 500 根因）。
 * 比较前先过合法性正则，避免 `2026-1-1` 这类脏值被字典序误判入范围。
 *
 * @param {{start?:string|null, end?:string|null}} range 已归一的 YYYY-MM-DD（null = 不限）
 * @param {Array} params 参数数组（原地追加）
 * @returns {string} 以 ' AND ' 开头的 SQL 片段（无范围时为空串）
 */
function dateRangeClause(range, params) {
  const parts = []
  const valid = businessDateValidSql()
  if (range?.start) {
    params.push(range.start)
    parts.push(`(${valid} AND ${BUSINESS_DATE_TEXT_EXPR} >= $${params.length})`)
  }
  if (range?.end) {
    params.push(range.end)
    parts.push(`(${valid} AND ${BUSINESS_DATE_TEXT_EXPR} <= $${params.length})`)
  }
  return parts.length ? ` AND ${parts.join(' AND ')}` : ''
}

/** 授权范围（grant.start_date/end_date）对应的 SQL 条件。 */
function dateClause(grant, params) {
  return grantDateSqlClause(grant, params)
}

/** 授权范围 ∩ 请求范围（两者都可为 null = 不限）。 */
function effectiveDateRange(grant, query = {}) {
  const g = grantDateRange(grant)
  const s = parseDayParam(query.start)
  const e = parseDayParam(query.end)
  if (!s.ok) return { ok: false, code: 'INVALID_START', message: `start 参数非法：${s.message}` }
  if (!e.ok) return { ok: false, code: 'INVALID_END', message: `end 参数非法：${e.message}` }
  if (s.day && e.day && s.day > e.day) {
    return { ok: false, code: 'INVALID_RANGE', message: `start(${s.day}) 不能晚于 end(${e.day})` }
  }
  return {
    ok: true,
    requested: { start: s.day, end: e.day },
    grantRange: g,
    effective: { start: maxDay(s.day, g.start), end: minDay(e.day, g.end) },
  }
}

export function createOpenApiRoutes({ prisma }) {
  const router = express.Router()
  const openApiAuth = createOpenApiAuth({ prisma })

  // ── 认证：所有 /v1/* 均需有效 API Key ──
  router.use('/v1', openApiAuth)

  /** 读取某个对接方的全部授权（含已停用，便于 profile 展示）。 */
  async function loadGrants(clientId) {
    const rows = await prisma.openApiGrant.findMany({
      where: { client_id: clientId },
      orderBy: { school_code: 'asc' },
    })
    const map = new Map()
    for (const g of rows) map.set(g.school_code, g)
    return map
  }

  /** 校验 school_code：格式合法 + 命中 active grant + **grant 身份一致**（M1）。返回 { grant, schema, school }。 */
  async function resolveSchool(req, res, schoolCode) {
    const code = String(schoolCode || '').trim()
    if (!isValidSchoolCode(code)) {
      fail(res, 400, 'INVALID_SCHOOL_CODE', 'school_code 格式非法')
      return null
    }
    const grants = await loadGrants(req.openApi.client.id)
    const grant = grants.get(code)
    if (!grant || grant.status !== 'active') {
      fail(res, 403, 'SCHOOL_NOT_AUTHORIZED', `未授权访问学校 ${code}`)
      return null
    }
    const school = await prisma.school.findUnique({
      where: { code },
      select: { id: true, code: true, name: true, short_name: true, status: true, generation: true },
    })
    // M1：grant 身份 fail-closed（身份缺失/错配/世代过期/孤儿 ⇒ 拒绝；隔离写失败仍拒绝）
    const identity = classifyGrantIdentity(grant, school)
    if (!identity.ok) {
      await quarantineGrant(prisma, grant, identity.code, identity.detail)
      fail(res, 403, 'SCHOOL_NOT_AUTHORIZED', `授权身份校验失败（${identity.code}）`)
      return null
    }
    if (!school || school.status !== 'active') {
      fail(res, 404, 'SCHOOL_NOT_FOUND', '学校不存在或已停用')
      return null
    }
    const schema = schemaNameOf(code)
    assertSafeSchemaName(schema)
    return { grant, schema, school }
  }

  /**
   * 与字段字典**同源**的下发白名单（按类型）：未登记的 `result.*` 键不下发。
   * 学校自定义字段取自 SchoolCustomization，因此不会一刀切掉在用字段。
   * （2026-09-16 审阅 M2：原实现为纯黑名单，未登记字段会无条件外发。）
   */
  async function allowedKeysForSchool(schoolCode, types) {
    const cust = await prisma.schoolCustomization.findUnique({ where: { school_code: schoolCode } })
    return buildAllowedResultKeyMap(types, (t) => extractCustomFieldMeta(cust, t))
  }

  /**
   * 学校"影响输出的配置"指纹（2026-09-17 审阅 F6）：与 allowedKeysForSchool 同源，
   * 但抽取为稳定哈希，供 projection_fingerprint 使用 —— 使**自定义字段导致的可见性变化**
   * 也能改变指纹与 manifest digest，触发客户端重投影。
   */
  async function projectionExtra(schoolCode, types, schoolName) {
    const cust = await prisma.schoolCustomization.findUnique({ where: { school_code: schoolCode } })
    return JSON.stringify({
      keys: allowedKeysFingerprint(types, (t) => extractCustomFieldMeta(cust, t)),
      school_name: schoolName,
    })
  }

  /**
   * 解析 test_type 查询参数（/test-records、/samples、/sync/manifest、/stats 共用）：
   *   未传 → 不限；空串或未知类型 → 400 INVALID_TEST_TYPE；已知但未授权 → 403 TYPE_NOT_AUTHORIZED。
   * 此前空串/未知类型被静默当作"未传"（N-07），调用方会误以为过滤已生效。
   */
  function resolveTestTypeFilter(req, grant, res) {
    const raw = req.query.test_type
    if (raw === undefined || raw === null) return { ok: true, type: null }
    const t = String(raw).trim()
    if (!t) { fail(res, 400, 'INVALID_TEST_TYPE', 'test_type 不能为空字符串'); return { ok: false } }
    if (!RECORD_ROUTE_TYPES.has(t)) { fail(res, 400, 'INVALID_TEST_TYPE', `未知的检测类型 ${t}`); return { ok: false } }
    if (!grantAllowsType(grant, t)) { fail(res, 403, 'TYPE_NOT_AUTHORIZED', `未授权的检测类型 ${t}`); return { ok: false } }
    return { ok: true, type: t }
  }

  // ─────────────── GET /v1/ping ───────────────
  router.get('/v1/ping', (req, res) => {
    ok(res, {
      client_name: req.openApi.client.name,
      credential_label: req.openApi.credential.label,
      credential_prefix: req.openApi.credential.key_prefix,
    })
  })

  // ─────────────── GET /v1/profile ───────────────
  router.get('/v1/profile', async (req, res) => {
    try {
      const client = req.openApi.client
      const grantsAll = await loadGrants(client.id)
      // P3-LIFECYCLE-AB-R3（M1）：身份校验不通过的 grant 不进下发列表（fail-closed），并就地隔离
      const codesAll = [...grantsAll.keys()]
      const schoolsAll = codesAll.length
        ? await prisma.school.findMany({ where: { code: { in: codesAll } }, select: { id: true, code: true, name: true, short_name: true, status: true, generation: true } })
        : []
      const schoolOf = new Map(schoolsAll.map((s) => [s.code, s]))
      const grants = new Map()
      for (const [code, g] of grantsAll) {
        const identity = classifyGrantIdentity(g, schoolOf.get(code) || null)
        if (!identity.ok) {
          await quarantineGrant(prisma, g, identity.code, identity.detail)
          continue
        }
        grants.set(code, g)
      }
      const codes = [...grants.keys()]
      const schools = schoolsAll.filter((s) => grants.has(s.code))
      const nameOf = new Map(schools.map((s) => [s.code, s]))
      ok(res, {
        client: { name: client.name, rate_limit_per_min: client.rate_limit_per_min },
        credential: {
          label: req.openApi.credential.label,
          prefix: req.openApi.credential.key_prefix,
          last4: req.openApi.credential.key_last4,
          expires_at: toIsoShanghai(req.openApi.credential.expires_at),
        },
        grants: [...grants.values()].map((g) => {
          // 最小披露（N-09）：disabled 的授权只回 code + status，
          // 不下发学校名称/开放类型/字段开关——避免向未授权该校的对接方泄露他校信息。
          if (g.status !== 'active') return { school_code: g.school_code, status: g.status }
          const { start, end } = grantDateRange(g)
          return {
            school_code: g.school_code,
            school_name: nameOf.get(g.school_code)?.name || null,
            status: g.status,
            scope_version: g.scope_version,
            visible_types: resolveGrantTypes(g),
            include_pathogen: g.include_pathogen === true,
            include_inspector: g.include_inspector === true,
            include_attachments: g.include_attachments === true,
            start_date: start,
            end_date: end,
          }
        }),
      })
    } catch (e) {
      console.error(`${TAG} profile 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '读取授权信息失败')
    }
  })

  // ─────────────── GET /v1/schools ───────────────
  router.get('/v1/schools', async (req, res) => {
    try {
      const grants = await loadGrants(req.openApi.client.id)
      const codes = [...grants.values()].filter((g) => g.status === 'active').map((g) => g.school_code)
      const rows = codes.length
        ? await prisma.school.findMany({
            where: { code: { in: codes }, status: 'active' },
            select: { id: true, code: true, name: true, short_name: true, generation: true },
            orderBy: { code: 'asc' },
          })
        : []
      // P3-LIFECYCLE-AB-R3（M1）：仅下发身份校验通过的 grant（fail-closed；不静默包含旧授权）
      const codeAllowed = new Set()
      for (const g of grants.values()) {
        if (g.status !== 'active') continue
        const row = rows.find((s) => s.code === g.school_code)
        const identity = classifyGrantIdentity(g, row || null)
        if (identity.ok) { codeAllowed.add(g.school_code); continue }
        await quarantineGrant(prisma, g, identity.code, identity.detail)
      }
      const visible = rows.filter((s) => codeAllowed.has(s.code))
      ok(res, { schools: visible.map((s) => ({ school_code: s.code, school_name: s.name, short_name: s.short_name })) })
    } catch (e) {
      console.error(`${TAG} schools 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '读取学校列表失败')
    }
  })

  // ─────────────── GET /v1/dict ───────────────
  router.get('/v1/dict', async (req, res) => {
    try {
      const ctx = await resolveSchool(req, res, req.query.school_code)
      if (!ctx) return
      const { grant, schema, school } = ctx
      // 食堂列表：优先 SchoolCustomization.canteens，回退 field_options.canteen
      const cust = await prisma.schoolCustomization.findUnique({ where: { school_code: school.code } })
      const configuredCanteens = Array.isArray(cust?.canteens)
        ? cust.canteens.map((c) => String(c))
        : (Array.isArray(cust?.field_options?.canteen) ? cust.field_options.canteen.map((c) => String(c)) : [])
      // F-08：字典食堂清单 = 学校配置 ∪ 数据中实际出现的食堂（配置滞后不再导致"未知食堂"）。
      // 观测查询失败不影响字典主体（降级为仅配置值）。
      const observed = new Set()
      try {
        const db = createTenantClient(prisma, school.code)
        const rows = await db.$queryRawUnsafe(
          `SELECT DISTINCT btrim("sample_info"->>'canteen') AS canteen
             FROM "${schema}"."TestRecord"
            WHERE "status" = 'completed'
              AND btrim(COALESCE("sample_info"->>'canteen','')) <> ''`,
        )
        for (const r of rows) observed.add(String(r.canteen))
      } catch (e) {
        console.error(`${TAG} dict 食堂观测失败（降级为配置值）:`, e.message)
      }
      const extras = [...observed].filter((c) => !configuredCanteens.includes(c)).sort()
      const canteens = [...configuredCanteens, ...extras]

      // 字段字典：仅对**当前凭证据此学校已开放的类型**下发；字段定义与实际响应同源（openApiFieldSchema）
      const visibleTypes = resolveGrantTypes(grant)
      if (!visibleTypes.length) return fail(res, 403, 'NO_VISIBLE_TYPE', '该学校当前未开放任何检测类型')
      const field_schema = {}
      for (const t of visibleTypes) {
        const meta = extractCustomFieldMeta(cust, t)
        field_schema[t] = {
          contract_version: OPEN_API_CONTRACT_VERSION,
          field_count: listFieldDescriptors(t, meta).length,
          fields: listFieldDescriptors(t, meta),
        }
      }

      ok(res, {
        contract_version: OPEN_API_CONTRACT_VERSION,
        school_code: school.code,
        school_name: school.name,
        scope_version: grant.scope_version,
        visible_types: visibleTypes,
        default_visible_types: DEFAULT_OPEN_TYPES,
        canteens,
        conclusions: CONCLUSION_ENUM,
        field_schema,
        field_schema_notes: [
          '字段路径按对外响应书写：顶层字段直接给出；检测业务字段统一在 result.* 下。',
          'required=true 表示**服务端投影保证**该字段一定出现在响应中（当前仅顶层字段，如 record_code / status / 结论类 / change_token）；'
            + '因此 required=true 的字段可以按必填解析。',
          'result.* 字段的 required 恒为 false：它们来自**保存的检测数据**，是否出现取决于录入路径与历史数据，'
            + '服务端不保证存在。若我们观察到「该类型现有记录均出现」，会写在同一条目的 `observed_present` 里 ——'
            + '那是**数据观察，不是输出保证**，请勿据此建 NOT NULL / 必填模型；容错解析请以 nullable 与「下发」列为准。',
          '三态区分：**字段省略** = 该字段不存在（未登记或未启用）；**null** = 字段存在但无值；**空字符串/空数组** = 有值但为空（如 result.remark 可为 ""、result.positiveDetails 可为 []）。',
          'type=unknown 表示平台不保证其类型（通常来自学校自定义字段），需按实际值处理。',
          'emitted=false 表示该字段「不会出现在响应中」——列出仅为说明原始存储结构，请勿据此开发（如 result.inspector，属个人信息恒不下发）。',
          '结论字段按保存的判定值映射，不按当前阈值重判；现有 Web 复检可能覆盖当前结果。无独立初检快照时 initial_conclusion=unknown，'
            + '最新结构化复检 isPassed 优先于 finalStatus；矛盾时 conclusion_conflict=true。',
          '数值类字段一律为**字符串且为原始录入口径**（平台不做换算、不做缩放）；'
            + '⚠️ 例：result.tpmValue 的 "0.06" 是**原始保存值**：其 `unit`（g/100g）是**平台界面标注**，'
            + '`unit_verified:false` 表示**尚未获得设备协议/计量文件核实** —— 请勿自行换算（不要 ×100 或 ÷100），'
            + '也不要据该字段重新判定历史结论；阈值（≤0.13 / ≤0.25）同属当前实现口径，待核验；'
            + '各类型的判定阈值写在对应字段说明里，数组元素的子键见 item_fields。',
          '病原体：riskLevel 非「无风险」即视为不合格/有风险（与统计口径一致），但**不等于确诊阳性**；是否检出以 result.positiveDetails 是否非空为准。',
          '病原体的阶段语义（避免误读为"同一时点自相矛盾"）：`is_positive` / `riskLevel` / `positiveDetails` 属**初检证据**；'
            + '复检结论只看 `final_conclusion` 与 `final_conclusion_basis`（=recheck 时由最新复检 isPassed 决定）。'
            + '因此「initial_conclusion=unknown + final_conclusion=pass + is_positive=true」是**正常的阶段组合**（初检快照被复检覆盖 → unknown；初检检出证据仍在 → true；复检通过 → pass）。',
          'result 内的 canteen / testDate 是历史记录的**同义副本**（新记录不再写入），取值一律以顶层为准。',
          'v1 历史行为纠错与旧客户端升级方式见接入文档：请用 change_token 和完整清单对账，旧摘要需重新基线化。',
        ],
      })
    } catch (e) {
      console.error(`${TAG} dict 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '读取字典失败')
    }
  })

  // ─────────────── GET /v1/samples（合成样例）───────────────
  // 用途：对方在没有任何真实数据（或某校刚开通）时也能对着字段开发。
  // 严格为**构造数据**：不抽样自生产记录；record_code 以 SAMPLE- 前缀标记，且 synthetic=true。
  router.get('/v1/samples', async (req, res) => {
    try {
      const ctx = await resolveSchool(req, res, req.query.school_code)
      if (!ctx) return
      const { grant, school } = ctx
      const types = resolveGrantTypes(grant)
      if (!types.length) return fail(res, 403, 'NO_VISIBLE_TYPE', '该学校当前未开放任何检测类型')

      // 字段白名单（与字典同源；2026-09-16 审阅 M2）
      const resultKeyMap = await allowedKeysForSchool(school.code, types)

      const typeFilter = resolveTestTypeFilter(req, grant, res)
      if (!typeFilter.ok) return
      const target = typeFilter.type ? [typeFilter.type] : types

      const samples = []
      for (const t of target) {
        for (const s of buildSyntheticSamples(t)) {
          // 走与真实记录完全相同的投影 → 样例形态 = 真实响应形态（含 PII 与内部字段剔除）
          const item = buildOpenRecord(s.record, grant, { schoolCode: school.code, schoolName: school.name, allowedResultKeys: resultKeyMap.get(t) })
          samples.push({
            test_type: t,
            scenario: s.scenario,
            synthetic: true,
            note: '合成样例：非真实检测记录，record_code 以 SAMPLE- 开头，请勿写入正式数据集',
            item,
          })
        }
      }

      ok(res, {
        contract_version: OPEN_API_CONTRACT_VERSION,
        school_code: school.code,
        scope_version: grant.scope_version,
        projection_fingerprint: computeProjectionFingerprint(grant, await projectionExtra(school.code, types, school.name)),
        visible_types: types,
        include_inspector: grant.include_inspector === true,
        count: samples.length,
        // projection_fingerprint 已在上方按"授权 + 投影修订号 + 学校配置指纹"计算
        samples,
      })
    } catch (e) {
      console.error(`${TAG} samples 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '生成样例失败')
    }
  })

  // ─────────────── GET /v1/test-records（增量拉取）───────────────
  router.get('/v1/test-records', async (req, res) => {
    try {
      const ctx = await resolveSchool(req, res, req.query.school_code)
      if (!ctx) return
      const { grant, schema, school } = ctx

      // limit：只接受整数（小数向下取整、负数按 1、超大截断 200、非数字回退默认值）
      // limit：缺失/非数字/0 → 默认 100；负数 → 1；小数 → 向下取整；上限 200（与接入包一致）
      const rawLimit = String(req.query.limit ?? '').trim()
      const parsedLimit = Number(rawLimit)
      const limit = (!rawLimit || !Number.isFinite(parsedLimit) || parsedLimit === 0)
        ? DEFAULT_PAGE_SIZE
        : Math.min(Math.max(Math.trunc(parsedLimit), 1), MAX_PAGE_SIZE)
      const allowedTypes = resolveGrantTypes(grant)
      // 字段白名单（与字典同源；2026-09-16 审阅 M2）
      const resultKeyMap = await allowedKeysForSchool(school.code, allowedTypes)

      // 类型过滤：未指定 = 全部开放类型；空串/未知类型 → 400；已知但未授权 → 403
      const typeFilter = resolveTestTypeFilter(req, grant, res)
      if (!typeFilter.ok) return
      const types = typeFilter.type ? [typeFilter.type] : allowedTypes
      if (!types.length) return fail(res, 403, 'NO_VISIBLE_TYPE', '该学校当前未开放任何检测类型')

      // 业务日期窗口（start/end）：与 /stats 同口径（请求范围 ∩ 授权范围，闭区间；非法 → 400）
      const rng = effectiveDateRange(grant, req.query)
      if (!rng.ok) return fail(res, 400, rng.code, rng.message)

      // 更新时间上界（until）：ISO8601；非法 → 400（此前静默忽略）
      let untilIso = null
      if (req.query.until !== undefined && String(req.query.until).trim() !== '') {
        const until = new Date(String(req.query.until))
        if (Number.isNaN(until.getTime())) return fail(res, 400, 'INVALID_UNTIL', 'until 需为 ISO8601 时间')
        untilIso = String(req.query.until)
      }

      // 请求级筛选条件指纹（学校 + 类型集合 + 业务日期窗口 + until）：游标与筛选条件绑定，
      // 防止换类型/换日期窗口后复用游标静默返回错误结果集（v3 起纳入 start/end）。
      const filtersFingerprint = computeFiltersFingerprint({
        schoolCode: school.code,
        types,
        start: rng.effective.start,
        end: rng.effective.end,
        until: untilIso,
      })
      // 投影/可见性策略指纹：类型白名单、病原体/检测人/附件开关、业务日期范围、
      // **投影实现修订号 + 学校自定义字段指纹**（F6：仅改投影实现也必须改变指纹）
      const projection = computeProjectionFingerprint(grant, await projectionExtra(school.code, types, school.name))

      // 游标：校验版本、学校、筛选条件、授权版本与投影策略
      let watermark = null
      let lastId = ''
      const rawCursor = req.query.cursor ? String(req.query.cursor) : null
      if (rawCursor) {
        const cur = decodeCursor(rawCursor)
        if (!cur) return fail(res, 400, 'INVALID_CURSOR', '游标格式非法')
        // v3 起游标强制 HMAC 签名：签名缺失/不符（伪造水位或旧版游标）一律重新对账，不静默继续
        if (cur._sigValid === false) {
          return fail(res, 409, 'SCOPE_CHANGED', `游标签名无效或已升级（当前 v${CURRENT_CURSOR_VERSION}），同步协议已升级，请重新执行对账同步`)
        }
        if (!cur._current) {
          return fail(res, 409, 'SCOPE_CHANGED', `游标版本过旧（当前 v${CURRENT_CURSOR_VERSION}），同步协议已升级，请重新执行对账同步`)
        }
        if (cur.s !== school.code) return fail(res, 400, 'CURSOR_SCHOOL_MISMATCH', '游标与 school_code 不匹配')
        if (cur.f && cur.f !== filtersFingerprint) {
          return fail(res, 400, 'CURSOR_FILTER_MISMATCH', '游标与本次筛选条件不一致：不可更换 test_type / until 后复用同一游标')
        }
        if (Number(cur.g) !== Number(grant.scope_version) || (cur.p && cur.p !== projection)) {
          return fail(res, 409, 'SCOPE_CHANGED', '授权范围或字段可见性已变更，请重新对账同步后再拉取')
        }
        watermark = new Date(cur.u)
        if (Number.isNaN(watermark.getTime())) return fail(res, 400, 'INVALID_CURSOR', '游标水位非法')
        lastId = String(cur.i)
      } else if (req.query.since) {
        // since 为「重叠回拉」粗筛：不携带 id 决胜位，边界记录可能重复出现（幂等 upsert 可去重），
        // 不作为常规增量手段；常规增量请使用 cursor。
        const since = new Date(String(req.query.since))
        if (Number.isNaN(since.getTime())) return fail(res, 400, 'INVALID_SINCE', 'since 需为 ISO8601 时间')
        watermark = since
      }

      const params = []
      const conds = []
      // 水位条件：(updated_at, id) 复合游标（同一时刻批量导入时靠 id 决胜）。
      // ⚠️ 两个分支必须写成**同一个 OR 组合条件**：若拆成两条 conds，会被下方 join(' AND ')
      // 拼成「A AND B」恒假 → 第二页恒空（2026-09-15 端到端验证抓到的真实 bug）。
      if (watermark) {
        params.push(toUtcWallClock(watermark))
        const pUpdated = params.length
        params.push(lastId)
        const pId = params.length
        conds.push(`("updated_at" > $${pUpdated}::timestamp OR ("updated_at" = $${pUpdated}::timestamp AND "id" > $${pId}))`)
      }
      if (untilIso) {
        params.push(toUtcWallClock(new Date(untilIso)))
        conds.push(`"updated_at" <= $${params.length}::timestamp`)
      }
      params.push(types)
      conds.push(`"test_type" = ANY($${params.length}::text[])`)
      // 开放数据面只含已完成的检测记录（pending/failed/archived 不外发；此前依赖数据巧合）
      conds.push(`"status" = 'completed'`)

      // 业务日期窗口：请求范围 ∩ 授权范围（已归一的 YYYY-MM-DD 文本比较，闭区间）
      const dateCond = dateRangeClause(rng.effective, params)
      const whereSql = (conds.length ? `WHERE ${conds.join(' AND ')}` : 'WHERE TRUE') + dateCond

      params.push(limit + 1)
      const sql = `SELECT "id", "record_code", "test_type", "test_name", "sample_info", "result_data", "status", "created_at", "updated_at", "version", "data_version"
                   FROM "${schema}"."TestRecord"
                   ${whereSql}
                   ORDER BY "updated_at" ASC, "id" ASC
                   LIMIT $${params.length}`

      const db = createTenantClient(prisma, school.code)
      const rows = await db.$queryRawUnsafe(sql, ...params)
      const hasMore = rows.length > limit
      const page = hasMore ? rows.slice(0, limit) : rows
      const last = page[page.length - 1]
      const nextCursor = hasMore && last
        ? encodeCursor({
            schoolCode: school.code,
            scopeVersion: grant.scope_version,
            filtersFingerprint,
            projectionFingerprint: projection,
            updatedAt: new Date(last.updated_at).toISOString(),
            id: last.id,
          })
        : null

      ok(res, {
        contract_version: OPEN_API_CONTRACT_VERSION,
        school_code: school.code,
        school_name: school.name,
        scope_version: grant.scope_version,
        projection_fingerprint: projection,
        visible_types: allowedTypes,
        test_type_filter: typeFilter.type,
        start: rng.effective.start || null,   // 实际生效的业务日期窗口（授权 ∩ 请求）
        end: rng.effective.end || null,
        count: page.length,
        has_more: hasMore,
        next_cursor: nextCursor,
        items: page.map((r) => buildOpenRecord(r, grant, {
          schoolCode: school.code,
          schoolName: school.name,
          allowedResultKeys: resultKeyMap.get(r.test_type),
        })),
      })
    } catch (e) {
      console.error(`${TAG} test-records 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '读取检测记录失败')
    }
  })

  // ─────────────── GET /v1/sync/manifest（全量清单对账）───────────────
  router.get('/v1/sync/manifest', async (req, res) => {
    try {
      const ctx = await resolveSchool(req, res, req.query.school_code)
      if (!ctx) return
      const { grant, schema, school } = ctx
      const allTypes = resolveGrantTypes(grant)
      if (!allTypes.length) return fail(res, 403, 'NO_VISIBLE_TYPE', '该学校当前未开放任何检测类型')
      // test_type 过滤（此前被静默忽略：客户端按类型对账会拿到全类型超集）
      const typeFilter = resolveTestTypeFilter(req, grant, res)
      if (!typeFilter.ok) return
      const types = typeFilter.type ? [typeFilter.type] : allTypes

      const params = [types]
      const dateCond = dateClause(grant, params)
      const db = createTenantClient(prisma, school.code)
      const rows = await db.$queryRawUnsafe(
        `SELECT "record_code", "updated_at", "version" FROM "${schema}"."TestRecord"
         WHERE "test_type" = ANY($1::text[]) AND "status" = 'completed'${dateCond}
         ORDER BY "record_code" ASC`,
        ...params,
      )

      const detail = String(req.query.detail || '') === '1'
      const total = rows.length
      const projection = computeProjectionFingerprint(grant, await projectionExtra(school.code, types, school.name))
      // digest 纳入授权版本与投影策略：范围/字段可见性变化也会改变 digest（客户端据此重投影）
      const digest = computeManifestDigest(rows, { scopeVersion: grant.scope_version, projectionFingerprint: projection })
      // ⚠️ 超上限时**明确报错**（413），绝不静默截断成"看似完整"的清单
      if (total > MANIFEST_ITEM_CAP) {
        return fail(res, 413, 'MANIFEST_TOO_LARGE',
          `清单条数 ${total} 超过单次上限 ${MANIFEST_ITEM_CAP}（拒绝返回被截断的清单）。请联系平台改为分页清单对接。`)
      }
      ok(res, {
        contract_version: OPEN_API_CONTRACT_VERSION,
        school_code: school.code,
        scope_version: grant.scope_version,
        projection_fingerprint: projection,
        visible_types: allTypes,
        test_type_filter: typeFilter.type,
        // 客户端应把 generated_at 与本次同步结束时刻对比：两者之间若有新变更，
        // 本轮结果可能不一致，需再跑一轮（见对接文档「同步轮次一致性」）。
        generated_at: toIsoShanghai(new Date()),
        detail,
        total,
        complete: true,          // 该响应是完整清单（未截断）；为 false 的场景一律以错误码返回
        digest,
        digest_covers: 'cursor_version+scope_version+projection_fingerprint+record_code@change_token',
        items: detail
          ? rows.map((r) => ({ record_code: r.record_code, updated_at: toIsoShanghai(r.updated_at), change_token: recordChangeToken(r) }))
          : undefined,
      })
    } catch (e) {
      console.error(`${TAG} manifest 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '读取清单失败')
    }
  })

  // ─────────────── GET /v1/stats（对账用统计）───────────────
  // 口径与员工端 GET /api/test-records/stats 一致；⚠️ testDate 非法/缺失的记录不计入
  // （故条数可能与明细拉取相差极少数脏数据，见对接文档「对账差异说明」）。
  router.get('/v1/stats', async (req, res) => {
    try {
      const ctx = await resolveSchool(req, res, req.query.school_code)
      if (!ctx) return
      const { grant, schema, school } = ctx
      const allTypes = resolveGrantTypes(grant)
      if (!allTypes.length) return fail(res, 403, 'NO_VISIBLE_TYPE', '该学校当前未开放任何检测类型')
      // test_type 过滤（此前该参数被**完全忽略**，五个类型返回相同数字 —— P0 契约偏差）
      const typeFilter = resolveTestTypeFilter(req, grant, res)
      if (!typeFilter.ok) return
      const types = typeFilter.type ? [typeFilter.type] : allTypes

      // 参数校验 + 授权范围 ∩ 请求范围（2026-09-16：此前用 `substring(...) >= $N::date`，
      // 因 text→date 无隐式转换，带 start/end 必 500；且请求范围会**覆盖**而非交叠授权范围）
      const rng = effectiveDateRange(grant, req.query)
      if (!rng.ok) return fail(res, 400, rng.code, rng.message)
      const eff = rng.effective

      // ── 集合定义（2026-09-17 P1-1/P1-2 定稿；四个集合**互斥**，可人工验算）──────────────
      //   AuthorizedUniverse（授权可见全集）= 授权类型内、且**授权业务日期范围内**的记录。
      //     · 授权带业务日期范围时：日期缺失/非法的记录**无法归属**该窗口 → 不计入任何返回值
      //       （否则第三方可用 out_of_range_total 反推授权范围外的数据量 —— 授权外数量侧信道，P1-1）；
      //     · 授权未带范围时：全集 = 授权类型内全部记录（含日期缺失/非法，归入 excluded）。
      //   scope_total              ⊂ universe：日期合法 且 落在「授权∩请求」范围内 → 合格率分母
      //   request_out_of_range_total ⊂ universe：日期合法、在授权范围内，但超出**请求**范围
      //   excluded_total           ⊂ universe：仅当授权未带范围时可能 > 0（日期缺失/格式非法/日历不存在）
      //   恒等式：universe_total = scope_total + request_out_of_range_total + excluded_total
      //   ⚠️ 授权范围外的记录**不出现在任何字段里**（连数量也不暴露）。
      //   pass_rate：分母为 0 时返回 null（不返回 0，避免被误读为"全部不合格"）。
      const params = [types]
      const validDate = businessDateValidSql()
      const hasGrantRange = Boolean(rng.grantRange.start || rng.grantRange.end)
      const grantClause = dateRangeClause({ start: rng.grantRange.start, end: rng.grantRange.end }, params)
      const effClause = dateRangeClause({ start: eff.start, end: eff.end }, params)
      const universeSql = `${validDate}${grantClause}`
      const inScopeSql = `${universeSql}${effClause}`
      const invalidDateSql = hasGrantRange ? 'false' : `NOT COALESCE(${validDate}, false)`
      // P3-CONS-T01（总控裁决 U1）：oil 分支改调 lib/conclusionVerdict.oilVerdictSql() ——
      // 与员工端/访客端统计、对外明细（openApiScope.deriveConclusion）**同一判定源**：
      // 已知合格类 {合格,警戒}→TRUE；已知不合格与其余非空值（含未识别等级）→FALSE（unknown 不计合格，
      // 不再回退 result 文本 —— 旧内联 CASE 是 AUD-025 fail-open 的残留）；空等级 → result 文本规则。
      // pathogen/tableware/其它类型分支语义不变（tableware 仍走 TABLEWARE_PASS_SQL 同源规则）。
      const passExpr = `CASE
          WHEN "test_type" = 'pathogen' THEN (COALESCE("result_data"->>'riskLevel','') = '无风险')
          WHEN "test_type" = 'tableware' THEN ${TABLEWARE_PASS_SQL}
          WHEN "test_type" = 'oil' THEN ${oilVerdictSql('"result_data"')}
          ELSE (COALESCE("result_data"->>'result','') LIKE '%合格%' AND COALESCE("result_data"->>'result','') NOT LIKE '%不合格%')
        END`

      const db = createTenantClient(prisma, school.code)
      const rows = await db.$queryRawUnsafe(
        `SELECT "test_type",
                count(*) FILTER (WHERE ${inScopeSql})::int AS scope_total,
                count(*) FILTER (WHERE ${inScopeSql} AND ${passExpr})::int AS pass_count,
                count(*) FILTER (WHERE ${universeSql} AND NOT (${inScopeSql}))::int AS request_out_of_range,
                count(*) FILTER (WHERE ${invalidDateSql})::int AS excluded_invalid_date
         FROM "${schema}"."TestRecord"
         WHERE "test_type" = ANY($1::text[]) AND "status" = 'completed'
         GROUP BY "test_type" ORDER BY "test_type"`,
        ...params,
      )

      // ── conclusion 分布（F-03）：与明细 `conclusion` 字段同源，由唯一结论判定源（normalizeConclusion）推导。
      //    只取最小字段集，避免把巨型 recheckReports 全量拉进内存（单条压测记录曾达 1.28MB）。
      const distRows = await db.$queryRawUnsafe(
        `SELECT "test_type",
                COALESCE("result_data"->>'riskLevel','') AS risk_level,
                COALESCE("result_data"->>'result','') AS result_text,
                COALESCE("result_data"->>'colorLevel','') AS color_level,
                COALESCE("result_data"->>'finalStatus','') AS final_status,
                (jsonb_typeof("result_data"->'recheckReports') = 'array' AND jsonb_array_length("result_data"->'recheckReports') > 0) AS has_report,
                ("result_data"->'recheckReports'->0->>'isPassed') AS report_passed,
                (jsonb_typeof("result_data"->'recheckRecords') = 'array' AND jsonb_array_length("result_data"->'recheckRecords') > 0) AS has_record,
                ("result_data"->'recheckRecords'->0->>'isPassed') AS record_passed
         FROM "${schema}"."TestRecord"
         WHERE "test_type" = ANY($1::text[]) AND "status" = 'completed' AND ${inScopeSql}`,
        ...params,
      )
      const asBool = (v) => (v === 'true' ? true : (v === 'false' ? false : v))
      const conclusionDistribution = { pass: 0, fail: 0, warning: 0, unknown: 0 }
      const distByType = new Map()
      for (const r of distRows) {
        const minimalResult = {
          riskLevel: r.risk_level,
          result: r.result_text,
          colorLevel: r.color_level,
          finalStatus: r.final_status,
          recheckReports: r.has_report ? [{ isPassed: asBool(r.report_passed) }] : [],
          recheckRecords: r.has_record ? [{ isPassed: asBool(r.record_passed) }] : [],
        }
        const c = deriveConclusion(r.test_type, minimalResult).final
        if (conclusionDistribution[c] !== undefined) conclusionDistribution[c] += 1
        else conclusionDistribution.unknown += 1
        const bucket = distByType.get(r.test_type) || { pass: 0, fail: 0, warning: 0, unknown: 0 }
        if (bucket[c] !== undefined) bucket[c] += 1
        else bucket.unknown += 1
        distByType.set(r.test_type, bucket)
      }

      const rateOf = (n, d) => (d > 0 ? Number((n / d).toFixed(4)) : null)
      const scopeTotal = rows.reduce((s, r) => s + Number(r.scope_total), 0)
      // 主指标 = 最终结论口径（与 conclusion_distribution 同源）；旧 SQL 指标口径保留为 metric_*
      const passCount = conclusionDistribution.pass
      const metricPassCount = rows.reduce((s, r) => s + Number(r.pass_count), 0)
      const excludedInvalid = rows.reduce((s, r) => s + Number(r.excluded_invalid_date), 0)
      const requestOutOfRange = rows.reduce((s, r) => s + Number(r.request_out_of_range), 0)
      const universeTotal = scopeTotal + requestOutOfRange + excludedInvalid
      const toExcluded = (n) => (n > 0
        ? [{ reason: 'missing_or_invalid_test_date', label: '检测日期缺失、格式非法或日历不存在（无法定位业务日期）', count: n }]
        : [])
      const emptyTypeRow = (t) => ({
        test_type: t,
        total: 0,
        pass_count: 0,
        pass_rate: null,
        metric_pass_count: 0,
        metric_pass_rate: null,
        conclusion_distribution: { pass: 0, fail: 0, warning: 0, unknown: 0 },
        scope_total: 0,
        included_total: 0,
        universe_total: 0,
        excluded_total: 0,
        excluded: [],
        request_out_of_range_total: 0,
        pass_rate_detail: { numerator: 0, denominator: 0, value: null },
      })
      // by_type 覆盖全部授权类型（含 0 条）：此前 0 条类型缺席，调用方无法区分"无数据"与"未开放"
      const byType = rows.map((r) => {
        const t = Number(r.scope_total)
        const typeDist = distByType.get(r.test_type) || { pass: 0, fail: 0, warning: 0, unknown: 0 }
        const p = typeDist.pass
        const metricP = Number(r.pass_count)
        const ex = Number(r.excluded_invalid_date)
        const oor = Number(r.request_out_of_range)
        return {
          test_type: r.test_type,
          total: t,                    // 兼容旧字段
          pass_count: p,               // 最终结论口径（与 conclusion_distribution 同源）
          pass_rate: rateOf(p, t),
          metric_pass_count: metricP,  // 旧指标口径（按当前保存的 result/colorLevel/riskLevel）
          metric_pass_rate: rateOf(metricP, t),
          conclusion_distribution: typeDist,
          scope_total: t,
          included_total: t,
          universe_total: t + oor + ex,
          excluded_total: ex,
          excluded: toExcluded(ex),
          request_out_of_range_total: oor,
          pass_rate_detail: { numerator: p, denominator: t, value: rateOf(p, t) },
          metric_pass_rate_detail: { numerator: metricP, denominator: t, value: rateOf(metricP, t) },
        }
      })
      for (const t of types) if (!byType.some((x) => x.test_type === t)) byType.push(emptyTypeRow(t))
      byType.sort((a, b) => String(a.test_type).localeCompare(String(b.test_type)))

      ok(res, {
        contract_version: OPEN_API_CONTRACT_VERSION,
        school_code: school.code,
        start: eff.start || null,   // 实际生效范围（授权 ∩ 请求），兼容旧字段
        end: eff.end || null,
        // ── 主指标：最终结论口径（v1 语义修正，2026-12-05） ──
        total: scopeTotal,
        pass_count: passCount,
        pass_rate: rateOf(passCount, scopeTotal),
        // ── 旧指标口径（按当前保存的 result/colorLevel/riskLevel；仅供对比，不建议看板使用） ──
        metric_pass_count: metricPassCount,
        metric_pass_rate: rateOf(metricPassCount, scopeTotal),
        // ── 可解释口径 ──
        scope_total: scopeTotal,
        included_total: scopeTotal,
        universe_total: universeTotal,
        excluded_total: excludedInvalid,
        excluded: toExcluded(excludedInvalid),
        request_out_of_range_total: requestOutOfRange,
        range: {
          requested: { start: rng.requested.start, end: rng.requested.end },
          grant: { start: rng.grantRange.start, end: rng.grantRange.end },
          effective: { start: eff.start, end: eff.end },
          inclusivity: '两端含当天（闭区间）',
          empty: Boolean(eff.start && eff.end && eff.start > eff.end),
          empty_reason: (eff.start && eff.end && eff.start > eff.end)
            ? '请求范围与授权业务日期范围无交集（合法请求，按 0 条返回）'
            : null,
          authorization_boundary: '统计只在「授权可见全集」内进行：授权业务日期范围外的记录不出现在任何字段中（连数量也不可推断）。',
        },
        set_definition: {
          authorized_universe: '授权类型内、且落在授权业务日期范围内的记录（= universe_total）',
          scope_total: '日期合法 且 落在「授权∩请求」范围内 → 合格率分母（= included_total）',
          request_out_of_range_total: '日期合法、在授权范围内，但超出本次请求范围',
          excluded_total: hasGrantRange
            ? '恒为 0：授权带业务日期范围时，日期缺失/非法的记录无法归属该窗口，不计入任何返回值'
            : '日期缺失、格式非法或日历不存在（无法定位业务日期）',
          identity: 'universe_total = scope_total + request_out_of_range_total + excluded_total',
        },
        // 主指标口径：最终结论（复检覆盖后），与明细 conclusion 同源
        metric_basis: 'conclusion',
        metric_basis_note: 'pass_count / pass_rate 自 2026-12-05 起改为最终结论口径：'
          + '与明细 conclusion、conclusion_distribution 同一判定源（复检结果优先）。'
          + '旧的“按当前保存的 result/colorLevel/riskLevel”数值保留在 metric_pass_count / metric_pass_rate，仅供对比。',
        legacy_metric_basis: 'stored_current_result',
        legacy_metric_note: 'metric_pass_* 为旧指标口径：按当前保存的 result/colorLevel/riskLevel 判定，'
          + '部分 Web 复检会覆盖这些字段，因此它既非初检快照、也不等同最终结论；看板请勿使用。',
        pass_rate_detail: {
          numerator: passCount,
          denominator: scopeTotal,
          value: rateOf(passCount, scopeTotal),
          when_denominator_zero: 'null（不返回 0，避免被误读为全部不合格）',
        },
        metric_pass_rate_detail: {
          numerator: metricPassCount,
          denominator: scopeTotal,
          value: rateOf(metricPassCount, scopeTotal),
          when_denominator_zero: 'null（不返回 0，避免被误读为全部不合格）',
        },
        unknown_policy: '未判定（conclusion=unknown）的记录**计入分母**（保留 v1 口径）；'
          + '因此 pass_rate 低于 1 **不等于**其余记录都不合格——请用 conclusion_distribution 解释差值。'
          + '改变分母口径（例如仅统计已判定记录）属于指标语义变更，需双方另行约定后以新字段/新版本提供。',
        exclusion_policy: '合格率只统计能定位业务日期、且落在「授权范围 ∩ 请求范围」内的记录。'
          + '「日期缺失/格式非法/日历不存在」的记录仅在授权未限定业务日期范围时才可能计数（见 excluded），'
          + '因为一旦授权限定了日期窗口，这类记录无法归属该窗口；'
          + '有有效日期、在授权范围内但超出请求范围的记录计入 request_out_of_range_total。'
          + '授权范围外的记录不计入任何字段（不暴露数量）。',
        // F-03：conclusion 分布（与明细 conclusion 同源），用于解释 pass_rate 与"其余都不合格"的差异
        conclusion_distribution: conclusionDistribution,
        conclusion_distribution_basis: 'final_conclusion：与明细 conclusion 字段同一判定源（含 unknown；v1 口径 unknown 计入分母）',
        test_type_filter: typeFilter.type,
        by_type: byType,
      })
    } catch (e) {
      console.error(`${TAG} stats 失败:`, e)
      fail(res, 500, 'INTERNAL_ERROR', '统计失败')
    }
  })

  return router
}

export default createOpenApiRoutes
