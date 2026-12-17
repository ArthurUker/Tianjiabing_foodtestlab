// pathogenDeviceRoutes.js — 病原体检测设备自动采集（VirusHunter2.0B 对接）
//
// 两面：
//  ① 设备上传面 createPathogenDeviceUploadRoutes({ prisma })
//     挂载 server.js `app.use('/api/open/pathogen-device', ...)`，**免人类 JWT**：
//       POST /upload — 设备推送检测结果。认证 = 设备密钥（X-API-Key / Bearer，sha256 哈希比对），
//       归属 = 密钥 → PathogenDevice.school_code（报文中的 DeviceNo 必须与密钥设备一致，
//       报文中任何租户信息一律忽略）。写入经 createTenantClient(school_code) 物理隔离落库。
//     响应口径与厂商对接文档一致：成功 { code: 0, message: 'success', data: { reportId } }。
//
//  ② 超管配置面 createAdminPathogenDeviceRoutes({ prisma, authenticateUser, requirePlatformSuperAdmin })
//     挂载 server.js `app.use('/api/admin/pathogen-devices', ...)`：
//       GET    /                     查询（按 school_code 过滤）
//       POST   /                     新增（明文密钥仅此一次返回）
//       PATCH  /:id                  修改（device_no / school_code 不可变；绑定期间 valid_from/valid_to 可编辑：
//                                    支持提前起始日补录历史、纠正误录、缩短期间、清空 valid_to 恢复「在用」；
//                                    区间必须 起始 < 结束 且与同编号其它绑定不重叠）
//       DELETE /:id                  删除
//       POST   /:id/rotate-key       轮换密钥（旧密钥立即失效）
//       GET    /export               导出（含 key_hash，不含明文；灾后重建）
//       POST   /import               导入（按 id upsert）
//
// ⚠️ 数据权威副本在 public."PathogenDevice"（迁移 20261014120000_pathogen_devices）：
//    读写一律用基础 prisma 单例，**绝不用 req.db**（租户副本仅结构对齐，永不写入）。
// ⚠️ 挂载顺序：必须位于 server.js 下方 `app.use('/api', recognitionRoutes)` 兜底之前，
//    否则设备上传会被其全局 authenticateUser 拦成 401（同 /api/open 踩坑教训）。

import express from 'express'
import { createHash } from 'node:crypto'
import { archiveDevicePayload, readArchivedPayload, listArchivedPayloads } from '../lib/devicePayloadArchive.js'
import { writeSystemLog, writeAdminOpsLog } from '../lib/auditLog.js'
import { writeAggregatedLog } from '../lib/logThrottle.js'
import { writeRecordAuditLog, buildRecordWriteData } from '../lib/recordNormalize.js'
import { createTenantClient, isValidSchoolCode } from '../lib/tenantClient.js'
import {
  generateDeviceKey,
  hashDeviceKey,
  extractDeviceKey,
  validateUploadPayload,
  buildPathogenRecordPayload,
  chipRecordCode,
  normalizeChipNumber,
  detectionFingerprint,
  fingerprintOfStoredRecord,
  buildCaseKey,
  isSameCase,
  buildDeviceRound,
  toBusinessDateStr,
} from '../lib/pathogenDevice.js'
import { isWriteBarrierActive } from '../lib/tenantWriteBarrier.js'
import { ipAllowed, normalizeIp } from '../lib/openApiKeys.js'
import { auditEvent, authorizeOnlineResult, runIdFromDetectionNumber } from '../lib/pathogenOnline.js'

const TAG = '[pathogenDeviceRoutes]'

// 设备编号：大写字母、数字、连字符、下划线（厂商设备序列号习惯），1~64
const DEVICE_NO_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_DEVICE_NAME = 60
const MAX_DISABLED_REASON = 200
const MAX_IP_ENTRIES = 50
const IP_OR_CIDR_RE = /^[0-9a-fA-F:.]+(\/\d{1,3})?$/
const WINDOW_MS = 60 * 1000
const USAGE_FLUSH_MS = 60 * 1000
const DENY_LOG_THROTTLE_MS = 60 * 1000
const DEFAULT_RATE_LIMIT = 60
// 统一上传密钥平台级限流（兜底闸门：防止一把共享钥匙被滥用刷全平台；设备级限流另行执行）
const PLATFORM_RATE_LIMIT = 600
const MAX_RATE_LIMIT = 600

// ───────────────────────── 绑定台账工具（2026-10-16） ─────────────────────────

