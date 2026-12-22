// deviceAgentScanner.js — Device Agent 服务端周期扫描（V0.2 §5.1 / §4.5 / §9.2）
//
// 职责：
//   1. 按 last_heartbeat_at 计算守护程序在线状态跃迁：abnormal 警告一次、offline 严重告警、
//      持续离线按 offline_repeat_seconds 重复提醒（同一心跳缺口内去重，不刷屏）；
//   2. 过期处理：pending 指令超过 expires_at → expired（不再下发）；active 授权码过期 → expired；
//   3. 保留期清理：事件/指令默认 90 天，每小时最多执行一次（绑定历史长期保留）。
//
// 恢复事件（AGENT_RECOVERED）在心跳路由中按"旧状态→在线"跃迁生成，避免扫描与心跳写冲突。
// 不要求 Agent 主动报"离线"（Agent 崩溃/断电时无法上报）。

import { randomUUID } from 'node:crypto'
import {
  deviceAgentConfig,
  computeAgentStatus,
  isoNow,
} from './deviceAgent.js'

const RETENTION_INTERVAL_MS = 60 * 60 * 1000
const state = { lastRetentionAt: 0 }

export function resetDeviceAgentScannerState() {
  state.lastRetentionAt = 0
}

async function safeNotify(notifier, payload) {
  if (!notifier?.sendEventNotification) return null
  try {
    return await notifier.sendEventNotification(payload)
  } catch (e) {
    console.warn('[device-agent-scan] 通知发送异常:', e?.message || e)
    return null
  }
}

/**
 * 执行一次扫描（可测试注入 prisma / notifier / now）。
 */
