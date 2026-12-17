import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import express from 'express'
import request from 'supertest'
import { PrismaClient } from '@prisma/client'
import { createPathogenDeviceUploadRoutes } from '../../routes/pathogenDeviceRoutes.js'
import { createPathogenOnlineRoutes } from '../../routes/pathogenOnlineRoutes.js'
import { createTenantClient } from '../../lib/tenantClient.js'
import { syncAllTenantSchemas } from '../../lib/tenantSync.js'
import { sha256 } from '../../lib/pathogenOnline.js'
import { generateDeviceKey } from '../../lib/pathogenDevice.js'

const database = process.env.PATHOGEN_ONLINE_TEST_DB_URL
const previousStationKey = randomUUID()
const selected = { state: 'ready', chipNumber: 'Fixture-1', panel: '8', projects: [{ id: 'target-1', name: '测试位点' }], selectable: true }

test('联机任务在独立数据库中领取、完成、重传和中止', { skip: !database }, async (t) => {
  const url = new URL(database)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/online_detection[_\w]*$/)
  assert.ok(process.env.DEVICE_PAYLOAD_DIR, '请为测试单独设置设备原报文目录')
  process.env.DATABASE_URL = database
  const prisma = new PrismaClient()
  t.after(() => prisma.$disconnect())
  const schoolCode = `online-${randomUUID().slice(0, 6)}`
  const anotherCode = `online-${randomUUID().slice(0, 6)}`
  await prisma.school.createMany({ data: [{ code: schoolCode, name: '联机测试学校' }, { code: anotherCode, name: '另一所测试学校' }] })
  const applied = await syncAllTenantSchemas(prisma, { skipGenerate: true, adminPassword: randomUUID(), log: () => {} })
  assert.equal(applied.ok, true, JSON.stringify(applied.failures))
  const readiness = await syncAllTenantSchemas(prisma, { mode: 'check', log: () => {} })
  assert.equal(readiness.ok, true, JSON.stringify({ blocked: readiness.blockedSchools, reasons: readiness.globalBlockers }))
  const db = createTenantClient(prisma, schoolCode)
  const otherDb = createTenantClient(prisma, anotherCode)
  t.after(() => Promise.all([db.$disconnect(), otherDb.$disconnect()]))
  const operator = await db.user.create({
    data: { username: 'online_operator', password_hash: 'fixture', school_code: schoolCode },
  })
  const key = generateDeviceKey()
  const number = `FIXTURE-${randomUUID().slice(0, 8)}`
  const device = await prisma.pathogenDevice.create({
    data: {
      school_code: schoolCode, device_no: number, name: '隔离模拟设备', binding_user_id: operator.id,
      key_hash: key.hash, key_prefix: key.prefix, key_last4: key.last4,
      valid_from: new Date(Date.now() - 60_000), default_canteen: '一食堂',
    },
  })
  const app = express()
  app.use(express.json())
  const routes = createPathogenOnlineRoutes({
    prisma, stationConfig: JSON.stringify({ [device.id]: sha256(previousStationKey) }),
    authenticateUser(req, res, next) {
      const account = req.get('Fixture-Account')
      req.user = {
        userId: operator.id, username: operator.username,
        schoolCode: account === 'admin' ? null : account === 'cross-school' ? anotherCode : schoolCode,
        role: account === 'admin' ? 'admin' : account === 'viewer' ? 'viewer' : 'operator',
      }
      next()
    },
    requireEditorOrAbove(req, res, next) {
      return req.user.role === 'viewer' ? res.status(403).end() : next()
    },
    requirePlatformSuperAdmin(req, res, next) {
      return req.user.role === 'admin' && !req.user.schoolCode ? next() : res.status(403).end()
    },
  })
  app.use('/admin', routes.admin)
  app.use('/dashboard', routes.dashboard)
  app.use('/station', routes.station)
  app.use('/upload', createPathogenDeviceUploadRoutes({ prisma }))
  const api = request(app)
  const devicePath = `/dashboard/devices/${device.id}`
  const adminPath = `/admin/${device.id}`
  let stationKey = previousStationKey
  const connection = (credential) => api.get('/station/connection').set('X-Station-Key', credential)
  const issue = () => api.post(`${adminPath}/online-key`).set('Fixture-Account', 'admin')
  const onlineConfig = () => api.get(`${adminPath}/online`).set('Fixture-Account', 'admin')
  const postStation = (path, body) => api.post(`/station${path}`).set('X-Station-Key', stationKey).send(body)
  const heartbeat = (body = selected) => postStation('/heartbeat', body)
  const runEvent = (id, event, sequence, progress) => postStation(`/runs/${id}/events`, { event, sequence, ...progress })
  const postReport = (body) => api.post('/upload/upload').set('X-API-Key', key.plain).send(body)
  const submit = (body) => api.post(`${devicePath}/runs`).send(body)
  const form = {
    id: randomUUID(), canteen: '一食堂', sampleId: 'SAMPLE-01', sampleInfo: '样本备注测试',
    sampleType: '环境样本', inspector: '模拟检测员', panel: '8', chipNumber: selected.chipNumber,
    projectIds: ['target-1'], remarks: '线上任务备注',
  }

  assert.equal((await api.get(`${adminPath}/online`)).status, 403)
  assert.equal((await api.post(`${adminPath}/online-key`)).status, 403)
  assert.equal((await connection(previousStationKey)).status, 200)
  assert.equal((await connection(key.plain)).status, 401)
  const issued = await issue()
  assert.equal(issued.status, 200)
  assert.equal(issued.headers['cache-control'], 'no-store')
  stationKey = issued.body.data.stationKey
  assert.match(stationKey, /^vhst_[A-Za-z0-9_-]+$/)
  assert.equal((await prisma.pathogenDevice.findUnique({ where: { id: device.id } })).online_key_hash, sha256(stationKey))
  assert.equal((await connection(previousStationKey)).status, 401)
  assert.equal((await connection(stationKey)).body.deviceNo, number)
  assert.equal((await connection(stationKey)).body.schoolOnlineEnabled, false)
  const initialConfig = (await onlineConfig()).body.data
  assert.equal(initialConfig.keyConfigured, true)
  assert.equal(initialConfig.lastSeenAt, null)
  assert.equal(JSON.stringify(initialConfig).includes(stationKey), false)
  assert.equal(JSON.stringify(initialConfig).includes(sha256(stationKey)), false)
  assert.equal((await api.post('/station/heartbeat').set('X-API-Key', key.plain).send(selected)).status, 401)
  assert.deepEqual((await api.get('/dashboard/availability')).body, { enabled: false })
  assert.equal((await api.get('/dashboard/devices')).status, 403)
  assert.equal((await submit(form)).status, 403)
  await prisma.school.update({ where: { code: schoolCode }, data: { pathogen_online_enabled: true } })
  assert.deepEqual((await api.get('/dashboard/availability')).body, { enabled: true })
  assert.deepEqual((await api.get('/dashboard/availability').set('Fixture-Account', 'cross-school')).body, { enabled: false })
  assert.equal((await api.get('/dashboard/devices').set('Fixture-Account', 'cross-school')).status, 403)
  assert.equal((await api.post(`${devicePath}/runs`).set('Fixture-Account', 'viewer').send(form)).status, 403)
  assert.equal((await submit(form)).status, 409)
  assert.equal((await heartbeat({ state: 'host_not_running' })).status, 200)
  assert.equal((await api.post(`${devicePath}/wake`)).status, 200)
  const wake = (await heartbeat({ state: 'host_not_running' })).body.wakeRequest
  assert.ok(wake)
  assert.equal((await heartbeat({ ...selected, wakeAck: wake })).body.wakeRequest, null)
  assert.equal((await onlineConfig()).body.data.connectionState, 'ready')
  assert.ok((await onlineConfig()).body.data.lastSeenAt)
  assert.equal((await api.put(`${devicePath}/draft`).send(form)).status, 200)
  assert.equal((await heartbeat()).body.draft.fields.sampleId, form.sampleId)
  assert.equal((await submit({ ...form, projectIds: ['invalid'] })).status, 422)

  const starts = await Promise.all([submit(form), submit({ ...form, id: randomUUID() })])
  assert.deepEqual(starts.map((reply) => reply.status).sort(), [202, 409])
  const runId = starts.find((reply) => reply.status === 202).body.run.id
  const repeat = await submit({ ...form, id: runId })
  assert.equal(repeat.body.run.id, runId)
  const queued = (await heartbeat()).body.run
  assert.equal(queued.command, 'claim')
  const claim = () => postStation(`/runs/${runId}/claim`, { chipNumber: selected.chipNumber })
  await prisma.school.update({ where: { code: schoolCode }, data: { pathogen_online_enabled: false } })
  assert.equal((await heartbeat()).body.run, null)
  assert.equal((await claim()).status, 403)
  await prisma.school.update({ where: { code: schoolCode }, data: { pathogen_online_enabled: true } })
  const claims = await Promise.all([claim(), claim()])
  assert.deepEqual(claims.map((reply) => reply.status).sort(), [200, 409])

  const now = new Date().toLocaleString('sv-SE', { hour12: false })
  const report = {
    DeviceNo: number, ChipName: '模拟芯片', ChipNumber: selected.chipNumber, DetectionNumber: queued.detectionNumber,
    DetectionDateTime: now, DetectionEndDateTime: now, SampleStr: '模拟报文字段', DetectionPeopleStr: '报文检测员',
    FileName: 'fixture.vhfl', Parms: { 'FAM-1': '测试位点' }, ResultList: { 'FAM-1': false },
    CTList: { 'FAM-1': '-' }, OptimizationDataLists: { 'FAM-1': [10, 10, 10] },
  }
  assert.equal((await postReport(report)).body.code, 'ONLINE_RESULT_BLOCKED')
  assert.equal((await runEvent(runId, 'running', 1, { elapsedSeconds: 45, remainingSeconds: 120, percent: 20 })).status, 200)
  assert.equal((await runEvent(runId, 'running', 1, { percent: 5 })).body.run.progress.percent, 20)
  await prisma.school.update({ where: { code: schoolCode }, data: { pathogen_online_enabled: false } })
  assert.equal((await heartbeat()).body.run.id, runId)
  assert.equal((await runEvent(runId, 'finished', 2, { archiveRef: 'local-fixture-1' })).body.run.status, 'awaiting_result')
  const [uploaded, simultaneous] = await Promise.all([postReport(report), postReport(report)])
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body))
  assert.equal(simultaneous.status, 200, JSON.stringify(simultaneous.body))
  assert.ok(uploaded.body.data.reportId)
  assert.equal(simultaneous.body.data.reportId, uploaded.body.data.reportId)
  const retry = await postReport(report)
  assert.equal(retry.body.data.reportId, uploaded.body.data.reportId)
  assert.equal(retry.body.data.duplicated, true)
  assert.equal((await postReport({ ...report, FileName: 'modified.vhfl' })).body.code, 'ONLINE_RESULT_CHANGED')
  const record = await db.testRecord.findUnique({ where: { record_code: uploaded.body.data.reportId } })
  assert.equal(record.result_data.onlineRunId, runId)
  assert.equal(record.result_data.sampleId, form.sampleId)
  assert.equal(record.result_data.sampleType, form.sampleType)
  assert.equal(record.sample_info.canteen, form.canteen)
  assert.equal(record.sample_info.inspector, form.inspector)
  assert.equal(record.result_data.remarks, form.remarks)
  assert.deepEqual(record.result_data.rawDetection.optimizationDataLists['FAM-1'], [10, 10, 10])
  assert.equal(await otherDb.testRecord.count(), 0)

  await prisma.school.update({ where: { code: schoolCode }, data: { pathogen_online_enabled: true } })
  const nextChip = 'Fixture-2'
  assert.equal((await heartbeat({ ...selected, chipNumber: nextChip })).status, 200)
  const nextRun = await submit({ ...form, id: randomUUID(), chipNumber: nextChip })
  assert.equal(nextRun.status, 202)
  const stoppedId = nextRun.body.run.id
  const command = (await heartbeat({ ...selected, chipNumber: nextChip })).body.run
  assert.equal((await postStation(`/runs/${stoppedId}/claim`, { chipNumber: nextChip })).status, 200)
  assert.equal((await runEvent(stoppedId, 'running', 1, { elapsedSeconds: 3, remainingSeconds: 120 })).status, 200)
  const stop = await api.post(`${devicePath}/runs/${stoppedId}/stop`)
  assert.equal(stop.body.run.status, 'cancel_requested')
  assert.equal((await heartbeat({ state: 'busy' })).body.run.command, 'stop')
  assert.equal((await runEvent(stoppedId, 'finished', 2, { archiveRef: 'aborted-fixture' })).status, 409)
  assert.equal((await runEvent(stoppedId, 'stopped', 2, { archiveRef: 'aborted-fixture' })).body.run.status, 'reset_pending')
  assert.equal((await heartbeat({ state: 'busy' })).body.run.command, 'reset')
  assert.equal((await runEvent(stoppedId, 'reset', 3, { resetConfirmed: true })).body.run.status, 'aborted')
  assert.equal((await postReport({ ...report, DetectionNumber: command.detectionNumber, ChipNumber: nextChip })).body.code, 'ONLINE_RESULT_BLOCKED')
  assert.equal(await db.testRecord.count(), 1)
  const retiredKey = stationKey
  stationKey = (await issue()).body.data.stationKey
  assert.equal((await connection(retiredKey)).status, 401)
  assert.equal((await connection(stationKey)).status, 200)
  assert.equal((await onlineConfig()).body.data.lastSeenAt, null)
  assert.equal((await heartbeat()).status, 200)
  assert.equal((await onlineConfig()).body.data.connectionState, 'ready')
  assert.equal((await api.delete(`${adminPath}/online-key`).set('Fixture-Account', 'admin')).status, 200)
  assert.equal((await connection(stationKey)).status, 401)
  assert.equal((await connection(previousStationKey)).status, 401)
  assert.equal((await onlineConfig()).body.data.keyConfigured, false)
  assert.equal((await api.get('/dashboard/devices')).body.devices.length, 0)
  assert.equal((await postReport(report)).status, 200)
  assert.equal((await prisma.pathogenOnlineRun.findUnique({ where: { id: stoppedId } })).audit.some((event) => event.archiveRef === 'aborted-fixture'), true)
})
