// deviceAgentService.js — Device Agent 业务服务层（指令创建/视图/结果通知/记录审计）
// 依据：docs/PATHOGEN_DEVICE_AGENT_V0.2.md §4.4 / §4.5 / §7.2。
// 所有读写使用 public 权威表（基础 prisma 单例），不触碰租户 schema。

import { randomUUID } from 'node:crypto'
import { writeAdminOpsLog, writeSystemLog } from './auditLog.js'
import {
  deviceAgentConfig,
  computeAgentStatus,
  validateCommandAgainstRuntime,
  generateCommandId,
  safeEqualHex,
  sha256,
  makeAgentError,
  eventSeverity,
  text,
  optionalText,
  isoNow,
} from './deviceAgent.js'

export function viewCommand(row) {
  if (!row) return null
  return {
    command_id: row.id,
    agent_id: row.agent_id,
    type: row.type,
    payload: row.payload || {},
    status: row.status,
    binding_version: row.binding_version,
    expires_at: row.expires_at,
    created_at: row.created_at,
    delivery_attempts: row.delivery_attempts ?? 0,
    last_delivered_at: row.last_delivered_at || null,
    executed_at: row.executed_at || null,
    finished_at: row.finished_at || null,
    result_code: row.result_code || null,
    result_message: row.result_message || null,
    result: row.result || null,
    issued_by: row.issued_by || null,
  }
}

export function viewAuthCode(row, now = new Date()) {
  if (!row) return null
  let status = row.status
  if (status === 'active' && new Date(row.expires_at).getTime() <= now.getTime()) status = 'expired'
  return {
    id: row.id,
    prefix: row.code_prefix,
    last4: row.code_last4,
    school_id: row.school_id,
    school_code: row.school_code,
    purpose: row.purpose,
    status,
    expires_at: row.expires_at,
    used_at: row.used_at || null,
    used_by_agent_id: row.used_by_agent_id || null,
    issued_by: row.issued_by || null,
    note: row.note || null,
    created_at: row.created_at,
  }
}

export function auditActorFromRequest(req) {
  return {
    userId: req.user?.userId ?? req.userId ?? null,
    username: req.user?.username ?? null,
    role: req.user?.role ?? req.userRole ?? null,
    schoolCode: req.user?.schoolCode ?? null,
    ip: req.ip || null,
  }
}

