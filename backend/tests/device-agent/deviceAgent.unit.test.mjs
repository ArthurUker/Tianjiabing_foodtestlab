import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deviceAgentConfig,
  computeAgentStatus,
  validateSoftwareStatus,
  validateAgentEvent,
  validateCommandAgainstRuntime,
  buildEventNotification,
  notificationGroupForSeverity,
  generateAuthorizationCode,
  generateAgentKey,
  generateAgentId,
  sha256,
  EVENT_DEFS,
} from '../../lib/deviceAgent.js'
import { createDeviceAgentNotifier, buildDingtalkUrl } from '../../lib/deviceAgentNotifier.js'
import { runDeviceAgentScan, resetDeviceAgentScannerState } from '../../lib/deviceAgentScanner.js'

test('默认配置：心跳 10s、异常 30s、离线 60s、重复 10min、授权码 24h、保留 90 天', () => {
  const cfg = deviceAgentConfig({})
  assert.equal(cfg.heartbeat_interval_seconds, 10)
  assert.equal(cfg.abnormal_after_seconds, 30)
  assert.equal(cfg.offline_after_seconds, 60)
  assert.equal(cfg.offline_repeat_seconds, 600)
  assert.equal(cfg.auth_code_ttl_seconds, 86400)
  assert.equal(cfg.command_ttl_seconds, 120)
  assert.equal(cfg.retention_days, 90)
  assert.equal(cfg.wake_timeout_seconds, 60)
  // 环境变量覆盖
  const custom = deviceAgentConfig({ DEVICE_AGENT_HEARTBEAT_INTERVAL_SECONDS: '15', DEVICE_AGENT_RETENTION_DAYS: '120' })
  assert.equal(custom.heartbeat_interval_seconds, 15)
  assert.equal(custom.retention_days, 120)
})

test('在线状态阈值：≤30s online、>30~60s abnormal、>60s offline、无心跳 never_seen', () => {
  const now = new Date('2026-12-22T06:00:00Z')
  const ago = (s) => new Date(now.getTime() - s * 1000)
  assert.equal(computeAgentStatus(null, now), 'never_seen')
  assert.equal(computeAgentStatus(ago(0), now), 'online')
  assert.equal(computeAgentStatus(ago(30), now), 'online')
  assert.equal(computeAgentStatus(ago(31), now), 'abnormal')
  assert.equal(computeAgentStatus(ago(60), now), 'abnormal')
  assert.equal(computeAgentStatus(ago(61), now), 'offline')
})

test('凭据/授权码格式：AGT-8hex、dga_ / dgc_ 前缀且哈希口径一致', () => {
  const id = generateAgentId()
  assert.match(id, /^AGT-[a-f0-9]{8}$/)
  const key = generateAgentKey()
  assert.ok(key.plain.startsWith('dga_'))
  assert.equal(sha256(key.plain), key.hash)
  assert.match(key.prefix, /^dga_/)
  assert.equal(key.last4, key.plain.slice(-4))
  const code = generateAuthorizationCode()
  assert.ok(code.plain.startsWith('dgc_'))
  assert.equal(sha256(code.plain), code.hash)
})

test('软件状态校验：枚举/类型/长度', () => {
  assert.equal(validateSoftwareStatus({ software_status: 'running', desired_state: 'running', api_status: 'healthy', task_status: 'idle', maintenance_mode: false }).ok, true)
  assert.equal(validateSoftwareStatus({ status: 'stopped' }).value.software_status, 'stopped')
  assert.equal(validateSoftwareStatus({ status: 'stopped', software_status: 'stopped' }).ok, true)
  assert.equal(validateSoftwareStatus({ status: 'stopped', software_status: 'running' }).ok, false)
  assert.equal(validateSoftwareStatus({ status: 'bogus' }).ok, false)
  assert.equal(validateSoftwareStatus({ status: 'stopped', software_status: null }).ok, false)
  assert.equal(validateSoftwareStatus({ software_status: 'bogus' }).ok, false)
  assert.equal(validateSoftwareStatus({ software_status: 'running', desired_state: 'paused' }).ok, false)
  assert.equal(validateSoftwareStatus({ software_status: 'running', maintenance_mode: 'yes' }).ok, false)
  assert.equal(validateSoftwareStatus({ software_status: 'running', process_id: -1 }).ok, false)
  assert.equal(validateSoftwareStatus({ software_status: 'running', restart_count: 1.5 }).ok, false)
})

