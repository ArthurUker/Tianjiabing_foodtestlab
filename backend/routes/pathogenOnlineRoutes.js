import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeAdminOpsLog } from '../lib/auditLog.js'
import { PATHOGEN_SAMPLE_TYPES } from '../lib/pathogenRisk.js'
import { isWriteBarrierActive } from '../lib/tenantWriteBarrier.js'
import { ipAllowed, normalizeIp } from '../lib/openApiKeys.js'
import {
  ACTIVE_RUN, UUID, ONLINE_RESULT_PREFIX, text, sha256, stationSnapshot, stationIsFresh,
  parametersFromForm, auditEvent, advanceRun, expireQueuedRun, publicRun,
} from '../lib/pathogenOnline.js'
import { loadSchoolCanteens } from './pathogenDeviceRoutes.js'

function parseStationKeys(raw) {
  if (!raw) return new Map()
  try {
    const entries = Object.entries(JSON.parse(raw))
    const keys = new Map(entries.map(([binding, hash]) => [String(hash), binding]))
    if ([...keys.keys()].some((hash) => !/^[a-f0-9]{64}$/.test(hash))) throw new Error('invalid hash')
    if (keys.size !== entries.length) throw new Error('duplicate hash')
    return keys
  } catch {
    console.error('[pathogen-online] PATHOGEN_ONLINE_STATIONS 配置无效')
    return new Map()
  }
}

function protect(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
}

function fail(res, status, error) {
  return res.status(status).json({ error })
}

function handleError(err, req, res, next) {
  if (res.headersSent) return next(err)
  console.error('[pathogen-online] request failed', err.code || err.name)
  return fail(res, 503, '联机服务暂时不可用，请刷新状态')
}

function activeBindings() {
  const now = new Date()
  return {
    status: 'active',
    disabled_at: null,
    valid_from: { lte: now },
    OR: [{ valid_to: null }, { valid_to: { gt: now } }],
  }
}

const bindingSelect = {
  id: true,
  device_no: true,
  name: true,
  school_code: true,
  ip_whitelist: true,
  online_key_revision: true,
}

function currentStation(device, station) {
  return station && station.key_revision === device.online_key_revision ? station : null
}

