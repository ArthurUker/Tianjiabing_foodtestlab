// deviceAgent.js — Device Agent（学校端守护程序）接口二的公共工具（V0.2，2026-12-22）
//
// 设计契约：docs/PATHOGEN_DEVICE_AGENT_V0.2.md（§4 接口二 / §5 状态模型 / §7.2 通知矩阵）。
// 本模块只做纯函数/常量/校验/通知文案组装，不访问数据库、不发起网络请求。
//
// 核心约束：
//   - Agent 绑定学校（School.id），身份 = 平台签发 agent_id（AGT-xxxx）+ agent_key（dga_...，库中仅存 sha256）；
//   - 授权码（dgc_...）一次性、默认 24 小时有效、仅超管签发；
//   - 接口路径固定 /api/open/device-agent/* 与 /api/admin/device-agents/*；
//   - 指令只允许固定枚举类型，不支持任意脚本/命令；
//   - 事件级别由服务端按类型判定，不信任 Agent 上报的级别字段。

import { createHash, randomBytes, randomUUID } from 'node:crypto'

export const AGENT_ID_PREFIX = 'AGT-'
export const AGENT_ID_RE = /^AGT-[a-f0-9]{8}$/
export const AGENT_KEY_PREFIX = 'dga_'
export const AUTH_CODE_PREFIX = 'dgc_'
export const AGENT_KEY_RE = /^dga_[A-Za-z0-9_-]{16,120}$/
export const AUTH_CODE_RE = /^dgc_[A-Za-z0-9_-]{16,120}$/
export const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export const AGENT_STATUSES = new Set(['online', 'abnormal', 'offline', 'never_seen'])
export const SOFTWARE_STATUSES = new Set(['running', 'starting', 'restarting', 'stopped', 'crashed', 'unresponsive', 'unknown'])
export const DESIRED_STATES = new Set(['running', 'stopped'])
export const API_STATUSES = new Set(['healthy', 'unhealthy', 'unreachable', 'unknown'])
export const TASK_STATUSES = new Set(['idle', 'running', 'unknown'])
export const COMMAND_STATUSES = new Set(['succeeded', 'failed', 'rejected', 'expired'])
export const AUTH_CODE_PURPOSES = new Set(['register', 'rebind'])

export const COMMAND_TYPES = [
  'WAKE_SOFTWARE',
  'START_SOFTWARE',
  'STOP_SOFTWARE',
  'RESTART_SOFTWARE',
  'QUERY_STATUS',
  'SET_MAINTENANCE',
]

export const COMMAND_ROUTE_TYPES = {
  wake: 'WAKE_SOFTWARE',
  start: 'START_SOFTWARE',
  stop: 'STOP_SOFTWARE',
  restart: 'RESTART_SOFTWARE',
  'query-status': 'QUERY_STATUS',
  maintenance: 'SET_MAINTENANCE',
}

// 事件类型 → 级别（info / warning / critical / recovery）与中文标签。
// Agent 上报的 severity 只作参考，最终级别以此表为准。
export const EVENT_DEFS = Object.freeze({
  AGENT_INSTALLED: { severity: 'info', label: '完成安装并绑定学校' },
  AGENT_REBOUND: { severity: 'info', label: '绑定学校发生变更' },
  AGENT_HEARTBEAT_ABNORMAL: { severity: 'warning', label: '守护程序心跳异常' },
  AGENT_OFFLINE: { severity: 'critical', label: '守护程序离线' },
  AGENT_RECOVERED: { severity: 'recovery', label: '守护程序重新上线' },
  AGENT_RESTARTED_AFTER_CRASH: { severity: 'warning', label: '守护程序异常退出后恢复' },
  AGENT_AUTH_FAILED: { severity: 'critical', label: '守护程序认证失败' },
  MAINTENANCE_ENTERED: { severity: 'info', label: '进入维护模式' },
  MAINTENANCE_EXITED: { severity: 'info', label: '退出维护模式' },
  SOFTWARE_STARTED: { severity: 'info', label: '检测软件启动成功' },
  SOFTWARE_STOPPED: { severity: 'info', label: '检测软件主动关闭' },
  SOFTWARE_STOPPED_MANUAL: { severity: 'info', label: '检测软件主动关闭' },
  SOFTWARE_CRASHED: { severity: 'warning', label: '检测软件异常退出' },
  SOFTWARE_UNRESPONSIVE: { severity: 'warning', label: '检测软件无响应（卡死）' },
  SOFTWARE_API_UNHEALTHY: { severity: 'warning', label: '检测软件 API 不健康' },
  SOFTWARE_AUTO_RECOVERED: { severity: 'recovery', label: '检测软件自动恢复成功' },
  SOFTWARE_AUTO_RECOVERY_FAILED: { severity: 'critical', label: '检测软件自动恢复失败' },
  SOFTWARE_COMMAND_FAILED: { severity: 'critical', label: '远程指令执行失败' },
  SOFTWARE_TASK_INTERRUPTED: { severity: 'critical', label: '检测过程中软件异常中断' },
  SOFTWARE_TASK_RUNNING_BLOCKED: { severity: 'warning', label: '任务执行中拒绝关闭/重启' },
  SOFTWARE_NOT_STARTED: { severity: 'critical', label: '检测软件未能启动' },
})