/** 本地时区日期格式化（YYYY-MM-DD）；跨时区不偏移。 */
function fmtLocalDate(v) {
  if (!v) return null
  const t = new Date(v)
  if (Number.isNaN(t.getTime())) return null
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`
}

/** 绑定区间展示：「起 ~ 止」或「起 ~ 至今」。 */
function fmtBindingRange(row) {
  return `${fmtLocalDate(row?.valid_from) || '—'} ~ ${row?.valid_to ? fmtLocalDate(row.valid_to) : '至今'}`
}

/** 绑定区间命中：检测时间 ∈ [valid_from, valid_to)；valid_to 为空 = 至今。 */
function bindingCovers(row, atMs) {
  const from = row?.valid_from ? new Date(row.valid_from).getTime() : -Infinity
  const to = row?.valid_to ? new Date(row.valid_to).getTime() : Infinity
  return atMs >= from && atMs < to
}

/** 解析 YYYY-MM-DD 为**本地零点**（与报文检测时间的本地口径一致）；也接受完整时间串。 */
function parseLocalDate(v) {
  if (v === null || v === undefined || v === '') return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v
  const s = String(v).trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * 绑定期间日期入参：只接受 `YYYY-MM-DD`（或 Date 实例）。
 * ⚠️ 不用 `new Date(str)` 兜底：'2026/10/20'、'2026-10-20T23:00:00Z' 之类既会因时区偏移错一天，
 *    又会让手误输入被静默接受（历史实现在校验失败时回落「现在」，等于把绑定起点悄悄改成保存时刻）。
 * 返回 null 表示「空」或「格式非法」，由调用方区分处理。
 */
function parseBindingDate(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  return parseLocalDate(s)
}

const OPS_ACTION = {
  create: 'pathogen_device_create',
  update: 'pathogen_device_update',
  remove: 'pathogen_device_delete',
  rotate: 'pathogen_device_rotate_key',
  import: 'pathogen_device_import',
  platformKey: 'pathogen_platform_key_create', // 创建/轮换统一上传密钥（单活：停旧建新）
  platformKeyToggle: 'pathogen_platform_key_toggle', // 统一上传密钥启停
  replace: 'pathogen_device_replace', // 变更设备编号（关旧建新，台账留痕）
  close: 'pathogen_device_close_binding', // 结束绑定（写 valid_to，设备报废/退租）
  bindingUpdate: 'pathogen_device_binding_update', // 编辑绑定期间（改 valid_from / valid_to，纠错/补录/恢复）
}

/** 设备上传面响应：{ code, message, data }（与厂商对接文档一致）。 */
function reply(res, status, code, message, data = null) {
  // 供访问日志读取「本次请求的结论码」（res.locals 是 Express 内置）
  res.locals.pdOutcome = code
  const commit = status === 200 && code === 0 && res.locals.commitOnlineReceipt
  if (commit) {
    delete res.locals.commitOnlineReceipt
    return commit(data).then(
      () => reply(res, status, code, message, data),
      () => reply(res, 503, 'ONLINE_RECEIPT_PENDING', '结果回执暂未确认，请重传原报文'),
    )
  }
  // 失败报文留证（2026-11-03）：厂商说"我传了"、系统说"没收到/被拒"时靠它对齐原始报文。
  // 异步归档、绝不阻塞响应；归档失败只告警，不影响返回。
  if (status >= 400) {
    const raw = res.locals.__pdRaw
    if (raw && raw.payload) {
      archiveDevicePayload({ ...raw, status, code }).then((r) => {
        if (r.ok) {
          res.locals.pdRawArchive = r.path
          console.log(`[PathogenDevice] 失败报文已归档 status=${status} code=${code} chip=${raw.chipNumber || '-'} bytes=${r.bytes} gz=${r.gzBytes} path=${r.path}`)
        } else if (r.reason === 'too_large') {
          console.warn(`${TAG} 报文过大未归档: ${r.bytes}B > ${r.limit}B`)
        }
      }).catch(() => {})
    }
  }
  return res.status(status).json({ code, message, data })
}

function badRequest(res, message) {
  return res.status(400).json({ success: false, error: message })
}

/**
 * 被拒报文的**脱敏诊断摘要**（2026-10-22 起）：
 * 只保留定位「为什么 400」所需的最小信息——失败原因 + 设备编号 + 两个时间字段原文 + 关键字段长度。
 * ⚠️ 绝不落 SampleStr / DetectionPeopleStr（含样本描述与人名），也不落整包报文。
 */
function uploadPayloadDiagnostics(body, validation) {
  const b = body && typeof body === 'object' ? body : {}
  const head = (v) => (v === undefined || v === null ? null : (typeof v === 'string' ? v.slice(0, 64) : `[${typeof v}]`))
  return {
    reason: String(validation?.message || '').slice(0, 200),
    reasons: (validation?.errors || []).slice(0, 5).map((x) => String(x).slice(0, 120)),
    body_keys: Object.keys(b).slice(0, 40),
    payload_device_no: head(b.DeviceNo),
    payload_detection_time: head(b.DetectionDateTime),
    payload_detection_end_time: head(b.DetectionEndDateTime),
    payload_chip_number_len: typeof b.ChipNumber === 'string' ? b.ChipNumber.length : null,
    payload_detection_number_len: typeof b.DetectionNumber === 'string' ? b.DetectionNumber.length : null,
  }
}

/** 列表/详情投影：绝不外泄 key_hash。 */
/**
 * 批量解析「绑定用户 id → 姓名/账号」：按学校分组查各自租户的 User 表（一次查询/校），
 * 供控制台列表直接展示人名而不是 UUID。任何学校解析失败仅降级为 null（不阻断列表）。
 */
async function resolveBindingUsers(prisma, rows, tenantClientFactory) {
  const factory = tenantClientFactory || createTenantClient
  const bySchool = new Map()
  for (const r of rows) {
    if (!r.binding_user_id) continue
    if (!bySchool.has(r.school_code)) bySchool.set(r.school_code, new Set())
    bySchool.get(r.school_code).add(r.binding_user_id)
  }
  const map = new Map() // `${school_code}:${userId}` → { name, username, status }
  for (const [schoolCode, idSet] of bySchool) {
    try {
      const db = factory(prisma, schoolCode)
      const users = await db.user.findMany({
        where: { id: { in: [...idSet] } },
        select: { id: true, username: true, full_name: true, status: true },
      })
      for (const u of users) {
        map.set(`${schoolCode}:${u.id}`, {
          name: u.full_name || u.username || u.id,
          username: u.username || null,
          status: u.status || null,
        })
      }
    } catch (e) {
      console.warn(`${TAG} 绑定用户解析失败（学校 ${schoolCode}）:`, e.message)
    }
  }
  return map
}

function toDeviceView(row, bindingUser = null) {
  // 台账展示状态：停用 > 已结束 > 在用（"已结束"由 valid_to 决定，不是 status 变更）
  const bindingState = (row.status !== 'active' || row.disabled_at)
    ? 'disabled'
    : (row.valid_to ? 'ended' : 'active')
  return {
    id: row.id,
    device_no: row.device_no,
    school_code: row.school_code,
    valid_from: row.valid_from ?? null,
    valid_to: row.valid_to ?? null,
    binding_state: bindingState,
    binding_range: fmtBindingRange(row),
    name: row.name ?? null,
    binding_user_id: row.binding_user_id ?? null,
    // 绑定用户的展示信息（控制台显示「姓名（账号）」而不是 UUID；解析不到时为 null，前端降级）
    binding_user_name: bindingUser?.name ?? null,
    binding_user_username: bindingUser?.username ?? null,
    binding_user_status: bindingUser?.status ?? null,
    default_canteen: row.default_canteen ?? null,
    status: row.status,
    key_prefix: row.key_prefix,
    key_last4: row.key_last4,
    rate_limit_per_min: row.rate_limit_per_min,
    ip_whitelist: Array.isArray(row.ip_whitelist) ? row.ip_whitelist : [],
    upload_count: row.upload_count ?? 0,
    last_used_at: row.last_used_at ?? null,
    last_upload_at: row.last_upload_at ?? null,
    disabled_at: row.disabled_at ?? null,
    disabled_reason: row.disabled_reason ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  }
}

/** 取该校食堂名单（SchoolCustomization.canteens 优先，回落 field_options.canteen）。 */
/** 内置食堂兜底（与前端 getSchoolCanteens 第三级一致，保证设备链路与手动录入同口径）。 */
const BUILTIN_DEFAULT_CANTEENS = ['一食堂', '二食堂', '三食堂']

/**
 * 取该校食堂名单 —— **与手动录入/看板同一口径**
 * （frontend/js/utils/schoolCustomization/fields.js#getSchoolCanteens）：
 *   ① field_options.canteen（学校管理「基本信息」保存时同步写入，最权威）
 *   ② canteens（顶层 JSON 列，兼容历史定制）
 *   ③ 内置兜底 ['一食堂','二食堂','三食堂']（学校从未配置过食堂列表时使用）
 * ⚠️ 任一级为**空数组**都要继续下探：历史实现用 `??` 会被空数组短路，导致设备链路永远取不到食堂
 *   （真实学校 tjb/zhsy/zhyz 实测均为「canteens=[] 且 field_options 为空」）。
 */
export async function loadSchoolCanteens(prisma, schoolCode) {
  const pick = (v) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : [])
  try {
    const customization = await prisma.schoolCustomization.findUnique({ where: { school_code: schoolCode } })
    const byFieldOptions = pick(customization?.field_options?.canteen)
    if (byFieldOptions.length) return byFieldOptions
    const byCanteens = pick(customization?.canteens)
    if (byCanteens.length) return byCanteens
  } catch (e) {
    console.warn(`${TAG} 食堂名单读取失败（学校 ${schoolCode}），使用内置兜底:`, e.message)
  }
  return BUILTIN_DEFAULT_CANTEENS
}

/** 校验绑定用户存在于该校租户（返回 { ok } 或 { ok:false, message }）。 */
async function assertBindingUser(prisma, schoolCode, userId, tenantClientFactory) {
  const factory = tenantClientFactory || createTenantClient
  try {
    const db = factory(prisma, schoolCode)
    const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, status: true } })
    if (!user) return { ok: false, message: `绑定用户 ${userId} 不存在于该校` }
    if (user.status !== 'active') return { ok: false, message: `绑定用户 ${userId} 已被停用，请先启用或改绑其他用户` }
    return { ok: true }
  } catch (e) {
    return { ok: false, message: `绑定用户校验失败：${e.message}` }
  }
}

// ───────────────────────── ① 设备上传面 ─────────────────────────

export function createPathogenDeviceUploadRoutes({ prisma, tenantClientFactory }) {
  const router = express.Router()
  /** 滑动窗口计数：deviceId → number[]（毫秒时间戳） */
  const hits = new Map()
  /** 用量落库节流：deviceId → 上次写入时间 */
  const lastUsageFlush = new Map()

  function pruneHits(now) {
    for (const [id, arr] of hits) {
      const kept = arr.filter((t) => now - t < WINDOW_MS)
      if (kept.length) hits.set(id, kept)
      else hits.delete(id)
    }
  }

  /**
   * 拒绝事件入库（2026-10-22 日志中心）：由「节流即丢弃」改为**窗口聚合**——
   * 窗口内首条完整落库，后续重复只累加 context.repeat_count，既不刷爆日志表，
   * 也不丢次数（故障重试期间可以在日志中心看到「×N」）。分类固定 device。
   */
  function logDenied(ip, code, detail) {
    const normalizedIp = normalizeIp(ip)
    writeAggregatedLog(prisma, {
      key: `${normalizedIp}|${code}`,
      level: 'warn',
      message: `PATHOGEN_DEVICE_DENIED ${code}`,
      context: {
        action_type: 'pathogen_device_denied',
        category: 'device',
        code,
        ip: normalizedIp,
        path: detail?.path || null,
        device_no: detail?.deviceNo || null,
        school_code: detail?.schoolCode || null,
        ...(detail?.diag || {}),
      },
      windowMs: DENY_LOG_THROTTLE_MS,
    }).catch((e) => console.warn(`${TAG} 拒绝事件落库失败:`, e.message))
  }

  /** 上传链路的正向事件（成功入库 / 幂等重复 / 复测轮次）→ 日志中心 device 分类。 */
  function logUploadEvent(actionType, message, context) {
    writeSystemLog(prisma, {
      level: 'info',
      message,
      context: { action_type: actionType, category: 'device', ...context },
    }).catch((e) => console.warn(`${TAG} 上传事件落库失败:`, e.message))
  }

  function flushUsage(device) {
    const now = Date.now()
    const prev = lastUsageFlush.get(device.id) || 0
    if (now - prev < USAGE_FLUSH_MS) return
    lastUsageFlush.set(device.id, now)
    prisma.pathogenDevice
      .update({ where: { id: device.id }, data: { last_used_at: new Date() } })
      .catch((e) => console.warn(`${TAG} 用量落库失败:`, e.message))
  }

  /** 统一上传密钥用量落库（节流；桶名加 `pk:` 前缀避免与设备 id 冲突）。 */
  function flushPlatformUsage(platformKey) {
    const now = Date.now()
    const bucket = `pk:${platformKey.id}`
    const prev = lastUsageFlush.get(bucket) || 0
    if (now - prev < USAGE_FLUSH_MS) return
    lastUsageFlush.set(bucket, now)
    prisma.pathogenUploadKey
      .update({ where: { id: platformKey.id }, data: { last_used_at: new Date() } })
      .catch((e) => console.warn(`${TAG} 统一密钥用量落库失败:`, e.message))
  }

  router.post('/upload', async (req, res) => {
    const ip = normalizeIp(req.ip || req.connection?.remoteAddress)
    const path = req.originalUrl || req.url

    // 原始报文留证（异步归档用；chipNumber/deviceNo 在处理过程中补齐）
    res.locals.__pdRaw = {
      payload: req.body,
      ip,
      deviceNo: typeof req.body?.DeviceNo === 'string' ? req.body.DeviceNo.slice(0, 64) : null,
      chipNumber: typeof req.body?.ChipNumber === 'string' ? req.body.ChipNumber.slice(0, 64) : null,
    }

    // ── 访问日志（2026-10-22）──
    // 每次调用都留一行（stdout → journald），**不受拒绝日志 60s 节流影响**，用来回答
    // 「到底收到多少次请求、每次结论是什么」。与 SystemLog 互补：
    //   · 这里 = 收到的每一次调用；SystemLog = 值得留痕的结论（节流后的拒绝 + 成功入库）。
    // 报文自报的设备编号先记下（此时尚未校验）：这是「谁在打这个接口」的唯一线索
    res.locals.pdDeviceNo = typeof req.body?.DeviceNo === 'string' ? req.body.DeviceNo.slice(0, 64) : null
    const startedAt = Date.now()
    res.on('finish', () => {
      const line = {
        ts: new Date().toISOString(),
        ip,
        status: res.statusCode,
        code: res.locals?.pdOutcome || null,
        device_no: res.locals?.pdDeviceNo || null,
        auth_mode: res.locals?.pdAuthMode || null,
        ms: Date.now() - startedAt,
        bytes_in: Number(req.headers['content-length'] || 0) || null,
        ua: String(req.headers['user-agent'] || '').slice(0, 120) || null,
      }
      console.log(`${TAG} ACCESS ${JSON.stringify(line)}`)
    })

    // ── ① 密钥认证（B 方案：两种模式共存，同一接口）──
    //   · 设备密钥模式（严格，可选）：密钥即设备，报文 DeviceNo 必须与密钥所属设备一致；
    //   · 统一上传密钥模式（推荐，默认形态）：全平台设备共用一把平台级密钥，归属**完全由报文
    //     DeviceNo** 查 PathogenDevice「学校-设备编号」映射决定——设备必须先在学校登记。
    const plain = extractDeviceKey(req)
    if (!plain) {
      logDenied(ip, 'MISSING_KEY', { path })
      return reply(res, 401, 'MISSING_KEY', '缺少设备密钥（请使用 X-API-Key 或 Authorization: Bearer）')
    }

    const keyHash = hashDeviceKey(plain)
    let device = null
    let platformKey = null
    try {
      device = await prisma.pathogenDevice.findUnique({ where: { key_hash: keyHash } })
      if (!device) {
        const pk = await prisma.pathogenUploadKey.findUnique({ where: { key_hash: keyHash } })
        if (pk && pk.status === 'active' && !pk.disabled_at) platformKey = pk
      }
    } catch (e) {
      console.error(`${TAG} 设备/统一密钥查询异常:`, e)
      return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
    }
    if (!device && !platformKey) {
      logDenied(ip, 'INVALID_KEY', { path })
      return reply(res, 401, 'INVALID_KEY', '密钥无效：既不是有效的设备密钥，也不是有效的统一上传密钥')
    }
    const authMode = device ? 'device' : 'unified'
    res.locals.pdAuthMode = authMode

    // ── ② 设备密钥模式：设备级前置检查（保持既有错误优先级）；统一模式：平台密钥级限流 ──
    if (authMode === 'device') {
      if (device.status !== 'active' || device.disabled_at) {
        logDenied(ip, 'DEVICE_DISABLED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
        return reply(res, 403, 'DEVICE_DISABLED', `设备 ${device.device_no} 已停用，请联系平台管理员启用`)
      }
      if (!ipAllowed(ip, device.ip_whitelist)) {
        logDenied(ip, 'IP_DENIED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
        return reply(res, 403, 'IP_DENIED', `来源 IP 不在白名单内（${ip}）`)
      }
    } else {
      // 统一密钥级限流（平台级桶：一把共享钥匙被滥用时的兜底闸门；设备级限流见 ⑤）
      const nowTs = Date.now()
      pruneHits(nowTs)
      const pkBucket = `pk:${platformKey.id}`
      const pkArr = hits.get(pkBucket) || []
      if (pkArr.length >= PLATFORM_RATE_LIMIT) {
        const retryAfter = Math.max(1, Math.ceil((WINDOW_MS - (nowTs - pkArr[0])) / 1000))
        logDenied(ip, 'RATE_LIMITED', { path })
        res.setHeader('Retry-After', String(retryAfter))
        return reply(res, 429, 'RATE_LIMITED', `请求过于频繁（平台上限 ${PLATFORM_RATE_LIMIT} 次/分钟）`)
      }
      pkArr.push(nowTs)
      hits.set(pkBucket, pkArr)
      flushPlatformUsage(platformKey)
    }

    // ── ③ 协议校验 ──
    const validation = validateUploadPayload(req.body)
    if (!validation.ok) {
      // 把「为什么不合格」落进拒绝日志（此前只记错误码，导致排查只能靠猜）+ 响应带全量原因
      logDenied(ip, 'VALIDATION_ERROR', {
        path,
        deviceNo: device?.device_no || null,
        diag: uploadPayloadDiagnostics(req.body, validation),
      })
      return reply(res, 400, 'VALIDATION_ERROR', validation.message, {
        errors: validation.errors || [validation.message],
      })
    }
    let payload = validation.data
    res.locals.pdDeviceNo = payload.deviceNo

    // ── ④ 设备定位与一致性（绑定台账口径：按**报文检测时间**匹配 [valid_from, valid_to)）──
    //   同一设备编号可有多个历史绑定（跨校流转/换机），归属取检测时间所在的那一条；
    //   已结束的绑定只要检测时间落在其区间内仍允许入库（离线/延迟补传不丢数据）。
    const detectionAtMs = payload.startDt instanceof Date && !Number.isNaN(payload.startDt.getTime())
      ? payload.startDt.getTime()
      : Date.now()
    const detectionText = payload.startDt instanceof Date && !Number.isNaN(payload.startDt.getTime())
      ? `${toBusinessDateStr(payload.startDt)} ${String(payload.startDt.getHours()).padStart(2, '0')}:${String(payload.startDt.getMinutes()).padStart(2, '0')}`
      : '（报文未提供，按接收时间）'
    let bindings = []
    try {
      bindings = await prisma.pathogenDevice.findMany({
        where: { device_no: payload.deviceNo },
        orderBy: { valid_from: 'asc' },
      })
    } catch (e) {
      console.error(`${TAG} 设备绑定查询异常:`, e)
      return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
    }
    if (authMode === 'device') {
      // 设备密钥模式：报文设备编号必须与密钥所属设备一致（防跨校冒用 / 租户冲突）
      if (payload.deviceNo !== device.device_no) {
        logDenied(ip, 'DEVICE_MISMATCH', { path, deviceNo: device.device_no, schoolCode: device.school_code })
        return reply(res, 403, 'DEVICE_MISMATCH', `报文设备编号 ${payload.deviceNo} 与密钥所属设备不一致`)
      }
    } else if (!bindings.length) {
      logDenied(ip, 'DEVICE_NOT_REGISTERED', { path, deviceNo: payload.deviceNo })
      return reply(res, 403, 'DEVICE_NOT_REGISTERED', `设备编号 ${payload.deviceNo} 未在任何学校登记：请先在控制台「病原体设备」为所属学校绑定该设备编号`)
    }

    const hitBinding = bindings.find((r) => bindingCovers(r, detectionAtMs)) || null
    if (!hitBinding) {
      const ranges = bindings.map((r) => fmtBindingRange(r)).join('；') || '（该编号无任何绑定记录）'
      logDenied(ip, 'DEVICE_BINDING_EXPIRED', { path, deviceNo: payload.deviceNo })
      return reply(res, 403, 'DEVICE_BINDING_EXPIRED',
        `设备编号 ${payload.deviceNo} 在报文检测时间（${detectionText}）没有有效绑定，无法确定所属学校；该编号的绑定期间：${ranges}。请人工复核，或由管理员在控制台核对绑定起止时间`,
        { detectionTime: detectionText, bindings: bindings.map((r) => ({ school_code: r.school_code, range: fmtBindingRange(r) })) })
    }
    if (authMode === 'device' && hitBinding.id !== device.id) {
      // 密钥所属绑定与检测时间命中的绑定不是同一条（换机/跨校流转后仍用旧密钥）
      logDenied(ip, 'DEVICE_BINDING_EXPIRED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
      return reply(res, 403, 'DEVICE_BINDING_EXPIRED',
        `该设备密钥对应的绑定期间为 ${fmtBindingRange(device)}，报文检测时间（${detectionText}）落在另一条绑定（${fmtBindingRange(hitBinding)}）内；请使用当前设备密钥上报`)
    }
    device = hitBinding
    if (authMode !== 'device') {
      // 统一密钥模式：命中的绑定行仍需通过停用/IP 白名单检查
      if (device.status !== 'active' || device.disabled_at) {
        logDenied(ip, 'DEVICE_DISABLED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
        return reply(res, 403, 'DEVICE_DISABLED', `设备 ${device.device_no} 已停用，请联系平台管理员启用`)
      }
      if (!ipAllowed(ip, device.ip_whitelist)) {
        logDenied(ip, 'IP_DENIED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
        return reply(res, 403, 'IP_DENIED', `来源 IP 不在白名单内（${ip}）`)
      }
    }

    // ── ⑤ 设备级限流（按设备滑动窗口；两种模式共用） ──
    const now = Date.now()
    pruneHits(now)
    const limit = Number(device.rate_limit_per_min) > 0 ? Number(device.rate_limit_per_min) : DEFAULT_RATE_LIMIT
    const arr = hits.get(device.id) || []
    if (arr.length >= limit) {
      const retryAfter = Math.max(1, Math.ceil((WINDOW_MS - (now - arr[0])) / 1000))
      logDenied(ip, 'RATE_LIMITED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
      res.setHeader('Retry-After', String(retryAfter))
      return reply(res, 429, 'RATE_LIMITED', `请求过于频繁（上限 ${limit} 次/分钟）`)
    }
    arr.push(now)
    hits.set(device.id, arr)
    flushUsage(device)

    // ── ⑥ 归属学校存在性 ──
    let school
    try {
      school = await prisma.school.findUnique({
        where: { code: device.school_code },
        select: { id: true, code: true, name: true, status: true },
      })
    } catch (e) {
      console.error(`${TAG} 学校查询异常:`, e)
      return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
    }
    if (!school) {
      logDenied(ip, 'SCHOOL_NOT_FOUND', { path, deviceNo: device.device_no, schoolCode: device.school_code })
      return reply(res, 409, 'SCHOOL_NOT_FOUND', '设备归属学校不存在或已被删除，请联系平台管理员重新配置设备')
    }
    if (school.status !== 'active') {
      logDenied(ip, 'SCHOOL_DISABLED', { path, deviceNo: device.device_no, schoolCode: device.school_code })
      return reply(res, 403, 'SCHOOL_DISABLED', '设备归属学校已停用，请联系平台管理员')
    }

    const onlineRunId = runIdFromDetectionNumber(payload.detectionNumber)
    let onlineRun = null
    if (onlineRunId !== null) {
      if (isWriteBarrierActive(device.school_code)) return reply(res, 503, 'TENANT_WRITE_BARRIER', '学校正在恢复数据，请稍后重传')
      try {
        const result = await authorizeOnlineResult(prisma, onlineRunId, device, authMode, payload, req.body)
        if (!result.run) return reply(res, result.status, result.code, result.message)
        onlineRun = result.run
        if (onlineRun.status === 'completed') return reply(res, 200, 0, 'success', { ...onlineRun.receipt, duplicated: true })
        const runWhere = { id: onlineRun.id, result_digest: onlineRun.result_digest }
        res.locals.commitOnlineReceipt = async (receipt) => {
          const completed = await prisma.pathogenOnlineRun.updateMany({
            where: { ...runWhere, status: 'awaiting_result' },
            data: {
              status: 'completed', receipt,
              audit: [...onlineRun.audit, auditEvent('completed', device.device_no, { reportId: receipt.reportId })],
              version: { increment: 1 },
            },
          })
          if (completed.count) return
          const current = await prisma.pathogenOnlineRun.findFirst({ where: { ...runWhere, status: 'completed' } })
          if (current?.receipt?.reportId !== receipt.reportId) throw new Error('online receipt conflict')
        }
        payload = {
          ...payload,
          detectionNumber: onlineRun.parameters.sampleId,
          peopleStr: onlineRun.parameters.inspector,
          sampleStr: onlineRun.parameters.sampleInfo,
        }
      } catch (e) {
        console.error(`${TAG} 联机结果校验失败:`, e.code || e.name)
        return reply(res, 503, 'ONLINE_RUN_UNAVAILABLE', '联机任务暂时无法核实，请重传原报文')
      }
    }

    // ── ⑦ 记录负载构建（食堂识别 + 风险计算） ──
    let canteens
    try {
      canteens = await loadSchoolCanteens(prisma, device.school_code)
    } catch (e) {
      console.warn(`${TAG} 食堂名单读取失败（回落内置默认名单，与手动录入同口径）:`, e.message)
      canteens = BUILTIN_DEFAULT_CANTEENS
    }
    const built = buildPathogenRecordPayload({
      payload,
      deviceNo: device.device_no,
      canteens,
      defaultCanteen: device.default_canteen || null,
      onlineParameters: onlineRun?.parameters,
    })
    if (!built.ok) {
      logDenied(ip, built.code, { path, deviceNo: device.device_no, schoolCode: device.school_code })
      return reply(res, 422, built.code, built.message)
    }

    // ── ⑧ 重复判定（以**芯片编号**为准）+ 复测轮次合并（2026-10-15 与产品确认）──
    //   一张芯片只产生一组数据，且只在芯片测试完成后上传：
    //   · 同芯片 + 内容一致   → 幂等放行（返回既有 reportId，不产生新记录）
    //   · 同芯片 + 内容不一致 → 409 CHIP_REVIEW_REQUIRED「芯片编号重复，请人工复核」
    //                           （仅在既有记录上追加复核标记，不改动检测数据；第二张同编号芯片数据请走人工上传导出报告）
    //   · 同档案不同芯片（食堂 + 样本类型 + 样本描述 + 设备，且检测日期在 CASE_WINDOW_DAYS 天内）
    //                        → 作为**复测轮次**并入既有记录（检测次数 +1，前端按「初检 / 第 N 次检测（复测）」呈现）
    const recordCode = chipRecordCode(payload.chipNumber)
    const factory = tenantClientFactory || createTenantClient
    let db
    try {
      db = factory(prisma, device.school_code)
    } catch (e) {
      console.error(`${TAG} 租户客户端异常:`, e)
      return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
    }

    const targetChip = normalizeChipNumber(payload.chipNumber)
    let chipHit = null
    let chipRecords = []          // 全部同芯片记录（用于按内容指纹判「真重复」）
    let chipRound = null          // 命中的轮次（为空表示命中记录自身的芯片）
    let caseHit = null
    // 档案键（与写入同源；落成派生列 case_key 用于精确检索）
    const caseKeyForBuilt = buildCaseKey({
      canteen: built.data.canteen,
      sampleType: built.data.sampleType,
      sampleInfo: built.data.sampleInfo,
      deviceNo: built.data.deviceNo,
      sampleId: built.data.sampleId,
    })
    try {
      // 芯片命中检索（2026-10-28 压测前加固）：改用派生列 `chip_nos`（GIN 索引）精确命中。
      // 该列维护「本记录自身芯片 + 每次并入的复测轮次芯片」，不再依赖「最近 300 条」窗口
      // —— 旧实现的窗口在数据量增长后会漏判老芯片重传 → 产生重复记录。
      // 取**全部**同芯片记录（可能不止一条：同芯片不同数据会被入库为多条），逐个比对内容指纹
      chipRecords = await db.testRecord.findMany({
        where: { test_type: 'pathogen', chip_nos: { has: targetChip } },
        orderBy: { created_at: 'desc' },
        take: 20,
      })
      chipHit = chipRecords[0] || null
      if (!chipHit) {
        // 同档案候选：按 `case_key` 精确检索（同键通常 1~2 行），再按「检测日期同窗」在内存判定；
        // 取代旧实现「按食堂+样本类型取最近 20 条再逐条比对」（候选超过 20 条会漏合并）。
        const candidates = await db.testRecord.findMany({
          where: { test_type: 'pathogen', case_key: caseKeyForBuilt },
          orderBy: { created_at: 'desc' },
          take: 20,
        })
        caseHit = (candidates || []).find((r) => isSameCase(r, built.data)) || null
      }
    } catch (e) {
      console.error(`${TAG} 重复/档案检索异常:`, e)
      return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
    }

    // ⑧.1 同芯片：**按内容指纹**判「真重复」，而不是按芯片号一刀切
    //   2026-10-28 按现场反馈：同一芯片编号但检测数据不同（不同天 / 同天不同食堂或样本）
    //   **不是重复** → 照常入库为**新记录**（不进复测轮次），只是打人工复核标记，
    //   让管理员判断是「检测时芯片编号录入错误」还是其它原因。
    let chipConflictWith = null
    if (chipHit) {
      // 在所有同芯片记录里找「内容指纹完全一致」的那条 → 真重复 → 幂等
      for (const rec of chipRecords) {
        const rRound = (Array.isArray(rec.result_data?.recheckReports) ? rec.result_data.recheckReports : [])
          .find((x) => x && normalizeChipNumber(x.chipNumber) === targetChip) || null
        const fp = rRound
          ? (rRound.contentFingerprint || null)
          : (rec.result_data?.contentFingerprint || fingerprintOfStoredRecord(rec.result_data, rec.sample_info))
        if (fp && fp === built.data.contentFingerprint) {
          logUploadEvent('pathogen_device_upload_duplicate', `PATHOGEN_DEVICE_UPLOAD_DUPLICATE ${device.device_no}`, {
            device_no: device.device_no, school_code: device.school_code, record_code: rec.record_code,
            chip_number: payload.chipNumber, detection_number: payload.detectionNumber, auth_mode: authMode, ip,
            reason: 'same_chip_same_content',
          })
          return reply(res, 200, 0, 'success', { reportId: rec.record_code, duplicated: true })
        }
      }
      // 全部不一致 → 记为「同芯片不同数据」，稍后建**新记录**并双向打复核标记
      chipConflictWith = chipHit
      console.log(`${TAG} 同芯片不同数据（将新建记录并标记复核）: chip=${payload.chipNumber} 既有记录=${chipHit.record_code} 本次检测=${payload.detectionNumber}`)
    }

    // ⑧.2 同档案不同芯片 → 复测轮次并入既有记录
    //   ⚠️ 同芯片不同数据时**不得**走并入路径（它属于"另一批数据"，不是同一样本的复测）
    //   ⚠️ 2026-10-28 压测前加固：改为**乐观锁 CAS**（where version = 读到的值，写入时 version+1）。
    //   旧实现是「读 rounds → update 整体覆盖」，同一档案被多张芯片**并发**上报时会互相覆盖：
    //   丢轮次 / 轮次号重复。CAS 失败则重读重算，超过 5 次返回 409（提示重试，本次不丢数据）。
    if (!chipConflictWith && caseHit && isSameCase(caseHit, built.data)) {
      let current = caseHit
      let roundNo = 0
      let lastRound = null
      const MAX_CAS_ATTEMPTS = 5
      // 本轮原始报文也归档（重试循环外只写一次，避免重复落盘）
      const recheckArchive = await archiveDevicePayload({
        payload: req.body, // 原始报文（对账用）
        schoolCode: device.school_code,
        deviceNo: device.device_no,
        chipNumber: payload.chipNumber,
        status: 200,
        code: 'RECHECK',
        ip,
      })
      for (let attempt = 1; ; attempt += 1) {
        // ⚠️ 并发重试时本芯片可能**已被另一个请求写入**（新建记录或并入轮次）：
        //    必须重新判一次芯片，否则会把同一张芯片重复并入成多个轮次（2026-10-28 压测实测到 3~5 次重复）。
        if (attempt > 1) {
          const again = await db.testRecord.findFirst({
            where: { test_type: 'pathogen', chip_nos: { has: targetChip } },
            orderBy: { created_at: 'desc' },
          })
          if (again) {
            const againRound = (Array.isArray(again.result_data?.recheckReports) ? again.result_data.recheckReports : [])
              .find((x) => x && normalizeChipNumber(x.chipNumber) === targetChip) || null
            const againFp = againRound
              ? (againRound.contentFingerprint || null)
              : (again.result_data?.contentFingerprint || fingerprintOfStoredRecord(again.result_data, again.sample_info))
            if (againFp && againFp === built.data.contentFingerprint) {
              return reply(res, 200, 0, 'success', { reportId: again.record_code, duplicated: true })
            }
            // 内容不同 → **不是重复**：跳出合并，按「同芯片不同数据」新建记录（打复核标记）
            chipConflictWith = again
            break
          }
        }
        const rounds = Array.isArray(current.result_data?.recheckReports) ? current.result_data.recheckReports : []
        roundNo = rounds.filter((r) => r && r.source === 'device').length + 2 // 父记录本身 = 第 1 轮
        const round = buildDeviceRound({
          built: built.data,
          payload,
          deviceNo: device.device_no,
          roundNo,
          uploadedAt: Date.now(),
          parentInspector: current.sample_info?.inspector || null,
        })
        if (onlineRun) Object.assign(round, {
          onlineRunId: onlineRun.id,
          sampleType: onlineRun.parameters.sampleType,
          remarks: onlineRun.parameters.remarks,
        })
        // 本轮原始报文归档路径（2026-11-03）
        if (recheckArchive.ok) {
          round.rawPayloadArchive = {
            path: recheckArchive.path,
            bytes: recheckArchive.bytes,
            gzBytes: recheckArchive.gzBytes,
            sha256: recheckArchive.sha256,
            at: recheckArchive.at,
          }
        }
        // 初检结论留档：合并会把父记录摘要覆盖为最新轮次，若不留档则「第 1 轮当时的结论」不可追溯
        // （2026-10-28 复核发现：10-22 的阴性结论被 10-26 的阳性覆盖后，顶部摘要再也看不到）
        const initialSummary = current.result_data?.initialSummary || {
          capturedFrom: 'first_round',
          capturedAt: new Date().toISOString(),
          testDate: current.sample_info?.testDate || null,
          inspector: current.sample_info?.inspector || null,
          positiveItems: current.result_data?.positiveItems ?? null,
          riskLevel: current.result_data?.riskLevel ?? null,
          result: current.result_data?.result ?? null,
          finalStatus: current.result_data?.finalStatus ?? null,
          riskReason: current.result_data?.riskReason ?? null,
        }
        const merged = {
          ...current.result_data,
          initialSummary,
          recheckReports: [round, ...rounds],
          // 结论以最新轮次为准（与手动复检 TD-Recheck-Sync 同口径）
          finalStatus: round.isPassed ? '复检通过' : `复检${round.riskLevel}`,
          riskLevel: round.isPassed ? '无风险' : round.riskLevel,
          positiveItems: round.isPassed ? '无' : round.positiveItems,
          positiveDetails: round.positiveDetails,
          riskReason: round.riskReason,
          result: round.isPassed ? '合格' : '不合格',
          modificationLogs: [{
            time: new Date().toLocaleString('zh-CN', { hour12: false }),
            user: `设备 ${device.device_no}`,
            action: '设备复测轮次入库',
            // 检测员变更显式写入变更日志（复测可能换人，需可追溯/可展示）
            content: `${round.roundLabel}（芯片 ${payload.chipNumber}、样本 ${payload.detectionNumber}、检测员 ${round.inspector}${round.inspectorChanged ? `（初检为 ${round.prevInspector}）` : ''}）：${round.riskReason}`,
          }, ...(Array.isArray(current.result_data?.modificationLogs) ? current.result_data.modificationLogs : [])],
        }
        let updatedCount = 0
        try {
          const upd = await db.testRecord.updateMany({
            // 原子前置条件：版本未变 **且本芯片尚未进入该记录**——防并发重复并入同一芯片。
            // ⚠️ Prisma 5.22 的 String[] 过滤器不支持 `hasNot`，用等价的 `NOT: { chip_nos: { has } }`
            //    （生成 SQL 仍是 NOT (chip_nos @> ARRAY[...])，原子性不变）。
            where: { id: current.id, version: current.version, NOT: { chip_nos: { has: targetChip } } },
            data: {
              result_data: merged,
              version: { increment: 1 },
              // 轮次芯片并入检索集合，供后续同芯片判重（GIN has 查询）
              chip_nos: { push: [targetChip] },
            },
          })
          updatedCount = Number(upd?.count || 0)
        } catch (e) {
          console.error(`${TAG} 复测轮次写入异常:`, e)
          return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
        }
        if (updatedCount === 1) { lastRound = round; break }
        if (attempt >= MAX_CAS_ATTEMPTS) {
          console.warn(`${TAG} 复测轮次乐观锁冲突达上限: record=${current.record_code} attempts=${attempt}`)
          logDenied(ip, 'RECORD_BUSY', { path, deviceNo: device.device_no, schoolCode: device.school_code })
          return reply(res, 409, 'RECORD_BUSY',
            `该档案正在被并发更新（同一档案多张芯片同时上报），请稍后重试；本次数据未写入，重试不会产生重复`,
            { reportId: current.record_code })
        }
        // 冲突：重读最新版本后重算轮次号与合并内容
        const fresh = await db.testRecord.findUnique({ where: { id: current.id } })
        if (!fresh) return reply(res, 500, 'INTERNAL_ERROR', '档案在并发更新中消失，请稍后重试')
        current = fresh
        caseHit = fresh
      }
      if (lastRound) {
        const round = lastRound
        await writeRecordAuditLog(db, device.binding_user_id, 'update', 'test_record', caseHit.id, {
          test_type: 'pathogen',
          record_code: caseHit.record_code,
          source: 'device',
          auth_mode: authMode,
          device_no: device.device_no,
          school_code: device.school_code,
          round: roundNo,
          chip_number: payload.chipNumber,
        }, ip)
        prisma.pathogenDevice
          .update({
            where: { id: device.id },
            data: { upload_count: { increment: 1 }, last_upload_at: new Date(), last_used_at: new Date() },
          })
          .catch((e) => console.warn(`${TAG} 设备统计落库失败:`, e.message))
        logUploadEvent('pathogen_device_upload_recheck', `PATHOGEN_DEVICE_UPLOAD_RECHECK ${device.device_no}`, {
          device_no: device.device_no, school_code: device.school_code, record_code: caseHit.record_code,
          round: roundNo, chip_number: payload.chipNumber, detection_number: payload.detectionNumber,
          auth_mode: authMode, ip, canteen: built.data.canteen, risk: round.riskLevel,
        })
        console.log(`${TAG} 设备复测轮次入库: device=${device.device_no} school=${device.school_code} record=${caseHit.record_code} round=${roundNo}`)
        return reply(res, 200, 0, 'success', { reportId: caseHit.record_code, round: roundNo, appended: true })
        return reply(res, 200, 0, 'success', { reportId: caseHit.record_code, round: roundNo, appended: true })
      }
      // lastRound 为空 = 并发重试中发现「同芯片不同数据」→ 落到下方新建记录 + 复核标记路径
    }

    // ── ⑨ 绑定用户校验（created_by not-null 外键的审计归属） ──
    const binding = await assertBindingUser(prisma, device.school_code, device.binding_user_id, factory)
    if (!binding.ok) {
      logDenied(ip, 'BINDING_USER_MISSING', { path, deviceNo: device.device_no, schoolCode: device.school_code })
      return reply(res, 422, 'BINDING_USER_MISSING', `${binding.message}；请在控制台为该设备改绑有效用户`)
    }

    // ── ⑩ 写入（与手动导入同一记录结构 / 同一租户 schema） ──
    const writeData = buildRecordWriteData('pathogen', built.data)
    if (!writeData.ok) {
      logDenied(ip, 'VALIDATION_ERROR', { path, deviceNo: device.device_no, schoolCode: device.school_code })
      return reply(res, 400, 'VALIDATION_ERROR', `参数校验失败：${writeData.message}`)
    }

    // 复核标记（2026-10-28）：数据**照常入库**，只标记「待人工确认」，不再拒绝
    const libFlags = Array.isArray(built.data.reviewFlags) ? built.data.reviewFlags : []
    const writeFlags = [...libFlags]
    let finalRecordCode = recordCode
    if (chipConflictWith) {
      // 同一芯片编号、内容不同 → 视为**另一批数据**：新记录 + 独立 record_code（确定性，重试幂等）
      finalRecordCode = `RC-pathogen-samechip-${createHash('sha256').update(`${targetChip}|${built.data.contentFingerprint}`).digest('hex')}`
      const prevRd = chipConflictWith.result_data || {}
      const prevSi = chipConflictWith.sample_info || {}
      const diffs = []
      if (String(prevSi.testDate || '') !== String(built.data.testDate || '')) diffs.push(`检测日期（既有 ${prevSi.testDate || '—'} / 本次 ${built.data.testDate || '—'}）`)
      if (String(prevSi.canteen || '') !== String(built.data.canteen || '')) diffs.push(`食堂（既有 ${prevSi.canteen || '—'} / 本次 ${built.data.canteen || '—'}）`)
      if (String(prevRd.sampleInfo || '') !== String(built.data.sampleInfo || '')) diffs.push(`样本描述（既有 ${prevRd.sampleInfo || '—'} / 本次 ${built.data.sampleInfo || '—'}）`)
      if (String(prevSi.inspector || '') !== String(built.data.inspector || '')) diffs.push(`检测员（既有 ${prevSi.inspector || '—'} / 本次 ${built.data.inspector || '—'}）`)
      if (String(prevRd.detectionStartAt || '') !== String(built.data.detectionStartAt || '')) diffs.push(`检测时段（既有 ${prevRd.detectionStartAt || '—'} / 本次 ${built.data.detectionStartAt || '—'}）`)
      // 元信息都一样时，差异通常在检测结果上（CT / 判读），也要说清楚，便于管理员判断
      if (String(prevRd.positiveItems || '') !== String(built.data.positiveItems || '')) {
        diffs.push(`阳性项（既有 ${prevRd.positiveItems || '无'} / 本次 ${built.data.positiveItems || '无'}）`)
      }
      const prevCt = prevRd.rawDetection?.ctList || prevRd.ctList || {}
      const nowCt = built.data.rawDetection?.ctList || built.data.ctList || {}
      const ctKeys = [...new Set([...Object.keys(prevCt), ...Object.keys(nowCt)])]
        .filter((k) => String(prevCt[k] ?? '') !== String(nowCt[k] ?? ''))
      if (ctKeys.length) {
        diffs.push(`CT 值（${ctKeys.slice(0, 4).map((k) => `${k}: ${prevCt[k] ?? '—'} → ${nowCt[k] ?? '—'}`).join('，')}${ctKeys.length > 4 ? ' 等' : ''}）`)
      }
      writeFlags.push({
        type: 'chip_number_conflict',
        at: new Date().toISOString(),
        device_no: device.device_no,
        chip_number: payload.chipNumber,
        existing_record: chipConflictWith.record_code,
        existing_detection: prevRd.detectionStartAt || null,
        existing_canteen: prevSi.canteen || null,
        existing_sample: prevRd.sampleInfo || null,
        incoming_detection: built.data.detectionStartAt || null,
        incoming_canteen: built.data.canteen || null,
        incoming_sample: built.data.sampleInfo || null,
        differences: diffs,
        title: '同一芯片编号出现不同检测数据（已按新数据入库，待复核）',
        hint: `芯片编号 ${payload.chipNumber} 已有一条检测记录（${prevRd.detectionStartAt || '—'} / ${prevSi.canteen || '—'} / ${prevRd.sampleInfo || '—'}）。本次差异：${diffs.join('；') || '（检测内容不同）'}。请复核：① 检测时芯片编号是否录入错误（应为另一张芯片）；② 若确为同一张芯片被重复使用，请核对耗材与记录。本条已作为**新记录**入库，未并入原档案。`,
      })
    }

    // 原始报文归档（2026-11-03，方案 B）：gzip 落盘 + 记录里只存路径/大小/哈希，便于与厂商对账
    const payloadArchive = await archiveDevicePayload({
      payload: req.body, // 原始报文（对账用），不是归一化后的 payload
      schoolCode: device.school_code,
      deviceNo: device.device_no,
      chipNumber: payload.chipNumber,
      status: 200,
      code: 'OK',
      ip,
    })

    let record
    try {
      record = await db.testRecord.create({
        data: {
          record_code: finalRecordCode,
          created_by: device.binding_user_id,
          version: 1,
          // 检索派生列（真值仍在 sample_info / result_data）：芯片集合 + 档案键
          chip_nos: [targetChip],
          case_key: caseKeyForBuilt,
          ...writeData.data,
          // 复核标记覆盖写入（数据照常入库，仅标记待人工确认）
          result_data: {
            ...(writeData.data.result_data || {}),
            reviewFlags: writeFlags.slice(0, 20),
            ...(onlineRun ? {
              onlineRunId: onlineRun.id,
              sampleType: onlineRun.parameters.sampleType,
              remarks: onlineRun.parameters.remarks,
            } : {}),
            rawPayloadArchive: payloadArchive.ok
              ? { path: payloadArchive.path, bytes: payloadArchive.bytes, gzBytes: payloadArchive.gzBytes, sha256: payloadArchive.sha256, at: payloadArchive.at }
              : { ok: false, reason: payloadArchive.reason || 'unknown' },
          },
        },
      })
    } catch (e) {
      // P2002：并发重复上传 → 幂等返回既有记录
      if (e.code === 'P2002' || String(e.message || '').includes('Unique constraint')) {
        try {
          const existing = await db.testRecord.findUnique({ where: { record_code: finalRecordCode } })
          if (existing) {
            logUploadEvent('pathogen_device_upload_duplicate', `PATHOGEN_DEVICE_UPLOAD_DUPLICATE ${device.device_no}`, {
              device_no: device.device_no, school_code: device.school_code, record_code: existing.record_code,
              chip_number: payload.chipNumber, detection_number: payload.detectionNumber, auth_mode: authMode, ip,
              reason: 'concurrent_unique_conflict',
            })
            return reply(res, 200, 0, 'success', { reportId: existing.record_code, duplicated: true })
          }
        } catch (_) { /* fallthrough */ }
      }
      console.error(`${TAG} 记录写入异常:`, e)
      return reply(res, 500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试')
    }

    // 冲突标记反向落到既有记录（便于在任一条上看到"同一芯片还有另一批数据"）
    if (chipConflictWith) {
      try {
        const prevFlags = Array.isArray(chipConflictWith.result_data?.reviewFlags) ? chipConflictWith.result_data.reviewFlags : []
        await db.testRecord.update({
          where: { id: chipConflictWith.id },
          data: {
            result_data: {
              ...chipConflictWith.result_data,
              reviewFlags: [{
                ...writeFlags[writeFlags.length - 1],
                reverse: true,
                counterpart_record: finalRecordCode,
                title: '同一芯片编号出现另一批检测数据（对方已作为新记录入库，待复核）',
              }, ...prevFlags].slice(0, 20),
            },
          },
        })
      } catch (e) {
        console.warn(`${TAG} 反向复核标记写入失败（不影响入库）:`, e.message)
      }
    }

    // ── ⑪ 审计与统计（非阻断）──
    // auth_mode 入审计：事后可区分「设备密钥（严格模式）」与「统一上传密钥」两种来源
    await writeRecordAuditLog(db, device.binding_user_id, 'create', 'test_record', record.id, {
      test_type: 'pathogen',
      record_code: recordCode,
      source: 'device',
      auth_mode: authMode,
      device_no: device.device_no,
      school_code: device.school_code,
    }, ip)
    prisma.pathogenDevice
      .update({
        where: { id: device.id },
        data: { upload_count: { increment: 1 }, last_upload_at: new Date(), last_used_at: new Date() },
      })
      .catch((e) => console.warn(`${TAG} 设备统计落库失败:`, e.message))

    logUploadEvent('pathogen_device_upload_ok', `PATHOGEN_DEVICE_UPLOAD_OK ${device.device_no}`, {
      device_no: device.device_no, school_code: device.school_code, record_code: record.record_code,
      chip_number: payload.chipNumber, chip_name: payload.chipName, detection_number: payload.detectionNumber,
      detection_at: detectionText, canteen: built.data.canteen, sample_type: built.data.sampleType,
      risk: built.data.riskLevel, inspector: payload.peopleStr, auth_mode: authMode, ip,
      upload_count: Number(device.upload_count || 0) + 1,
    })
    console.log(`${TAG} 设备上报入库: device=${device.device_no} school=${device.school_code} record=${recordCode}`)
    return reply(res, 200, 0, 'success', {
      reportId: record.record_code,
      // 数据已入库；如需人工确认（食堂不在名单 / 同芯片不同数据）会在此告知
      ...(writeFlags.length ? { reviewRequired: true, reviewTypes: writeFlags.map((f) => f.type) } : {}),
    })
  })

  return router
}

// ───────────────────────── ② 超管配置面 ─────────────────────────

export function createAdminPathogenDeviceRoutes({ prisma, authenticateUser, requirePlatformSuperAdmin, tenantClientFactory }) {
  const router = express.Router()
  router.use(authenticateUser, requirePlatformSuperAdmin)

  // ── 原始上报报文（2026-11-03，方案 B 归档）：**仅超管可见**，供对账/复盘 ──
  //   列表：GET /payloads?days=7&school=&device=&chip=&status=&code=&limit=
  //   正文：GET /payloads/content?path=<归档绝对路径>
  router.get('/payloads', async (req, res) => {
    try {
      const data = await listArchivedPayloads({
        days: req.query.days,
        school: req.query.school,
        device: req.query.device,
        chip: req.query.chip,
        status: req.query.status,
        code: req.query.code,
        limit: req.query.limit,
      })
      // 补学校名称（前端按学校分类展示，代码对人不可读）
      const codes = [...new Set(data.items.map((i) => i.school_code).filter(Boolean))]
      let nameMap = {}
      if (codes.length) {
        const schools = await prisma.school
          .findMany({ where: { code: { in: codes } }, select: { code: true, name: true } })
          .catch(() => [])
        nameMap = Object.fromEntries(schools.map((s) => [s.code, s.name]))
      }
      const items = data.items.map((i) => ({ ...i, school_name: nameMap[i.school_code] || null }))
      // 概览统计（按条目，不受学校/状态前端筛选影响）
      const bySchoolMap = {}
      for (const i of items) {
        const key = i.school_code || '__unknown__'
        if (!bySchoolMap[key]) {
          bySchoolMap[key] = { code: i.school_code || null, name: nameMap[i.school_code] || '未识别（历史文件）', count: 0, failed: 0 }
        }
        bySchoolMap[key].count += 1
        if (Number(i.status) >= 400) bySchoolMap[key].failed += 1
      }
      const stats = {
        total: items.length,
        success: items.filter((i) => Number(i.status) === 200).length,
        failed: items.filter((i) => Number(i.status) >= 400).length,
        bytes: items.reduce((a, i) => a + (Number(i.bytes) || 0), 0),
        gzBytes: items.reduce((a, i) => a + (Number(i.gz_bytes) || 0), 0),
        bySchool: Object.values(bySchoolMap).sort((a, b) => b.count - a.count),
      }
      res.json({ success: true, data: { ...data, items, stats } })
    } catch (e) {
      console.error(`${TAG} 归档列表查询失败:`, e)
      res.status(500).json({ success: false, error: '查询失败' })
    }
  })

  router.get('/payloads/content', async (req, res) => {
    const file = String(req.query.path || '')
    if (!file) return badRequest(res, '缺少 path 参数')
    try {
      const text = await readArchivedPayload(file)
      res.json({ success: true, data: { path: file, payload: JSON.parse(text) } })
    } catch (e) {
      // 路径越界 / 文件不存在 / 内容损坏 统一 404，避免泄露目录结构
      res.status(404).json({ success: false, error: '报文不存在或不可读' })
    }
  })

  /** 新增/修改共用的字段归一（返回 { ok, data } 或 { ok:false, message }）。 */
  async function normalizeDeviceInput(body, { schoolCodeFixed = null } = {}) {
    const errors = []
    const str = (v) => (typeof v === 'string' ? v.trim() : '')

    const deviceNo = str(body.device_no)
    if (!deviceNo) errors.push('device_no 不能为空')
    else if (!DEVICE_NO_RE.test(deviceNo)) errors.push('device_no 仅允许字母/数字/连字符/下划线（1~64 位）')

    const schoolCode = schoolCodeFixed ?? str(body.school_code)
    if (!schoolCode) errors.push('school_code 不能为空')
    else if (!isValidSchoolCode(schoolCode)) errors.push('school_code 非法（仅小写字母/数字/连字符，1~40 位）')

    const bindingUserId = str(body.binding_user_id)
    if (!bindingUserId) errors.push('binding_user_id 不能为空（记录创建人，该校租户内有效用户）')

    const name = str(body.name)
    if (name.length > MAX_DEVICE_NAME) errors.push(`备注名长度不能超过 ${MAX_DEVICE_NAME}`)

    const defaultCanteen = body.default_canteen == null || body.default_canteen === '' ? null : str(body.default_canteen)
    if (defaultCanteen && defaultCanteen.length > 60) errors.push('默认食堂长度不能超过 60')

    let rateLimit = DEFAULT_RATE_LIMIT
    if (body.rate_limit_per_min != null && body.rate_limit_per_min !== '') {
      const n = Number(body.rate_limit_per_min)
      if (!Number.isInteger(n) || n < 1 || n > MAX_RATE_LIMIT) errors.push(`rate_limit_per_min 必须是 1~${MAX_RATE_LIMIT} 的整数`)
      else rateLimit = n
    }

    let ipWhitelist = null
    if (body.ip_whitelist != null) {
      if (!Array.isArray(body.ip_whitelist)) errors.push('ip_whitelist 必须是数组')
      else if (body.ip_whitelist.length > MAX_IP_ENTRIES) errors.push(`ip_whitelist 最多 ${MAX_IP_ENTRIES} 条`)
      else if (body.ip_whitelist.some((ip) => !IP_OR_CIDR_RE.test(String(ip || '').trim()))) errors.push('ip_whitelist 含非法 IP/CIDR')
      else ipWhitelist = body.ip_whitelist.map((ip) => String(ip).trim())
    }

    if (errors.length) return { ok: false, message: errors[0] }

    // 引用完整性：学校存在且启用
    const school = await prisma.school.findUnique({
      where: { code: schoolCode },
      select: { id: true, code: true, name: true, status: true },
    })
    if (!school) return { ok: false, message: `学校 ${schoolCode} 不存在` }
    if (school.status !== 'active') return { ok: false, message: `学校 ${schoolCode} 已停用，不能配置设备` }

    // 默认食堂须在该校食堂名单内（防随手填错导致归属混乱）
    if (defaultCanteen) {
      const canteens = await loadSchoolCanteens(prisma, schoolCode)
      if (canteens.length && !canteens.includes(defaultCanteen)) {
        return {
          ok: false,
          message: `默认食堂「${defaultCanteen}」不在该校食堂名单（${canteens.join('、')}）内；如该校食堂名称不同，请先在 学校管理 → 基本信息 维护食堂列表`,
        }
      }
    }

    // 绑定用户必须存在于该校租户
    const binding = await assertBindingUser(prisma, schoolCode, bindingUserId, tenantClientFactory)
    if (!binding.ok) return { ok: false, message: binding.message }

    return {
      ok: true,
      data: { deviceNo, schoolCode, bindingUserId, name: name || null, defaultCanteen, rateLimit, ipWhitelist },
    }
  }

  /** 同编号是否已有「在用」绑定（valid_to 为空）。 */
  async function findActiveBinding(deviceNo, excludeId = null) {
    return prisma.pathogenDevice.findFirst({
      where: { device_no: deviceNo, valid_to: null, ...(excludeId ? { id: { not: excludeId } } : {}) },
    })
  }

  /** 同编号区间重叠检测：[from, to) 与既有绑定区间不得重叠（to 为空 = 至今）。 */
  async function findOverlappingBinding(deviceNo, from, to, excludeId = null) {
    const rows = await prisma.pathogenDevice.findMany({
      where: { device_no: deviceNo, ...(excludeId ? { id: { not: excludeId } } : {}) },
    })
    const fromMs = from ? new Date(from).getTime() : -Infinity
    const toMs = to ? new Date(to).getTime() : Infinity
    return rows.find((r) => {
      const rf = r.valid_from ? new Date(r.valid_from).getTime() : -Infinity
      const rt = r.valid_to ? new Date(r.valid_to).getTime() : Infinity
      return fromMs < rt && rf < toMs
    }) || null
  }

  // ── 查询 ──
  router.get('/', async (req, res) => {
    try {
      const schoolCode = typeof req.query.school_code === 'string' ? req.query.school_code.trim() : ''
      const where = schoolCode ? { school_code: schoolCode } : {}
      const rows = await prisma.pathogenDevice.findMany({
        where,
        orderBy: [{ school_code: 'asc' }, { created_at: 'asc' }],
      })
      const bindingUsers = await resolveBindingUsers(prisma, rows, tenantClientFactory)
      res.json({
        success: true,
        data: rows.map((r) => toDeviceView(r, bindingUsers.get(`${r.school_code}:${r.binding_user_id}`) || null)),
        total: rows.length,
      })
    } catch (e) {
      console.error(`${TAG} 设备列表查询失败:`, e)
      res.status(500).json({ success: false, error: '查询失败' })
    }
  })

  // ── 变更设备编号（台账：关旧建新，同一事务；换机/替代设备场景） ──
  router.post('/:id/replace', async (req, res) => {
    try {
      const row = await prisma.pathogenDevice.findUnique({ where: { id: req.params.id } })
      if (!row) return res.status(404).json({ success: false, error: '设备不存在' })
      if (row.valid_to) return badRequest(res, '该绑定已结束，无法变更；如需恢复请在控制台重新新增该设备编号')

      const body = req.body || {}
      const newDeviceNo = String(body.new_device_no || '').trim()
      if (!DEVICE_NO_RE.test(newDeviceNo)) return badRequest(res, 'new_device_no 仅允许字母/数字/连字符/下划线（1~64 位）')
      if (newDeviceNo === row.device_no) return badRequest(res, '新设备编号不能与原编号相同（同编号重传请直接使用原密钥）')

      const rawEffective = body.effective_date
      const effectiveAt = (rawEffective === null || rawEffective === undefined || String(rawEffective).trim() === '')
        ? new Date()
        : parseBindingDate(rawEffective)
      if (!effectiveAt) return badRequest(res, 'effective_date 日期格式不正确（应为 YYYY-MM-DD）')
      if (effectiveAt.getTime() <= new Date(row.valid_from).getTime()) {
        return badRequest(res, `生效日期必须晚于原绑定起始时间（${fmtBindingRange(row)}）`)
      }
      const activeConflict = await findActiveBinding(newDeviceNo)
      if (activeConflict) {
        return badRequest(res, `新设备编号 ${newDeviceNo} 已存在「在用」绑定（${fmtBindingRange(activeConflict)}，归属 ${activeConflict.school_code}）`)
      }
      const overlapped = await findOverlappingBinding(newDeviceNo, effectiveAt, null)
      if (overlapped) {
        return badRequest(res, `新设备编号 ${newDeviceNo} 的绑定区间与既有绑定重叠（${fmtBindingRange(overlapped)}，归属 ${overlapped.school_code}）`)
      }

      // 继承原绑定的运维配置（body 有传则以 body 为准）
      const norm = await normalizeDeviceInput({
        device_no: newDeviceNo,
        school_code: row.school_code,
        binding_user_id: body.binding_user_id || row.binding_user_id,
        name: body.name !== undefined ? body.name : row.name,
        default_canteen: body.default_canteen !== undefined ? body.default_canteen : row.default_canteen,
        rate_limit_per_min: body.rate_limit_per_min ?? row.rate_limit_per_min,
        ip_whitelist: body.ip_whitelist !== undefined ? body.ip_whitelist : (Array.isArray(row.ip_whitelist) ? row.ip_whitelist : []),
      }, { schoolCodeFixed: row.school_code })
      if (!norm.ok) return badRequest(res, norm.message)
      const d = norm.data

      const key = generateDeviceKey()
      const [closed, created] = await prisma.$transaction([
        prisma.pathogenDevice.update({ where: { id: row.id }, data: { valid_to: effectiveAt } }),
        prisma.pathogenDevice.create({
          data: {
            device_no: d.deviceNo,
            school_code: d.schoolCode,
            binding_user_id: d.bindingUserId,
            name: d.name,
            default_canteen: d.defaultCanteen,
            rate_limit_per_min: d.rateLimit,
            ip_whitelist: d.ipWhitelist,
            key_hash: key.hash,
            key_prefix: key.prefix,
            key_last4: key.last4,
            valid_from: effectiveAt,
            created_by: req.user?.userId || null,
          },
        }),
      ])
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.replace,
        actor: req.user?.userId || null,
        targetId: created.id,
        targetSchoolCode: row.school_code,
        details: {
          from_device_no: row.device_no,
          to_device_no: d.deviceNo,
          effective_date: fmtLocalDate(effectiveAt),
          closed_binding_id: closed.id,
          closed_range: fmtBindingRange(closed),
        },
      })
      res.json({
        success: true,
        data: {
          apiKey: key.plain,
          device: toDeviceView(created),
          closed: toDeviceView(closed),
          message: `旧绑定（${row.device_no}）已结束于 ${fmtLocalDate(effectiveAt)}，新绑定（${d.deviceNo}）自该日生效；旧密钥立即失效，请配置到替代设备`,
        },
      })
    } catch (e) {
      console.error(`${TAG} 变更设备编号失败:`, e)
      res.status(500).json({ success: false, error: '变更失败' })
    }
  })

  // ── 调取设备原始报文（2026-11-03，方案 B 归档：gzip 落盘，库里只存路径） ──
  //   用途：与厂商对账「你到底传了什么」、复盘被拒报文。
  //   ?round=N 可查看某个复测轮次当次的报文（不传则取父记录第 1 轮）。
  router.get('/:id/raw-payload', async (req, res) => {
    try {
      // 说明：检测记录在 tenant 库，本端点按 record_id + school_code 定位
      const recordId = req.query.record_id
      if (!recordId) return badRequest(res, '需要提供 record_id（检测记录 id）')
      const schoolCode = String(req.query.school_code || '').trim()
      if (!/^[a-z0-9_]{1,32}$/.test(schoolCode)) return badRequest(res, '需要提供合法的 school_code')
      const db = createTenantClient(prisma, schoolCode)
      const rec = await db.testRecord.findUnique({ where: { id: String(recordId) } })
      if (!rec) return res.status(404).json({ success: false, error: '检测记录不存在' })
      const rd = rec.result_data || {}
      const roundNo = req.query.round ? Number(req.query.round) : null
      let archive = null
      let source = 'parent'
      if (roundNo && Array.isArray(rd.recheckReports)) {
        const round = rd.recheckReports.find((x) => Number(x?.roundNo) === roundNo)
        archive = round?.rawPayloadArchive || null
        source = `round:${roundNo}`
      } else {
        archive = rd.rawPayloadArchive || null
      }
      if (!archive?.path) {
        return res.status(404).json({ success: false, error: '该记录没有归档报文（可能是在归档功能上线前上传的）', data: { source } })
      }
      const text = await readArchivedPayload(archive.path)
      res.json({
        success: true,
        data: {
          source,
          record_code: rec.record_code,
          archive: { bytes: archive.bytes, gzBytes: archive.gzBytes, sha256: archive.sha256, at: archive.at },
          payload: JSON.parse(text),
        },
      })
    } catch (e) {
      console.error(`${TAG} 调取原始报文失败:`, e)
      res.status(500).json({ success: false, error: '调取失败' })
    }
  })

  // ── 结束绑定（设备报废/退租；只写 valid_to，历史永久保留） ──
  router.post('/:id/close', async (req, res) => {
    try {
      const row = await prisma.pathogenDevice.findUnique({ where: { id: req.params.id } })
      if (!row) return res.status(404).json({ success: false, error: '设备不存在' })
      if (row.valid_to) return badRequest(res, `该绑定已于 ${fmtLocalDate(row.valid_to)} 结束`)
      const rawEnd = req.body?.end_date
      const endAt = (rawEnd === null || rawEnd === undefined || String(rawEnd).trim() === '')
        ? new Date()
        : parseBindingDate(rawEnd)
      if (!endAt) return badRequest(res, 'end_date 日期格式不正确（应为 YYYY-MM-DD）')
      if (endAt.getTime() <= new Date(row.valid_from).getTime()) {
        return badRequest(res, `结束日期必须晚于绑定起始时间（${fmtBindingRange(row)}）`)
      }
      const updated = await prisma.pathogenDevice.update({ where: { id: row.id }, data: { valid_to: endAt } })
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.close,
        actor: req.user?.userId || null,
        targetId: row.id,
        targetSchoolCode: row.school_code,
        details: { device_no: row.device_no, end_date: fmtLocalDate(endAt), range: fmtBindingRange(updated) },
      })
      res.json({ success: true, data: toDeviceView(updated) })
    } catch (e) {
      console.error(`${TAG} 结束绑定失败:`, e)
      res.status(500).json({ success: false, error: '操作失败' })
    }
  })

  // ── 导出（灾后重建；含 key_hash，不含明文） ──
  router.get('/export', async (_req, res) => {
    try {
      const rows = await prisma.pathogenDevice.findMany({ orderBy: { created_at: 'asc' } })
      // 统一上传密钥（单活：仅导最新一行；含 key_hash、不含明文——灾后重建用）
      const pkRow = await prisma.pathogenUploadKey.findFirst({ orderBy: [{ created_at: 'desc' }, { id: 'desc' }] })
      res.json({
        success: true,
        data: {
          version: 1,
          exported_at: new Date().toISOString(),
          devices: rows.map((r) => ({
            id: r.id,
            device_no: r.device_no,
            school_code: r.school_code,
            name: r.name ?? null,
            binding_user_id: r.binding_user_id,
            default_canteen: r.default_canteen ?? null,
            status: r.status,
            key_hash: r.key_hash,
            key_prefix: r.key_prefix,
            key_last4: r.key_last4,
            rate_limit_per_min: r.rate_limit_per_min,
            ip_whitelist: Array.isArray(r.ip_whitelist) ? r.ip_whitelist : [],
            // 绑定台账：区间随导出保留，便于灾后重建还原历史（2026-10-16）
            valid_from: r.valid_from ?? null,
            valid_to: r.valid_to ?? null,
          })),
          // 统一上传密钥（B 方案）：仅最新一行（单活）；不含明文
          platform_key: pkRow ? {
            key_hash: pkRow.key_hash,
            key_prefix: pkRow.key_prefix,
            key_last4: pkRow.key_last4,
            status: pkRow.status,
          } : null,
        },
      })
    } catch (e) {
      console.error(`${TAG} 设备导出失败:`, e)
      res.status(500).json({ success: false, error: '导出失败' })
    }
  })

  // ── 统一上传密钥（B 方案）：查询 / 创建或轮换 / 启停 ──
  // 语义：全平台单活——同一时刻至多一行 status='active'（创建/轮换 = 停旧 + 建新，保留历史行）。
  // ⚠️ 静态路由必须先于 `/:id` 动态路由注册（Express 按注册顺序匹配，否则 'platform-key' 会被当作 id）。
  const platformKeyView = (row) => (row ? {
    id: row.id,
    status: row.status,
    key_prefix: row.key_prefix,
    key_last4: row.key_last4,
    disabled_at: row.disabled_at ?? null,
    last_used_at: row.last_used_at ?? null,
    created_at: row.created_at ?? null,
  } : null)

  router.get('/platform-key', async (_req, res) => {
    try {
      const row = await prisma.pathogenUploadKey.findFirst({ orderBy: [{ created_at: 'desc' }, { id: 'desc' }] })
      res.json({ success: true, data: { exists: !!row, key: platformKeyView(row) } })
    } catch (e) {
      console.error(`${TAG} 统一密钥查询失败:`, e)
      res.status(500).json({ success: false, error: '查询失败' })
    }
  })

  // 创建或轮换：停用现有 active 行 + 插入新行（同一事务，外部无"双活"窗口）；明文仅此一次返回
  router.post('/platform-key', async (req, res) => {
    try {
      const key = generateDeviceKey()
      // 单活：先停用全部 active 行，再建新行（同一事务；外部无"双活"窗口）
      const [disableResult, created] = await prisma.$transaction([
        prisma.pathogenUploadKey.updateMany({
          where: { status: 'active' },
          data: { status: 'disabled', disabled_at: new Date() },
        }),
        prisma.pathogenUploadKey.create({
          data: {
            key_hash: key.hash,
            key_prefix: key.prefix,
            key_last4: key.last4,
            status: 'active',
            created_by: req.user?.userId || null,
          },
        }),
      ])
      const rotated = Number(disableResult?.count) > 0
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.platformKey,
        actor: req.user?.userId || null,
        targetId: created.id,
        targetSchoolCode: null,
        details: { rotated, key_prefix: created.key_prefix, key_last4: created.key_last4 },
      })
      res.json({ success: true, data: { apiKey: key.plain, rotated, key: platformKeyView(created) } })
    } catch (e) {
      console.error(`${TAG} 统一密钥创建/轮换失败:`, e)
      res.status(500).json({ success: false, error: '创建或轮换失败' })
    }
  })

  // 启停：作用于最新一行（单活语义下即当前生效密钥）
  router.patch('/platform-key', async (req, res) => {
    try {
      const status = req.body?.status
      if (status !== 'active' && status !== 'disabled') return badRequest(res, "status 必须为 'active' 或 'disabled'")
      const row = await prisma.pathogenUploadKey.findFirst({ orderBy: [{ created_at: 'desc' }, { id: 'desc' }] })
      if (!row) return badRequest(res, '尚未创建统一上传密钥（请先「创建」）')
      const updated = await prisma.pathogenUploadKey.update({
        where: { id: row.id },
        data: status === 'disabled'
          ? { status: 'disabled', disabled_at: new Date() }
          : { status: 'active', disabled_at: null },
      })
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.platformKeyToggle,
        actor: req.user?.userId || null,
        targetId: updated.id,
        targetSchoolCode: null,
        details: { status: updated.status },
      })
      res.json({ success: true, data: platformKeyView(updated) })
    } catch (e) {
      console.error(`${TAG} 统一密钥启停失败:`, e)
      res.status(500).json({ success: false, error: '启停失败' })
    }
  })

  // ── 导入（按 id upsert；用于重建/迁移，不动明文密钥） ──
  router.post('/import', async (req, res) => {
    try {
      const list = Array.isArray(req.body?.devices) ? req.body.devices : null
      if (!list) return badRequest(res, 'devices 必须为数组')
      if (list.length > 500) return badRequest(res, '单次最多导入 500 条')
      let upserted = 0
      for (const item of list) {
        if (!item?.id || !item?.device_no || !item?.school_code || !item?.key_hash) {
          return badRequest(res, '导入项缺少 id/device_no/school_code/key_hash')
        }
        await prisma.pathogenDevice.upsert({
          where: { id: String(item.id) },
          create: {
            id: String(item.id),
            device_no: String(item.device_no),
            school_code: String(item.school_code),
            binding_user_id: String(item.binding_user_id || ''),
            name: item.name ?? null,
            default_canteen: item.default_canteen ?? null,
            status: item.status === 'disabled' ? 'disabled' : 'active',
            key_hash: String(item.key_hash),
            key_prefix: String(item.key_prefix || 'pdv_'),
            key_last4: String(item.key_last4 || '****'),
            rate_limit_per_min: Number(item.rate_limit_per_min) > 0 ? Number(item.rate_limit_per_min) : DEFAULT_RATE_LIMIT,
            ip_whitelist: Array.isArray(item.ip_whitelist) ? item.ip_whitelist : null,
          },
          update: {
            device_no: String(item.device_no),
            school_code: String(item.school_code),
            binding_user_id: String(item.binding_user_id || ''),
            name: item.name ?? null,
            default_canteen: item.default_canteen ?? null,
            status: item.status === 'disabled' ? 'disabled' : 'active',
            key_hash: String(item.key_hash),
            key_prefix: String(item.key_prefix || 'pdv_'),
            key_last4: String(item.key_last4 || '****'),
            rate_limit_per_min: Number(item.rate_limit_per_min) > 0 ? Number(item.rate_limit_per_min) : DEFAULT_RATE_LIMIT,
            ip_whitelist: Array.isArray(item.ip_whitelist) ? item.ip_whitelist : null,
          },
        })
        upserted += 1
      }
      // 统一上传密钥（可选）：按 key_hash 去重 upsert——已存在则跳过（不覆盖，避免重建时误换生效密钥）
      const pkIn = req.body?.platform_key
      if (pkIn && typeof pkIn === 'object' && pkIn.key_hash) {
        const dup = await prisma.pathogenUploadKey.findUnique({ where: { key_hash: String(pkIn.key_hash) }, select: { id: true } })
        if (!dup) {
          await prisma.pathogenUploadKey.create({
            data: {
              key_hash: String(pkIn.key_hash),
              key_prefix: String(pkIn.key_prefix || 'pdv_'),
              key_last4: String(pkIn.key_last4 || '****'),
              status: pkIn.status === 'disabled' ? 'disabled' : 'active',
            },
          })
          upserted += 1
        }
      }
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.import,
        actor: req.user?.userId || null,
        details: { upserted },
      })
      res.json({ success: true, data: { upserted } })
    } catch (e) {
      console.error(`${TAG} 设备导入失败:`, e)
      res.status(500).json({ success: false, error: '导入失败' })
    }
  })

  // ── 新增 ──
  router.post('/', async (req, res) => {
    try {
      const norm = await normalizeDeviceInput(req.body || {})
      if (!norm.ok) return badRequest(res, norm.message)
      const { deviceNo, schoolCode, bindingUserId, name, defaultCanteen, rateLimit, ipWhitelist } = norm.data

      // 台账口径：同一编号可有多条历史绑定，但**至多一条在用**，且区间不得重叠
      const rawFrom = req.body?.valid_from
      const validFrom = (rawFrom === null || rawFrom === undefined || String(rawFrom).trim() === '')
        ? new Date()
        : parseBindingDate(rawFrom)
      if (!validFrom) return badRequest(res, 'valid_from 日期格式不正确（应为 YYYY-MM-DD）')
      const activeConflict = await findActiveBinding(deviceNo)
      if (activeConflict) {
        return badRequest(res, `设备编号 ${deviceNo} 已有一条「在用」绑定（${fmtBindingRange(activeConflict)}，归属 ${activeConflict.school_code}）；如需换设备请使用「变更编号」，跨校流转请先结束旧绑定`)
      }
      const overlapped = await findOverlappingBinding(deviceNo, validFrom, null)
      if (overlapped) {
        return badRequest(res, `绑定起始时间与既有绑定区间重叠（${fmtBindingRange(overlapped)}，归属 ${overlapped.school_code}）：同一设备编号的绑定区间不得重叠`)
      }

      const key = generateDeviceKey()
      const row = await prisma.pathogenDevice.create({
        data: {
          device_no: deviceNo,
          school_code: schoolCode,
          binding_user_id: bindingUserId,
          name,
          default_canteen: defaultCanteen,
          rate_limit_per_min: rateLimit,
          ip_whitelist: ipWhitelist,
          key_hash: key.hash,
          key_prefix: key.prefix,
          key_last4: key.last4,
          valid_from: validFrom,
          created_by: req.user?.userId || null,
        },
      })
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.create,
        actor: req.user?.userId || null,
        targetId: row.id,
        targetSchoolCode: schoolCode,
        details: { device_no: deviceNo, binding_user_id: bindingUserId, default_canteen: defaultCanteen },
      })
      // 明文密钥仅此一次返回
      res.json({ success: true, data: { ...toDeviceView(row), apiKey: key.plain } })
    } catch (e) {
      if (e.code === 'P2002') return badRequest(res, '设备编号已存在（全局唯一）')
      console.error(`${TAG} 设备新增失败:`, e)
      res.status(500).json({ success: false, error: '新增失败' })
    }
  })

  // ── 修改 ──
  router.patch('/:id', async (req, res) => {
    try {
      const row = await prisma.pathogenDevice.findUnique({ where: { id: req.params.id } })
      if (!row) return res.status(404).json({ success: false, error: '设备不存在' })

      const body = req.body || {}
      // device_no / school_code 不可变（变更 = 删旧建新，保证映射稳定与已上传记录归属清晰）
      if (body.device_no != null && String(body.device_no).trim() !== row.device_no) {
        return badRequest(res, 'device_no 不可修改；如需变更请删除后重新配置')
      }
      if (body.school_code != null && String(body.school_code).trim() !== row.school_code) {
        return badRequest(res, 'school_code 不可修改；如需变更请删除后重新配置')
      }

      const norm = await normalizeDeviceInput(
        {
          device_no: row.device_no,
          school_code: row.school_code,
          binding_user_id: body.binding_user_id ?? row.binding_user_id,
          name: body.name ?? row.name ?? '',
          default_canteen: body.default_canteen ?? row.default_canteen,
          rate_limit_per_min: body.rate_limit_per_min ?? row.rate_limit_per_min,
          ip_whitelist: body.ip_whitelist ?? row.ip_whitelist,
        },
        { schoolCodeFixed: row.school_code },
      )
      if (!norm.ok) return badRequest(res, norm.message)

      const patch = {
        binding_user_id: norm.data.bindingUserId,
        name: norm.data.name,
        default_canteen: norm.data.defaultCanteen,
        rate_limit_per_min: norm.data.rateLimit,
        ...(norm.data.ipWhitelist ? { ip_whitelist: norm.data.ipWhitelist } : {}),
      }

      // 绑定期间（台账）：起止可编辑——补录历史（把起始日提前）、纠正误录、缩短或恢复绑定。
      // 口径与 close/replace 完全一致：日期解析为**本地零点**，区间为 [valid_from, valid_to)，
      // valid_to 为空 = 至今；传 null/空串即清空结束时间（恢复「在用」）。
      const rangeBefore = fmtBindingRange(row)
      let rangeTouched = false
      let nextFrom = row.valid_from
      let nextTo = row.valid_to
      if (body.valid_from !== undefined) {
        const parsed = parseBindingDate(body.valid_from)
        if (!parsed) return badRequest(res, 'valid_from 日期格式不正确（应为 YYYY-MM-DD）')
        nextFrom = parsed
        rangeTouched = true
      }
      if (body.valid_to !== undefined) {
        if (body.valid_to === null || String(body.valid_to).trim() === '') {
          nextTo = null
        } else {
          const parsed = parseBindingDate(body.valid_to)
          if (!parsed) return badRequest(res, 'valid_to 日期格式不正确（应为 YYYY-MM-DD，留空表示至今）')
          nextTo = parsed
        }
        rangeTouched = true
      }
      if (rangeTouched) {
        if (!nextFrom) return badRequest(res, '绑定起始时间不能为空')
        if (nextTo && new Date(nextTo).getTime() <= new Date(nextFrom).getTime()) {
          return badRequest(res, `绑定结束日期必须晚于起始日期（本次提交：${fmtLocalDate(nextFrom)} ~ ${fmtLocalDate(nextTo)}）`)
        }
        // 同一设备编号的绑定区间不得重叠（否则同一检测时间能命中两条，归属不确定）
        const overlapped = await findOverlappingBinding(row.device_no, nextFrom, nextTo, row.id)
        if (overlapped) {
          return badRequest(res, `该绑定期间与同一设备编号的另一条绑定重叠（${fmtBindingRange(overlapped)}，归属 ${overlapped.school_code}）：同一编号的绑定区间不得重叠`)
        }
        patch.valid_from = nextFrom
        patch.valid_to = nextTo
      }

      // 启停
      if (body.status != null) {
        if (!['active', 'disabled'].includes(String(body.status))) return badRequest(res, 'status 仅支持 active / disabled')
        if (String(body.status) !== row.status) {
          if (body.status === 'disabled') {
            patch.status = 'disabled'
            patch.disabled_at = new Date()
            patch.disabled_reason = String(body.disabled_reason ?? '').slice(0, MAX_DISABLED_REASON) || null
          } else {
            patch.status = 'active'
            patch.disabled_at = null
            patch.disabled_reason = null
          }
        }
      }

      const updated = await prisma.pathogenDevice.update({ where: { id: row.id }, data: patch })
      await writeAdminOpsLog(prisma, {
        // 期间调整单独留痕（便于事后追查「为什么某时段的报文归属变了」）
        action: rangeTouched ? OPS_ACTION.bindingUpdate : OPS_ACTION.update,
        actor: req.user?.userId || null,
        targetId: row.id,
        targetSchoolCode: row.school_code,
        details: {
          device_no: row.device_no,
          changed: Object.keys(patch),
          ...(rangeTouched
            ? { binding_range_before: rangeBefore, binding_range_after: fmtBindingRange(updated), school_code: row.school_code }
            : {}),
        },
      })
      res.json({ success: true, data: toDeviceView(updated) })
    } catch (e) {
      console.error(`${TAG} 设备修改失败:`, e)
      res.status(500).json({ success: false, error: '修改失败' })
    }
  })

  // ── 删除 ──
  router.delete('/:id', async (req, res) => {
    try {
      const row = await prisma.pathogenDevice.findUnique({ where: { id: req.params.id } })
      if (!row) return res.status(404).json({ success: false, error: '设备不存在' })
      await prisma.pathogenDevice.delete({ where: { id: row.id } })
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.remove,
        actor: req.user?.userId || null,
        targetId: row.id,
        targetSchoolCode: row.school_code,
        details: { device_no: row.device_no },
      })
      res.json({ success: true, message: '已删除；该设备已上传的记录不受影响' })
    } catch (e) {
      console.error(`${TAG} 设备删除失败:`, e)
      res.status(500).json({ success: false, error: '删除失败' })
    }
  })

  // ── 轮换密钥（旧密钥立即失效） ──
  router.post('/:id/rotate-key', async (req, res) => {
    try {
      const row = await prisma.pathogenDevice.findUnique({ where: { id: req.params.id } })
      if (!row) return res.status(404).json({ success: false, error: '设备不存在' })
      const key = generateDeviceKey()
      const updated = await prisma.pathogenDevice.update({
        where: { id: row.id },
        data: { key_hash: key.hash, key_prefix: key.prefix, key_last4: key.last4 },
      })
      await writeAdminOpsLog(prisma, {
        action: OPS_ACTION.rotate,
        actor: req.user?.userId || null,
        targetId: row.id,
        targetSchoolCode: row.school_code,
        details: { device_no: row.device_no },
      })
      res.json({ success: true, data: { ...toDeviceView(updated), apiKey: key.plain } })
    } catch (e) {
      console.error(`${TAG} 密钥轮换失败:`, e)
      res.status(500).json({ success: false, error: '轮换失败' })
    }
  })

  return router
}

export default { createPathogenDeviceUploadRoutes, createAdminPathogenDeviceRoutes }