function stationView(device, station, run) {
  const fresh = stationIsFresh(station)
  return {
    id: device.id,
    deviceNo: device.device_no,
    name: device.name,
    station: fresh ? station.snapshot : { state: station ? 'offline' : 'unregistered' },
    lastSeenAt: station?.last_seen_at || null,
    run: publicRun(run),
  }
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

export function createPathogenOnlineRoutes({
  prisma, authenticateUser, requireEditorOrAbove, requirePlatformSuperAdmin, stationConfig = process.env.PATHOGEN_ONLINE_STATIONS,
}) {
  const dashboard = express.Router()
  const station = express.Router()
  const admin = express.Router()
  const stationKeys = parseStationKeys(stationConfig)
  const registeredBindings = new Set(stationKeys.values())
  const configuredDevice = {
    OR: [
      { online_key_hash: { not: null } },
      { id: { in: [...registeredBindings] }, online_key_revision: null },
    ],
  }
  const runs = prisma.pathogenOnlineRun
  const stations = prisma.pathogenOnlineStation

  function schoolAccess(code) {
    return prisma.school.findUnique({
      where: { code },
      select: { status: true, pathogen_online_enabled: true },
    })
  }

  async function dashboardDevice(req) {
    return prisma.pathogenDevice.findFirst({
      where: { ...activeBindings(), id: req.params.deviceId, school_code: req.user.schoolCode, AND: configuredDevice },
      select: bindingSelect,
    })
  }

  async function activeRun(deviceNo, expire = true) {
    const run = await runs.findFirst({ where: { device_no: deviceNo, status: { in: ACTIVE_RUN } } })
    return expire ? expireQueuedRun(prisma, run) : run
  }

  function boundRun(run, device) {
    return run?.binding_id === device.id && run.school_code === device.school_code
  }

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
      prisma.pathogenDevice.findMany({
        where: { ...activeBindings(), school_code: schoolCode, AND: configuredDevice },
        select: bindingSelect,
        orderBy: { device_no: 'asc' },
      }),
      loadSchoolCanteens(prisma, schoolCode),
    ])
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
      const view = stationView(device, currentStation(device, status), run)
      if (active && ACTIVE_RUN.includes(active.status) && !boundRun(active, device)) view.station = { state: 'busy' }
      return view
    }))
    return res.json({ devices: list, canteens, sampleTypes: PATHOGEN_SAMPLE_TYPES })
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
    if (!stationIsFresh(currentStation(device, status)) || status.snapshot.state !== 'ready') return fail(res, 409, '设备尚未就绪，请检查上位机和芯片')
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

  station.use(protect(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const key = req.get('X-Station-Key')
    if (!key || key.length > 200) return fail(res, 401, '联机工作站凭据无效')
    const hash = sha256(key)
    const legacyBinding = stationKeys.get(hash)
    const device = await prisma.pathogenDevice.findFirst({
      where: {
        ...activeBindings(),
        AND: {
          OR: [
            { online_key_hash: hash },
            ...(legacyBinding ? [{ id: legacyBinding, online_key_revision: null }] : []),
          ],
        },
      },
      select: bindingSelect,
    })
    if (!device) return fail(res, 401, '联机工作站凭据无效')
    if (!ipAllowed(normalizeIp(req.ip), device.ip_whitelist)) {
      return fail(res, 403, '设备联机授权已失效')
    }
    const school = await schoolAccess(device.school_code)
    if (school?.status !== 'active') return fail(res, 403, '设备联机授权已失效')
    req.stationDevice = device
    req.stationEnabled = school.pathogen_online_enabled === true
    next()
  }))

  station.get('/connection', (req, res) => res.json({
    deviceNo: req.stationDevice.device_no,
    schoolOnlineEnabled: req.stationEnabled,
    heartbeatIntervalSeconds: 2,
  }))

  station.post('/heartbeat', protect(async (req, res) => {
    const device = req.stationDevice
    const snapshot = stationSnapshot(req.body)
    if (!snapshot) return fail(res, 400, '工作站状态参数不完整')
    const last_seen_at = new Date()
    const report = { last_seen_at, snapshot, key_revision: device.online_key_revision }
    const status = await stations.upsert({
      where: { binding_id: device.id },
      create: { binding_id: device.id, ...report },
      update: report,
    })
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
    const device = req.stationDevice
    const run = await expireQueuedRun(prisma, await runs.findFirst({
      where: { id: req.params.runId, binding_id: device.id, school_code: device.school_code },
    }))
    if (!run) return fail(res, 404, '没有找到联机任务')
    if (run.status !== 'queued') return fail(res, 409, '启动指令已过期、已领取或已取消')
    if (isWriteBarrierActive(device.school_code)) return fail(res, 503, '学校正在恢复数据，请稍后重试')
    const status = await stations.findUnique({ where: { binding_id: device.id } })
    if (!stationIsFresh(currentStation(device, status)) ||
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
    const device = req.stationDevice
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

  if (requirePlatformSuperAdmin) {
    const adminGuard = [authenticateUser, requirePlatformSuperAdmin]
    const configuration = (id) => prisma.pathogenDevice.findUnique({
      where: { id },
      select: { ...bindingSelect, status: true, disabled_at: true, valid_from: true, valid_to: true, online_key_hash: true },
    })
    const bindingIsActive = (device) => {
      const now = Date.now()
      return device.status === 'active' && !device.disabled_at && device.valid_from.getTime() <= now &&
        (!device.valid_to || device.valid_to.getTime() > now)
    }

    admin.get('/:id/online', ...adminGuard, protect(async (req, res) => {
      res.set('Cache-Control', 'no-store')
      const device = await configuration(req.params.id)
      if (!device) return fail(res, 404, '设备绑定不存在')
      const configured = Boolean(device.online_key_hash ||
        (!device.online_key_revision && registeredBindings.has(device.id)))
      const [school, stationState] = await Promise.all([
        schoolAccess(device.school_code),
        configured ? stations.findUnique({ where: { binding_id: device.id } }) : null,
      ])
      const status = currentStation(device, stationState)
      return res.json({ data: {
        deviceNo: device.device_no,
        schoolCode: device.school_code,
        canIssue: school?.status === 'active' && bindingIsActive(device),
        schoolOnlineEnabled: school?.pathogen_online_enabled === true,
        keyConfigured: configured,
        lastSeenAt: status?.last_seen_at || null,
        connectionState: stationIsFresh(status) ? status.snapshot.state : 'offline',
      } })
    }))

    function changeStationKey(issue) {
      return protect(async (req, res) => {
        res.set('Cache-Control', 'no-store')
        const device = await configuration(req.params.id)
        if (!device) return fail(res, 404, '设备绑定不存在')
        const where = { id: device.id, online_key_revision: device.online_key_revision }
        if (issue) {
          const school = await schoolAccess(device.school_code)
          if (school?.status !== 'active' || !bindingIsActive(device)) {
            return fail(res, 409, '只有启用学校的有效设备绑定可以签发联机密钥')
          }
          Object.assign(where, activeBindings())
        }
        const stationKey = issue ? `vhst_${randomBytes(32).toString('base64url')}` : null
        const result = await prisma.pathogenDevice.updateMany({
          where,
          data: { online_key_hash: stationKey ? sha256(stationKey) : null, online_key_revision: randomUUID() },
        })
        if (!result.count) return fail(res, 409, '设备配置已变化，请刷新后重试')
        await writeAdminOpsLog(prisma, {
          action: issue ? 'pathogen_online_station_key_issue' : 'pathogen_online_station_key_revoke',
          actor: req.user?.userId || null,
          targetId: device.id,
          targetSchoolCode: device.school_code,
          details: { deviceNo: device.device_no },
        }).catch((err) => console.warn('[pathogen-online] 联机密钥审计失败', err.code || err.name))
        return res.json({ data: issue ? { stationKey } : { revoked: true } })
      })
    }

    admin.post('/:id/online-key', ...adminGuard, changeStationKey(true))
    admin.delete('/:id/online-key', ...adminGuard, changeStationKey(false))
  }

  admin.use(handleError)
  dashboard.use(handleError)
  station.use(handleError)
  return { dashboard, station, admin }
}
