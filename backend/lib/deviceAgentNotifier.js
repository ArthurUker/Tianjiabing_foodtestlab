// deviceAgentNotifier.js — Device Agent 事件钉钉通知（服务端统一发送，V0.2 评审确认）
//
// 规则（docs/PATHOGEN_DEVICE_AGENT_V0.2.md §7.2 / §9.2）：
//   - 按级别分三组 webhook+secret 环境变量，未配置的级别自动回退现有单群机器人
//     DINGTALK_WEBHOOK_URL / DINGTALK_SECRET（不新建机器人配置表、不新建机器人）；
//       · 严重（critical）  → DINGTALK_DEVICE_AGENT_SEVERE_WEBHOOK_URL / _SECRET
//       · 警告（warning）   → DINGTALK_DEVICE_AGENT_WARNING_WEBHOOK_URL / _SECRET
//       · 信息/恢复（info/recovery）→ DINGTALK_DEVICE_AGENT_INFO_WEBHOOK_URL / _SECRET
//   - 加签算法与反馈通道一致：HMAC-SHA256(timestamp + '\n' + secret) → base64。
//   - 永不 throw：发送失败只返回 { delivered:false, reason }，调用方记录 notified_at / notification_result。
//   - 群机器人限流约 20 条/分钟：进程内滑动窗口计数，超限合并摘要异步补发。

import crypto from 'node:crypto'
import {
  buildEventNotification,
  notificationGroupForSeverity,
  SEVERITY_LABEL,
  eventLabel,
} from './deviceAgent.js'

const DINGTALK_TIMEOUT_MS = 5_000
const DEFAULT_MAX_PER_MINUTE = 18
const MERGE_FLUSH_MS = 30_000

const GROUP_ENV = {
  severe: ['DINGTALK_DEVICE_AGENT_SEVERE_WEBHOOK_URL', 'DINGTALK_DEVICE_AGENT_SEVERE_SECRET'],
  warning: ['DINGTALK_DEVICE_AGENT_WARNING_WEBHOOK_URL', 'DINGTALK_DEVICE_AGENT_WARNING_SECRET'],
  info: ['DINGTALK_DEVICE_AGENT_INFO_WEBHOOK_URL', 'DINGTALK_DEVICE_AGENT_INFO_SECRET'],
}

function resolveTarget(group, env) {
  const [urlKey, secretKey] = GROUP_ENV[group] || GROUP_ENV.info
  const directUrl = String(env?.[urlKey] || '').trim()
  if (directUrl) return { webhook: directUrl, secret: String(env?.[secretKey] || '').trim(), fallback: false }
  const fallbackUrl = String(env?.DINGTALK_WEBHOOK_URL || '').trim()
  if (fallbackUrl) return { webhook: fallbackUrl, secret: String(env?.DINGTALK_SECRET || '').trim(), fallback: true }
  return { webhook: '', secret: '', fallback: true }
}

export function buildDingtalkUrl(webhook, secret, nowMs = Date.now()) {
  if (!webhook) return ''
  if (!secret) return webhook
  const sign = crypto.createHmac('sha256', secret).update(`${nowMs}\n${secret}`).digest('base64')
  const sep = webhook.includes('?') ? '&' : '?'
  return `${webhook}${sep}timestamp=${nowMs}&sign=${encodeURIComponent(sign)}`
}