export async function runDeviceAgentScan({
  prisma,
  notifier = null,
  now = new Date(),
  cfg = deviceAgentConfig(),
  runRetention = true,
  forceRetention = false,
} = {}) {
  const summary = {
    scanned_at: isoNow(now),
    expired_commands: 0,
    expired_auth_codes: 0,
    abnormal_events: 0,
    offline_events: 0,
    offline_repeats: 0,
    retention: null,
  }
  if (!prisma?.deviceAgent) return summary

  // 1) 过期指令 / 授权码
  const expCmd = await prisma.deviceAgentCommand.updateMany({
    where: { status: 'pending', expires_at: { lte: now } },
    data: {
      status: 'expired',
      finished_at: now,
      result_code: 'COMMAND_EXPIRED',
      result_message: '指令过期未执行',
    },
  }).catch(() => ({ count: 0 }))
  summary.expired_commands = expCmd?.count || 0

  const expCode = await prisma.deviceAgentAuthorizationCode.updateMany({
    where: { status: 'active', expires_at: { lte: now } },
    data: { status: 'expired' },
  }).catch(() => ({ count: 0 }))
  summary.expired_auth_codes = expCode?.count || 0

  // 2) 在线状态跃迁（abnormal / offline / 重复离线提醒）
  const agents = await prisma.deviceAgent.findMany({
    where: { status: 'active' },
    select: { id: true, school_id: true, school_code: true, hostname: true, binding_version: true },
  }).catch(() => [])
  if (agents.length) {
    const runtimes = await prisma.deviceAgentRuntime.findMany({
      where: { agent_id: { in: agents.map((a) => a.id) } },
    }).catch(() => [])
    const runtimeByAgent = new Map(runtimes.map((r) => [r.agent_id, r]))
    const schoolRows = await prisma.school.findMany({
      where: { id: { in: [...new Set(agents.map((a) => a.school_id))] } },
      select: { id: true, code: true, name: true },
    }).catch(() => [])
    const schoolById = new Map(schoolRows.map((s) => [s.id, s]))

    for (const agent of agents) {
      const runtime = runtimeByAgent.get(agent.id)
      if (!runtime?.last_heartbeat_at) continue
      const status = computeAgentStatus(runtime.last_heartbeat_at, now, cfg)
      if (status !== 'abnormal' && status !== 'offline') continue
      const agentRow = { ...agent, hostname: agent.hostname || runtime.hostname || null }
      const school = schoolById.get(agent.school_id) || { id: agent.school_id, code: agent.school_code, name: agent.school_code }
      const gapIso = new Date(runtime.last_heartbeat_at).toISOString()
      const ageSeconds = Math.max(0, Math.round((now.getTime() - new Date(runtime.last_heartbeat_at).getTime()) / 1000))

      if (status === 'abnormal') {
        const dedupeKey = `${agent.id}:AGENT_HEARTBEAT_ABNORMAL:${gapIso}`
        const exists = await prisma.deviceAgentEvent.findFirst({
          where: { agent_id: agent.id, event_type: 'AGENT_HEARTBEAT_ABNORMAL', dedupe_key: dedupeKey },
          select: { id: true },
        }).catch(() => null)
        if (!exists) {
          const event = {
            event_id: randomUUID(),
            agent_id: agent.id,
            school_id: agent.school_id,
            binding_version: agent.binding_version,
            event_type: 'AGENT_HEARTBEAT_ABNORMAL',
            severity: 'warning',
            occurred_at: now,
            details: { last_heartbeat_at: gapIso, age_seconds: ageSeconds, threshold_seconds: cfg.abnormal_after_seconds },
            notification_level: 'warning',
            dedupe_key: dedupeKey,
          }
          const created = await prisma.deviceAgentEvent.create({ data: event }).catch(() => null)
          if (created) {
            summary.abnormal_events += 1
            await safeNotify(notifier, {
              event: { ...event, id: created.id, created_at: created.created_at },
              agent: agentRow,
              school,
              runtime,
              eventRecordId: created.id,
              extra: {
                lines: [
                  `最后心跳：${gapIso}`,
                  `已持续：${ageSeconds} 秒（异常阈值 ${cfg.abnormal_after_seconds} 秒）`,
                ],
              },
            })
          }
        }
        continue
      }

      // status === 'offline'
      const baseKey = `${agent.id}:AGENT_OFFLINE:${gapIso}`
      const first = await prisma.deviceAgentEvent.findFirst({
        where: { agent_id: agent.id, event_type: 'AGENT_OFFLINE', dedupe_key: baseKey },
        select: { id: true },
      }).catch(() => null)
      if (!first) {
        const event = {
          event_id: randomUUID(),
          agent_id: agent.id,
          school_id: agent.school_id,
          binding_version: agent.binding_version,
          event_type: 'AGENT_OFFLINE',
          severity: 'critical',
          occurred_at: now,
          details: { last_heartbeat_at: gapIso, age_seconds: ageSeconds, threshold_seconds: cfg.offline_after_seconds },
          notification_level: 'critical',
          dedupe_key: baseKey,
        }
        const created = await prisma.deviceAgentEvent.create({ data: event }).catch(() => null)
        if (created) {
          summary.offline_events += 1
          await safeNotify(notifier, {
            event: { ...event, id: created.id, created_at: created.created_at },
            agent: agentRow,
            school,
            runtime,
            eventRecordId: created.id,
            extra: {
              lines: [
                `最后心跳：${gapIso}`,
                `已持续：${ageSeconds} 秒（离线阈值 ${cfg.offline_after_seconds} 秒）`,
              ],
              reason: `连续超过 ${cfg.offline_after_seconds} 秒未收到守护程序心跳`,
            },
          })
        }
        continue
      }

      // 持续离线：按 offline_repeat_seconds 重复提醒（同一心跳缺口内去重）
      const latest = await prisma.deviceAgentEvent.findFirst({
        where: { agent_id: agent.id, event_type: 'AGENT_OFFLINE' },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      }).catch(() => null)
      const lastAt = latest?.created_at ? new Date(latest.created_at).getTime() : 0
      if (lastAt && now.getTime() - lastAt >= cfg.offline_repeat_seconds * 1000) {
        const bucket = Math.floor(now.getTime() / (cfg.offline_repeat_seconds * 1000))
        const dedupeKey = `${agent.id}:AGENT_OFFLINE:${gapIso}:repeat:${bucket}`
        const exists = await prisma.deviceAgentEvent.findFirst({
          where: { agent_id: agent.id, event_type: 'AGENT_OFFLINE', dedupe_key: dedupeKey },
          select: { id: true },
        }).catch(() => null)
        if (!exists) {
          const event = {
            event_id: randomUUID(),
            agent_id: agent.id,
            school_id: agent.school_id,
            binding_version: agent.binding_version,
            event_type: 'AGENT_OFFLINE',
            severity: 'critical',
            occurred_at: now,
            details: {
              last_heartbeat_at: gapIso,
              age_seconds: ageSeconds,
              repeat: true,
              repeat_interval_seconds: cfg.offline_repeat_seconds,
            },
            notification_level: 'critical',
            dedupe_key: dedupeKey,
          }
          const created = await prisma.deviceAgentEvent.create({ data: event }).catch(() => null)
          if (created) {
            summary.offline_repeats += 1
            await safeNotify(notifier, {
              event: { ...event, id: created.id, created_at: created.created_at },
              agent: agentRow,
              school,
              runtime,
              eventRecordId: created.id,
              extra: {
                lines: [
                  `最后心跳：${gapIso}`,
                  `持续离线：${Math.round(ageSeconds / 60)} 分钟（每 ${Math.round(cfg.offline_repeat_seconds / 60)} 分钟重复提醒）`,
                ],
                reason: `守护程序持续离线（已 ${Math.round(ageSeconds / 60)} 分钟）`,
              },
            })
          }
        }
      }
    }
  }

  // 3) 保留期清理（事件 / 指令默认 ≥90 天，按小时节流）
  if (runRetention && (forceRetention || now.getTime() - state.lastRetentionAt >= RETENTION_INTERVAL_MS)) {
    const cutoff = new Date(now.getTime() - cfg.retention_days * 86_400_000)
    const [ev, cmd] = await Promise.all([
      prisma.deviceAgentEvent.deleteMany({ where: { created_at: { lt: cutoff } } }).catch(() => ({ count: 0 })),
      prisma.deviceAgentCommand.deleteMany({ where: { created_at: { lt: cutoff } } }).catch(() => ({ count: 0 })),
    ])
    state.lastRetentionAt = now.getTime()
    summary.retention = { cutoff: cutoff.toISOString(), deleted_events: ev?.count || 0, deleted_commands: cmd?.count || 0 }
  }

  return summary
}

/** 启动周期扫描（5 秒一次，unref 不阻塞退出）；返回 stop 函数。 */
export function startDeviceAgentScanner({ prisma, notifier = null, logger = console } = {}) {
  const cfg = deviceAgentConfig()
  let stopped = false
  let running = false
  let timer = null
  async function tick() {
    if (stopped || running) return
    running = true
    try {
      const result = await runDeviceAgentScan({ prisma, notifier })
      if (result.offline_events || result.abnormal_events || result.offline_repeats) {
        logger?.log?.(`[device-agent-scan] ${JSON.stringify(result)}`)
      }
    } catch (e) {
      logger?.warn?.('⚠️ Device Agent 扫描异常:', e?.message || e)
    } finally {
      running = false
    }
  }
  const boot = setTimeout(() => { void tick() }, 5_000)
  if (typeof boot.unref === 'function') boot.unref()
  timer = setInterval(() => { void tick() }, Math.max(1000, cfg.scan_interval_seconds * 1000))
  if (typeof timer.unref === 'function') timer.unref()
  return function stop() {
    stopped = true
    clearTimeout(boot)
    clearInterval(timer)
  }
}

export default { runDeviceAgentScan, startDeviceAgentScanner, resetDeviceAgentScannerState }
