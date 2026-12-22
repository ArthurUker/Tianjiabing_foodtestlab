import express from 'express'
import { randomUUID } from 'node:crypto'
import { writeAdminOpsLog } from '../lib/auditLog.js'
import { PATHOGEN_SAMPLE_TYPES } from '../lib/pathogenRisk.js'
import { isWriteBarrierActive } from '../lib/tenantWriteBarrier.js'
import { ipAllowed, normalizeIp } from '../lib/openApiKeys.js'
import { createTenantClient } from '../lib/tenantClient.js'
import {
  ACTIVE_RUN, UUID, ONLINE_RESULT_PREFIX, ONLINE_DEVICE_NO_RE,
  text, sha256, generateOnlineKey, extractOnlineKey,
  stationSnapshot, stationIsFresh, parametersFromForm,
  auditEvent, advanceRun, expireQueuedRun, publicRun,
} from '../lib/pathogenOnline.js'
import { ingestOnlinePathogenResult } from '../lib/pathogenOnlineIngest.js'
import { loadSchoolCanteens } from './pathogenDeviceRoutes.js'
import { deviceAgentConfig, computeAgentStatus } from '../lib/deviceAgent.js'
import { createDeviceAgentService } from '../lib/deviceAgentService.js'

function protect(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
}

function fail(res, status, error, code = null) {
  return res.status(status).json(code ? { error, code } : { error })
}

function handleError(err, req, res, next) {
  if (res.headersSent) return next(err)
  console.error('[pathogen-online] request failed', err.code || err.name, err.message)
  return fail(res, 503, '联机服务暂时不可用，请刷新状态')
}

function validateWhitelistInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null }
  if (!Array.isArray(raw)) return { ok: false, message: 'ip_whitelist 必须为数组' }
  const list = raw.map((x) => String(x || '').trim()).filter(Boolean)
  if (list.length > 50) return { ok: false, message: 'ip_whitelist 最多 50 条' }
  if (list.some((x) => x.length > 64 || /[\u0000-\u001f\u007f]/.test(x))) {
    return { ok: false, message: 'ip_whitelist 包含无效条目' }
  }
  return { ok: true, value: list.length ? list : null }
}

function progressFrom(body) {
  const nonNegative = (value) => Number.isInteger(value) && value >= 0 && value <= 604800
  const { sequence, percent, elapsedSeconds, remainingSeconds } = body
  if (!Number.isSafeInteger(sequence) || sequence < 1 ||
      (percent != null && (!Number.isFinite(percent) || percent < 0 || percent > 100)) ||
      (elapsedSeconds != null && !nonNegative(elapsedSeconds)) ||
      (remainingSeconds != null && !nonNegative(remainingSeconds))) return null
  return {
    sequence,
    percent: percent ?? null,
    elapsedSeconds: elapsedSeconds ?? null,
    remainingSeconds: remainingSeconds ?? null,
    phase: text(body.phase, 80),
    message: text(body.message, 180),
    at: new Date().toISOString(),
  }
}

function extractDeviceNo(req) {
  const candidates = [
    req.get('X-Device-No'),
    req.body?.deviceNo,
    req.body?.DeviceNo,
    req.query?.deviceNo,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim())
  const unique = [...new Set(candidates)]
  if (unique.length === 0) return { ok: false, status: 400, code: 'MISSING_DEVICE_NO', message: '缺少设备编号（X-Device-No 或 DeviceNo）' }
  if (unique.length > 1) return { ok: false, status: 403, code: 'DEVICE_MISMATCH', message: '请求头与报文中的设备编号不一致' }
  const deviceNo = unique[0]
  if (!ONLINE_DEVICE_NO_RE.test(deviceNo)) {
    return { ok: false, status: 400, code: 'INVALID_DEVICE_NO', message: '设备编号格式无效（仅允许字母、数字、连字符和下划线，1~64 位）' }
  }
  return { ok: true, deviceNo }
}

function stationView(device, station, run) {
  const fresh = stationIsFresh(station)
  return {
    id: device.id,
    deviceNo: device.device_no,
    name: device.name,
    station: fresh ? station.snapshot : { state: station ? 'offline' : 'unregistered' },
    lastSeenAt: station?.last_seen_at || device.last_seen_at || null,
    run: publicRun(run),
  }
}

function onlineKeyView(row) {
  if (!row) return null
  return {
    id: row.id,
    status: row.status,
    key_prefix: row.key_prefix,
    key_last4: row.key_last4,
    disabled_at: row.disabled_at ?? null,
    last_used_at: row.last_used_at ?? null,
    created_at: row.created_at ?? null,
  }
}