export function createDeviceAgentNotifier({
  prisma = null,
  fetchImpl = null,
  env = process.env,
  maxPerMinute = Number(env?.DEVICE_AGENT_DINGTALK_MAX_PER_MINUTE || DEFAULT_MAX_PER_MINUTE),
  logger = console,
} = {}) {
  const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args))
  const windowMs = 60_000
  const sentAtByWebhook = new Map() // webhook -> number[]
  const pendingSummary = new Map() // targetKey -> { target, lines, titles, timer }
  const limit = Number.isFinite(maxPerMinute) && maxPerMinute > 0 ? Math.trunc(maxPerMinute) : DEFAULT_MAX_PER_MINUTE

  function pruneWindow(key, now) {
    const arr = sentAtByWebhook.get(key) || []
    const cut = now - windowMs
    while (arr.length && arr[0] <= cut) arr.shift()
    sentAtByWebhook.set(key, arr)
    return arr
  }

  async function postMarkdown(target, title, text) {
    const url = buildDingtalkUrl(target.webhook, target.secret)
    if (!url) return { delivered: false, reason: 'DINGTALK webhook 未配置（对应级别与兜底群机器人都为空）' }
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), DINGTALK_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()
      const resp = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
        signal: ctrl.signal,
      })
      clearTimeout(timer)
      const body = await resp.json().catch(() => ({}))
      if (!resp.ok || body.errcode !== 0) {
        return { delivered: false, reason: `钉钉返回 errcode=${body.errcode} errmsg=${body.errmsg || resp.status}` }
      }
      return { delivered: true }
    } catch (e) {
      return { delivered: false, reason: `推送异常: ${e.message}` }
    }
  }

  async function sendMarkdown({ level, title, text }) {
    const group = notificationGroupForSeverity(level)
    const target = resolveTarget(group, env)
    if (!target.webhook) return { delivered: false, group, reason: 'DINGTALK webhook 未配置' }
    const now = Date.now()
    const arr = pruneWindow(target.webhook, now)
    if (arr.length >= limit) {
      // 超限：合并摘要，异步补发，不阻塞当前请求
      queueSummary({ group, target, title, text })
      return { delivered: false, queued: true, merged: true, group, reason: 'RATE_LIMITED_MERGED' }
    }
    arr.push(now)
    const result = await postMarkdown(target, title, text)
    if (!result.delivered) {
      logger?.warn?.(`[device-agent-notifier] 发送失败: ${result.reason}`)
      if (prisma?.systemLog?.create) {
        prisma.systemLog.create({
          data: {
            level: 'warn',
            message: 'DEVICE_AGENT_DINGTALK_FAILED',
            context: { group, reason: result.reason, title },
          },
        }).catch?.(() => {})
      }
    }
    return { ...result, group }
  }

  function queueSummary({ group, target, title, text }) {
    const key = `${group}:${target.webhook}`
    let slot = pendingSummary.get(key)
    if (!slot) {
      slot = { group, target, lines: [], titles: [], timer: null }
      pendingSummary.set(key, slot)
    }
    slot.titles.push(title)
    slot.lines.push(text.split('\n').filter(Boolean).slice(1, 3).join(' / '))
    if (!slot.timer) {
      slot.timer = setTimeout(() => { void flushSummary(key) }, MERGE_FLUSH_MS)
      if (typeof slot.timer.unref === 'function') slot.timer.unref()
    }
  }

  async function flushSummary(key) {
    const slot = pendingSummary.get(key)
    if (!slot) return
    pendingSummary.delete(key)
    if (slot.timer) clearTimeout(slot.timer)
    const now = Date.now()
    const arr = pruneWindow(slot.target.webhook, now)
    if (arr.length >= limit) {
      // 仍处于限流窗口：延后重试
      queueSummary({ group: slot.group, target: slot.target, title: `${slot.titles.length} 条通知摘要`, text: '' })
      return
    }
    arr.push(now)
    const title = `FoodSentinel 通知摘要（${slot.titles.length} 条）`
    const text = [
      `【FoodSentinel ${SEVERITY_LABEL[slot.group === 'severe' ? 'critical' : slot.group] || '通知'}汇总】`,
      '',
      `合并 ${slot.titles.length} 条同类通知（短时高频触发已合并，避免刷屏）`,
      ...slot.lines.map((l, i) => `${i + 1}. ${l}`),
    ].join('\n')
    await postMarkdown(slot.target, title, text)
  }

  /**
   * 发送事件通知：服务端按事件类型判定级别并组装内容；可同时更新事件行 notified_at / notification_result。
   * @returns {{delivered:boolean, queued?:boolean, merged?:boolean, group?:string, reason?:string}}
   */
  async function sendEventNotification({ event, agent, school, runtime, extra = {}, eventRecordId = null }) {
    const built = buildEventNotification({ event, agent, school, runtime, extra })
    const text = built.lines.join('\n')
    const result = await sendMarkdown({ level: built.level, title: built.title, text })
    if (eventRecordId && prisma?.deviceAgentEvent?.update) {
      const now = new Date()
      const data = {
        notification_result: {
          group: result.group || built.group,
          delivered: result.delivered === true,
          queued: result.queued === true,
          merged: result.merged === true,
          reason: result.reason || null,
          at: now.toISOString(),
        },
      }
      if (result.delivered) data.notified_at = now
      await prisma.deviceAgentEvent.update({ where: { id: eventRecordId }, data }).catch(() => {})
    }
    return result
  }

  function clearTimers() {
    for (const slot of pendingSummary.values()) {
      if (slot.timer) clearTimeout(slot.timer)
    }
    pendingSummary.clear()
  }

  return {
    resolveTarget: (level) => resolveTarget(notificationGroupForSeverity(level), env),
    sendMarkdown,
    sendEventNotification,
    flushSummary,
    clearTimers,
    _state: { sentAtByWebhook, pendingSummary },
  }
}

/** 测试/诊断用：给未知事件类型快速映射标签（缺省回退 event_type）。 */
export function labelForEventType(type) {
  return eventLabel(type)
}

export default { createDeviceAgentNotifier, buildDingtalkUrl, labelForEventType }