test('事件校验：未知类型/非法 event_id/非法时间拒绝，正常事件按服务端级别映射', () => {
  const valid = validateAgentEvent({
    event_id: '6f0e2c4a-0e8c-4a7e-9a7b-3f9f6c5d1a2b',
    event_type: 'SOFTWARE_CRASHED',
    occurred_at: new Date(Date.now() - 2000).toISOString(),
    details: { reason: 'exit 1' },
  })
  assert.equal(valid.ok, true)
  assert.equal(EVENT_DEFS.SOFTWARE_CRASHED.severity, 'warning')
  assert.equal(validateAgentEvent({ event_id: 'bad', event_type: 'SOFTWARE_CRASHED', occurred_at: new Date().toISOString() }).ok, false)
  assert.equal(validateAgentEvent({ event_id: '6f0e2c4a-0e8c-4a7e-9a7b-3f9f6c5d1a2b', event_type: 'DROP_ALL', occurred_at: new Date().toISOString() }).ok, false)
  assert.equal(validateAgentEvent({ event_id: '6f0e2c4a-0e8c-4a7e-9a7b-3f9f6c5d1a2b', event_type: 'SOFTWARE_CRASHED', occurred_at: 'not-a-date' }).ok, false)
})

test('指令状态校验：维护模式/任务执行中/人工停用', () => {
  assert.equal(validateCommandAgainstRuntime({ type: 'START_SOFTWARE', runtime: { maintenance_mode: true } }).code, 'MAINTENANCE_BLOCKED')
  assert.equal(validateCommandAgainstRuntime({ type: 'QUERY_STATUS', runtime: { maintenance_mode: true } }).ok, true)
  assert.equal(validateCommandAgainstRuntime({ type: 'SET_MAINTENANCE', runtime: {}, payload: { enabled: false } }).ok, true)
  assert.equal(validateCommandAgainstRuntime({ type: 'STOP_SOFTWARE', runtime: { task_status: 'running' } }).code, 'TASK_RUNNING_BLOCKED')
  assert.equal(validateCommandAgainstRuntime({ type: 'RESTART_SOFTWARE', runtime: { task_status: 'running' } }).code, 'TASK_RUNNING_BLOCKED')
  assert.equal(validateCommandAgainstRuntime({ type: 'WAKE_SOFTWARE', runtime: { desired_state: 'stopped' } }).code, 'MANUALLY_STOPPED')
  assert.equal(validateCommandAgainstRuntime({ type: 'WAKE_SOFTWARE', runtime: { desired_state: 'running' } }).ok, true)
  assert.equal(validateCommandAgainstRuntime({ type: 'SET_MAINTENANCE', runtime: { task_status: 'running' }, payload: { enabled: true, stop_software: true } }).code, 'TASK_RUNNING_BLOCKED')
})

test('事件通知文案：服务端按类型判定级别/分群，忽略客户端伪造级别', () => {
  const built = buildEventNotification({
    event: {
      event_type: 'SOFTWARE_CRASHED',
      severity: 'info',
      occurred_at: new Date('2026-12-22T06:00:00Z'),
      details: { reason: 'exit code 1' },
    },
    agent: { id: 'AGT-7f3a9c2e', hostname: 'SCHOOL-PC-01', school_code: 'test' },
    school: { id: 's1', code: 'test', name: '测试学校' },
    runtime: { software_status: 'crashed', last_heartbeat_at: new Date() },
  })
  assert.equal(built.level, 'warning')
  assert.equal(built.group, 'warning')
  assert.ok(built.lines.join('\n').includes('测试学校'))
  assert.ok(built.lines.join('\n').includes('检测软件异常退出'))
  assert.equal(notificationGroupForSeverity('critical'), 'severe')
  assert.equal(notificationGroupForSeverity('recovery'), 'info')
})