export const NOTIFICATION_LEVELS = new Set(['info', 'warning', 'critical', 'recovery'])

function intEnv(env, name, fallback, min = 1, max = 10_000_000) {
  const n = Number(env?.[name])
  if (!Number.isFinite(n)) return fallback
  const v = Math.trunc(n)
  return v >= min && v <= max ? v : fallback
}

/** 服务端配置（心跳/检测间隔/阈值/限流/保留期）；均可用环境变量覆盖。 */
export function deviceAgentConfig(env = process.env) {
  return {
    heartbeat_interval_seconds: intEnv(env, 'DEVICE_AGENT_HEARTBEAT_INTERVAL_SECONDS', 10, 2, 300),
    software_check_interval_seconds: intEnv(env, 'DEVICE_AGENT_SOFTWARE_CHECK_INTERVAL_SECONDS', 2, 1, 60),
    api_health_interval_seconds: intEnv(env, 'DEVICE_AGENT_API_HEALTH_INTERVAL_SECONDS', 5, 1, 300),
    software_status_report_interval_seconds: intEnv(env, 'DEVICE_AGENT_STATUS_REPORT_INTERVAL_SECONDS', 30, 5, 600),
    command_poll_interval_seconds: intEnv(env, 'DEVICE_AGENT_COMMAND_POLL_INTERVAL_SECONDS', 5, 1, 60),
    command_ttl_seconds: intEnv(env, 'DEVICE_AGENT_COMMAND_TTL_SECONDS', 120, 10, 3600),
    safe_task_wait_seconds: intEnv(env, 'DEVICE_AGENT_SAFE_TASK_WAIT_SECONDS', 60, 5, 600),
    abnormal_after_seconds: intEnv(env, 'DEVICE_AGENT_ABNORMAL_AFTER_SECONDS', 30, 5, 600),
    offline_after_seconds: intEnv(env, 'DEVICE_AGENT_OFFLINE_AFTER_SECONDS', 60, 10, 1800),
    offline_repeat_seconds: intEnv(env, 'DEVICE_AGENT_OFFLINE_REPEAT_SECONDS', 600, 60, 86_400),
    auth_code_ttl_seconds: intEnv(env, 'DEVICE_AGENT_AUTH_CODE_TTL_SECONDS', 86_400, 60, 604_800),
    auth_code_max_ttl_seconds: intEnv(env, 'DEVICE_AGENT_AUTH_CODE_MAX_TTL_SECONDS', 604_800, 60, 2_592_000),
    retention_days: intEnv(env, 'DEVICE_AGENT_RETENTION_DAYS', 90, 1, 3650),
    scan_interval_seconds: intEnv(env, 'DEVICE_AGENT_SCAN_INTERVAL_SECONDS', 5, 1, 300),
    register_rate_limit_per_minute: intEnv(env, 'DEVICE_AGENT_REGISTER_RATE_LIMIT', 10, 1, 1000),
    wake_timeout_seconds: intEnv(env, 'DEVICE_AGENT_WAKE_TIMEOUT_SECONDS', 60, 5, 600),
    max_pending_commands: intEnv(env, 'DEVICE_AGENT_MAX_PENDING_COMMANDS', 20, 1, 100),
  }
}