export function createDeviceAgentService({ prisma, notifier = null, cfg = deviceAgentConfig() }) {
  async function logSystem(level, message, context) {
    try {
      await writeSystemLog(prisma, { level, message, context })
    } catch (e) {
      console.warn('[device-agent] SystemLog 写入失败:', e?.message || e)
    }
  }

  async function logAdminOps(action, { actor, targetId, targetSchoolCode, details, level = 'warn' } = {}) {
    try {
      await writeAdminOpsLog(prisma, { action, actor, targetId, targetSchoolCode, details, level })
    } catch (e) {
      console.warn('[device-agent] 管理审计写入失败:', e?.message || e)
    }
  }

  /** 校验 Agent 凭据（X-Agent-Id + X-Agent-Key）；返回 { agent, school } 或抛出 makeAgentError。 */
  async function authenticateAgentHeaders(agentId, agentKey) {
    if (!agentId || !agentKey) {
      throw makeAgentError(401, 'MISSING_AGENT_AUTH', '缺少 X-Agent-Id / X-Agent-Key 请求头')
    }
    const id = String(agentId).trim()
    const key = String(agentKey).trim()
    if (!/^AGT-[a-f0-9]{8}$/.test(id) || !/^dga_[A-Za-z0-9_-]{16,120}$/.test(key)) {
      throw makeAgentError(401, 'INVALID_AGENT_KEY', 'Agent 凭据无效')
    }
    const agent = await prisma.deviceAgent.findUnique({ where: { id } })
    if (!agent || !safeEqualHex(sha256(key), agent.key_hash)) {
      throw makeAgentError(401, 'INVALID_AGENT_KEY', 'Agent 凭据无效')
    }
    if (agent.status !== 'active' || agent.disabled_at) {
      throw makeAgentError(403, 'AGENT_DISABLED', '守护程序已被禁用/注销，请重新安装并绑定学校')
    }
    const school = await prisma.school.findUnique({
      where: { id: agent.school_id },
      select: { id: true, code: true, name: true, status: true },
    })
    if (!school || school.status !== 'active') {
      throw makeAgentError(403, 'SCHOOL_DISABLED', '所属学校不存在或已停用')
    }
    return { agent, school }
  }

  /** 创建远程指令（管理端或系统自动唤醒共用）。返回 { row, created, deduplicated }。 */
  async function createCommand({
    agentId,
    type,
    payload = null,
    actorId = null,
    actorUsername = null,
    actorRole = null,
    ip = null,
    idempotencyKey = null,
    system = false,
  }) {
    if (!agentId) throw makeAgentError(400, 'VALIDATION_ERROR', '缺少 agent_id')
    if (!['WAKE_SOFTWARE', 'START_SOFTWARE', 'STOP_SOFTWARE', 'RESTART_SOFTWARE', 'QUERY_STATUS', 'SET_MAINTENANCE'].includes(type)) {
      throw makeAgentError(400, 'INVALID_COMMAND_TYPE', '不支持的指令类型')
    }
    const agent = await prisma.deviceAgent.findUnique({ where: { id: agentId } })
    if (!agent) throw makeAgentError(404, 'AGENT_NOT_FOUND', '守护程序不存在')
    if (agent.status !== 'active' || agent.disabled_at) {
      throw makeAgentError(403, 'AGENT_DISABLED', '守护程序已禁用/注销')
    }
    const school = await prisma.school.findUnique({
      where: { id: agent.school_id },
      select: { id: true, code: true, name: true, status: true },
    })
    if (!school || school.status !== 'active') {
      throw makeAgentError(403, 'SCHOOL_DISABLED', '所属学校不存在或已停用')
    }
    const runtime = await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } })
    const now = new Date()
    const agentStatus = computeAgentStatus(runtime?.last_heartbeat_at, now, cfg)
    if (agentStatus !== 'online') {
      throw makeAgentError(409, 'AGENT_OFFLINE', '守护程序不在线，无法下发远程指令')
    }
    const normalizedPayload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
    const checked = validateCommandAgainstRuntime({ type, runtime, cfg, now, payload: normalizedPayload })
    if (!checked.ok) throw makeAgentError(checked.status, checked.code, checked.message)

    const payloadData = type === 'SET_MAINTENANCE'
      ? {
          enabled: normalizedPayload.enabled === true,
          ...(normalizedPayload.stop_software === true ? { stop_software: true } : {}),
        }
      : {}

    // 同 Agent 同类型 pending 去重（避免连点重复执行）
    const existing = await prisma.deviceAgentCommand.findFirst({
      where: { agent_id: agent.id, type, status: 'pending', expires_at: { gt: now } },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    })
    if (existing) {
      return { row: existing, created: false, deduplicated: true, agent, school }
    }

    const id = generateCommandId()
    const expiresAt = new Date(now.getTime() + cfg.command_ttl_seconds * 1000)
    const row = await prisma.deviceAgentCommand.create({
      data: {
        id,
        agent_id: agent.id,
        school_id: agent.school_id,
        binding_version: agent.binding_version,
        type,
        payload: payloadData,
        status: 'pending',
        expires_at: expiresAt,
        issued_by: actorId || (system ? 'system' : null),
        idempotency_key: idempotencyKey ? text(idempotencyKey, 120) || null : null,
      },
    })
    if (system) {
      await logSystem('info', `[admin-audit] device_agent_command_create_system target=${id}`, {
        action_type: 'device_agent_command_create_system',
        actor_id: 'system',
        actor_username: 'system',
        actor_role: 'system',
        target_id: agent.id,
        target_school_code: agent.school_code,
        command_id: id,
        command_type: type,
        binding_version: agent.binding_version,
      })
    } else {
      await logAdminOps('device_agent_command_create', {
        actor: { userId: actorId, username: actorUsername, role: actorRole, schoolCode: null, ip },
        targetId: agent.id,
        targetSchoolCode: agent.school_code,
        details: { command_id: id, command_type: type, payload: payloadData, binding_version: agent.binding_version },
      })
    }
    return { row, created: true, deduplicated: false, agent, school }
  }

  /** 指令结果/执行失败通知（与事件通知同一钉钉通道，按级别分群+回退）。 */
  async function notifyCommandOutcome({ command, agent, school, runtime = null, status, resultCode = null, message = null }) {
    if (!notifier?.sendMarkdown) return null
    if (status === 'succeeded' && command.type === 'QUERY_STATUS') return null
    const nowText = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    const agentLabel = `${agent?.id || command.agent_id}${agent?.hostname ? `（${agent.hostname}）` : ''}`
    const typeLabel = {
      WAKE_SOFTWARE: '唤醒检测软件',
      START_SOFTWARE: '启动检测软件',
      STOP_SOFTWARE: '关闭检测软件',
      RESTART_SOFTWARE: '重启检测软件',
      QUERY_STATUS: '查询状态',
      SET_MAINTENANCE: '维护模式',
    }[command.type] || command.type
    const succeededTitle = command.type === 'STOP_SOFTWARE' ? '检测软件主动关闭'
      : command.type === 'SET_MAINTENANCE'
        ? (command.payload?.enabled === true ? '进入维护模式' : '退出维护模式')
        : command.type === 'QUERY_STATUS' ? '状态查询完成' : '检测软件启动成功'
    const title = status === 'succeeded' ? succeededTitle : `远程指令${status === 'rejected' ? '被拒绝' : '执行失败'}`
    const level = status === 'succeeded' ? 'info' : 'critical'
    const textLines = [
      `【FoodSentinel 检测软件监控】${status === 'succeeded' ? '信息' : '严重'}`,
      `【${title}】`,
      `学校名称：${school?.name || school?.code || agent?.school_code || '—'}`,
      `守护程序：${agentLabel}`,
      `指令类型：${typeLabel}（${command.type}）`,
      `执行时间：${nowText}`,
      `执行状态：${status}`,
      ...(resultCode ? [`结果码：${resultCode}`] : []),
      ...(message ? [`说明：${message}`] : []),
      `检测软件状态：${runtime?.software_status || '未知'}`,
    ]
    try {
      return await notifier.sendMarkdown({ level, title: `FoodSentinel 检测软件监控 - ${title}`, text: textLines.join('\n') })
    } catch (e) {
      console.warn('[device-agent] 指令结果通知失败:', e?.message || e)
      return null
    }
  }

  /** 写事件到 DeviceAgentEvent 并发送通知（通知失败不影响主流程）。 */
  async function recordEventAndNotify({
    eventType,
    agent,
    school,
    runtime = null,
    severity = null,
    occurredAt = new Date(),
    details = null,
    dedupeKey = null,
    extra = {},
    eventId = randomUUID(),
  }) {
    const effectiveSeverity = severity || eventSeverity(eventType, 'info')
    const row = await prisma.deviceAgentEvent.create({
      data: {
        event_id: eventId,
        agent_id: agent.id,
        school_id: agent.school_id,
        binding_version: agent.binding_version,
        event_type: eventType,
        severity: effectiveSeverity,
        occurred_at: occurredAt,
        details: details || undefined,
        notification_level: effectiveSeverity,
        dedupe_key: dedupeKey || `${agent.id}:${eventType}:${eventId}`,
      },
    })
    if (notifier?.sendEventNotification) {
      try {
        await notifier.sendEventNotification({
          event: row,
          agent,
          school,
          runtime,
          extra,
          eventRecordId: row.id,
        })
      } catch (e) {
        console.warn('[device-agent] 事件通知失败:', e?.message || e)
      }
    }
    return row
  }

  return {
    cfg,
    logSystem,
    logAdminOps,
    authenticateAgentHeaders,
    createCommand,
    notifyCommandOutcome,
    recordEventAndNotify,
  }
}

export default { createDeviceAgentService, viewCommand, viewAuthCode, auditActorFromRequest }