test('钉钉签名 URL：HMAC-SHA256(timestamp\\nsecret) base64 + URL 编码', () => {
  const url = buildDingtalkUrl('https://oapi.dingtalk.com/robot/send?access_token=abc', 'SECxyz', 1700000000000)
  assert.ok(url.includes('timestamp=1700000000000'))
  assert.ok(url.includes('&sign='))
  const noSecret = buildDingtalkUrl('https://oapi.dingtalk.com/robot/send?access_token=abc', '', 1)
  assert.equal(noSecret, 'https://oapi.dingtalk.com/robot/send?access_token=abc')
})

test('钉钉三级分群 + 未配置级别回退现有单群机器人', async () => {
  const calls = []
  const notifier = createDeviceAgentNotifier({
    env: {
      DINGTALK_WEBHOOK_URL: 'https://oapi.dingtalk.com/robot/send?access_token=fallback',
      DINGTALK_SECRET: 'FB',
      DINGTALK_DEVICE_AGENT_SEVERE_WEBHOOK_URL: 'https://oapi.dingtalk.com/robot/send?access_token=severe',
      DINGTALK_DEVICE_AGENT_SEVERE_SECRET: 'SV',
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ errcode: 0 }) }
    },
  })
  const severe = await notifier.sendMarkdown({ level: 'critical', title: 'T1', text: '严重内容' })
  assert.equal(severe.delivered, true)
  assert.equal(severe.group, 'severe')
  assert.ok(calls[0].url.includes('access_token=severe'))
  assert.ok(calls[0].url.includes('&sign='))
  const warning = await notifier.sendMarkdown({ level: 'warning', title: 'T2', text: '警告内容' })
  assert.equal(warning.delivered, true)
  assert.equal(warning.group, 'warning')
  assert.ok(calls[1].url.includes('access_token=fallback'), '警告组未配置应回退旧群机器人')
  assert.ok(calls[1].url.includes('&sign='))
  const info = await notifier.sendMarkdown({ level: 'recovery', title: 'T3', text: '恢复内容' })
  assert.equal(info.group, 'info')
  assert.ok(calls[2].url.includes('access_token=fallback'))
})

test('钉钉发送失败不抛出，返回 delivered:false；超限合并摘要', async () => {
  let n = 0
  const failNotifier = createDeviceAgentNotifier({
    env: { DINGTALK_WEBHOOK_URL: 'https://example.test/hook' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ errcode: 310000, errmsg: 'sign fail' }) }),
  })
  const failed = await failNotifier.sendMarkdown({ level: 'critical', title: 'x', text: 'y' })
  assert.equal(failed.delivered, false)
  assert.match(failed.reason, /errcode=310000/)

  const mergedCalls = []
  const rateNotifier = createDeviceAgentNotifier({
    env: { DINGTALK_WEBHOOK_URL: 'https://example.test/hook' },
    maxPerMinute: 2,
    fetchImpl: async (url, init) => {
      n += 1
      mergedCalls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ errcode: 0 }) }
    },
  })
  assert.equal((await rateNotifier.sendMarkdown({ level: 'info', title: '1', text: 'a' })).delivered, true)
  assert.equal((await rateNotifier.sendMarkdown({ level: 'info', title: '2', text: 'b' })).delivered, true)
  const third = await rateNotifier.sendMarkdown({ level: 'info', title: '3', text: 'c' })
  assert.equal(third.delivered, false)
  assert.equal(third.queued, true)
  assert.equal(third.merged, true)
  assert.equal(n, 2)
  rateNotifier.clearTimers()
})

