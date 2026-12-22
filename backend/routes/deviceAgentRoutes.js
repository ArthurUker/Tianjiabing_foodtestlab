// deviceAgentRoutes.js — Device Agent 接口二（V0.2，2026-12-22）
//
// ① open 外连面（Agent → FoodSentinel），挂载 /api/open/device-agent：
//    POST /authorization-codes/preview
//    POST /register /rebind /heartbeat /software/status /events
//    GET  /commands/pending
//    POST /commands/result
// ② admin 管理面（平台超管 JWT），挂载 /api/admin：
//    /schools/:schoolCode/device-agent/authorization-codes（GET/POST）
//    /device-agent/authorization-codes/:id/revoke（POST）
//    /device-agents（GET）、/:agentId（GET）、/:agentId/events|commands|bindings（GET）
//    /device-agents/:agentId/start|stop|restart|wake|query-status|maintenance|disable|rebind（POST）
//
// 契约：docs/PATHOGEN_DEVICE_AGENT_V0.2.md（评审已确认：open/admin 分区、授权码默认 24h、
//   授权码改绑 + 超管直改、一校一 Agent、钉钉三级分群+回退、维护语义、开始流程、90 天保留）。
// 所有读写使用 public 权威表（基础 prisma 单例），不触碰租户 schema，不依赖 device_no。

import express from 'express'
import { randomUUID } from 'node:crypto'
import {
  deviceAgentConfig,
  agentClientConfig,
  computeAgentStatus,
  generateAgentId,
  generateAgentKey,
  generateAuthorizationCode,
  sha256,
  text,
  optionalText,
  isPlainObject,
  parseIsoDate,
  isoNow,
  makeAgentError,
  validateSoftwareStatus,
  validateAgentEvent,
  publicRuntime,
  AUTH_CODE_RE,
  AUTH_CODE_PURPOSES,
  COMMAND_STATUSES,
  COMMAND_ROUTE_TYPES,
} from '../lib/deviceAgent.js'
import {
  createDeviceAgentService,
  viewCommand,
  viewAuthCode,
  auditActorFromRequest,
} from '../lib/deviceAgentService.js'

function fail(res, status, error, code) {
  return res.status(status).json(code ? { error, code } : { error })
}

function protect(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
}

// ───────────────────────── 轻量内存限流（单实例口径同现有项目） ─────────────────────────
function createRateLimiter() {
  const hits = new Map()
  function allow(key, limit, windowMs = 60_000) {
    const now = Date.now()
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs)
    if (arr.length >= limit) {
      hits.set(key, arr)
      return { ok: false, retryAfter: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) }
    }
    arr.push(now)
    hits.set(key, arr)
    return { ok: true }
  }
  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [k, arr] of hits) {
      if (!arr.length || now - arr[arr.length - 1] > 120_000) hits.delete(k)
    }
  }, 60_000)
  if (typeof cleanup.unref === 'function') cleanup.unref()
  return { allow }
}

function clientIp(req) {
  return String(req.ip || req.headers?.['x-forwarded-for'] || 'unknown').split(',')[0].trim()
}

function bindingChanged(res, agent, school, now = new Date()) {
  return res.status(409).json({
    error: '绑定版本已变化，请使用最新 binding_version 与学校概要更新本地',
    code: 'BINDING_CHANGED',
    binding_version: agent.binding_version,
    school: { id: school.id, code: school.code, name: school.name },
    server_time: isoNow(now),
  })
}

function authCodeLookupError(res, row, expectedPurpose = null) {
  if (!row) return fail(res, 404, '授权码无效', 'AUTHORIZATION_CODE_INVALID')
  if (expectedPurpose && row.purpose !== expectedPurpose) {
    return fail(res, 410, '授权码用途不符', 'AUTHORIZATION_CODE_INVALID')
  }
  if (row.status === 'used') return fail(res, 410, '授权码已使用', 'AUTHORIZATION_CODE_USED')
  if (row.status === 'revoked') return fail(res, 410, '授权码已撤销', 'AUTHORIZATION_CODE_REVOKED')
  if (row.status === 'expired' || new Date(row.expires_at).getTime() <= Date.now()) {
    return fail(res, 410, '授权码已过期', 'AUTHORIZATION_CODE_EXPIRED')
  }
  if (row.status !== 'active') return fail(res, 410, '授权码不可用', 'AUTHORIZATION_CODE_INVALID')
  return null
}

function validateInstallFields(body) {
  const out = {}
  for (const [field, max] of [['name', 80], ['hostname', 120], ['agent_version', 40], ['os_version', 120], ['os_arch', 40]]) {
    const src = field === 'name' ? body.agent_name : body[field]
    const parsed = optionalText(src, max)
    if (!parsed.ok) return { ok: false, message: `${field === 'name' ? 'agent_name' : field} 过长或含控制字符` }
    out[field] = parsed.value
  }
  return { ok: true, value: out }
}

function validateEventBatch(body) {
  if (!Array.isArray(body.events) || body.events.length === 0) {
    return { ok: false, message: 'events 必须为非空数组' }
  }
  if (body.events.length > 50) return { ok: false, message: '单次最多上报 50 条事件' }
  return { ok: true }
}

function serializeAgentSummary(agent, schoolMap, runtime, cfg, now) {
  const school = schoolMap.get(agent.school_id) || { id: agent.school_id, code: agent.school_code, name: agent.school_code }
  return {
    agent_id: agent.id,
    school: { id: school.id, code: school.code, name: school.name },
    agent_name: agent.name || null,
    hostname: agent.hostname || runtime?.hostname || null,
    agent_version: agent.agent_version || runtime?.agent_version || null,
    os_version: agent.os_version || null,
    os_arch: agent.os_arch || null,
    binding_version: agent.binding_version,
    status: agent.status,
    key_prefix: agent.key_prefix,
    key_last4: agent.key_last4,
    registered_by: agent.registered_by || null,
    created_at: agent.created_at,
    disabled_at: agent.disabled_at || null,
    ...publicRuntime(runtime, now, cfg),
  }
}

/**
 * 工厂：返回 { open, admin, service }。
 * open 挂载 /api/open/device-agent；admin 挂载 /api/admin（路由内自带 /schools...、/device-agents...）。
 */