export function createPathogenOnlineRoutes({
  prisma, authenticateUser, requireEditorOrAbove, requirePlatformSuperAdmin, tenantClientFactory, notifier,
}) {
  const dashboard = express.Router()
  const station = express.Router()
  const admin = express.Router()
  const runs = prisma.pathogenOnlineRun
  const stations = prisma.pathogenOnlineStation
  const onlineDevices = prisma.pathogenOnlineDevice
  const onlineKeys = prisma.pathogenOnlineKey
  const factory = tenantClientFactory || createTenantClient
  const lastKeyUsageFlush = new Map()
  const agentCfg = deviceAgentConfig()
  const agentService = createDeviceAgentService({ prisma, notifier })

  function flushKeyUsage(keyRow) {
    const now = Date.now()
    const prev = lastKeyUsageFlush.get(keyRow.id) || 0
    if (now - prev < 60_000) return
    lastKeyUsageFlush.set(keyRow.id, now)
    onlineKeys.update({ where: { id: keyRow.id }, data: { last_used_at: new Date() } }).catch(() => {})
  }

  function schoolAccess(code) {
    return prisma.school.findUnique({
      where: { code },
      select: { code: true, name: true, status: true, pathogen_online_enabled: true },
    })
  }

  async function dashboardDevice(req) {
    return onlineDevices.findFirst({
      where: { id: req.params.deviceId, school_code: req.user.schoolCode, status: 'active', disabled_at: null },
    })
  }

  async function activeRun(deviceNo, expire = true) {
    const run = await runs.findFirst({ where: { device_no: deviceNo, status: { in: ACTIVE_RUN } } })
    return expire ? expireQueuedRun(prisma, run) : run
  }

  function boundRun(run, device) {
    return run?.binding_id === device.id && run.school_code === device.school_code
  }

  // ───────────────────────── ① 学校看板端 (/api/pathogen-online) ─────────────────────────
  dashboard.use(authenticateUser, protect(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const schoolCode = req.user?.schoolCode
    if (!schoolCode || req.user.role === 'guest') return fail(res, 403, '当前账号无权查看联机检测')
    const school = await schoolAccess(schoolCode)
    if (school?.status !== 'active') return fail(res, 403, '当前账号无权查看联机检测')
    const enabled = school.pathogen_online_enabled === true
    if (req.method === 'GET' && req.path === '/availability') return res.json({ enabled })
    if (!enabled) return fail(res, 403, '本校未开放联机检测')
    if (req.method !== 'GET' && isWriteBarrierActive(schoolCode)) return fail(res, 503, '学校正在恢复数据，请稍后重试')
    return next()
  }))

  dashboard.get('/devices', protect(async (req, res) => {
    const schoolCode = req.user.schoolCode
    const [devices, canteens] = await Promise.all([
      onlineDevices.findMany({
        where: { school_code: schoolCode, status: 'active', disabled_at: null },
        orderBy: { device_no: 'asc' },
      }),
      loadSchoolCanteens(prisma, schoolCode),
    ])
    // 设备守护程序（Agent）概览：同一学校按一校一 Agent 口径取当前启用者
    const schoolRow = await prisma.school.findUnique({ where: { code: schoolCode }, select: { id: true } })
    const schoolAgent = schoolRow
      ? await prisma.deviceAgent.findFirst({
          where: { school_id: schoolRow.id, status: 'active' },
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        })
      : null
    const schoolAgentRuntime = schoolAgent
      ? await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: schoolAgent.id } })
      : null
    const agentStatusNow = schoolAgent
      ? computeAgentStatus(schoolAgentRuntime?.last_heartbeat_at, new Date(), agentCfg)
      : 'never_seen'
    const guard = {
      installed: Boolean(schoolAgent),
      agent_id: schoolAgent?.id || null,
      agent_status: agentStatusNow,
      software_status: schoolAgentRuntime?.software_status || 'unknown',
      desired_state: schoolAgentRuntime?.desired_state || 'running',
      maintenance_mode: schoolAgentRuntime?.maintenance_mode === true,
      can_wake: Boolean(schoolAgent && agentStatusNow === 'online' &&
        (schoolAgentRuntime?.desired_state || 'running') !== 'stopped' &&
        schoolAgentRuntime?.maintenance_mode !== true),
    }
    const list = await Promise.all(devices.map(async (device) => {
      const [status, active] = await Promise.all([
        stations.findUnique({ where: { binding_id: device.id } }),
        activeRun(device.device_no, false),
      ])
      let run = boundRun(active, device) ? active : null
      if (!run) {
        run = await runs.findFirst({
          where: { binding_id: device.id, school_code: schoolCode },
          orderBy: { created_at: 'desc' },
        })
      }
      const view = stationView(device, status, run)
      if (active && ACTIVE_RUN.includes(active.status) && !boundRun(active, device)) view.station = { state: 'busy' }
      view.guard = guard
      return view
    }))
    return res.json({ devices: list, canteens, sampleTypes: PATHOGEN_SAMPLE_TYPES, guard })
  }))

  dashboard.post('/devices/:deviceId/wake', requireEditorOrAbove, protect(async (req, res) => {
    const device = await dashboardDevice(req)
    if (!device) return fail(res, 404, '没有找到本校的联机设备')
    const { count } = await stations.updateMany({
      where: { binding_id: device.id },
      data: { wake_request: randomUUID() },
    })
    if (!count) return fail(res, 409, '现场联机服务尚未连接，请检查设备电脑')
    return res.json({ accepted: true })
  }))

  // ── 设备守护程序（Agent）自动唤醒协同（V0.2 评审确认：一校一 Agent，唤醒后须设备心跳就绪才入队）──
  async function schoolInfoForCode(code) {
    return prisma.school.findUnique({ where: { code }, select: { id: true, code: true, name: true, status: true } })
  }

  async function schoolActiveAgent(schoolId) {
    const agent = await prisma.deviceAgent.findFirst({
      where: { school_id: schoolId, status: 'active' },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    })
    const runtime = agent ? await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } }) : null
    return { agent, runtime }
  }

  async function notifySoftwareNotStartedOnce({ command, agent, school, runtime, device, station, reasonKey, reasonText }) {
    const dedupeKey = `${command.agent_id}:SOFTWARE_NOT_STARTED:${command.id}:${reasonKey}`
    const exists = await prisma.deviceAgentEvent.findFirst({
      where: { agent_id: command.agent_id, event_type: 'SOFTWARE_NOT_STARTED', dedupe_key: dedupeKey },
      select: { id: true },
    }).catch(() => null)
    if (exists) return
    const stationState = station ? (stationIsFresh(station) ? (station.snapshot?.state || 'unknown') : 'offline') : 'unregistered'
    await agentService.recordEventAndNotify({
      eventType: 'SOFTWARE_NOT_STARTED',
      agent,
      school,
      runtime,
      occurredAt: new Date(),
      details: {
        command_id: command.id,
        command_type: command.type,
        command_status: command.status,
        result_code: command.result_code || null,
        result_message: command.result_message || null,
        device_no: device.device_no,
        station_state: stationState,
        software_status: runtime?.software_status || 'unknown',
        reason: reasonText,
      },
      dedupeKey,
      extra: {
        lines: [
          `检测设备：${device.device_no}`,
          `唤醒指令：${command.id}（${command.status}）`,
          ...(command.result_message ? [`指令回执：${command.result_message}`] : []),
          ...(runtime?.software_status ? [`软件运行态：${runtime.software_status}`] : []),
        ],
        reason: reasonText,
        suggestion: '检查学校端检测电脑、设备守护程序及 VirusHunter 检测软件是否正常启动',
      },
    }).catch(() => {})
  }

  // 看板开始流程第一步：工作站离线/上位机未运行时，先通过 Agent 下发 WAKE_SOFTWARE
  dashboard.post('/devices/:deviceId/wake-agent', requireEditorOrAbove, protect(async (req, res) => {
    const device = await dashboardDevice(req)
    if (!device) return fail(res, 404, '没有找到本校的联机设备')
    const station = await stations.findUnique({ where: { binding_id: device.id } })
    if (stationIsFresh(station) && station.snapshot?.state === 'ready') {
      return res.json({ ready: true, state: 'ready', message: '检测设备已就绪' })
    }
    const school = await schoolInfoForCode(device.school_code)
    if (!school) return fail(res, 404, '学校不存在')
    const { agent, runtime } = await schoolActiveAgent(school.id)
    if (!agent) {
      return fail(res, 409, '本校尚未安装/绑定设备守护程序（Agent），无法自动唤醒检测软件', 'AGENT_NOT_FOUND')
    }
    const status = computeAgentStatus(runtime?.last_heartbeat_at, new Date(), agentCfg)
    if (status !== 'online') {
      return fail(res, 409, '设备守护程序不在线，无法自动唤醒检测软件，请检查学校端检测电脑', 'AGENT_OFFLINE')
    }
    let result
    try {
      result = await agentService.createCommand({
        agentId: agent.id,
        type: 'WAKE_SOFTWARE',
        system: true,
      })
    } catch (e) {
      if (e.status && e.code) return fail(res, e.status, e.message, e.code)
      throw e
    }
    return res.json({
      ready: false,
      waking: true,
      accepted: true,
      command_id: result.row.id,
      agent_id: agent.id,
      expires_at: result.row.expires_at,
      wake_timeout_seconds: agentCfg.wake_timeout_seconds,
      deduplicated: result.deduplicated,
      message: '正在唤醒检测软件，等待设备就绪后自动开始',
    })
  }))

  // 看板开始流程第二步：轮询唤醒结果（必须设备确实上报心跳就绪 + 检测软件 running 才算成功）
  dashboard.get('/devices/:deviceId/wake-status', requireEditorOrAbove, protect(async (req, res) => {
    const device = await dashboardDevice(req)
    if (!device) return fail(res, 404, '没有找到本校的联机设备')
    const commandId = text(req.query?.command_id, 120)
    if (!commandId) return fail(res, 400, '缺少 command_id', 'VALIDATION_ERROR')
    const command = await prisma.deviceAgentCommand.findUnique({ where: { id: commandId } })
    if (!command) return fail(res, 404, '唤醒指令不存在', 'COMMAND_NOT_FOUND')
    const school = await schoolInfoForCode(device.school_code)
    const agent = await prisma.deviceAgent.findUnique({ where: { id: command.agent_id } })
    if (!agent || !school || agent.school_id !== school.id) return fail(res, 404, '唤醒指令不存在', 'COMMAND_NOT_FOUND')
    const [station, runtime] = await Promise.all([
      stations.findUnique({ where: { binding_id: device.id } }),
      prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agent.id } }),
    ])
    const stationReady = stationIsFresh(station) && station.snapshot?.state === 'ready'
    const softwareRunning = runtime?.software_status === 'running'
    if (stationReady && softwareRunning) {
      return res.json({
        ready: true,
        state: 'ready',
        command_id: command.id,
        command_status: command.status,
        message: '检测软件已就绪，正在开始检测',
      })
    }
    const now = Date.now()
    if (['failed', 'rejected', 'cancelled'].includes(command.status)) {
      const reasonText = `检测软件未能启动（${command.result_message || command.result_code || command.status}）`
      await notifySoftwareNotStartedOnce({
        command, agent, school, runtime, device, station,
        reasonKey: `failed:${command.status}:${command.result_code || ''}`,
        reasonText,
      })
      return res.json({
        ready: false,
        state: 'failed',
        command_id: command.id,
        command_status: command.status,
        result_code: command.result_code || null,
        message: `${reasonText}，请检查现场设备`,
      })
    }
    const deadline = new Date(command.created_at).getTime() + agentCfg.wake_timeout_seconds * 1000
    if (command.status === 'expired' || now >= deadline) {
      const reasonText = command.status === 'expired'
        ? '唤醒指令已过期，检测软件未启动'
        : `等待 ${agentCfg.wake_timeout_seconds} 秒仍未收到检测软件运行心跳（已插入芯片但设备未启动）`
      await notifySoftwareNotStartedOnce({
        command, agent, school, runtime, device, station,
        reasonKey: command.status === 'expired' ? 'expired' : 'timeout',
        reasonText,
      })
      return res.json({
        ready: false,
        state: 'timeout',
        command_id: command.id,
        command_status: command.status,
        message: `检测软件未能启动：${reasonText}，请检查现场设备`,
      })
    }
    return res.json({
      ready: false,
      state: 'waking',
      command_id: command.id,
      command_status: command.status,
      remaining_seconds: Math.max(0, Math.ceil((deadline - now) / 1000)),
      message: '正在唤醒检测软件，等待设备就绪后自动开始',
    })
  }))

  dashboard.put('/devices/:deviceId/draft', requireEditorOrAbove, protect(async (req, res) => {
    const device = await dashboardDevice(req)
    if (!device) return fail(res, 404, '没有找到本校的联机设备')
    const { body } = req
    const fields = {}
    for (const [name, max] of Object.entries({
      canteen: 100, sampleId: 64, sampleInfo: 150, sampleType: 32,
      inspector: 60, chipNumber: 64, panel: 2, remarks: 200,
    })) fields[name] = text(body?.[name], max)
    fields.projectIds = Array.isArray(body?.projectIds) ? body.projectIds.slice(0, 25).map((id) => text(id, 64)).filter(Boolean) : []
    const { count } = await stations.updateMany({
      where: { binding_id: device.id },
      data: { draft: { id: randomUUID(), actor: req.user.userId, fields, at: new Date().toISOString() } },
    })
    if (!count) return fail(res, 409, '现场联机服务尚未连接')
    return res.json({ accepted: true })
  }))

  dashboard.post('/devices/:deviceId/runs', requireEditorOrAbove, protect(async (req, res) => {
    const device = await dashboardDevice(req)
    if (!device) return fail(res, 404, '没有找到本校的联机设备')
    const id = req.body?.id
    if (!UUID.test(id)) return fail(res, 400, '任务编号无效')
    const existing = await runs.findUnique({ where: { id } })
    if (existing) {
      if (!boundRun(existing, device) || existing.requested_by !== req.user.userId) return fail(res, 409, '任务编号已使用')
      return res.json({ run: publicRun(await expireQueuedRun(prisma, existing)) })
    }
    const [status, current, canteens] = await Promise.all([
      stations.findUnique({ where: { binding_id: device.id } }),
      activeRun(device.device_no),
      loadSchoolCanteens(prisma, device.school_code),
    ])
    if (current && ACTIVE_RUN.includes(current.status)) return fail(res, 409, '该设备已有未结束的联机任务')
    if (!stationIsFresh(status) || status.snapshot.state !== 'ready') return fail(res, 409, '设备尚未就绪，请检查上位机和芯片', 'STATION_NOT_READY')
    const parameters = parametersFromForm(req.body, canteens, status.snapshot)
    if (!parameters) return fail(res, 422, '请核对食堂、样本信息、芯片编号和检测项目')
    try {
      const run = await runs.create({
        data: {
          id, binding_id: device.id, device_no: device.device_no, school_code: device.school_code,
          requested_by: req.user.userId, status: 'queued', parameters,
          audit: [auditEvent('queued', req.user.userId, { username: req.user.username || null })],
        },
      })
      return res.status(202).json({ run: publicRun(run) })
    } catch (err) {
      if (err.code !== 'P2002') throw err
      const duplicate = await runs.findUnique({ where: { id } })
      if (boundRun(duplicate, device) && duplicate.requested_by === req.user.userId) return res.json({ run: publicRun(duplicate) })
      return fail(res, 409, '设备正在处理另一项联机任务，请刷新状态')
    }
  }))

  dashboard.post('/devices/:deviceId/runs/:runId/stop', requireEditorOrAbove, protect(async (req, res) => {
    const device = await dashboardDevice(req)
    if (!device) return fail(res, 404, '没有找到本校的联机设备')
    const run = await runs.findUnique({ where: { id: req.params.runId } })
    if (!boundRun(run, device)) return fail(res, 404, '没有找到联机任务')
    if (['cancel_requested', 'reset_pending', 'aborted'].includes(run.status)) return res.json({ run: publicRun(run) })
    const next = { queued: 'aborted', starting: 'cancel_requested', running: 'cancel_requested' }[run.status]
    if (!next) return fail(res, 409, '当前任务已结束或正在提交正式结果')
    const updated = await advanceRun(prisma, run, { status: next },
      auditEvent(next, req.user.userId, { username: req.user.username || null }))
    if (!updated) return fail(res, 409, '任务状态刚发生变化，请刷新后重试')
    return res.json({ run: publicRun(updated) })
  }))

  // ───────────────────────── ② 工作站开放接口 (/api/open/pathogen-online) ─────────────────────────
  station.use(protect(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const keyPlain = extractOnlineKey(req)
    if (!keyPlain) return fail(res, 401, '联机工作站凭据无效', 'INVALID_ONLINE_KEY')
    const keyHash = sha256(keyPlain)
    const keyRow = await onlineKeys.findUnique({ where: { key_hash: keyHash } })
    if (!keyRow || keyRow.status !== 'active' || keyRow.disabled_at) {
      return fail(res, 401, '联机工作站凭据无效或已停用', 'INVALID_ONLINE_KEY')
    }
    flushKeyUsage(keyRow)

    const parsedNo = extractDeviceNo(req)
    if (!parsedNo.ok) return fail(res, parsedNo.status, parsedNo.message, parsedNo.code)

    const device = await onlineDevices.findUnique({ where: { device_no: parsedNo.deviceNo } })
    if (!device) {
      return fail(res, 403, `联机设备 ${parsedNo.deviceNo} 未在平台登记，请先在「病原体联机」绑定学校`, 'ONLINE_DEVICE_NOT_REGISTERED')
    }
    if (device.status !== 'active' || device.disabled_at) {
      return fail(res, 403, `联机设备 ${device.device_no} 已停用`, 'ONLINE_DEVICE_DISABLED')
    }
    if (!ipAllowed(normalizeIp(req.ip), device.ip_whitelist)) {
      return fail(res, 403, '来源 IP 不在联机设备白名单内', 'IP_DENIED')
    }
    const school = await schoolAccess(device.school_code)
    if (!school || school.status !== 'active') {
      return fail(res, 403, '设备归属学校已停用或不存在', 'SCHOOL_DISABLED')
    }
    req.onlineDevice = device
    req.onlineSchool = school
    req.stationEnabled = school.pathogen_online_enabled === true
    next()
  }))

  station.get('/connection', (req, res) => res.json({
    deviceNo: req.onlineDevice.device_no,
    deviceName: req.onlineDevice.name || null,
    schoolCode: req.onlineSchool.code,
    schoolName: req.onlineSchool.name,
    schoolOnlineEnabled: req.stationEnabled,
    heartbeatIntervalSeconds: 2,
  }))

  station.get('/bootstrap', protect(async (req, res) => {
    const canteens = await loadSchoolCanteens(prisma, req.onlineDevice.school_code)
    return res.json({
      deviceNo: req.onlineDevice.device_no,
      deviceName: req.onlineDevice.name || null,
      schoolCode: req.onlineSchool.code,
      schoolName: req.onlineSchool.name,
      schoolOnlineEnabled: req.stationEnabled,
      defaultCanteen: req.onlineDevice.default_canteen || null,
      canteens,
      sampleTypes: PATHOGEN_SAMPLE_TYPES,
      syncedAt: new Date().toISOString(),
    })
  }))

  station.post('/heartbeat', protect(async (req, res) => {
    const device = req.onlineDevice
    const snapshot = stationSnapshot(req.body)
    if (!snapshot) return fail(res, 400, '工作站状态参数不完整')
    const last_seen_at = new Date()
    const report = { last_seen_at, snapshot }
    const [status] = await Promise.all([
      stations.upsert({
        where: { binding_id: device.id },
        create: { binding_id: device.id, ...report },
        update: report,
      }),
      onlineDevices.update({ where: { id: device.id }, data: { last_seen_at } }).catch(() => {}),
    ])
    let wakeRequest = status.wake_request
    if (wakeRequest && req.body.wakeAck === wakeRequest) {
      await stations.updateMany({ where: { binding_id: device.id, wake_request: wakeRequest }, data: { wake_request: null } })
      wakeRequest = null
    }
    const run = await activeRun(device.device_no)
    const owned = boundRun(run, device) && ACTIVE_RUN.includes(run.status)
    const canReportRun = owned && (req.stationEnabled || run.status !== 'queued')
    const commands = { queued: 'claim', cancel_requested: 'stop', reset_pending: 'reset' }
    return res.json({
      deviceNo: device.device_no,
      schoolOnlineEnabled: req.stationEnabled,
      wakeRequest: req.stationEnabled ? wakeRequest : null,
      draft: req.stationEnabled && !owned && ['ready', 'device_disconnected', 'chip_missing', 'checking'].includes(snapshot.state) ? status.draft : null,
      run: canReportRun ? {
        ...publicRun(run),
        detectionNumber: `${ONLINE_RESULT_PREFIX}${run.id}`,
        command: commands[run.status] || null,
      } : null,
      blocked: Boolean(run && ACTIVE_RUN.includes(run.status) && !owned),
    })
  }))

  station.post('/runs/:runId/claim', protect(async (req, res) => {
    if (!req.stationEnabled) return fail(res, 403, '本校未开放联机检测')
    const device = req.onlineDevice
    const run = await expireQueuedRun(prisma, await runs.findFirst({
      where: { id: req.params.runId, binding_id: device.id, school_code: device.school_code },
    }))
    if (!run) return fail(res, 404, '没有找到联机任务')
    if (run.status !== 'queued') return fail(res, 409, '启动指令已过期、已领取或已取消')
    if (isWriteBarrierActive(device.school_code)) return fail(res, 503, '学校正在恢复数据，请稍后重试')
    const status = await stations.findUnique({ where: { binding_id: device.id } })
    if (!stationIsFresh(status) ||
        !parametersFromForm({ ...run.parameters, projectIds: run.parameters.projects.map((item) => item.id) },
          [run.parameters.canteen], status.snapshot) ||
        text(req.body?.chipNumber, 64) !== run.parameters.chipNumber) {
      return fail(res, 409, '设备就绪状态或实读芯片发生变化')
    }
    const claimed = await advanceRun(prisma, run, { status: 'starting' }, auditEvent('claimed', device.device_no))
    if (!claimed) return fail(res, 409, '启动指令已更新，请重新读取任务状态')
    return res.json({ run: publicRun(claimed), detectionNumber: `${ONLINE_RESULT_PREFIX}${claimed.id}` })
  }))

  station.post('/runs/:runId/events', protect(async (req, res) => {
    const device = req.onlineDevice
    const run = await runs.findFirst({ where: { id: req.params.runId, binding_id: device.id, school_code: device.school_code } })
    if (!run) return fail(res, 404, '没有找到联机任务')
    const body = req.body || {}
    const progress = progressFrom(body)
    if (!progress) return fail(res, 400, '进度或事件序号无效')
    if (progress.sequence <= (run.progress?.sequence || 0)) return res.json({ run: publicRun(run) })
    const archiveRef = text(body.archiveRef, 200)
    let next = null
    if (body.event === 'running' && ['starting', 'running'].includes(run.status)) next = 'running'
    if (body.event === 'finished' && run.status === 'running' && archiveRef) next = 'awaiting_result'
    if (body.event === 'stopped' && run.status === 'cancel_requested' && archiveRef) next = 'reset_pending'
    if (body.event === 'reset' && run.status === 'reset_pending' && body.resetConfirmed === true) next = 'aborted'
    if (body.event === 'cancel_no_start' && run.status === 'cancel_requested' && body.confirmedIdle === true) next = 'aborted'
    if (body.event === 'failed' && ['starting', 'running'].includes(run.status) && archiveRef &&
        body.resetConfirmed === true && progress.message) next = 'failed'
    if (body.event === 'start_rejected' && run.status === 'starting' && body.confirmedIdle === true && progress.message) next = 'failed'
    if (!next) return fail(res, 409, '任务状态不接受该回执，请先核对现场状态')
    const event = next === run.status ? null : auditEvent(next, device.device_no, {
      ...(archiveRef ? { archiveRef } : {}),
      ...(progress.message ? { message: progress.message } : {}),
    })
    const updated = await advanceRun(prisma, run, { status: next, progress }, event)
    if (!updated) return fail(res, 409, '任务状态已更新，请刷新并重试回执')
    return res.json({ run: publicRun(updated) })
  }))

  station.post('/results', protect(async (req, res) => {
    const result = await ingestOnlinePathogenResult({
      prisma,
      tenantClientFactory,
      onlineDevice: req.onlineDevice,
      rawBody: req.body,
      ip: normalizeIp(req.ip),
    })
    return res.status(result.status).json({
      code: result.code,
      message: result.message,
      data: result.data ?? null,
    })
  }))

  // ───────────────────────── ③ 超管配置面 (/api/admin/pathogen-online) ─────────────────────────
  if (requirePlatformSuperAdmin) {
    const adminGuard = [authenticateUser, requirePlatformSuperAdmin]
    admin.use(...adminGuard, (_req, res, next) => {
      res.set('Cache-Control', 'no-store')
      next()
    })

    admin.get('/key', protect(async (_req, res) => {
      const row = await onlineKeys.findFirst({ orderBy: [{ created_at: 'desc' }, { id: 'desc' }] })
      return res.json({ success: true, data: { exists: !!row, key: onlineKeyView(row) } })
    }))

    admin.post('/key', protect(async (req, res) => {
      const key = generateOnlineKey()
      const [disabled, created] = await prisma.$transaction([
        onlineKeys.updateMany({ where: { status: 'active' }, data: { status: 'disabled', disabled_at: new Date() } }),
        onlineKeys.create({
          data: {
            key_hash: key.hash,
            key_prefix: key.prefix,
            key_last4: key.last4,
            status: 'active',
            created_by: req.user?.userId || null,
          },
        }),
      ])
      const rotated = Number(disabled?.count) > 0
      await writeAdminOpsLog(prisma, {
        action: 'pathogen_online_key_create',
        actor: req.user?.userId || null,
        targetId: created.id,
        targetSchoolCode: null,
        details: { rotated, key_prefix: created.key_prefix, key_last4: created.key_last4 },
      }).catch(() => {})
      return res.json({ success: true, data: { onlineKey: key.plain, rotated, key: onlineKeyView(created) } })
    }))

    admin.patch('/key', protect(async (req, res) => {
      const status = req.body?.status
      if (status !== 'active' && status !== 'disabled') {
        return res.status(400).json({ success: false, error: "status 必须为 'active' 或 'disabled'" })
      }
      const row = await onlineKeys.findFirst({ orderBy: [{ created_at: 'desc' }, { id: 'desc' }] })
      if (!row) return res.status(400).json({ success: false, error: '尚未创建通用联机密钥' })
      const updated = await onlineKeys.update({
        where: { id: row.id },
        data: status === 'disabled'
          ? { status: 'disabled', disabled_at: new Date() }
          : { status: 'active', disabled_at: null },
      })
      await writeAdminOpsLog(prisma, {
        action: 'pathogen_online_key_toggle',
        actor: req.user?.userId || null,
        targetId: updated.id,
        targetSchoolCode: null,
        details: { status: updated.status },
      }).catch(() => {})
      return res.json({ success: true, data: onlineKeyView(updated) })
    }))

    admin.get('/school-meta', protect(async (req, res) => {
      const schoolCode = text(req.query?.school_code, 64)
      if (!schoolCode) return res.status(400).json({ success: false, error: '缺少 school_code' })
      const school = await schoolAccess(schoolCode)
      if (!school) return res.status(404).json({ success: false, error: '学校不存在' })
      const db = factory(prisma, schoolCode)
      const [canteens, users] = await Promise.all([
        loadSchoolCanteens(prisma, schoolCode),
        db.user.findMany({
          where: { status: 'active' },
          select: { id: true, username: true, full_name: true, role: true, status: true },
          orderBy: { username: 'asc' },
        }),
      ])
      return res.json({
        success: true,
        data: {
          schoolCode: school.code,
          schoolName: school.name,
          pathogenOnlineEnabled: school.pathogen_online_enabled === true,
          canteens,
          users,
        },
      })
    }))

    admin.get('/devices', protect(async (req, res) => {
      const schoolFilter = text(req.query?.school_code, 64)
      const statusFilter = text(req.query?.status, 16)
      const where = {
        ...(schoolFilter ? { school_code: schoolFilter } : {}),
        ...(statusFilter === 'active' || statusFilter === 'disabled' ? { status: statusFilter } : {}),
      }
      const rows = await onlineDevices.findMany({ where, orderBy: [{ created_at: 'desc' }, { device_no: 'asc' }] })
      const schoolCodes = [...new Set(rows.map((r) => r.school_code))]
      const schools = schoolCodes.length
        ? await prisma.school.findMany({
          where: { code: { in: schoolCodes } },
          select: { code: true, name: true, status: true, pathogen_online_enabled: true },
        })
        : []
      const schoolMap = new Map(schools.map((s) => [s.code, s]))
      const stationRows = rows.length
        ? await stations.findMany({ where: { binding_id: { in: rows.map((r) => r.id) } } })
        : []
      const stationMap = new Map(stationRows.map((s) => [s.binding_id, s]))

      const userMap = new Map()
      for (const code of schoolCodes) {
        const ids = [...new Set(rows.filter((r) => r.school_code === code).map((r) => r.binding_user_id))]
        if (!ids.length) continue
        try {
          const db = factory(prisma, code)
          const users = await db.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, username: true, full_name: true, status: true },
          })
          for (const u of users) userMap.set(`${code}:${u.id}`, u)
        } catch { /* ignore */ }
      }

      let onlineNow = 0
      let totalResults = 0
      let activeCount = 0
      let disabledCount = 0
      const list = rows.map((row) => {
        const st = stationMap.get(row.id)
        const fresh = stationIsFresh(st)
        const connState = fresh ? st.snapshot.state : (st ? 'offline' : 'unregistered')
        if (fresh) onlineNow += 1
        if (row.status === 'active' && !row.disabled_at) activeCount += 1
        else disabledCount += 1
        totalResults += Number(row.result_count || 0)
        const sc = schoolMap.get(row.school_code)
        const u = userMap.get(`${row.school_code}:${row.binding_user_id}`)
        return {
          ...row,
          school_name: sc?.name || row.school_code,
          school_status: sc?.status || null,
          school_online_enabled: sc?.pathogen_online_enabled === true,
          binding_user_name: u?.full_name || u?.username || null,
          binding_user_username: u?.username || null,
          binding_user_status: u?.status || null,
          connection_state: connState,
          last_seen_at: st?.last_seen_at || row.last_seen_at || null,
        }
      })
      return res.json({
        success: true,
        data: {
          devices: list,
          summary: {
            total: list.length,
            active: activeCount,
            online_now: onlineNow,
            disabled: disabledCount,
            result_count: totalResults,
          },
        },
      })
    }))

    admin.post('/devices', protect(async (req, res) => {
      const body = req.body || {}
      const deviceNo = text(body.device_no, 64)
      const schoolCode = text(body.school_code, 64)
      const bindingUserId = text(body.binding_user_id, 64)
      const name = body.name === undefined || body.name === null || body.name === '' ? null : text(body.name, 60)
      const defaultCanteen = body.default_canteen === undefined || body.default_canteen === null || body.default_canteen === ''
        ? null : text(body.default_canteen, 100)
      if (!ONLINE_DEVICE_NO_RE.test(deviceNo)) {
        return res.status(400).json({ success: false, error: 'device_no 仅允许字母、数字、连字符和下划线（1~64 位）' })
      }
      if (!schoolCode || !bindingUserId) {
        return res.status(400).json({ success: false, error: '请选择归属学校和默认入库操作人' })
      }
      const school = await schoolAccess(schoolCode)
      if (!school) return res.status(404).json({ success: false, error: '归属学校不存在' })
      const dup = await onlineDevices.findUnique({ where: { device_no: deviceNo } })
      if (dup) return res.status(409).json({ success: false, error: `联机设备编号 ${deviceNo} 已存在（归属 ${dup.school_code}）` })

      const db = factory(prisma, schoolCode)
      const user = await db.user.findUnique({ where: { id: bindingUserId }, select: { id: true, status: true } })
      if (!user || user.status !== 'active') {
        return res.status(400).json({ success: false, error: '所选默认入库操作人在该校不存在或已停用' })
      }
      const wl = validateWhitelistInput(body.ip_whitelist)
      if (!wl.ok) return res.status(400).json({ success: false, error: wl.message })

      const created = await onlineDevices.create({
        data: {
          device_no: deviceNo,
          school_code: schoolCode,
          name,
          binding_user_id: bindingUserId,
          default_canteen: defaultCanteen,
          status: 'active',
          ip_whitelist: wl.value,
          created_by: req.user?.userId || null,
        },
      })
      await writeAdminOpsLog(prisma, {
        action: 'pathogen_online_device_create',
        actor: req.user?.userId || null,
        targetId: created.id,
        targetSchoolCode: created.school_code,
        details: { device_no: created.device_no, name: created.name },
      }).catch(() => {})
      return res.status(201).json({ success: true, data: created })
    }))

    admin.patch('/devices/:id', protect(async (req, res) => {
      const existing = await onlineDevices.findUnique({ where: { id: req.params.id } })
      if (!existing) return res.status(404).json({ success: false, error: '联机设备不存在' })
      const body = req.body || {}
      const data = {}

      let targetSchool = existing.school_code
      if (body.school_code !== undefined && text(body.school_code, 64) !== existing.school_code) {
        const nextSchool = text(body.school_code, 64)
        const sc = await schoolAccess(nextSchool)
        if (!sc) return res.status(404).json({ success: false, error: '目标学校不存在' })
        const active = await activeRun(existing.device_no, false)
        if (active) return res.status(409).json({ success: false, error: '该设备有进行中的联机任务，暂不可改绑学校' })
        targetSchool = nextSchool
        data.school_code = nextSchool
      }
      if (body.name !== undefined) {
        data.name = body.name === null || body.name === '' ? null : text(body.name, 60)
      }
      if (body.default_canteen !== undefined) {
        data.default_canteen = body.default_canteen === null || body.default_canteen === '' ? null : text(body.default_canteen, 100)
      }
      if (body.binding_user_id !== undefined || data.school_code) {
        const nextUserId = text(body.binding_user_id ?? existing.binding_user_id, 64)
        const db = factory(prisma, targetSchool)
        const user = await db.user.findUnique({ where: { id: nextUserId }, select: { id: true, status: true } })
        if (!user || user.status !== 'active') {
          return res.status(400).json({ success: false, error: '默认入库操作人在目标学校不存在或已停用' })
        }
        data.binding_user_id = nextUserId
      }
      if (body.ip_whitelist !== undefined) {
        const wl = validateWhitelistInput(body.ip_whitelist)
        if (!wl.ok) return res.status(400).json({ success: false, error: wl.message })
        data.ip_whitelist = wl.value
      }
      if (body.status === 'active' || body.status === 'disabled') {
        data.status = body.status
        data.disabled_at = body.status === 'disabled' ? new Date() : null
        data.disabled_reason = body.status === 'disabled' ? (text(body.disabled_reason, 200) || null) : null
      }

      const updated = await onlineDevices.update({ where: { id: existing.id }, data })
      await writeAdminOpsLog(prisma, {
        action: 'pathogen_online_device_update',
        actor: req.user?.userId || null,
        targetId: updated.id,
        targetSchoolCode: updated.school_code,
        details: { device_no: updated.device_no, fields: Object.keys(data) },
      }).catch(() => {})
      return res.json({ success: true, data: updated })
    }))

    admin.delete('/devices/:id', protect(async (req, res) => {
      const existing = await onlineDevices.findUnique({ where: { id: req.params.id } })
      if (!existing) return res.status(404).json({ success: false, error: '联机设备不存在' })
      const active = await activeRun(existing.device_no, false)
      if (active) return res.status(409).json({ success: false, error: '该设备有进行中的联机任务，请先中止后再删除' })

      await prisma.$transaction([
        stations.deleteMany({ where: { binding_id: existing.id } }),
        onlineDevices.delete({ where: { id: existing.id } }),
      ])
      await writeAdminOpsLog(prisma, {
        action: 'pathogen_online_device_delete',
        actor: req.user?.userId || null,
        targetId: existing.id,
        targetSchoolCode: existing.school_code,
        details: { device_no: existing.device_no },
      }).catch(() => {})
      return res.json({ success: true })
    }))
  }

  admin.use(handleError)
  dashboard.use(handleError)
  station.use(handleError)
  return { dashboard, station, admin }
}