test('周期扫描：abnormal/offline/重复离线去重与保留期清理', async () => {
  resetDeviceAgentScannerState()
  const notifications = []
  const notifier = {
    async sendEventNotification(payload) {
      notifications.push(payload)
      return { delivered: true }
    },
  }
  const agents = [{ id: 'AGT-aaaaaaaa', school_id: 's1', school_code: 'test', hostname: 'PC-1', binding_version: 1 }]
  const events = []
  const commands = [{ id: 'cmd_1', created_at: new Date('2026-01-01T00:00:00Z') }, { id: 'cmd_2', created_at: new Date() }]
  const codes = [{ id: 'c1', status: 'active', expires_at: new Date('2025-01-01T00:00:00Z') }, { id: 'c2', status: 'active', expires_at: new Date('2030-01-01T00:00:00Z') }]
  const runtimeBase = new Date('2026-12-22T06:00:00Z')
  const runtimes = [{
    agent_id: 'AGT-aaaaaaaa',
    last_heartbeat_at: runtimeBase,
    software_status: 'running',
    desired_state: 'running',
    maintenance_mode: false,
  }]
  let idSeq = 1
  const prisma = {
    deviceAgent: { findMany: async () => agents },
    deviceAgentRuntime: { findMany: async () => runtimes },
    school: { findMany: async () => [{ id: 's1', code: 'test', name: '测试学校' }] },
    deviceAgentAuthorizationCode: {
      updateMany: async ({ where }) => {
        let count = 0
        for (const c of codes) {
          if (c.status === where.status && c.expires_at <= where.expires_at.lte) { c.status = 'expired'; count += 1 }
        }
        return { count }
      },
    },
    deviceAgentCommand: {
      updateMany: async ({ where }) => {
        let count = 0
        for (const c of commands) {
          if ((c.status || 'pending') === where.status && c.expires_at && c.expires_at <= where.expires_at.lte) { c.status = 'expired'; count += 1 }
        }
        return { count }
      },
      deleteMany: async ({ where }) => {
        const before = commands.length
        for (let i = commands.length - 1; i >= 0; i -= 1) {
          if (commands[i].created_at < where.created_at.lt) commands.splice(i, 1)
        }
        return { count: before - commands.length }
      },
    },
    deviceAgentEvent: {
      findFirst: async ({ where }) => {
        const hit = events.find((e) => e.agent_id === where.agent_id && e.event_type === where.event_type &&
          (where.dedupe_key === undefined || e.dedupe_key === where.dedupe_key))
        return hit || null
      },
      create: async ({ data }) => {
        const row = { id: `ev_${idSeq++}`, created_at: new Date(data.occurred_at), ...data }
        events.push(row)
        return row
      },
      deleteMany: async ({ where }) => {
        const before = events.length
        for (let i = events.length - 1; i >= 0; i -= 1) {
          if (events[i].created_at < where.created_at.lt) events.splice(i, 1)
        }
        return { count: before - events.length }
      },
    },
  }

  // 预置超过 90 天的旧事件（用于保留期清理验证）
  events.push({ id: 'old_ev', agent_id: 'AGT-aaaaaaaa', event_type: 'X', dedupe_key: 'old', occurred_at: new Date('2026-01-01T00:00:00Z'), created_at: new Date('2026-01-01T00:00:00Z') })
  // 45 秒无心跳 → 连接异常（警告一次）；首次扫描触发保留期清理
  const t1 = new Date(runtimeBase.getTime() + 45_000)
  const s1 = await runDeviceAgentScan({ prisma, notifier, now: t1 })
  assert.equal(s1.abnormal_events, 1)
  assert.equal(s1.expired_auth_codes, 1)
  assert.ok(s1.retention.deleted_events >= 1, '旧事件应按 90 天保留期清理')
  assert.ok(s1.retention.deleted_commands >= 1, '旧指令应按 90 天保留期清理')
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].event.event_type, 'AGENT_HEARTBEAT_ABNORMAL')
  // 同一心跳缺口重复扫描 → 不重复告警
  const s2 = await runDeviceAgentScan({ prisma, notifier, now: t1 })
  assert.equal(s2.abnormal_events, 0)
  // 75 秒 → 离线（严重一次）
  const t2 = new Date(runtimeBase.getTime() + 75_000)
  const s3 = await runDeviceAgentScan({ prisma, notifier, now: t2 })
  assert.equal(s3.offline_events, 1)
  assert.equal(notifications[notifications.length - 1].event.event_type, 'AGENT_OFFLINE')
  assert.equal(notifications[notifications.length - 1].event.notification_level, 'critical')
  // 超过 offline_repeat_seconds → 重复提醒一次
  const t3 = new Date(t2.getTime() + 600_000 + 1000)
  const s4 = await runDeviceAgentScan({ prisma, notifier, now: t3 })
  assert.equal(s4.offline_repeats, 1)
  assert.equal(notifications[notifications.length - 1].event.details.repeat, true)
  // 保留期清理：新记录保留，旧记录已被清理
  assert.ok(commands.some((c) => c.id === 'cmd_2'), '新指令不受保留清理影响')
  assert.equal(events.some((e) => e.id === 'old_ev'), false, '超过保留期的旧事件应删除')
})