export function createDeviceAgentRoutes({
  prisma,
  notifier = null,
  authenticateUser = null,
  requirePlatformSuperAdmin = null,
  cfg = deviceAgentConfig(),
} = {}) {
  const open = express.Router()
  const admin = express.Router()
  const service = createDeviceAgentService({ prisma, notifier, cfg })
  const limiter = createRateLimiter()

  open.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })

  const requireAgent = protect(async (req, res, next) => {
    try {
      const { agent, school } = await service.authenticateAgentHeaders(req.get('X-Agent-Id'), req.get('X-Agent-Key'))
      req.deviceAgent = agent
      req.deviceAgentSchool = school
      next()
    } catch (e) {
      if (e.status && e.code) return fail(res, e.status, e.message, e.code)
      throw e
    }
  })

  // ───────────── 授权码预览（安装器确认学校） ─────────────
  open.post('/authorization-codes/preview', protect(async (req, res) => {
    const rl = limiter.allow(`preview:${clientIp(req)}`, cfg.register_rate_limit_per_minute)
    if (!rl.ok) {
      res.set('Retry-After', String(rl.retryAfter))
      return fail(res, 429, '请求过于频繁，请稍后再试', 'RATE_LIMITED')
    }
    const plain = typeof req.body?.authorization_code === 'string' ? req.body.authorization_code.trim() : ''
    if (!AUTH_CODE_RE.test(plain)) return fail(res, 410, '授权码无效', 'AUTHORIZATION_CODE_INVALID')
    const row = await prisma.deviceAgentAuthorizationCode.findUnique({ where: { code_hash: sha256(plain) } })
    if (row && row.status === 'active' && new Date(row.expires_at).getTime() <= Date.now()) {
      prisma.deviceAgentAuthorizationCode.update({ where: { id: row.id }, data: { status: 'expired' } }).catch(() => {})
      row.status = 'expired'
    }
    const err = authCodeLookupError(res, row)
    if (err) return err
    const school = await prisma.school.findUnique({
      where: { id: row.school_id },
      select: { id: true, code: true, name: true, status: true },
    })
    if (!school || school.status !== 'active') return fail(res, 403, '学校已停用或不存在', 'SCHOOL_DISABLED')
    return res.json({
      school: { id: school.id, code: school.code, name: school.name },
      purpose: row.purpose,
      expires_at: row.expires_at,
      server_time: isoNow(),
    })
  }))

  // ───────────── 首次注册并绑定学校 ─────────────
  open.post('/register', protect(async (req, res) => {
    const rl = limiter.allow(`register:${clientIp(req)}`, cfg.register_rate_limit_per_minute)
    if (!rl.ok) {
      res.set('Retry-After', String(rl.retryAfter))
      return fail(res, 429, '请求过于频繁，请稍后再试', 'RATE_LIMITED')
    }
    const body = req.body || {}
    const plain = typeof body.authorization_code === 'string' ? body.authorization_code.trim() : ''
    if (!AUTH_CODE_RE.test(plain)) return fail(res, 410, '授权码无效', 'AUTHORIZATION_CODE_INVALID')
    const fields = validateInstallFields(body)
    if (!fields.ok) return fail(res, 400, fields.message, 'VALIDATION_ERROR')

    const now = new Date()
    const codeHash = sha256(plain)
    let result = null
    for (let attempt = 0; attempt < 3 && !result; attempt += 1) {
      const agentId = generateAgentId()
      const key = generateAgentKey()
      try {
        result = await prisma.$transaction(async (tx) => {
          const codeRow = await tx.deviceAgentAuthorizationCode.findUnique({ where: { code_hash: codeHash } })
          if (!codeRow) throw makeAgentError(404, 'AUTHORIZATION_CODE_INVALID', '授权码无效')
          if (codeRow.purpose !== 'register') throw makeAgentError(410, 'AUTHORIZATION_CODE_INVALID', '授权码用途不符')
          if (codeRow.status === 'used') throw makeAgentError(410, 'AUTHORIZATION_CODE_USED', '授权码已使用')
          if (codeRow.status === 'revoked') throw makeAgentError(410, 'AUTHORIZATION_CODE_REVOKED', '授权码已撤销')
          if (codeRow.status === 'expired' || new Date(codeRow.expires_at).getTime() <= now.getTime()) {
            throw makeAgentError(410, 'AUTHORIZATION_CODE_EXPIRED', '授权码已过期')
          }
          const school = await tx.school.findUnique({
            where: { id: codeRow.school_id },
            select: { id: true, code: true, name: true, status: true },
          })
          if (!school || school.status !== 'active') throw makeAgentError(403, 'SCHOOL_DISABLED', '学校已停用或不存在')
          const consumed = await tx.deviceAgentAuthorizationCode.updateMany({
            where: { id: codeRow.id, status: 'active', purpose: 'register', expires_at: { gt: now } },
            data: { status: 'used', used_at: now, used_by_agent_id: agentId },
          })
          if (!consumed.count) throw makeAgentError(410, 'AUTHORIZATION_CODE_USED', '授权码已使用或已过期')
          const agent = await tx.deviceAgent.create({
            data: {
              id: agentId,
              school_id: school.id,
              school_code: school.code,
              name: fields.value.name,
              hostname: fields.value.hostname,
              agent_version: fields.value.agent_version,
              os_version: fields.value.os_version,
              os_arch: fields.value.os_arch,
              key_hash: key.hash,
              key_prefix: key.prefix,
              key_last4: key.last4,
              binding_version: 1,
              status: 'active',
              registered_by: codeRow.issued_by || null,
            },
          })
          await tx.deviceAgentBinding.create({
            data: {
              agent_id: agent.id,
              action: 'register',
              from_school_id: null,
              from_school_code: null,
              to_school_id: school.id,
              to_school_code: school.code,
              binding_version: 1,
              authorization_code_id: codeRow.id,
              operated_by: codeRow.issued_by || null,
              reason: codeRow.note || null,
            },
          })
          await tx.deviceAgentRuntime.create({
            data: {
              agent_id: agent.id,
              agent_version: fields.value.agent_version,
              hostname: fields.value.hostname,
              desired_state: 'running',
              maintenance_mode: false,
              restart_count: 0,
            },
          })
          return { agent, school, codeRow, key }
        })
      } catch (e) {
        if (e?.code === 'P2002' && attempt < 2) continue
        throw e
      }
    }
    if (!result) return fail(res, 500, '注册失败，请重试', 'INTERNAL_ERROR')
    const { agent, school, codeRow, key } = result
    await service.logSystem('info', `[device-agent] 注册并绑定学校 agent=${agent.id} school=${school.code}`, {
      action_type: 'device_agent_register',
      actor_id: 'system',
      actor_username: 'system',
      actor_role: 'system',
      target_id: agent.id,
      target_school_code: school.code,
      binding_version: 1,
      authorization_code_id: codeRow.id,
    })
    await service.recordEventAndNotify({
      eventType: 'AGENT_INSTALLED',
      agent,
      school,
      runtime: null,
      occurredAt: now,
      details: {
        hostname: fields.value.hostname,
        agent_version: fields.value.agent_version,
        os_version: fields.value.os_version,
        binding_version: 1,
      },
      dedupeKey: `${agent.id}:AGENT_INSTALLED`,
      extra: { lines: ['绑定版本：1', `主机名：${fields.value.hostname || '—'}`] },
    }).catch(() => {})

    return res.status(201).json({
      agent_id: agent.id,
      agent_key: key.plain,
      school: { id: school.id, code: school.code, name: school.name },
      binding_version: 1,
      registered_at: now.toISOString(),
      server_time: isoNow(now),
      config: agentClientConfig(cfg),
    })
  }))

  // ───────────── 授权改绑学校 ─────────────
  open.post('/rebind', requireAgent, protect(async (req, res) => {
    const agent = req.deviceAgent
    const plain = typeof req.body?.authorization_code === 'string' ? req.body.authorization_code.trim() : ''
    if (!AUTH_CODE_RE.test(plain)) return fail(res, 410, '授权码无效', 'AUTHORIZATION_CODE_INVALID')
    const reasonParsed = optionalText(req.body?.reason, 200)
    if (!reasonParsed.ok) return fail(res, 400, 'reason 过长或含控制字符', 'VALIDATION_ERROR')
    const now = new Date()
    const codeHash = sha256(plain)

    const outcome = await prisma.$transaction(async (tx) => {
      const codeRow = await tx.deviceAgentAuthorizationCode.findUnique({ where: { code_hash: codeHash } })
      if (!codeRow) throw makeAgentError(404, 'AUTHORIZATION_CODE_INVALID', '授权码无效')
      if (codeRow.purpose !== 'rebind') throw makeAgentError(410, 'AUTHORIZATION_CODE_INVALID', '授权码用途不符')
      if (codeRow.status === 'used') throw makeAgentError(410, 'AUTHORIZATION_CODE_USED', '授权码已使用')
      if (codeRow.status === 'revoked') throw makeAgentError(410, 'AUTHORIZATION_CODE_REVOKED', '授权码已撤销')
      if (codeRow.status === 'expired' || new Date(codeRow.expires_at).getTime() <= now.getTime()) {
        throw makeAgentError(410, 'AUTHORIZATION_CODE_EXPIRED', '授权码已过期')
      }
      const current = await tx.deviceAgent.findUnique({ where: { id: agent.id } })
      if (!current || current.status !== 'active' || current.disabled_at) {
        throw makeAgentError(403, 'AGENT_DISABLED', '守护程序已禁用/注销')
      }
      const target = await tx.school.findUnique({
        where: { id: codeRow.school_id },
        select: { id: true, code: true, name: true, status: true },
      })
      if (!target || target.status !== 'active') throw makeAgentError(403, 'SCHOOL_DISABLED', '学校已停用或不存在')
      if (target.id === current.school_id) {
        throw makeAgentError(400, 'VALIDATION_ERROR', '目标学校与当前绑定学校相同')
      }
      const consumed = await tx.deviceAgentAuthorizationCode.updateMany({
        where: { id: codeRow.id, status: 'active', purpose: 'rebind', expires_at: { gt: now } },
        data: { status: 'used', used_at: now, used_by_agent_id: current.id },
      })
      if (!consumed.count) throw makeAgentError(410, 'AUTHORIZATION_CODE_USED', '授权码已使用或已过期')

      const oldVersion = current.binding_version
      const newVersion = oldVersion + 1
      const updated = await tx.deviceAgent.updateMany({
        where: { id: current.id, binding_version: oldVersion, status: 'active' },
        data: { school_id: target.id, school_code: target.code, binding_version: newVersion },
      })
      if (!updated.count) throw makeAgentError(409, 'BINDING_CHANGED', '守护程序绑定刚发生变化，请重试')
      await tx.deviceAgentBinding.create({
        data: {
          agent_id: current.id,
          action: 'rebind',
          from_school_id: current.school_id,
          from_school_code: current.school_code,
          to_school_id: target.id,
          to_school_code: target.code,
          binding_version: newVersion,
          authorization_code_id: codeRow.id,
          operated_by: codeRow.issued_by || null,
          reason: reasonParsed.value,
        },
      })
      await tx.deviceAgentCommand.updateMany({
        where: { agent_id: current.id, binding_version: oldVersion, status: 'pending' },
        data: {
          status: 'cancelled',
          finished_at: now,
          result_code: 'CANCELLED_BY_REBIND',
          result_message: '改绑学校后旧指令自动失效',
        },
      })
      await tx.deviceAgentRuntime.updateMany({
        where: { agent_id: current.id },
        data: { last_heartbeat_at: null },
      })
      const fresh = await tx.deviceAgent.findUnique({ where: { id: current.id } })
      return { fresh, target, oldVersion, newVersion, from: { id: current.school_id, code: current.school_code }, codeRow }
    })

    const { fresh, target, newVersion, from, codeRow } = outcome
    await service.logSystem('info', `[device-agent] 授权改绑学校 agent=${fresh.id} ${from.code}→${target.code}`, {
      action_type: 'device_agent_rebind',
      actor_id: agent.id,
      actor_username: agent.id,
      actor_role: 'device_agent',
      target_id: fresh.id,
      from_school_code: from.code,
      to_school_code: target.code,
      binding_version: newVersion,
      authorization_code_id: codeRow.id,
    })
    await service.recordEventAndNotify({
      eventType: 'AGENT_REBOUND',
      agent: fresh,
      school: target,
      runtime: null,
      occurredAt: now,
      details: {
        from_school_code: from.code,
        to_school_code: target.code,
        from_school_id: from.id,
        to_school_id: target.id,
        binding_version: newVersion,
        reason: reasonParsed.value,
      },
      dedupeKey: `${fresh.id}:AGENT_REBOUND:${newVersion}`,
      extra: { lines: [`原学校：${from.code}`, `新学校：${target.name}（${target.code}）`, `绑定版本：${newVersion}`] },
    }).catch(() => {})

    return res.json({
      agent_id: fresh.id,
      school: { id: target.id, code: target.code, name: target.name },
      binding_version: newVersion,
      rebound_at: now.toISOString(),
      server_time: isoNow(now),
    })
  }))

  // ───────────── 守护程序心跳 ─────────────
  open.post('/heartbeat', requireAgent, protect(async (req, res) => {
    const agent = req.deviceAgent
    const school = req.deviceAgentSchool
    const body = req.body || {}
    const now = new Date()
    if (!Number.isInteger(body.binding_version) || body.binding_version < 1) {
      return fail(res, 400, 'binding_version 必须为正整数', 'VALIDATION_ERROR')
    }
    if (body.binding_version !== agent.binding_version) {
      return bindingChanged(res, agent, school, now)
    }
    const statusParsed = optionalText(body.agent_status, 20)
    if (!statusParsed.ok) return fail(res, 400, 'agent_status 无效', 'VALIDATION_ERROR')
    const versionParsed = optionalText(body.agent_version, 40)
    if (!versionParsed.ok) return fail(res, 400, 'agent_version 无效', 'VALIDATION_ERROR')
    const hostnameParsed = optionalText(body.hostname, 120)
    if (!hostnameParsed.ok) return fail(res, 400, 'hostname 无效', 'VALIDATION_ERROR')
    let uptime = null
    if (body.uptime_seconds !== undefined && body.uptime_seconds !== null) {
      if (!Number.isInteger(body.uptime_seconds) || body.uptime_seconds < 0 || body.uptime_seconds > 3_650 * 86_400) {
        return fail(res, 400, 'uptime_seconds 必须为非负整数', 'VALIDATION_ERROR')
      }
      uptime = body.uptime_seconds
    }
    if (body.timestamp !== undefined && body.timestamp !== null && !parseIsoDate(body.timestamp, { maxAgeDays: 30 })) {
      return fail(res, 400, 'timestamp 格式无效', 'VALIDATION_ERROR')
    }

    const prior = await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } })
    const priorStatus = computeAgentStatus(prior?.last_heartbeat_at, now, cfg)
    const runtime = await prisma.deviceAgentRuntime.upsert({
      where: { agent_id: agent.id },
      create: {
        agent_id: agent.id,
        last_heartbeat_at: now,
        agent_status: statusParsed.value || 'running',
        agent_version: versionParsed.value || agent.agent_version || null,
        hostname: hostnameParsed.value || agent.hostname || null,
        uptime_seconds: uptime,
        desired_state: 'running',
        maintenance_mode: false,
        restart_count: 0,
      },
      update: {
        last_heartbeat_at: now,
        agent_status: statusParsed.value || 'running',
        ...(versionParsed.value ? { agent_version: versionParsed.value } : {}),
        ...(hostnameParsed.value ? { hostname: hostnameParsed.value } : {}),
        ...(uptime !== null ? { uptime_seconds: uptime } : {}),
      },
    })
    const agentChanges = {}
    if (versionParsed.value && versionParsed.value !== agent.agent_version) agentChanges.agent_version = versionParsed.value
    if (hostnameParsed.value && hostnameParsed.value !== agent.hostname) agentChanges.hostname = hostnameParsed.value
    if (Object.keys(agentChanges).length) {
      await prisma.deviceAgent.update({ where: { id: agent.id }, data: agentChanges }).catch(() => {})
    }

    if (priorStatus === 'abnormal' || priorStatus === 'offline') {
      const lastHb = prior?.last_heartbeat_at ? new Date(prior.last_heartbeat_at) : null
      const downtimeSeconds = lastHb ? Math.max(0, Math.round((now.getTime() - lastHb.getTime()) / 1000)) : null
      await service.recordEventAndNotify({
        eventType: 'AGENT_RECOVERED',
        agent,
        school,
        runtime,
        occurredAt: now,
        details: {
          previous_status: priorStatus,
          last_heartbeat_at: lastHb ? lastHb.toISOString() : null,
          downtime_seconds: downtimeSeconds,
        },
        dedupeKey: `${agent.id}:AGENT_RECOVERED:${lastHb ? lastHb.toISOString() : 'none'}`,
        extra: {
          lines: [
            `恢复时间：${now.toISOString()}`,
            ...(downtimeSeconds != null ? [`恢复耗时：${downtimeSeconds} 秒`] : []),
          ],
          reason: '重新收到守护程序有效心跳，异常解除',
        },
      }).catch(() => {})
    }

    return res.json({
      server_time: isoNow(now),
      binding_version: agent.binding_version,
      school: { id: school.id, code: school.code, name: school.name },
      config: agentClientConfig(cfg, { includeSafeWait: true }),
    })
  }))

  // ───────────── 检测软件状态上报 ─────────────
  open.post('/software/status', requireAgent, protect(async (req, res) => {
    const agent = req.deviceAgent
    const school = req.deviceAgentSchool
    const body = req.body || {}
    const now = new Date()
    if (body.binding_version !== undefined) {
      if (!Number.isInteger(body.binding_version) || body.binding_version < 1) {
        return fail(res, 400, 'binding_version 必须为正整数', 'VALIDATION_ERROR')
      }
      if (body.binding_version !== agent.binding_version) return bindingChanged(res, agent, school, now)
    }
    const parsed = validateSoftwareStatus(body)
    if (!parsed.ok) return fail(res, 400, parsed.message, 'VALIDATION_ERROR')
    const v = parsed.value
    const prior = await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } })
    const pick = (key, val, fallback) => (body[key] !== undefined ? val : (prior?.[fallback] ?? null))

    const next = {
      software_version: pick('software_version', v.software_version, 'software_version'),
      software_status: v.software_status,
      desired_state: body.desired_state !== undefined ? v.desired_state : (prior?.desired_state || 'running'),
      maintenance_mode: body.maintenance_mode !== undefined ? v.maintenance_mode : (prior?.maintenance_mode || false),
      process_id: pick('process_id', v.process_id, 'process_id'),
      api_status: pick('api_status', v.api_status, 'api_status') || 'unknown',
      task_status: pick('task_status', v.task_status, 'task_status') || 'unknown',
      restart_count: body.restart_count !== undefined
        ? (v.restart_count ?? 0)
        : (prior?.restart_count ?? 0),
      last_error: pick('last_error', v.last_error, 'last_error'),
      software_reported_at: now,
    }
    const runtime = await prisma.deviceAgentRuntime.upsert({
      where: { agent_id: agent.id },
      create: {
        agent_id: agent.id,
        ...next,
      },
      update: next,
    })

    // 关键状态跃迁（服务端最终判定；与 Agent events 近窗口去重，避免重复通知）
    const priorStatus = prior?.software_status || null
    const priorApi = prior?.api_status || null
    const priorMaint = prior?.maintenance_mode === true
    const transitions = []
    if (next.maintenance_mode === true && priorMaint === false) {
      transitions.push({ type: 'MAINTENANCE_ENTERED', extra: { lines: ['操作：进入维护模式（禁止自动恢复/自动唤醒/远程启停）'] } })
    }
    if (next.maintenance_mode === false && priorMaint === true) {
      transitions.push({ type: 'MAINTENANCE_EXITED', extra: { lines: ['操作：退出维护模式，恢复正常守护'] } })
    }
    if (next.software_status === 'crashed' && ['running', 'starting', 'restarting'].includes(priorStatus)) {
      transitions.push({ type: 'SOFTWARE_CRASHED', extra: { reason: '检测软件进程异常退出', suggestion: '尝试自动启动检测软件' } })
    }
    if (next.software_status === 'unresponsive' && priorStatus !== 'unresponsive') {
      transitions.push({ type: 'SOFTWARE_UNRESPONSIVE', extra: { reason: '检测软件进程存在但健康检查连续失败', suggestion: '等待安全窗口后自动重启或人工处理' } })
    }
    if (next.software_status === 'running' && ['crashed', 'unresponsive'].includes(priorStatus)) {
      transitions.push({ type: 'SOFTWARE_AUTO_RECOVERED', extra: { lines: ['检测软件已恢复运行'], reason: '检测软件重新进入正常运行状态' } })
    }
    if (['unhealthy', 'unreachable'].includes(next.api_status) && next.software_status !== 'unresponsive' &&
        ['healthy'].includes(priorApi)) {
      transitions.push({ type: 'SOFTWARE_API_UNHEALTHY', extra: { reason: `检测软件 API 状态变为 ${next.api_status}` } })
    }
    for (const tr of transitions) {
      // 近 180 秒同类型事件已存在则跳过（避免与 Agent events 双向重复通知）
      const recent = await prisma.deviceAgentEvent.findFirst({
        where: {
          agent_id: agent.id,
          event_type: tr.type,
          created_at: { gte: new Date(now.getTime() - 180_000) },
        },
        select: { id: true },
      }).catch(() => null)
      if (recent) continue
      await service.recordEventAndNotify({
        eventType: tr.type,
        agent,
        school,
        runtime,
        occurredAt: now,
        details: {
          software_status: next.software_status,
          api_status: next.api_status,
          task_status: next.task_status,
          process_id: next.process_id,
          previous_status: priorStatus,
          previous_api_status: priorApi,
        },
        dedupeKey: `${agent.id}:${tr.type}:${Math.floor(now.getTime() / 180_000)}`,
        extra: tr.extra || {},
      }).catch(() => {})
    }

    return res.json({ accepted: true, server_time: isoNow(now) })
  }))

  // ───────────── 异常/恢复事件上报（支持断网补传） ─────────────
  open.post('/events', requireAgent, protect(async (req, res) => {
    const agent = req.deviceAgent
    const school = req.deviceAgentSchool
    const body = req.body || {}
    const now = new Date()
    if (body.binding_version !== undefined) {
      if (!Number.isInteger(body.binding_version) || body.binding_version < 1) {
        return fail(res, 400, 'binding_version 必须为正整数', 'VALIDATION_ERROR')
      }
      if (body.binding_version !== agent.binding_version) return bindingChanged(res, agent, school, now)
    }
    const batch = validateEventBatch(body)
    if (!batch.ok) return fail(res, 400, batch.message, 'VALIDATION_ERROR')

    const valid = []
    const rejected = []
    for (let i = 0; i < body.events.length; i += 1) {
      const checked = validateAgentEvent(body.events[i])
      if (!checked.ok) {
        const rawId = isPlainObject(body.events[i]) ? body.events[i].event_id : null
        rejected.push({ index: i, event_id: typeof rawId === 'string' ? rawId.slice(0, 64) : null, code: checked.code, message: checked.message })
      } else {
        valid.push(checked.value)
      }
    }
    const duplicates = []
    const accepted = []
    if (valid.length) {
      const existing = await prisma.deviceAgentEvent.findMany({
        where: { event_id: { in: valid.map((v) => v.event_id) } },
        select: { event_id: true },
      })
      const existingSet = new Set(existing.map((x) => x.event_id))
      const runtime = await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } })
      for (const ev of valid) {
        if (existingSet.has(ev.event_id)) {
          duplicates.push(ev.event_id)
          continue
        }
        try {
          await service.recordEventAndNotify({
            eventType: ev.event_type,
            agent,
            school,
            runtime,
            occurredAt: ev.occurred_at,
            details: ev.details,
            dedupeKey: `${agent.id}:${ev.event_type}:${ev.event_id}`,
            eventId: ev.event_id,
          })
          accepted.push(ev.event_id)
        } catch (e) {
          if (e?.code === 'P2002') duplicates.push(ev.event_id)
          else rejected.push({ index: null, event_id: ev.event_id, code: 'INTERNAL_ERROR', message: '事件写入失败' })
        }
      }
    }
    return res.json({ accepted, duplicates, rejected, server_time: isoNow(now) })
  }))

  // ───────────── 获取待执行指令 ─────────────
  open.get('/commands/pending', requireAgent, protect(async (req, res) => {
    const agent = req.deviceAgent
    const school = req.deviceAgentSchool
    const now = new Date()
    // 过期处理：pending 且过期 → expired（全局，避免返回）
    await prisma.deviceAgentCommand.updateMany({
      where: { status: 'pending', expires_at: { lte: now } },
      data: { status: 'expired', finished_at: now, result_code: 'COMMAND_EXPIRED', result_message: '指令过期未执行' },
    }).catch(() => {})
    let commands = await prisma.deviceAgentCommand.findMany({
      where: {
        agent_id: agent.id,
        binding_version: agent.binding_version,
        status: 'pending',
        expires_at: { gt: now },
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      take: 20,
    })
    if (commands.length) {
      await prisma.deviceAgentCommand.updateMany({
        where: { id: { in: commands.map((c) => c.id) }, status: 'pending' },
        data: { delivery_attempts: { increment: 1 }, last_delivered_at: now },
      }).catch(() => {})
      commands = commands.map((c) => ({ ...c, delivery_attempts: (c.delivery_attempts || 0) + 1, last_delivered_at: now }))
    }
    return res.json({
      binding_version: agent.binding_version,
      commands: commands.map((c) => ({
        command_id: c.id,
        type: c.type,
        payload: c.payload || {},
        created_at: c.created_at,
        expires_at: c.expires_at,
        binding_version: c.binding_version,
      })),
      server_time: isoNow(now),
    })
  }))

  // ───────────── 指令执行结果回执 ─────────────
  open.post('/commands/result', requireAgent, protect(async (req, res) => {
    const agent = req.deviceAgent
    const school = req.deviceAgentSchool
    const body = req.body || {}
    const now = new Date()
    if (typeof body.command_id !== 'string' || !body.command_id.trim()) {
      return fail(res, 400, '缺少 command_id', 'VALIDATION_ERROR')
    }
    if (!Number.isInteger(body.binding_version) || body.binding_version < 1) {
      return fail(res, 400, 'binding_version 必须为正整数', 'VALIDATION_ERROR')
    }
    if (body.binding_version !== agent.binding_version) return bindingChanged(res, agent, school, now)
    if (!COMMAND_STATUSES.has(body.status)) {
      return fail(res, 400, 'status 取值无效', 'VALIDATION_ERROR')
    }
    const resultCodeParsed = optionalText(body.result_code, 64)
    if (!resultCodeParsed.ok) return fail(res, 400, 'result_code 无效', 'VALIDATION_ERROR')
    const messageParsed = optionalText(body.message, 300)
    if (!messageParsed.ok) return fail(res, 400, 'message 过长或含控制字符', 'VALIDATION_ERROR')
    let executedAt = null
    if (body.executed_at !== undefined && body.executed_at !== null) {
      executedAt = parseIsoDate(body.executed_at, { maxAgeDays: 30 })
      if (!executedAt) return fail(res, 400, 'executed_at 格式无效', 'VALIDATION_ERROR')
    }
    if (body.details !== undefined && body.details !== null && !isPlainObject(body.details)) {
      return fail(res, 400, 'details 必须为对象', 'VALIDATION_ERROR')
    }
    const details = isPlainObject(body.details) ? body.details : null
    if (details && JSON.stringify(details).length > 8000) return fail(res, 400, 'details 过大', 'VALIDATION_ERROR')

    const command = await prisma.deviceAgentCommand.findUnique({ where: { id: body.command_id.trim() } })
    if (!command || command.agent_id !== agent.id) return fail(res, 404, '指令不存在', 'COMMAND_NOT_FOUND')
    if (command.binding_version !== agent.binding_version) return bindingChanged(res, agent, school, now)
    if (command.status === 'cancelled') return bindingChanged(res, agent, school, now)

    const terminal = ['succeeded', 'failed', 'rejected', 'expired']
    const bodyResultCode = resultCodeParsed.value
    const sameResult = command.status === body.status &&
      (command.status === 'expired' || (command.result_code || null) === (bodyResultCode || null))
    if (terminal.includes(command.status)) {
      if (sameResult) {
        return res.json({ accepted: true, idempotent: true, status: command.status, server_time: isoNow(now) })
      }
      await service.logSystem('warn', `[device-agent] 指令重复回执冲突 command=${command.id}`, {
        action_type: 'device_agent_command_result_conflict',
        actor_id: agent.id,
        target_id: command.id,
        target_school_code: agent.school_code,
        existing_status: command.status,
        incoming_status: body.status,
        existing_result_code: command.result_code || null,
        incoming_result_code: bodyResultCode,
      })
      return fail(res, 409, '同一指令重复回执且结果与首次不同', 'COMMAND_RESULT_CONFLICT')
    }
    if (command.status !== 'pending') {
      // expired 等极少数并发终态
      if (command.status === body.status) {
        return res.json({ accepted: true, idempotent: true, status: command.status, server_time: isoNow(now) })
      }
      return fail(res, 409, '指令已结束，结果冲突', 'COMMAND_RESULT_CONFLICT')
    }

    let finalStatus = body.status
    let finalCode = bodyResultCode
    let finalMessage = messageParsed.value
    if (body.status === 'succeeded' && now.getTime() > new Date(command.expires_at).getTime()) {
      finalStatus = 'expired'
      finalCode = 'COMMAND_EXPIRED'
      finalMessage = '指令已过期，执行结果不计为成功'
    }
    const resultData = {
      details,
      executed_at: executedAt ? executedAt.toISOString() : null,
      reported_binding_version: body.binding_version,
    }
    const updated = await prisma.deviceAgentCommand.updateMany({
      where: { id: command.id, status: 'pending' },
      data: {
        status: finalStatus,
        result_code: finalCode,
        result_message: finalMessage,
        result: resultData,
        executed_at: finalStatus === 'expired' ? null : (executedAt || now),
        finished_at: now,
      },
    })
    if (!updated.count) {
      const fresh = await prisma.deviceAgentCommand.findUnique({ where: { id: command.id } })
      if (fresh && fresh.status === finalStatus &&
          (fresh.status === 'expired' || (fresh.result_code || null) === (finalCode || null))) {
        return res.json({ accepted: true, idempotent: true, status: fresh.status, server_time: isoNow(now) })
      }
      return fail(res, 409, '指令结果刚被并发更新，请重试', 'COMMAND_RESULT_CONFLICT')
    }
    await service.logSystem(finalStatus === 'succeeded' ? 'info' : 'warn', `[device-agent] 指令回执 ${command.type} → ${finalStatus}`, {
      action_type: 'device_agent_command_result',
      actor_id: agent.id,
      actor_username: agent.id,
      actor_role: 'device_agent',
      target_id: command.id,
      target_school_code: agent.school_code,
      command_type: command.type,
      status: finalStatus,
      result_code: finalCode || null,
      message: finalMessage || null,
    })
    const runtime = await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } })
    await service.notifyCommandOutcome({
      command,
      agent,
      school,
      runtime,
      status: finalStatus,
      resultCode: finalCode,
      message: finalMessage,
    }).catch(() => {})

    return res.json({ accepted: true, status: finalStatus, server_time: isoNow(now) })
  }))

  // ───────────────────────── ③ 管理端（平台超管）─────────────────────────
  if (authenticateUser && requirePlatformSuperAdmin) {
    admin.use(authenticateUser, requirePlatformSuperAdmin)
  }
  admin.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })

  async function findAgentOr404(req, res) {
    const agent = await prisma.deviceAgent.findUnique({ where: { id: req.params.agentId } })
    if (!agent) {
      fail(res, 404, '守护程序不存在', 'AGENT_NOT_FOUND')
      return null
    }
    return agent
  }

  async function schoolSelectByCode(schoolCode) {
    return prisma.school.findUnique({
      where: { code: schoolCode },
      select: { id: true, code: true, name: true, status: true },
    })
  }

  // 授权码：生成
  admin.post('/schools/:schoolCode/device-agent/authorization-codes', protect(async (req, res) => {
    const school = await schoolSelectByCode(req.params.schoolCode)
    if (!school) return fail(res, 404, '学校不存在', 'SCHOOL_NOT_FOUND')
    if (school.status !== 'active') return fail(res, 403, '学校已停用', 'SCHOOL_DISABLED')
    const body = req.body || {}
    const purpose = body.purpose === undefined || body.purpose === '' ? 'register' : body.purpose
    if (!AUTH_CODE_PURPOSES.has(purpose)) return fail(res, 400, 'purpose 必须为 register 或 rebind', 'VALIDATION_ERROR')
    let ttl = cfg.auth_code_ttl_seconds
    if (body.ttl_seconds !== undefined && body.ttl_seconds !== null && body.ttl_seconds !== '') {
      if (!Number.isInteger(body.ttl_seconds) || body.ttl_seconds < 60 || body.ttl_seconds > cfg.auth_code_max_ttl_seconds) {
        return fail(res, 400, `ttl_seconds 必须为 60~${cfg.auth_code_max_ttl_seconds} 的整数`, 'VALIDATION_ERROR')
      }
      ttl = body.ttl_seconds
    }
    const note = optionalText(body.note, 200)
    if (!note.ok) return fail(res, 400, 'note 过长或含控制字符', 'VALIDATION_ERROR')
    const now = new Date()
    const code = generateAuthorizationCode()
    const row = await prisma.deviceAgentAuthorizationCode.create({
      data: {
        code_hash: code.hash,
        code_prefix: code.prefix,
        code_last4: code.last4,
        school_id: school.id,
        school_code: school.code,
        purpose,
        status: 'active',
        expires_at: new Date(now.getTime() + ttl * 1000),
        issued_by: req.user?.userId || null,
        note: note.value,
      },
    })
    await service.logAdminOps('device_agent_authorization_code_create', {
      actor: auditActorFromRequest(req),
      targetId: row.id,
      targetSchoolCode: school.code,
      details: { purpose, ttl_seconds: ttl, prefix: row.code_prefix, last4: row.code_last4, expires_at: row.expires_at },
    })
    return res.status(201).json({
      id: row.id,
      authorization_code: code.plain,
      prefix: row.code_prefix,
      last4: row.code_last4,
      school: { id: school.id, code: school.code, name: school.name },
      purpose: row.purpose,
      expires_at: row.expires_at,
      created_at: row.created_at,
      server_time: isoNow(now),
    })
  }))

  // 授权码：列表
  admin.get('/schools/:schoolCode/device-agent/authorization-codes', protect(async (req, res) => {
    const school = await schoolSelectByCode(req.params.schoolCode)
    if (!school) return fail(res, 404, '学校不存在', 'SCHOOL_NOT_FOUND')
    const rows = await prisma.deviceAgentAuthorizationCode.findMany({
      where: { school_id: school.id },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: 100,
    })
    const now = new Date()
    return res.json({
      school: { id: school.id, code: school.code, name: school.name },
      items: rows.map((r) => viewAuthCode(r, now)),
      total: rows.length,
      server_time: isoNow(now),
    })
  }))

  // 授权码：撤销
  admin.post('/device-agent/authorization-codes/:id/revoke', protect(async (req, res) => {
    const row = await prisma.deviceAgentAuthorizationCode.findUnique({ where: { id: req.params.id } })
    if (!row) return fail(res, 404, '授权码不存在', 'AUTHORIZATION_CODE_INVALID')
    if (row.status === 'revoked') return fail(res, 410, '授权码已撤销', 'AUTHORIZATION_CODE_REVOKED')
    if (row.status === 'used') return fail(res, 410, '授权码已使用', 'AUTHORIZATION_CODE_USED')
    if (row.status === 'expired' || new Date(row.expires_at).getTime() <= Date.now()) {
      return fail(res, 410, '授权码已过期', 'AUTHORIZATION_CODE_EXPIRED')
    }
    const updated = await prisma.deviceAgentAuthorizationCode.update({
      where: { id: row.id },
      data: { status: 'revoked' },
    })
    await service.logAdminOps('device_agent_authorization_code_revoke', {
      actor: auditActorFromRequest(req),
      targetId: row.id,
      targetSchoolCode: row.school_code,
      details: { school_code: row.school_code, purpose: row.purpose, prefix: row.code_prefix },
    })
    return res.json(viewAuthCode(updated))
  }))

  // 守护程序列表
  admin.get('/device-agents', protect(async (req, res) => {
    const now = new Date()
    const schoolCode = text(req.query?.school_code, 64)
    const statusFilter = text(req.query?.status, 16)
    const page = Math.max(1, Number.parseInt(String(req.query?.page || '1'), 10) || 1)
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query?.limit || '50'), 10) || 50))
    const where = {
      ...(schoolCode ? { school_code: schoolCode } : {}),
      ...(statusFilter === 'active' || statusFilter === 'disabled' ? { status: statusFilter } : {}),
    }
    const [total, rows] = await Promise.all([
      prisma.deviceAgent.count({ where }),
      prisma.deviceAgent.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ])
    const schoolIds = [...new Set(rows.map((r) => r.school_id))]
    const agentIds = rows.map((r) => r.id)
    const [schools, runtimes] = await Promise.all([
      schoolIds.length ? prisma.school.findMany({ where: { id: { in: schoolIds } }, select: { id: true, code: true, name: true } }) : [],
      agentIds.length ? prisma.deviceAgentRuntime.findMany({ where: { agent_id: { in: agentIds } } }) : [],
    ])
    const schoolMap = new Map(schools.map((s) => [s.id, s]))
    const runtimeMap = new Map(runtimes.map((r) => [r.agent_id, r]))
    return res.json({
      items: rows.map((a) => serializeAgentSummary(a, schoolMap, runtimeMap.get(a.id), cfg, now)),
      total,
      page,
      limit,
      server_time: isoNow(now),
    })
  }))

  // 守护程序详情
  admin.get('/device-agents/:agentId', protect(async (req, res) => {
    const agent = await findAgentOr404(req, res)
    if (!agent) return
    const now = new Date()
    const [school, runtime, events, commands, bindings] = await Promise.all([
      prisma.school.findUnique({ where: { id: agent.school_id }, select: { id: true, code: true, name: true, status: true } }),
      prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } }),
      prisma.deviceAgentEvent.findMany({ where: { agent_id: agent.id }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 10 }),
      prisma.deviceAgentCommand.findMany({ where: { agent_id: agent.id }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 10 }),
      prisma.deviceAgentBinding.findMany({ where: { agent_id: agent.id }, orderBy: [{ binding_version: 'desc' }] }),
    ])
    const schoolMap = new Map(school ? [[school.id, school]] : [])
    const summary = serializeAgentSummary(agent, schoolMap, runtime, cfg, now)
    return res.json({
      ...summary,
      school_status: school?.status || null,
      recent_events: events.map((e) => ({
        id: e.id,
        event_id: e.event_id,
        event_type: e.event_type,
        severity: e.severity,
        occurred_at: e.occurred_at,
        received_at: e.received_at,
        details: e.details,
        notification_level: e.notification_level,
        notified_at: e.notified_at,
        notification_result: e.notification_result,
        created_at: e.created_at,
      })),
      recent_commands: commands.map(viewCommand),
      bindings: bindings.map((b) => ({
        id: b.id,
        action: b.action,
        from_school_id: b.from_school_id,
        from_school_code: b.from_school_code,
        to_school_id: b.to_school_id,
        to_school_code: b.to_school_code,
        binding_version: b.binding_version,
        authorization_code_id: b.authorization_code_id,
        operated_by: b.operated_by,
        reason: b.reason,
        created_at: b.created_at,
      })),
      server_time: isoNow(now),
    })
  }))

  // 事件时间线
  admin.get('/device-agents/:agentId/events', protect(async (req, res) => {
    const agent = await findAgentOr404(req, res)
    if (!agent) return
    const page = Math.max(1, Number.parseInt(String(req.query?.page || '1'), 10) || 1)
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query?.limit || '50'), 10) || 50))
    const where = { agent_id: agent.id }
    const type = text(req.query?.type, 64)
    const severity = text(req.query?.severity, 20)
    if (type) where.event_type = type
    if (severity) where.severity = severity
    const from = req.query?.from ? new Date(String(req.query.from)) : null
    const to = req.query?.to ? new Date(String(req.query.to)) : null
    if (from && !Number.isNaN(from.getTime())) where.occurred_at = { ...(where.occurred_at || {}), gte: from }
    if (to && !Number.isNaN(to.getTime())) where.occurred_at = { ...(where.occurred_at || {}), lte: to }
    const [total, rows] = await Promise.all([
      prisma.deviceAgentEvent.count({ where }),
      prisma.deviceAgentEvent.findMany({ where, orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
    ])
    return res.json({
      items: rows.map((e) => ({
        id: e.id,
        event_id: e.event_id,
        event_type: e.event_type,
        severity: e.severity,
        occurred_at: e.occurred_at,
        received_at: e.received_at,
        details: e.details,
        notification_level: e.notification_level,
        dedupe_key: e.dedupe_key,
        notified_at: e.notified_at,
        notification_result: e.notification_result,
        created_at: e.created_at,
      })),
      total, page, limit,
      server_time: isoNow(),
    })
  }))

  // 指令历史
  admin.get('/device-agents/:agentId/commands', protect(async (req, res) => {
    const agent = await findAgentOr404(req, res)
    if (!agent) return
    const page = Math.max(1, Number.parseInt(String(req.query?.page || '1'), 10) || 1)
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query?.limit || '50'), 10) || 50))
    const where = { agent_id: agent.id }
    const status = text(req.query?.status, 20)
    if (status) where.status = status
    const [total, rows] = await Promise.all([
      prisma.deviceAgentCommand.count({ where }),
      prisma.deviceAgentCommand.findMany({ where, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
    ])
    return res.json({ items: rows.map(viewCommand), total, page, limit, server_time: isoNow() })
  }))

  // 绑定历史
  admin.get('/device-agents/:agentId/bindings', protect(async (req, res) => {
    const agent = await findAgentOr404(req, res)
    if (!agent) return
    const rows = await prisma.deviceAgentBinding.findMany({
      where: { agent_id: agent.id },
      orderBy: [{ binding_version: 'desc' }],
    })
    return res.json({
      items: rows.map((b) => ({
        id: b.id,
        action: b.action,
        from_school_id: b.from_school_id,
        from_school_code: b.from_school_code,
        to_school_id: b.to_school_id,
        to_school_code: b.to_school_code,
        binding_version: b.binding_version,
        authorization_code_id: b.authorization_code_id,
        operated_by: b.operated_by,
        reason: b.reason,
        created_at: b.created_at,
      })),
      total: rows.length,
      server_time: isoNow(),
    })
  }))

  // 指令创建（统一处理）
  function commandHandler(action) {
    const type = COMMAND_ROUTE_TYPES[action]
    return protect(async (req, res) => {
      const body = req.body || {}
      let payload = null
      if (type === 'SET_MAINTENANCE') {
        if (typeof body.enabled !== 'boolean') return fail(res, 400, '维护指令需提供 enabled 布尔值', 'VALIDATION_ERROR')
        if (body.stop_software !== undefined && typeof body.stop_software !== 'boolean') {
          return fail(res, 400, 'stop_software 必须为布尔值', 'VALIDATION_ERROR')
        }
        payload = { enabled: body.enabled, ...(body.stop_software === true ? { stop_software: true } : {}) }
      }
      let result
      try {
        result = await service.createCommand({
          agentId: req.params.agentId,
          type,
          payload,
          actorId: req.user?.userId || null,
          actorUsername: req.user?.username || null,
          actorRole: req.user?.role || null,
          ip: req.ip || null,
          idempotencyKey: req.get('Idempotency-Key') || null,
        })
      } catch (e) {
        if (e.status && e.code) return fail(res, e.status, e.message, e.code)
        throw e
      }
      const view = viewCommand(result.row)
      return res.status(result.created ? 201 : 200).json({ ...view, deduplicated: result.deduplicated })
    })
  }
  for (const action of Object.keys(COMMAND_ROUTE_TYPES)) {
    admin.post(`/device-agents/:agentId/${action}`, commandHandler(action))
  }

  // 注销/禁用守护程序
  admin.post('/device-agents/:agentId/disable', protect(async (req, res) => {
    const agent = await findAgentOr404(req, res)
    if (!agent) return
    const now = new Date()
    if (agent.status === 'disabled') {
      return res.json({ agent_id: agent.id, status: 'disabled', disabled_at: agent.disabled_at, deduplicated: true, server_time: isoNow(now) })
    }
    await prisma.$transaction(async (tx) => {
      await tx.deviceAgent.update({
        where: { id: agent.id },
        data: { status: 'disabled', disabled_at: now },
      })
      await tx.deviceAgentCommand.updateMany({
        where: { agent_id: agent.id, status: 'pending' },
        data: {
          status: 'cancelled',
          finished_at: now,
          result_code: 'CANCELLED_BY_DISABLE',
          result_message: '守护程序已注销，指令取消',
        },
      })
    })
    await service.logAdminOps('device_agent_disable', {
      actor: auditActorFromRequest(req),
      targetId: agent.id,
      targetSchoolCode: agent.school_code,
      details: { reason: optionalText(req.body?.reason, 200).value || null, school_code: agent.school_code },
    })
    return res.json({ agent_id: agent.id, status: 'disabled', disabled_at: now, server_time: isoNow(now) })
  }))

  // 超管直接改绑学校
  admin.post('/device-agents/:agentId/rebind', protect(async (req, res) => {
    const agent = await findAgentOr404(req, res)
    if (!agent) return
    const body = req.body || {}
    const targetId = typeof body.target_school_id === 'string' ? body.target_school_id.trim() : ''
    const targetCode = typeof body.target_school_code === 'string' ? body.target_school_code.trim() : ''
    const reason = optionalText(body.reason, 200)
    if (!reason.ok) return fail(res, 400, 'reason 过长或含控制字符', 'VALIDATION_ERROR')
    if (!targetId && !targetCode) return fail(res, 400, '缺少 target_school_id 或 target_school_code', 'VALIDATION_ERROR')
    const now = new Date()
    let outcome
    try {
      outcome = await prisma.$transaction(async (tx) => {
        const target = targetId
          ? await tx.school.findUnique({ where: { id: targetId }, select: { id: true, code: true, name: true, status: true } })
          : await tx.school.findUnique({ where: { code: targetCode }, select: { id: true, code: true, name: true, status: true } })
        if (!target) throw makeAgentError(404, 'SCHOOL_NOT_FOUND', '目标学校不存在')
        if (target.status !== 'active') throw makeAgentError(403, 'SCHOOL_DISABLED', '目标学校已停用')
        const current = await tx.deviceAgent.findUnique({ where: { id: agent.id } })
        if (!current || current.status !== 'active' || current.disabled_at) {
          throw makeAgentError(403, 'AGENT_DISABLED', '守护程序已禁用/注销')
        }
        if (target.id === current.school_id) throw makeAgentError(400, 'VALIDATION_ERROR', '目标学校与当前绑定学校相同')
        const oldVersion = current.binding_version
        const newVersion = oldVersion + 1
        const updated = await tx.deviceAgent.updateMany({
          where: { id: current.id, binding_version: oldVersion, status: 'active' },
          data: { school_id: target.id, school_code: target.code, binding_version: newVersion },
        })
        if (!updated.count) throw makeAgentError(409, 'BINDING_CHANGED', '守护程序绑定刚发生变化，请重试')
        await tx.deviceAgentBinding.create({
          data: {
            agent_id: current.id,
            action: 'admin_rebind',
            from_school_id: current.school_id,
            from_school_code: current.school_code,
            to_school_id: target.id,
            to_school_code: target.code,
            binding_version: newVersion,
            authorization_code_id: null,
            operated_by: req.user?.userId || null,
            reason: reason.value,
          },
        })
        await tx.deviceAgentCommand.updateMany({
          where: { agent_id: current.id, binding_version: oldVersion, status: 'pending' },
          data: {
            status: 'cancelled',
            finished_at: now,
            result_code: 'CANCELLED_BY_REBIND',
            result_message: '超管改绑学校后旧指令自动失效',
          },
        })
        await tx.deviceAgentRuntime.updateMany({
          where: { agent_id: current.id },
          data: { last_heartbeat_at: null },
        })
        const fresh = await tx.deviceAgent.findUnique({ where: { id: current.id } })
        return {
          fresh, target,
          from: { id: current.school_id, code: current.school_code },
          newVersion,
        }
      })
    } catch (e) {
      if (e.status && e.code) return fail(res, e.status, e.message, e.code)
      throw e
    }
    const { fresh, target, from, newVersion } = outcome
    await service.logAdminOps('device_agent_rebind', {
      actor: auditActorFromRequest(req),
      targetId: fresh.id,
      targetSchoolCode: target.code,
      details: { action: 'admin_rebind', from_school_id: from.id, from_school_code: from.code, to_school_id: target.id, to_school_code: target.code, binding_version: newVersion, reason: reason.value },
    })
    await service.recordEventAndNotify({
      eventType: 'AGENT_REBOUND',
      agent: fresh,
      school: target,
      runtime: null,
      occurredAt: now,
      details: {
        action: 'admin_rebind',
        from_school_id: from.id,
        from_school_code: from.code,
        to_school_id: target.id,
        to_school_code: target.code,
        binding_version: newVersion,
        reason: reason.value,
      },
      dedupeKey: `${fresh.id}:AGENT_REBOUND:${newVersion}`,
      extra: { lines: ['方式：超管直接改绑', `原学校：${from.code}`, `新学校：${target.name}（${target.code}）`, `绑定版本：${newVersion}`] },
    }).catch(() => {})
    return res.json({
      agent_id: fresh.id,
      school: { id: target.id, code: target.code, name: target.name },
      binding_version: newVersion,
      rebound_at: now.toISOString(),
      server_time: isoNow(now),
    })
  }))

  // 兜底错误处理（open / admin 各自返回统一结构；不泄漏内部异常）
  open.use((err, _req, res, _next) => {
    if (res.headersSent) return
    if (err?.status && err?.code) return res.status(err.status).json({ error: err.message, code: err.code })
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ error: '请求体超过 64KB 上限', code: 'VALIDATION_ERROR' })
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'JSON 格式无效', code: 'VALIDATION_ERROR' })
    }
    console.error('[device-agent-open] request failed', err?.code || err?.name, err?.message)
    return res.status(500).json({ error: '服务暂时不可用，请稍后重试', code: 'INTERNAL_ERROR' })
  })
  admin.use((err, _req, res, _next) => {
    if (res.headersSent) return
    if (err?.status && err?.code) return res.status(err.status).json({ error: err.message, code: err.code })
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ error: '请求体过大', code: 'VALIDATION_ERROR' })
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'JSON 格式无效', code: 'VALIDATION_ERROR' })
    }
    console.error('[device-agent-admin] request failed', err?.code || err?.name, err?.message)
    return res.status(500).json({ error: '服务暂时不可用，请稍后重试', code: 'INTERNAL_ERROR' })
  })

  return { open, admin, service }
}

export default { createDeviceAgentRoutes }
