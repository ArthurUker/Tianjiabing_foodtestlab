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
const selected = { state: 'ready', chipNumber: 'Fixture-1', panel: '8', projects: [{ id: 'target-1', name: '测试位点' }], selectable: true }

test('独立病原体联机：通用密钥、设备绑定、联网任务、断网补传与旧系统完全隔离', { skip: !database }, async (t) => {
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
    data: { username: 'online_operator', full_name: '联机操作员', password_hash: 'fixture', school_code: schoolCode },
  })
  const otherUser = await otherDb.user.create({
    data: { username: 'other_operator', password_hash: 'fixture', school_code: anotherCode },
  })

  // 旧自动上传设备：应与联机系统完全隔离
  const legacyKey = generateDeviceKey()
  const legacyNo = `LEGACY-${randomUUID().slice(0, 8)}`
  await prisma.pathogenDevice.create({
    data: {
      school_code: schoolCode, device_no: legacyNo, name: '旧自动上传设备', binding_user_id: operator.id,
      key_hash: legacyKey.hash, key_prefix: legacyKey.prefix, key_last4: legacyKey.last4,
      valid_from: new Date(Date.now() - 60_000), default_canteen: '一食堂',
    },
  })

  const app = express()
  app.use(express.json({ limit: '2mb' }))
  const routes = createPathogenOnlineRoutes({
    prisma,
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

  // 1. 超管签发通用联机密钥
  assert.equal((await api.get('/admin/key')).status, 403)
  const keyRes = await api.post('/admin/key').set('Fixture-Account', 'admin')
  assert.equal(keyRes.status, 200)
  let onlineKey = keyRes.body.data.onlineKey
  assert.match(onlineKey, /^vhon_[A-Za-z0-9_-]+$/)
  assert.equal((await prisma.pathogenOnlineKey.findFirst({ where: { status: 'active' } })).key_hash, sha256(onlineKey))

  // 2. 跨系统密钥隔离：vhon_ 不能调旧上传接口，pdv_ 不能调联机接口
  assert.equal((await api.post('/upload/upload').set('X-API-Key', onlineKey).send({})).status, 401)
  assert.equal((await api.get('/station/connection').set('X-Online-Key', legacyKey.plain).set('X-Device-No', legacyNo)).status, 401)

  // 3. 超管绑定联机设备（跨校用户应被拒绝）
  const deviceNo = `ONLINE-${randomUUID().slice(0, 8)}`
  assert.equal((await api.post('/admin/devices').set('Fixture-Account', 'admin').send({
    device_no: deviceNo, school_code: schoolCode, binding_user_id: otherUser.id,
  })).status, 400)

  const devRes = await api.post('/admin/devices').set('Fixture-Account', 'admin').send({
    device_no: deviceNo, school_code: schoolCode, name: '联机 1 号机',
    binding_user_id: operator.id, default_canteen: '一食堂',
  })
  assert.equal(devRes.status, 201)
  const deviceId = devRes.body.data.id

  // 4. 连通性检查与 bootstrap 离线缓存
  const conn = await api.get('/station/connection').set('X-Online-Key', onlineKey).set('X-Device-No', deviceNo)
  assert.equal(conn.status, 200)
  assert.equal(conn.body.deviceNo, deviceNo)
  assert.equal(conn.body.schoolCode, schoolCode)
  assert.equal(conn.body.schoolOnlineEnabled, false)

  const boot = await api.get('/station/bootstrap').set('X-Online-Key', onlineKey).set('X-Device-No', deviceNo)
  assert.equal(boot.status, 200)
  assert.equal(boot.body.defaultCanteen, '一食堂')
  assert.ok(Array.isArray(boot.body.canteens) && boot.body.canteens.length > 0)

  // 旧设备编号未在联机表登记 → 403
  assert.equal((await api.get('/station/connection').set('X-Online-Key', onlineKey).set('X-Device-No', legacyNo)).status, 403)

  // 5. 开放学校入口后，旧 PathogenDevice 不出现在联机看板
  await prisma.school.update({ where: { code: schoolCode }, data: { pathogen_online_enabled: true } })
  const dashDevs = await api.get('/dashboard/devices')
  assert.equal(dashDevs.status, 200)
  assert.equal(dashDevs.body.devices.length, 1)
  assert.equal(dashDevs.body.devices[0].id, deviceId)

  // 6. 完整联机任务流程：心跳 → 提交 → 领取 → 进度 → 完成 → POST /station/results 入库
  const postStation = (path, body) => api.post(`/station${path}`).set('X-Online-Key', onlineKey).set('X-Device-No', deviceNo).send(body)
  assert.equal((await postStation('/heartbeat', selected)).status, 200)

  const form = {
    id: randomUUID(), canteen: '一食堂', sampleId: 'SAMPLE-ON-01', sampleInfo: '联机样本描述',
    sampleType: '环境样本', inspector: '联机检测员', panel: '8', chipNumber: selected.chipNumber,
    projectIds: ['target-1'], remarks: '联机备注',
  }
  const startRes = await api.post(`/dashboard/devices/${deviceId}/runs`).send(form)
  assert.equal(startRes.status, 202)
  const runId = startRes.body.run.id
  const queued = (await postStation('/heartbeat', selected)).body.run
  assert.equal(queued.command, 'claim')
  assert.equal((await postStation(`/runs/${runId}/claim`, { chipNumber: selected.chipNumber })).status, 200)
  assert.equal((await postStation(`/runs/${runId}/events`, { event: 'running', sequence: 1, percent: 35, elapsedSeconds: 30, remainingSeconds: 60 })).status, 200)
  assert.equal((await postStation(`/runs/${runId}/events`, { event: 'finished', sequence: 2, archiveRef: 'arc-1' })).status, 200)

  const now = new Date().toLocaleString('sv-SE', { hour12: false })
  const baseReport = {
    DeviceNo: deviceNo, ChipName: '模拟芯片', ChipNumber: selected.chipNumber, DetectionNumber: queued.detectionNumber,
    DetectionDateTime: now, DetectionEndDateTime: now, SampleStr: '报文字段', DetectionPeopleStr: '报文员',
    FileName: 'online.vhfl', Parms: { 'FAM-1': '测试位点' }, ResultList: { 'FAM-1': false },
    CTList: { 'FAM-1': '-' }, OptimizationDataLists: { 'FAM-1': [10, 12, 14] },
  }
  const res1 = await postStation('/results', baseReport)
  assert.equal(res1.status, 200, JSON.stringify(res1.body))
  assert.equal(res1.body.data.onlineMode, 'online_run')
  assert.equal(res1.body.data.duplicated, false)
  const res1Dup = await postStation('/results', baseReport)
  assert.equal(res1Dup.status, 200)
  assert.equal(res1Dup.body.data.duplicated, true)

  const rec1 = await db.testRecord.findUnique({ where: { record_code: res1.body.data.reportId } })
  assert.equal(rec1.result_data.onlineMode, 'online_run')
  assert.equal(rec1.result_data.onlineRunId, runId)
  assert.equal(rec1.sample_info.canteen, '一食堂')
  assert.equal(await otherDb.testRecord.count(), 0)

  // 7. 断网补传模式（无 runId，带 onlineParameters，同档案新芯片合并为复测轮次）
  const offlineChip = 'Fixture-Offline-2'
  const offlineReport = {
    ...baseReport,
    ChipNumber: offlineChip,
    DetectionNumber: 'OFFLINE-DN-002',
    onlineParameters: {
      canteen: '一食堂', sampleId: 'SAMPLE-ON-01', sampleInfo: '联机样本描述',
      sampleType: '环境样本', inspector: '离线操作员', remarks: '断网补传',
    },
  }
  const resOffline = await postStation('/results', offlineReport)
  assert.equal(resOffline.status, 200, JSON.stringify(resOffline.body))
  assert.equal(resOffline.body.data.onlineMode, 'offline_backfill')
  assert.equal(resOffline.body.data.appended, true)
  assert.equal(resOffline.body.data.reportId, res1.body.data.reportId)

  // 8. 停用通用密钥立即生效
  assert.equal((await api.patch('/admin/key').set('Fixture-Account', 'admin').send({ status: 'disabled' })).status, 200)
  assert.equal((await api.get('/station/connection').set('X-Online-Key', onlineKey).set('X-Device-No', deviceNo)).status, 401)
})