/** Agent 端配置（注册/心跳响应附带）。 */
export function agentClientConfig(cfg, { includeSafeWait = false } = {}) {
  return {
    heartbeat_interval_seconds: cfg.heartbeat_interval_seconds,
    software_check_interval_seconds: cfg.software_check_interval_seconds,
    api_health_interval_seconds: cfg.api_health_interval_seconds,
    software_status_report_interval_seconds: cfg.software_status_report_interval_seconds,
    command_poll_interval_seconds: cfg.command_poll_interval_seconds,
    command_ttl_seconds: cfg.command_ttl_seconds,
    ...(includeSafeWait ? { safe_task_wait_seconds: cfg.safe_task_wait_seconds } : {}),
  }
}

export function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function text(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) return ''
  return trimmed
}

export function optionalText(value, max) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false, value: null }
  const trimmed = value.trim()
  if (trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, value: null }
  return { ok: true, value: trimmed || null }
}

export function generateAgentId() {
  return `${AGENT_ID_PREFIX}${randomBytes(4).toString('hex')}`
}

export function generateAgentKey() {
  const plain = `${AGENT_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
  return { plain, hash: sha256(plain), prefix: plain.slice(0, 12), last4: plain.slice(-4) }
}

export function generateAuthorizationCode() {
  const plain = `${AUTH_CODE_PREFIX}${randomBytes(24).toString('base64url')}`
  return { plain, hash: sha256(plain), prefix: plain.slice(0, 12), last4: plain.slice(-4) }
}

export function generateCommandId() {
  return `cmd_${randomUUID().replace(/-/g, '')}`
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function parseIsoDate(value, { allowFutureMs = 5 * 60 * 1000, maxAgeDays = 365 } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return null
  const now = Date.now()
  if (d.getTime() > now + allowFutureMs) return null
  if (d.getTime() < now - maxAgeDays * 86_400_000) return null
  return d
}

export function isoNow(date = new Date()) {
  return new Date(date).toISOString()
}

/** 由最近心跳时间计算守护程序在线状态（服务端唯一口径）。 */
export function computeAgentStatus(lastHeartbeatAt, now = new Date(), cfg = deviceAgentConfig()) {
  if (!lastHeartbeatAt) return 'never_seen'
  const last = lastHeartbeatAt instanceof Date ? lastHeartbeatAt : new Date(lastHeartbeatAt)
  if (Number.isNaN(last.getTime())) return 'never_seen'
  const ageMs = now.getTime() - last.getTime()
  if (ageMs <= cfg.abnormal_after_seconds * 1000) return 'online'
  if (ageMs <= cfg.offline_after_seconds * 1000) return 'abnormal'
  return 'offline'
}

export function errorBody(code, message) {
  return { error: message || code, code }
}

export function makeAgentError(status, code, message, extra = null) {
  const err = new Error(message || code)
  err.status = status
  err.code = code
  if (extra) err.extra = extra
  return err
}

/**
 * 校验 Agent 上报的检测软件状态。返回 { ok, value } 或 { ok:false, message }。
 * 字段口径与 docs/PATHOGEN_DEVICE_AGENT_V0.2.md §4.3.4 一致。
 */
export function validateSoftwareStatus(body) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须为 JSON 对象' }
  if (body.software_status !== undefined && body.status !== undefined && body.software_status !== body.status) {
    return { ok: false, message: 'software_status 与 status 的取值必须一致' }
  }
  const softwareStatus = body.software_status === undefined ? body.status : body.software_status
  if (!SOFTWARE_STATUSES.has(softwareStatus)) return { ok: false, message: 'software_status 取值无效' }
  if (body.desired_state !== undefined && !DESIRED_STATES.has(body.desired_state)) {
    return { ok: false, message: 'desired_state 取值无效' }
  }
  if (body.maintenance_mode !== undefined && typeof body.maintenance_mode !== 'boolean') {
    return { ok: false, message: 'maintenance_mode 必须为布尔值' }
  }
  if (body.api_status !== undefined && !API_STATUSES.has(body.api_status)) {
    return { ok: false, message: 'api_status 取值无效' }
  }
  if (body.task_status !== undefined && !TASK_STATUSES.has(body.task_status)) {
    return { ok: false, message: 'task_status 取值无效' }
  }
  const processId = body.process_id
  if (processId !== undefined && processId !== null &&
      (!Number.isInteger(processId) || processId < 0 || processId > 2_147_483_647)) {
    return { ok: false, message: 'process_id 必须为非负整数' }
  }
  const restartCount = body.restart_count
  if (restartCount !== undefined && restartCount !== null &&
      (!Number.isInteger(restartCount) || restartCount < 0 || restartCount > 1_000_000)) {
    return { ok: false, message: 'restart_count 必须为非负整数' }
  }
  const lastError = optionalText(body.last_error, 300)
  if (!lastError.ok) return { ok: false, message: 'last_error 过长或含控制字符' }
  const softwareVersion = optionalText(body.software_version, 40)
  if (!softwareVersion.ok) return { ok: false, message: 'software_version 格式无效' }
  if (body.binding_version !== undefined &&
      (!Number.isInteger(body.binding_version) || body.binding_version < 1)) {
    return { ok: false, message: 'binding_version 必须为正整数' }
  }
  return {
    ok: true,
    value: {
      binding_version: body.binding_version ?? null,
      software_version: softwareVersion.value,
      software_status: softwareStatus,
      desired_state: body.desired_state ?? null,
      maintenance_mode: body.maintenance_mode ?? null,
      process_id: processId == null ? null : processId,
      api_status: body.api_status ?? null,
      task_status: body.task_status ?? null,
      restart_count: restartCount == null ? null : restartCount,
      last_error: lastError.value,
    },
  }
}

/** 校验单个 Agent 事件；返回 { ok, value } 或 { ok:false, code, message }。 */
export function validateAgentEvent(raw) {
  if (!isPlainObject(raw)) return { ok: false, code: 'VALIDATION_ERROR', message: '事件必须为对象' }
  if (typeof raw.event_id !== 'string' || !UUID_RE.test(raw.event_id)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'event_id 必须为 UUID' }
  }
  if (typeof raw.event_type !== 'string' || !EVENT_DEFS[raw.event_type]) {
    return { ok: false, code: 'INVALID_EVENT_TYPE', message: 'event_type 不支持' }
  }
  const occurredAt = parseIsoDate(raw.occurred_at)
  if (!occurredAt) return { ok: false, code: 'VALIDATION_ERROR', message: 'occurred_at 格式无效' }
  if (raw.details !== undefined && raw.details !== null && !isPlainObject(raw.details)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'details 必须为对象' }
  }
  const details = isPlainObject(raw.details) ? raw.details : null
  if (details && JSON.stringify(details).length > 8000) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'details 过大' }
  }
  return {
    ok: true,
    value: {
      event_id: raw.event_id.toLowerCase(),
      event_type: raw.event_type,
      occurred_at: occurredAt,
      details,
    },
  }
}

export function eventSeverity(eventType, fallback = 'info') {
  return EVENT_DEFS[eventType]?.severity || fallback
}

export function eventLabel(eventType) {
  return EVENT_DEFS[eventType]?.label || eventType
}

export function notificationGroupForSeverity(severity) {
  if (severity === 'critical') return 'severe'
  if (severity === 'warning') return 'warning'
  return 'info'
}

export const SEVERITY_LABEL = {
  info: '信息',
  warning: '警告',
  critical: '严重',
  recovery: '已恢复',
}

/** 安全序列化 details 供通知模板使用。 */
export function formatDetails(details) {
  if (!isPlainObject(details)) return ''
  const keys = Object.keys(details)
    .filter((k) => /^[a-zA-Z0-9_]{1,40}$/.test(k))
    .slice(0, 12)
  const lines = []
  for (const k of keys) {
    const v = details[k]
    if (v === undefined || v === null || v === '') continue
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
    lines.push(`${k}：${s.slice(0, 200)}`)
  }
  return lines.join('\n')
}

function fmtTimeForNotice(value) {
  if (!value) return '—'
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return '—'
  try {
    return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
  } catch {
    return d.toISOString()
  }
}

/**
 * 按事件类型生成钉钉通知内容（服务端权威，不信任 Agent 自定义文案）。
 * 返回 { level, group, title, lines }。
 */
export function buildEventNotification({ event, agent, school, runtime, extra = {} }) {
  const type = event.event_type
  const severity = event.notification_level || eventSeverity(type, event.severity || 'info')
  const def = EVENT_DEFS[type] || { severity, label: type }
  const details = isPlainObject(event.details) ? event.details : {}
  const schoolName = school?.name || school?.code || agent?.school_code || '未知学校'
  const agentLabel = `${agent?.id || '—'}${agent?.hostname || runtime?.hostname ? `（${agent?.hostname || runtime?.hostname}）` : ''}`
  const softwareStatus = runtime?.software_status || '未知'
  const agentStatus = computeAgentStatus(runtime?.last_heartbeat_at, new Date(), deviceAgentConfig())
  const occurredAt = fmtTimeForNotice(event.occurred_at || event.created_at)
  const lines = [
    `学校名称：${schoolName}`,
    `守护程序：${agentLabel}`,
    `异常时间：${occurredAt}`,
    ...(extra.lines || []),
    `守护程序状态：${{ online: '在线', abnormal: '连接异常', offline: '离线', never_seen: '未上线' }[agentStatus] || agentStatus}`,
    `检测软件状态：${{ running: '正常运行', starting: '启动中', restarting: '重启中', stopped: '已关闭', crashed: '异常退出', unresponsive: '卡死无响应', unknown: '未知' }[softwareStatus] || softwareStatus}`,
  ]
  const detailText = formatDetails(details)
  if (detailText) lines.push(detailText)
  if (extra.reason) lines.push(`异常描述：${extra.reason}`)
  if (extra.suggestion) lines.push(`处理建议：${extra.suggestion}`)

  const titleMap = {
    AGENT_INSTALLED: '【完成安装并绑定学校】',
    AGENT_REBOUND: '【绑定学校变更】',
    AGENT_HEARTBEAT_ABNORMAL: '【守护程序心跳异常】',
    AGENT_OFFLINE: '【守护程序离线】',
    AGENT_RECOVERED: '【守护程序重新上线】',
    AGENT_RESTARTED_AFTER_CRASH: '【守护程序异常退出后恢复】',
    AGENT_AUTH_FAILED: '【守护程序认证失败】',
    MAINTENANCE_ENTERED: '【进入维护模式】',
    MAINTENANCE_EXITED: '【退出维护模式】',
    SOFTWARE_STARTED: '【检测软件启动成功】',
    SOFTWARE_STOPPED: '【检测软件主动关闭】',
    SOFTWARE_STOPPED_MANUAL: '【检测软件主动关闭】',
    SOFTWARE_CRASHED: '【检测软件异常退出】',
    SOFTWARE_UNRESPONSIVE: '【检测软件无响应（卡死）】',
    SOFTWARE_API_UNHEALTHY: '【检测软件 API 不健康】',
    SOFTWARE_AUTO_RECOVERED: '【检测软件自动恢复成功】',
    SOFTWARE_AUTO_RECOVERY_FAILED: '【检测软件自动恢复失败】',
    SOFTWARE_COMMAND_FAILED: '【远程指令执行失败】',
    SOFTWARE_TASK_INTERRUPTED: '【检测过程中软件异常中断】',
    SOFTWARE_TASK_RUNNING_BLOCKED: '【任务执行中拒绝关闭/重启】',
    SOFTWARE_NOT_STARTED: '【检测软件未能启动】',
  }
  const target = String(event.event_type || '').startsWith('AGENT_') ? '守护程序监控' : '检测软件监控'
  const header = `【FoodSentinel ${target}】${SEVERITY_LABEL[severity] || '信息'}`
  const heading = titleMap[type] || `【${def.label}】`
  const title = `FoodSentinel ${target} - ${def.label}`
  const fallbackReason = {
    AGENT_OFFLINE: '连续超过阈值未收到心跳',
    AGENT_HEARTBEAT_ABNORMAL: '心跳到达已超过异常阈值',
    AGENT_RECOVERED: '重新收到守护程序有效心跳',
    SOFTWARE_CRASHED: '检测软件进程异常退出',
    SOFTWARE_UNRESPONSIVE: '检测软件进程存在但健康检查连续失败',
    SOFTWARE_TASK_INTERRUPTED: '检测任务执行期间检测软件异常中断',
    SOFTWARE_NOT_STARTED: '已发起唤醒但检测软件未启动或未上报运行心跳',
  }[type]
  if (fallbackReason && !extra.reason) lines.push(`异常描述：${fallbackReason}`)
  if ((type === 'AGENT_OFFLINE' || type === 'SOFTWARE_NOT_STARTED' || type === 'SOFTWARE_AUTO_RECOVERY_FAILED') && !extra.suggestion) {
    lines.push('处理建议：检查学校端检测电脑、网络及守护程序服务，必要时联系平台管理员')
  }
  if (type === 'AGENT_RECOVERED' && !extra.reason) lines.push('处理说明：守护程序已恢复在线，异常解除')
  return {
    level: severity,
    group: notificationGroupForSeverity(severity),
    title,
    lines: [header, heading, ...lines],
  }
}

/** 创建指令时的状态校验（纯函数，基于服务端最近快照）。 */
export function validateCommandAgainstRuntime({ type, runtime, cfg = deviceAgentConfig(), now = new Date(), payload = null }) {
  const r = runtime || {}
  if (r.maintenance_mode === true && ['START_SOFTWARE', 'STOP_SOFTWARE', 'RESTART_SOFTWARE', 'WAKE_SOFTWARE'].includes(type)) {
    return { ok: false, status: 409, code: 'MAINTENANCE_BLOCKED', message: '守护程序处于维护模式，禁止自动唤醒/启停/重启' }
  }
  if (type === 'SET_MAINTENANCE') {
    if (!payload || typeof payload.enabled !== 'boolean') {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: '维护指令需提供 enabled 布尔值' }
    }
    if (payload.enabled === true && payload.stop_software === true && r.task_status === 'running') {
      return { ok: false, status: 409, code: 'TASK_RUNNING_BLOCKED', message: '检测任务执行中，禁止不安全的关闭/重启' }
    }
    return { ok: true }
  }
  if (r.task_status === 'running' && ['STOP_SOFTWARE', 'RESTART_SOFTWARE'].includes(type)) {
    return { ok: false, status: 409, code: 'TASK_RUNNING_BLOCKED', message: '检测任务执行中，禁止不安全的关闭/重启' }
  }
  if (type === 'WAKE_SOFTWARE' && r.desired_state === 'stopped') {
    return { ok: false, status: 409, code: 'MANUALLY_STOPPED', message: '检测软件已被人工停用，需显式启动' }
  }
  return { ok: true }
}

/** 将 runtime 行映射为管理端模型。 */
export function publicRuntime(runtime, now = new Date(), cfg = deviceAgentConfig()) {
  if (!runtime) {
    return {
      agent_status: 'never_seen',
      last_heartbeat_at: null,
      uptime_seconds: null,
      maintenance_mode: false,
      software: {
        version: null, status: 'unknown', desired_state: 'running', api_status: 'unknown',
        task_status: 'unknown', process_id: null, restart_count: 0, last_error: null, reported_at: null,
      },
    }
  }
  return {
    agent_status: computeAgentStatus(runtime.last_heartbeat_at, now, cfg),
    last_heartbeat_at: runtime.last_heartbeat_at || null,
    uptime_seconds: runtime.uptime_seconds ?? null,
    maintenance_mode: runtime.maintenance_mode === true,
    agent_status_reported: runtime.agent_status || null,
    software: {
      version: runtime.software_version || null,
      status: runtime.software_status || 'unknown',
      desired_state: runtime.desired_state || 'running',
      api_status: runtime.api_status || 'unknown',
      task_status: runtime.task_status || 'unknown',
      process_id: runtime.process_id ?? null,
      restart_count: runtime.restart_count ?? 0,
      last_error: runtime.last_error || null,
      reported_at: runtime.software_reported_at || null,
    },
  }
}

export function publicAgentStatus(runtime, now = new Date(), cfg = deviceAgentConfig()) {
  return computeAgentStatus(runtime?.last_heartbeat_at, now, cfg)
}

export default {
  deviceAgentConfig,
  agentClientConfig,
  computeAgentStatus,
  validateSoftwareStatus,
  validateAgentEvent,
  validateCommandAgainstRuntime,
  buildEventNotification,
  publicRuntime,
}
