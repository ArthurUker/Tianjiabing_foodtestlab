import { createHash, randomBytes } from 'node:crypto'
import { PATHOGEN_SAMPLE_TYPES } from './pathogenRisk.js'

export const ACTIVE_RUN = ['queued', 'starting', 'running', 'cancel_requested', 'reset_pending', 'awaiting_result']
export const STATION_FRESH_MS = 12_000
export const START_WINDOW_MS = 15_000
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
export const ONLINE_RESULT_PREFIX = 'VH-ONLINE-'
export const ONLINE_KEY_PREFIX = 'vhon_'
export const ONLINE_DEVICE_NO_RE = /^[A-Za-z0-9_-]{1,64}$/

const STATION_STATES = new Set(['host_not_running', 'device_disconnected', 'chip_missing', 'ready', 'busy', 'fault', 'checking'])
const CHIP_PANELS = new Set(['25', '19', '8'])

export function text(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length <= max && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : ''
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function generateOnlineKey() {
  const plain = `${ONLINE_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
  return {
    plain,
    hash: sha256(plain),
    prefix: plain.slice(0, 13),
    last4: plain.slice(-4),
  }
}

export function extractOnlineKey(req) {
  const direct = req.get('X-Online-Key')
  if (typeof direct === 'string' && direct.trim()) {
    const token = direct.trim()
    return token.startsWith(ONLINE_KEY_PREFIX) && token.length <= 200 ? token : null
  }
  const auth = req.get('Authorization')
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim()
    return token.startsWith(ONLINE_KEY_PREFIX) && token.length <= 200 ? token : null
  }
  return null
}

export function stationSnapshot(body) {
  if (!STATION_STATES.has(body?.state)) return null
  const { state } = body
  const message = text(body.message, 180)
  if (state !== 'ready') return { state, message }
  const chipNumber = text(body.chipNumber, 64)
  const panel = text(body.panel, 2)
  if (!chipNumber || !CHIP_PANELS.has(panel) || !Array.isArray(body.projects) ||
      !body.projects.length || body.projects.length > Number(panel)) return null
  const projects = body.projects.map((project) => ({
    id: text(project?.id, 64),
    name: text(project?.name, 100),
  }))
  if (projects.some((project) => !project.id || !project.name) ||
      new Set(projects.map((project) => project.id)).size !== projects.length) return null
  return { state, message, chipNumber, panel, projects, selectable: body.selectable === true }
}

export function parametersFromForm(body, canteens, catalog) {
  const parameters = {
    canteen: text(body?.canteen, 100),
    sampleId: text(body?.sampleId, 64),
    sampleInfo: text(body?.sampleInfo, 150),
    sampleType: text(body?.sampleType, 32),
    inspector: text(body?.inspector, 60),
    chipNumber: text(body?.chipNumber, 64),
    panel: text(body?.panel, 2),
    remarks: text(body?.remarks ?? '', 200),
  }
  if (!canteens.includes(parameters.canteen) || !parameters.sampleId || !parameters.sampleInfo ||
      !PATHOGEN_SAMPLE_TYPES.includes(parameters.sampleType) || !parameters.inspector || !parameters.chipNumber ||
      (body.remarks && !parameters.remarks)) return null
  if (catalog?.state !== 'ready' || catalog.chipNumber !== parameters.chipNumber || catalog.panel !== parameters.panel) return null
  if (!Array.isArray(body.projectIds) || !body.projectIds.length || body.projectIds.length > catalog.projects.length) return null
  const ids = new Set(body.projectIds)
  const projects = catalog.projects.filter((project) => ids.has(project.id))
  if (projects.length !== body.projectIds.length || (!catalog.selectable && projects.length !== catalog.projects.length)) return null
  return { ...parameters, projects }
}

export function stationIsFresh(station, now = Date.now()) {
  return Boolean(station && now - station.last_seen_at.getTime() < STATION_FRESH_MS)
}

export function auditEvent(type, actor, detail = {}) {
  return { type, actor, at: new Date().toISOString(), ...detail }
}

export async function advanceRun(db, run, changes, event = null) {
  const data = {
    ...changes,
    ...(event ? { audit: [...run.audit, event] } : {}),
  }
  const result = await db.pathogenOnlineRun.updateMany({
    where: { id: run.id, version: run.version },
    data: { ...data, version: { increment: 1 } },
  })
  return result.count ? { ...run, ...data, version: run.version + 1 } : null
}

export function queuedRunExpired(run) {
  return run?.status === 'queued' && Date.now() - run.created_at.getTime() >= START_WINDOW_MS
}

export async function expireQueuedRun(db, run) {
  if (!queuedRunExpired(run)) return run
  const expired = await advanceRun(db, run, { status: 'expired' }, auditEvent('expired', 'system'))
  return expired || db.pathogenOnlineRun.findUnique({ where: { id: run.id } })
}

export function publicRun(run) {
  if (!run) return null
  return {
    id: run.id,
    status: queuedRunExpired(run) ? 'expired' : run.status,
    parameters: run.parameters,
    progress: run.progress,
    receipt: run.receipt,
    createdAt: run.created_at,
    audit: run.audit,
  }
}

export function runIdFromDetectionNumber(value) {
  if (typeof value !== 'string' || !value.startsWith(ONLINE_RESULT_PREFIX)) return null
  const id = value.slice(ONLINE_RESULT_PREFIX.length)
  return UUID.test(id) ? id : null
}

export async function authorizeOnlineResult(db, runId, onlineDevice, payload, rawBody) {
  const run = UUID.test(runId) ? await db.pathogenOnlineRun.findUnique({ where: { id: runId } }) : null
  if (!run || run.binding_id !== onlineDevice.id || run.school_code !== onlineDevice.school_code) {
    return { status: 403, code: 'ONLINE_RUN_UNAUTHORIZED', message: '联机结果与当前设备绑定不一致' }
  }
  if (run.status !== 'awaiting_result' && run.status !== 'completed') {
    return { status: 409, code: 'ONLINE_RESULT_BLOCKED', message: '联机任务尚未确认正常结束，或任务已中止' }
  }
  if (run.parameters.chipNumber !== payload.chipNumber) {
    return { status: 409, code: 'ONLINE_CHIP_MISMATCH', message: '报告芯片编号与联机任务不一致' }
  }
  // The workstation retries the same frozen body after producing a final report.
  const digest = sha256(JSON.stringify(rawBody))
  const locked = run.result_digest ? run : await advanceRun(db, run, { result_digest: digest })
    || await db.pathogenOnlineRun.findUnique({ where: { id: run.id } })
  if (locked?.result_digest !== digest) {
    return { status: 409, code: 'ONLINE_RESULT_CHANGED', message: '同一联机任务的报告内容与首次提交不一致' }
  }
  return { run: locked }
}
