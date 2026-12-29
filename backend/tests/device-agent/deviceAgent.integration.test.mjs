import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import express from 'express'
import request from 'supertest'
import { PrismaClient } from '@prisma/client'
import { createDeviceAgentRoutes } from '../../routes/deviceAgentRoutes.js'
import { createDeviceAgentNotifier } from '../../lib/deviceAgentNotifier.js'
import { runDeviceAgentScan, resetDeviceAgentScannerState } from '../../lib/deviceAgentScanner.js'
import { deviceAgentConfig, sha256 } from '../../lib/deviceAgent.js'
import { createPathogenOnlineRoutes } from '../../routes/pathogenOnlineRoutes.js'

const database = process.env.DEVICE_AGENT_TEST_DB_URL

test('Device Agent V0.2：授权码绑定、双接口、远程指令、维护/停用保护、改绑、扫描与联机唤醒', { skip: !database }, async (t) => {
  const url = new URL(database)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/fs_device_agent[_a-z0-9]*_test$/, '测试库名必须为 fs_device_agent*_test（fail-closed）')
  process.env.DATABASE_URL = database
  const prisma = new PrismaClient()
  t.after(() => prisma.$disconnect())

  // 清理上次运行遗留
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "DeviceAgentEvent","DeviceAgentCommand","DeviceAgentBinding","DeviceAgentRuntime","DeviceAgentAuthorizationCode","DeviceAgent"')
  const suffix = randomUUID().slice(0, 6)
  const codeA = `da-a-${suffix}`
  const codeB = `da-b-${suffix}`
  const schoolA = await prisma.school.create({ data: { code: codeA, name: `守护测试A-${suffix}`, pathogen_online_enabled: true } })
  const schoolB = await prisma.school.create({ data: { code: codeB, name: `守护测试B-${suffix}` } })
  const cleanupIds = { agents: [], devices: [] }
  t.after(async () => {
    await prisma.deviceAgentEvent.deleteMany({ where: { agent_id: { in: cleanupIds.agents } } }).catch(() => {})
    await prisma.deviceAgentCommand.deleteMany({ where: { agent_id: { in: cleanupIds.agents } } }).catch(() => {})
    await prisma.deviceAgentBinding.deleteMany({ where: { agent_id: { in: cleanupIds.agents } } }).catch(() => {})
    await prisma.deviceAgentRuntime.deleteMany({ where: { agent_id: { in: cleanupIds.agents } } }).catch(() => {})
    await prisma.deviceAgentAuthorizationCode.deleteMany({ where: { school_id: { in: [schoolA.id, schoolB.id] } } }).catch(() => {})
    await prisma.deviceAgent.deleteMany({ where: { id: { in: cleanupIds.agents } } }).catch(() => {})
    await prisma.pathogenOnlineStation.deleteMany({ where: { binding_id: { in: cleanupIds.devices } } }).catch(() => {})
    await prisma.pathogenOnlineRun.deleteMany({ where: { binding_id: { in: cleanupIds.devices } } }).catch(() => {})
    await prisma.pathogenOnlineDevice.deleteMany({ where: { id: { in: cleanupIds.devices } } }).catch(() => {})
    await prisma.school.deleteMany({ where: { id: { in: [schoolA.id, schoolB.id] } } }).catch(() => {})
  })

  const fetchCalls = []
  const notifier = createDeviceAgentNotifier({
    prisma,
    maxPerMinute: 1000,
    env: { DINGTALK_WEBHOOK_URL: 'https://example.test/dingtalk', DINGTALK_SECRET: 'SEC' },
    fetchImpl: async (u, init) => {
      fetchCalls.push({ url: u, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ errcode: 0 }) }
    },
  })

  const authenticateUser = (req, res, next) => {
    const kind = req.get('Fixture-Account') || ''
    if (kind === 'admin') {
      req.user = { userId: 'admin-1', username: 'admin', role: 'admin', schoolCode: null }
    } else if (kind === 'school') {
      req.user = { userId: 'op-1', username: 'operator', role: 'operator', schoolCode: req.get('X-School-Code') || null }
    } else {
      req.user = { userId: 'op-1', username: 'operator', role: 'operator', schoolCode: null }
    }
    next()
  }
  const requirePlatformSuperAdmin = (req, res, next) => {
    if (req.user?.role === 'admin' && !req.user.schoolCode) return next()
    return res.status(403).json({ error: '仅平台超管' })
  }
  const requireEditorOrAbove = (req, res, next) => next()

  const cfg = { ...deviceAgentConfig(), register_rate_limit_per_minute: 100, wake_timeout_seconds: 60 }
  const da = createDeviceAgentRoutes({ prisma, notifier, authenticateUser, requirePlatformSuperAdmin, cfg })
  const po = createPathogenOnlineRoutes({ prisma, notifier, authenticateUser, requireEditorOrAbove, requirePlatformSuperAdmin })

  const app = express()
  app.use(express.json({ limit: '64kb' }))
  app.use('/api/open/device-agent', da.open)
  app.use('/api/admin', da.admin)
  app.use('/api/pathogen-online', po.dashboard)
  app.use('/api/open/pathogen-online', po.station)
  const api = request(app)
  const admin = (r) => r.set('Fixture-Account', 'admin')
  const schoolReq = (r) => r.set('Fixture-Account', 'school').set('X-School-Code', codeA)

  // ── 0. 权限：非超管不能访问管理端 ──
  assert.equal((await api.get('/api/admin/device-agents')).status, 403)
  const emptyList = await admin(api.get('/api/admin/device-agents'))
  assert.equal(emptyList.status, 200)
  assert.deepEqual(emptyList.body.items, [])

  // ── 1. 授权码管理：默认 24h、一次性、明文仅一次 ──
  const codeRes = await admin(api.post(`/api/admin/schools/${codeA}/device-agent/authorization-codes`)).send({})
  assert.equal(codeRes.status, 201, JSON.stringify(codeRes.body))
  const plainCode = codeRes.body.authorization_code
  assert.match(plainCode, /^dgc_[A-Za-z0-9_-]{16,}$/)
  assert.equal(codeRes.body.school.code, codeA)
  assert.equal(codeRes.body.purpose, 'register')
  const ttlSec = (new Date(codeRes.body.expires_at).getTime() - new Date(codeRes.body.created_at).getTime()) / 1000
  assert.ok(ttlSec >= 86395 && ttlSec <= 86405, `默认有效期应为 24h（实际 ${ttlSec}s）`)
  const codeRow = await prisma.deviceAgentAuthorizationCode.findUnique({ where: { id: codeRes.body.id } })
  assert.equal(codeRow.code_hash, sha256(plainCode))
  const listCodes = await admin(api.get(`/api/admin/schools/${codeA}/device-agent/authorization-codes`))
  assert.equal(listCodes.status, 200)
  assert.equal(listCodes.body.items.length, 1)
  assert.equal(listCodes.body.items[0].authorization_code, undefined, '列表不得返回明文授权码')
  assert.equal(listCodes.body.items[0].prefix, codeRes.body.prefix)

  // 预览确认学校（不泄露其他学校）
  const preview = await api.post('/api/open/device-agent/authorization-codes/preview').send({ authorization_code: plainCode })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.school.code, codeA)
  assert.equal(preview.body.purpose, 'register')
  assert.equal((await api.post('/api/open/device-agent/authorization-codes/preview').send({ authorization_code: 'dgc_notexistnotexistnotexist' })).status, 404)

  // ── 2. 注册并绑定学校 ──
  const reg = await api.post('/api/open/device-agent/register').send({
    authorization_code: plainCode, agent_name: '食堂工控机-1', hostname: 'SCHOOL-PC-01',
    agent_version: '1.0.0', os_version: 'Windows 10 22H2', os_arch: 'x64',
  })
  assert.equal(reg.status, 201, JSON.stringify(reg.body))
  const agentId = reg.body.agent_id
  cleanupIds.agents.push(agentId)
  assert.match(agentId, /^AGT-[a-f0-9]{8}$/)
  assert.match(reg.body.agent_key, /^dga_/)
  assert.equal(reg.body.school.code, codeA)
  assert.equal(reg.body.binding_version, 1)
  assert.equal(reg.body.config.heartbeat_interval_seconds, 10)
  assert.equal(reg.body.config.command_ttl_seconds, 120)
  const agentRow = await prisma.deviceAgent.findUnique({ where: { id: agentId } })
  assert.equal(agentRow.key_hash, sha256(reg.body.agent_key))
  assert.equal(agentRow.school_id, schoolA.id)
  assert.equal(agentRow.device_no, undefined, 'Agent 表不得依赖检测设备编号')
  const regBinding = await prisma.deviceAgentBinding.findFirst({ where: { agent_id: agentId, action: 'register' } })
  assert.equal(regBinding.binding_version, 1)
  assert.equal(regBinding.to_school_id, schoolA.id)
  const installedEvent = await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'AGENT_INSTALLED' } })
  assert.ok(installedEvent)
  assert.ok(installedEvent.notified_at, '注册成功应发送钉钉通知并记录 notified_at')
  assert.ok(fetchCalls.length >= 1)

  // 授权码一次性：重复使用 410
  const regReuse = await api.post('/api/open/device-agent/register').send({ authorization_code: plainCode, hostname: 'X' })
  assert.equal(regReuse.status, 410)
  assert.equal(regReuse.body.code, 'AUTHORIZATION_CODE_USED')
  // 用途不符：rebind 授权码不能用于注册
  const rebindCodeForA = await admin(api.post(`/api/admin/schools/${codeA}/device-agent/authorization-codes`)).send({ purpose: 'rebind' })
  assert.equal((await api.post('/api/open/device-agent/register').send({ authorization_code: rebindCodeForA.body.authorization_code })).body.code, 'AUTHORIZATION_CODE_INVALID')
  // 凭证校验
  const agentHeaders = { 'X-Agent-Id': agentId, 'X-Agent-Key': reg.body.agent_key }
  assert.equal((await api.post('/api/open/device-agent/heartbeat').send({ binding_version: 1 })).body.code, 'MISSING_AGENT_AUTH')
  assert.equal((await api.post('/api/open/device-agent/heartbeat').set('X-Agent-Id', agentId).set('X-Agent-Key', 'dga_wrongwrongwrongwrong').send({ binding_version: 1 })).body.code, 'INVALID_AGENT_KEY')

  // ── 3. 心跳与状态 ──
  const hb = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({
    binding_version: 1, agent_version: '1.0.0', agent_status: 'running', hostname: 'SCHOOL-PC-01', uptime_seconds: 123,
  })
  assert.equal(hb.status, 200, JSON.stringify(hb.body))
  assert.equal(hb.body.binding_version, 1)
  assert.equal(hb.body.school.code, codeA)
  assert.equal(hb.body.config.safe_task_wait_seconds, 60)
  assert.equal((await prisma.deviceAgentEvent.count({ where: { agent_id: agentId, event_type: 'AGENT_RECOVERED' } })), 0, '首次心跳不产生恢复通知')
  const hbBad = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 99 })
  assert.equal(hbBad.status, 409)
  assert.equal(hbBad.body.code, 'BINDING_CHANGED')
  assert.equal(hbBad.body.binding_version, 1)
  assert.equal(hbBad.body.school.code, codeA)
  assert.equal((await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 1, uptime_seconds: -1 })).status, 400)

  const swRes = await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({
    binding_version: 1, software_version: '2.0.0', software_status: 'running', desired_state: 'running',
    maintenance_mode: false, process_id: 1234, api_status: 'healthy', task_status: 'idle', restart_count: 0,
  })
  assert.equal(swRes.status, 200)
  assert.equal(swRes.body.accepted, true)
  const detail1 = await admin(api.get(`/api/admin/device-agents/${agentId}`))
  assert.equal(detail1.status, 200)
  assert.equal(detail1.body.agent_status, 'online')
  assert.equal(detail1.body.software.status, 'running')
  assert.equal(detail1.body.software.process_id, 1234)
  assert.equal(detail1.body.key_hash, undefined)
  assert.equal(detail1.body.agent_key, undefined)
  assert.equal((await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ software_status: 'bad' })).status, 400)

  const fieldReport = {
    binding_version: 1, status: 'stopped', desired_state: 'running', maintenance_mode: false,
    api_status: 'healthy', task_status: 'idle', process_id: null, restart_count: 1,
    last_error: null, reported_at: '2026-12-29T07:23:27.058Z',
  }
  const aliasReport = await api.post('/api/open/device-agent/software/status').set(agentHeaders).send(fieldReport)
  assert.equal(aliasReport.status, 200)
  assert.equal(aliasReport.body.accepted, true)
  const stopped = await admin(api.get(`/api/admin/device-agents/${agentId}`))
  assert.equal(stopped.body.software.status, 'stopped')
  assert.equal(stopped.body.software.desired_state, 'running')
  assert.equal(stopped.body.software.process_id, null)
  assert.equal(stopped.body.software.restart_count, 1)
  assert.equal(stopped.body.software.reported_at, aliasReport.body.server_time)
  assert.equal(stopped.body.last_heartbeat_at, detail1.body.last_heartbeat_at)
  const conflictingReport = await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ ...fieldReport, software_status: 'running' })
  assert.equal(conflictingReport.status, 400)
  assert.equal(conflictingReport.body.code, 'VALIDATION_ERROR')
  assert.equal((await prisma.deviceAgentRuntime.findUnique({ where: { agent_id: agentId } })).software_status, 'stopped')
  assert.equal((await api.post('/api/open/device-agent/software/status').set(agentHeaders)
    .send({ binding_version: 1, software_status: 'running', process_id: 1234, restart_count: 0 })).status, 200)

  // 事件批量上报：去重 + 服务端定级 + 拒绝非法
  const evId = randomUUID()
  const evRes = await api.post('/api/open/device-agent/events').set(agentHeaders).send({
    binding_version: 1,
    events: [
      { event_id: evId, event_type: 'AGENT_RESTARTED_AFTER_CRASH', severity: 'info', occurred_at: new Date().toISOString(), details: { reason: 'crash' } },
      { event_id: randomUUID(), event_type: 'UNKNOWN_EVENT', occurred_at: new Date().toISOString() },
    ],
  })
  assert.equal(evRes.status, 200)
  assert.deepEqual(evRes.body.accepted, [evId])
  assert.equal(evRes.body.rejected.length, 1)
  const evRow = await prisma.deviceAgentEvent.findUnique({ where: { event_id: evId } })
  assert.equal(evRow.severity, 'warning', '级别由服务端按事件类型判定，不信任客户端 severity')
  assert.equal(evRow.school_id, schoolA.id)
  assert.ok(evRow.notified_at)
  const evDup = await api.post('/api/open/device-agent/events').set(agentHeaders).send({
    binding_version: 1,
    events: [{ event_id: evId, event_type: 'AGENT_RESTARTED_AFTER_CRASH', occurred_at: new Date().toISOString() }],
  })
  assert.deepEqual(evDup.body.duplicates, [evId])
  assert.deepEqual(evDup.body.accepted, [])
  assert.equal((await api.post('/api/open/device-agent/events').set(agentHeaders).send({ binding_version: 1, events: [] })).status, 400)

  // 状态跃迁：running → crashed 触发 SOFTWARE_CRASHED 警告；恢复 → SOFTWARE_AUTO_RECOVERED
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, software_status: 'crashed' })
  const crashEvent = await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'SOFTWARE_CRASHED' } })
  assert.ok(crashEvent)
  assert.equal(crashEvent.severity, 'warning')
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, software_status: 'running', api_status: 'healthy', task_status: 'idle' })
  assert.ok(await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'SOFTWARE_AUTO_RECOVERED' } }))

  // ── 4. 远程指令：下发、轮询不消费、回执幂等/冲突、过期兜底 ──
  const wakeRes = await admin(api.post(`/api/admin/device-agents/${agentId}/wake`)).send({})
  assert.equal(wakeRes.status, 201, JSON.stringify(wakeRes.body))
  const cmdWake = wakeRes.body.command_id
  assert.match(cmdWake, /^cmd_/)
  assert.equal(wakeRes.body.type, 'WAKE_SOFTWARE')
  assert.equal(wakeRes.body.status, 'pending')
  const wakeDup = await admin(api.post(`/api/admin/device-agents/${agentId}/wake`)).send({})
  assert.equal(wakeDup.status, 200)
  assert.equal(wakeDup.body.command_id, cmdWake)
  assert.equal(wakeDup.body.deduplicated, true)
  assert.equal(await prisma.deviceAgentCommand.count({ where: { agent_id: agentId, type: 'WAKE_SOFTWARE', status: 'pending' } }), 1)

  const pending1 = await api.get('/api/open/device-agent/commands/pending').set(agentHeaders)
  assert.equal(pending1.status, 200)
  assert.equal(pending1.body.commands.length, 1)
  assert.equal(pending1.body.commands[0].command_id, cmdWake)
  const pending2 = await api.get('/api/open/device-agent/commands/pending').set(agentHeaders)
  assert.equal(pending2.body.commands.length, 1, '未回执前指令持续返回')
  assert.equal((await prisma.deviceAgentCommand.findUnique({ where: { id: cmdWake } })).delivery_attempts, 2)

  const resultBody = {
    command_id: cmdWake, binding_version: 1, status: 'succeeded', result_code: 'SOFTWARE_STARTED',
    message: '检测软件已启动', executed_at: new Date().toISOString(), details: { process_id: 1234 },
  }
  const r1 = await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send(resultBody)
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r1.body.status, 'succeeded')
  const r2 = await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send(resultBody)
  assert.equal(r2.status, 200)
  assert.equal(r2.body.idempotent, true)
  const r3 = await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ ...resultBody, status: 'failed', result_code: 'START_TIMEOUT' })
  assert.equal(r3.status, 409)
  assert.equal(r3.body.code, 'COMMAND_RESULT_CONFLICT')
  assert.equal((await prisma.deviceAgentCommand.findUnique({ where: { id: cmdWake } })).status, 'succeeded', '冲突回执不得覆盖首次结果')
  const cmdHistory = await admin(api.get(`/api/admin/device-agents/${agentId}/commands`))
  assert.equal(cmdHistory.body.items[0].status, 'succeeded')

  // 未知指令/不存在指令
  assert.equal((await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: 'cmd_notexist', binding_version: 1, status: 'succeeded' })).body.code, 'COMMAND_NOT_FOUND')
  assert.equal((await admin(api.post(`/api/admin/device-agents/${agentId}/bogus`)).send({})).status, 404)

  // 任务执行中保护：STOP / RESTART 被拒，QUERY_STATUS 允许
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, task_status: 'running', software_status: 'running' })
  const stopBlocked = await admin(api.post(`/api/admin/device-agents/${agentId}/stop`)).send({})
  assert.equal(stopBlocked.status, 409)
  assert.equal(stopBlocked.body.code, 'TASK_RUNNING_BLOCKED')
  assert.equal((await admin(api.post(`/api/admin/device-agents/${agentId}/restart`)).send({})).body.code, 'TASK_RUNNING_BLOCKED')
  const qs = await admin(api.post(`/api/admin/device-agents/${agentId}/query-status`)).send({})
  assert.equal(qs.status, 201)
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: qs.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'STATUS_REPORTED' })
  // task idle 后 STOP，全部过期兜底：Agent 回报 succeeded 但已过 expires_at → expired
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, task_status: 'idle', software_status: 'running' })
  const stopCmd = await admin(api.post(`/api/admin/device-agents/${agentId}/stop`)).send({})
  assert.equal(stopCmd.status, 201)
  await prisma.deviceAgentCommand.update({ where: { id: stopCmd.body.command_id }, data: { expires_at: new Date(Date.now() - 5000) } })
  const lateRes = await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: stopCmd.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'SOFTWARE_STOPPED' })
  assert.equal(lateRes.status, 200)
  assert.equal(lateRes.body.status, 'expired', '过期指令不允许计为成功')
  const lateRow = await prisma.deviceAgentCommand.findUnique({ where: { id: stopCmd.body.command_id } })
  assert.equal(lateRow.status, 'expired')
  assert.equal(lateRow.result_code, 'COMMAND_EXPIRED')

  // ── 5. 维护模式 / 人工停用保护 ──
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, maintenance_mode: false, desired_state: 'running', software_status: 'running', task_status: 'idle' })
  const enterMaint = await admin(api.post(`/api/admin/device-agents/${agentId}/maintenance`)).send({ enabled: true })
  assert.equal(enterMaint.status, 201)
  assert.equal(enterMaint.body.type, 'SET_MAINTENANCE')
  assert.deepEqual(enterMaint.body.payload, { enabled: true })
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: enterMaint.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'MAINTENANCE_ENTERED' })
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, software_status: 'running', maintenance_mode: true })
  assert.ok(await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'MAINTENANCE_ENTERED' } }))
  assert.equal((await admin(api.post(`/api/admin/device-agents/${agentId}/start`)).send({})).body.code, 'MAINTENANCE_BLOCKED')
  assert.equal((await admin(api.post(`/api/admin/device-agents/${agentId}/wake`)).send({})).body.code, 'MAINTENANCE_BLOCKED')
  const qsMaint = await admin(api.post(`/api/admin/device-agents/${agentId}/query-status`)).send({})
  assert.equal(qsMaint.status, 201, '维护模式下允许 QUERY_STATUS')
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: qsMaint.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'STATUS_REPORTED' })
  const exitMaint = await admin(api.post(`/api/admin/device-agents/${agentId}/maintenance`)).send({ enabled: false })
  assert.equal(exitMaint.status, 201)
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: exitMaint.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'MAINTENANCE_EXITED' })
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, software_status: 'running', maintenance_mode: false })

  // 人工停用（desired_state=stopped）→ WAKE 被拒，需显式 START
  const stop2 = await admin(api.post(`/api/admin/device-agents/${agentId}/stop`)).send({})
  assert.equal(stop2.status, 201)
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: stop2.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'SOFTWARE_STOPPED' })
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, desired_state: 'stopped', software_status: 'stopped' })
  assert.equal((await admin(api.post(`/api/admin/device-agents/${agentId}/wake`)).send({})).body.code, 'MANUALLY_STOPPED')
  const startRes = await admin(api.post(`/api/admin/device-agents/${agentId}/start`)).send({})
  assert.equal(startRes.status, 201)
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: startRes.body.command_id, binding_version: 1, status: 'succeeded', result_code: 'SOFTWARE_STARTED' })
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({ binding_version: 1, desired_state: 'running', software_status: 'running', task_status: 'idle' })

  // 离线（>30s 无心跳）→ 管理端拒绝下发指令
  await prisma.deviceAgentRuntime.update({ where: { agent_id: agentId }, data: { last_heartbeat_at: new Date(Date.now() - 40_000) } })
  const offlineCmd = await admin(api.post(`/api/admin/device-agents/${agentId}/start`)).send({})
  assert.equal(offlineCmd.status, 409)
  assert.equal(offlineCmd.body.code, 'AGENT_OFFLINE')

  // ── 6. 周期扫描：abnormal → offline → 重复提醒；恢复心跳产生 AGENT_RECOVERED ──
  resetDeviceAgentScannerState()
  const scanNow = new Date()
  const scan1 = await runDeviceAgentScan({ prisma, notifier, now: new Date(scanNow.getTime()), cfg })
  assert.ok(scan1.abnormal_events >= 1 || scan1.offline_events >= 1)
  await prisma.deviceAgentRuntime.update({ where: { agent_id: agentId }, data: { last_heartbeat_at: new Date(Date.now() - 45_000) } })
  const scanAbn = await runDeviceAgentScan({ prisma, notifier, now: new Date(), cfg })
  assert.equal(scanAbn.abnormal_events, 1)
  assert.equal((await runDeviceAgentScan({ prisma, notifier, now: new Date(), cfg })).abnormal_events, 0, '同一心跳缺口不重复告警')
  await prisma.deviceAgentRuntime.update({ where: { agent_id: agentId }, data: { last_heartbeat_at: new Date(Date.now() - 65_000) } })
  const scanOff = await runDeviceAgentScan({ prisma, notifier, now: new Date(), cfg })
  assert.equal(scanOff.offline_events, 1)
  const offEvent = await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'AGENT_OFFLINE' } })
  assert.equal(offEvent.severity, 'critical')
  assert.ok(offEvent.notified_at)
  // 恢复心跳：使用当前 binding_version=1
  const hbRecover = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 1 })
  assert.equal(hbRecover.status, 200)
  const recEvent = await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'AGENT_RECOVERED' } })
  assert.ok(recEvent, '恢复心跳应产生 AGENT_RECOVERED 事件')
  assert.equal(recEvent.severity, 'recovery')

  // ── 7. 授权码撤销 / 过期 ──
  const revokeCode = await admin(api.post(`/api/admin/schools/${codeA}/device-agent/authorization-codes`)).send({ note: '撤销测试' })
  const revokeRes = await admin(api.post(`/api/admin/device-agent/authorization-codes/${revokeCode.body.id}/revoke`)).send({})
  assert.equal(revokeRes.status, 200)
  assert.equal(revokeRes.body.status, 'revoked')
  assert.equal((await api.post('/api/open/device-agent/authorization-codes/preview').send({ authorization_code: revokeCode.body.authorization_code })).body.code, 'AUTHORIZATION_CODE_REVOKED')
  const expCode = await admin(api.post(`/api/admin/schools/${codeA}/device-agent/authorization-codes`)).send({})
  await prisma.deviceAgentAuthorizationCode.update({ where: { id: expCode.body.id }, data: { expires_at: new Date(Date.now() - 1000) } })
  assert.equal((await api.post('/api/open/device-agent/authorization-codes/preview').send({ authorization_code: expCode.body.authorization_code })).body.code, 'AUTHORIZATION_CODE_EXPIRED')
  assert.equal((await api.post('/api/open/device-agent/register').send({ authorization_code: expCode.body.authorization_code })).body.code, 'AUTHORIZATION_CODE_EXPIRED')

  // ── 8. 改绑：超管直接改绑（A→B）使旧指令失效；授权码改绑（B→A）保留历史 ──
  const pendingBeforeRebind = await admin(api.post(`/api/admin/device-agents/${agentId}/query-status`)).send({})
  assert.equal(pendingBeforeRebind.status, 201)
  const directRebind = await admin(api.post(`/api/admin/device-agents/${agentId}/rebind`)).send({ target_school_code: codeB, reason: '校区调整' })
  assert.equal(directRebind.status, 200, JSON.stringify(directRebind.body))
  assert.equal(directRebind.body.binding_version, 2)
  assert.equal(directRebind.body.school.code, codeB)
  const cancelledCmd = await prisma.deviceAgentCommand.findUnique({ where: { id: pendingBeforeRebind.body.command_id } })
  assert.equal(cancelledCmd.status, 'cancelled')
  assert.equal(cancelledCmd.result_code, 'CANCELLED_BY_REBIND')
  const oldVersionHeartbeat = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 1 })
  assert.equal(oldVersionHeartbeat.status, 409, '旧版本心跳应返回 BINDING_CHANGED')
  assert.equal(oldVersionHeartbeat.body.code, 'BINDING_CHANGED')
  assert.equal(oldVersionHeartbeat.body.binding_version, 2)
  assert.equal(oldVersionHeartbeat.body.school.code, codeB)

  const hbV2 = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 2 })
  assert.equal(hbV2.status, 200)
  assert.equal(hbV2.body.school.code, codeB)
  assert.equal(hbV2.body.binding_version, 2)

  const rebindCodeToA = await admin(api.post(`/api/admin/schools/${codeA}/device-agent/authorization-codes`)).send({ purpose: 'rebind', note: '回到 A' })
  const pendingForV2 = await admin(api.post(`/api/admin/device-agents/${agentId}/query-status`)).send({})
  assert.equal(pendingForV2.status, 201)
  const authRebind = await api.post('/api/open/device-agent/rebind').set(agentHeaders).send({ authorization_code: rebindCodeToA.body.authorization_code, reason: '回迁' })
  assert.equal(authRebind.status, 200, JSON.stringify(authRebind.body))
  assert.equal(authRebind.body.binding_version, 3)
  assert.equal(authRebind.body.school.code, codeA)
  const cancelledV2 = await prisma.deviceAgentCommand.findUnique({ where: { id: pendingForV2.body.command_id } })
  assert.equal(cancelledV2.status, 'cancelled')
  const bindings = await admin(api.get(`/api/admin/device-agents/${agentId}/bindings`))
  assert.deepEqual(bindings.body.items.map((b) => b.action), ['rebind', 'admin_rebind', 'register'])
  assert.equal(bindings.body.items[0].from_school_code, codeB)
  assert.equal(bindings.body.items[0].to_school_code, codeA)
  assert.equal(bindings.body.items[0].binding_version, 3)
  // 授权码复用 / 用途错误
  assert.equal((await api.post('/api/open/device-agent/rebind').set(agentHeaders).send({ authorization_code: rebindCodeToA.body.authorization_code })).body.code, 'AUTHORIZATION_CODE_USED')
  const registerCodeB = await admin(api.post(`/api/admin/schools/${codeB}/device-agent/authorization-codes`)).send({})
  assert.equal((await api.post('/api/open/device-agent/rebind').set(agentHeaders).send({ authorization_code: registerCodeB.body.authorization_code })).body.code, 'AUTHORIZATION_CODE_INVALID')
  const hbV3 = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 3 })
  assert.equal(hbV3.status, 200)
  assert.equal(hbV3.body.school.code, codeA)

  // ── 9. 联机检测开始流程：离线工作站 → Agent 唤醒 → 等设备心跳就绪；超时上报未启动问题 ──
  await api.post('/api/open/device-agent/software/status').set(agentHeaders).send({
    binding_version: 3, software_status: 'running', desired_state: 'running', maintenance_mode: false,
    task_status: 'idle', api_status: 'healthy', process_id: 2222,
  })
  const deviceNo = `DA-DEV-${suffix}`
  const onlineDevice = await prisma.pathogenOnlineDevice.create({
    data: { device_no: deviceNo, school_code: codeA, name: '联机设备1', binding_user_id: 'op-1', default_canteen: '一食堂', status: 'active' },
  })
  cleanupIds.devices.push(onlineDevice.id)

  const wakeAgent1 = await schoolReq(api.post(`/api/pathogen-online/devices/${onlineDevice.id}/wake-agent`)).send({})
  assert.equal(wakeAgent1.status, 200, JSON.stringify(wakeAgent1.body))
  assert.equal(wakeAgent1.body.waking, true)
  const wakeCmdId = wakeAgent1.body.command_id
  assert.match(wakeAgent1.body.message, /正在唤醒检测软件/)
  const wakeCmdRow = await prisma.deviceAgentCommand.findUnique({ where: { id: wakeCmdId } })
  assert.equal(wakeCmdRow.type, 'WAKE_SOFTWARE')
  assert.equal(wakeCmdRow.issued_by, 'system')

  const ws1 = await schoolReq(api.get(`/api/pathogen-online/devices/${onlineDevice.id}/wake-status?command_id=${wakeCmdId}`))
  assert.equal(ws1.status, 200)
  assert.equal(ws1.body.state, 'waking')
  assert.equal(ws1.body.ready, false)

  // 模拟等待超时（设备未启动）→ 事件落库 + 钉钉告警，且只报一次
  await prisma.deviceAgentCommand.update({ where: { id: wakeCmdId }, data: { created_at: new Date(Date.now() - 70_000) } })
  const notStartedBefore = fetchCalls.length
  const wsTimeout = await schoolReq(api.get(`/api/pathogen-online/devices/${onlineDevice.id}/wake-status?command_id=${wakeCmdId}`))
  assert.equal(wsTimeout.body.state, 'timeout')
  assert.match(wsTimeout.body.message, /未能启动/)
  const notStartedEvent = await prisma.deviceAgentEvent.findFirst({ where: { agent_id: agentId, event_type: 'SOFTWARE_NOT_STARTED' } })
  assert.ok(notStartedEvent, '唤醒后设备未启动应写 SOFTWARE_NOT_STARTED 事件')
  assert.equal(notStartedEvent.severity, 'critical')
  assert.ok(notStartedEvent.notified_at)
  assert.ok(fetchCalls.length > notStartedBefore, '未启动问题应发送钉钉告警')
  await schoolReq(api.get(`/api/pathogen-online/devices/${onlineDevice.id}/wake-status?command_id=${wakeCmdId}`))
  assert.equal(await prisma.deviceAgentEvent.count({ where: { agent_id: agentId, event_type: 'SOFTWARE_NOT_STARTED' } }), 1, '同一唤醒失败只上报一次')

  // 就绪路径：新唤醒指令 → 设备心跳 ready + 软件 running → wake-status ready
  await prisma.deviceAgentCommand.update({ where: { id: wakeCmdId }, data: { status: 'expired', result_code: 'COMMAND_EXPIRED', finished_at: new Date() } })
  const wakeAgent2 = await schoolReq(api.post(`/api/pathogen-online/devices/${onlineDevice.id}/wake-agent`)).send({})
  assert.equal(wakeAgent2.status, 200)
  assert.notEqual(wakeAgent2.body.command_id, wakeCmdId)
  const cmd2 = wakeAgent2.body.command_id
  await api.post('/api/open/device-agent/commands/result').set(agentHeaders).send({ command_id: cmd2, binding_version: 3, status: 'succeeded', result_code: 'SOFTWARE_STARTED' })
  await prisma.deviceAgentRuntime.update({ where: { agent_id: agentId }, data: { software_status: 'running', software_reported_at: new Date() } })
  await prisma.pathogenOnlineStation.create({
    data: {
      binding_id: onlineDevice.id,
      last_seen_at: new Date(),
      snapshot: { state: 'ready', message: '', chipNumber: 'CHIP-1', panel: '8', projects: [{ id: 't1', name: '靶标1' }], selectable: true },
    },
  })
  const wsReady = await schoolReq(api.get(`/api/pathogen-online/devices/${onlineDevice.id}/wake-status?command_id=${cmd2}`))
  assert.equal(wsReady.status, 200)
  assert.equal(wsReady.body.state, 'ready')
  assert.equal(wsReady.body.ready, true)

  // 看板设备列表带守护程序概览
  const devList = await schoolReq(api.get('/api/pathogen-online/devices'))
  assert.equal(devList.status, 200)
  assert.equal(devList.body.guard.installed, true)
  assert.equal(devList.body.guard.agent_status, 'online')

  // 无 Agent 学校：唤醒返回 AGENT_NOT_FOUND
  await prisma.school.update({ where: { id: schoolB.id }, data: { pathogen_online_enabled: true } })
  const devB = await prisma.pathogenOnlineDevice.create({
    data: { device_no: `DA-DEVB-${suffix}`, school_code: codeB, name: 'B校设备', binding_user_id: 'op-2', status: 'active' },
  })
  cleanupIds.devices.push(devB.id)
  const wakeNoAgent = await api.post(`/api/pathogen-online/devices/${devB.id}/wake-agent`)
    .set('Fixture-Account', 'school').set('X-School-Code', codeB).send({})
  assert.equal(wakeNoAgent.status, 409)
  assert.equal(wakeNoAgent.body.code, 'AGENT_NOT_FOUND')

  // ── 10. 注销旧 Agent：密钥立即失效、未执行指令取消、历史保留 ──
  const disableRes = await admin(api.post(`/api/admin/device-agents/${agentId}/disable`)).send({ reason: '换机' })
  assert.equal(disableRes.status, 200)
  assert.equal(disableRes.body.status, 'disabled')
  const afterDisable = await api.post('/api/open/device-agent/heartbeat').set(agentHeaders).send({ binding_version: 3 })
  assert.equal(afterDisable.status, 403)
  assert.equal(afterDisable.body.code, 'AGENT_DISABLED')
  const disabledAgentDetail = await admin(api.get(`/api/admin/device-agents/${agentId}`))
  assert.equal(disabledAgentDetail.status, 200)
  assert.equal(disabledAgentDetail.body.status, 'disabled')
  assert.equal(disabledAgentDetail.body.bindings.length, 3, '注销后绑定历史保留可查')
  assert.equal((await admin(api.post(`/api/admin/device-agents/${agentId}/start`)).send({})).body.code, 'AGENT_DISABLED')
})
