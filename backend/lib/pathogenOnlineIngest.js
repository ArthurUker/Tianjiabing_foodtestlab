import { createHash } from 'node:crypto'
import { createTenantClient } from './tenantClient.js'
import { buildRecordWriteData, writeRecordAuditLog } from './recordNormalize.js'
import { archiveDevicePayload } from './devicePayloadArchive.js'
import { isWriteBarrierActive } from './tenantWriteBarrier.js'
import { PATHOGEN_SAMPLE_TYPES } from './pathogenRisk.js'
import {
  validateUploadPayload,
  buildPathogenRecordPayload,
  chipRecordCode,
  normalizeChipNumber,
  fingerprintOfStoredRecord,
  buildCaseKey,
  isSameCase,
  buildDeviceRound,
} from './pathogenDevice.js'
import {
  UUID,
  text,
  sha256,
  auditEvent,
  authorizeOnlineResult,
  runIdFromDetectionNumber,
} from './pathogenOnline.js'
import { loadSchoolCanteens } from '../routes/pathogenDeviceRoutes.js'

const TAG = '[pathogenOnlineIngest]'

function normalizeOfflineParameters(raw, canteens) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: true, value: null }
  const canteen = raw.canteen === undefined ? '' : text(raw.canteen, 100)
  if (raw.canteen !== undefined && (!canteen || !canteens.includes(canteen))) {
    return { ok: false, message: 'onlineParameters.canteen 不在学校食堂名单中' }
  }
  const sampleType = raw.sampleType === undefined ? '' : text(raw.sampleType, 32)
  if (raw.sampleType !== undefined && (!sampleType || !PATHOGEN_SAMPLE_TYPES.includes(sampleType))) {
    return { ok: false, message: 'onlineParameters.sampleType 不在支持的样本类型中' }
  }
  const sampleId = raw.sampleId === undefined ? '' : text(raw.sampleId, 64)
  if (raw.sampleId !== undefined && !sampleId) return { ok: false, message: 'onlineParameters.sampleId 无效' }
  const sampleInfo = raw.sampleInfo === undefined ? '' : text(raw.sampleInfo, 150)
  if (raw.sampleInfo !== undefined && !sampleInfo) return { ok: false, message: 'onlineParameters.sampleInfo 无效' }
  const inspector = raw.inspector === undefined ? '' : text(raw.inspector, 60)
  if (raw.inspector !== undefined && !inspector) return { ok: false, message: 'onlineParameters.inspector 无效' }
  const remarks = raw.remarks === undefined ? '' : text(raw.remarks, 200)
  if (raw.remarks !== undefined && raw.remarks !== '' && !remarks) {
    return { ok: false, message: 'onlineParameters.remarks 无效' }
  }
  return {
    ok: true,
    value: {
      ...(canteen ? { canteen } : {}),
      ...(sampleType ? { sampleType } : {}),
      ...(sampleId ? { sampleId } : {}),
      ...(sampleInfo ? { sampleInfo } : {}),
      ...(inspector ? { inspector } : {}),
      ...(remarks ? { remarks } : {}),
    },
  }
}

async function resolveOperatorUserId(db, preferredUserId, fallbackUserId) {
  for (const id of [preferredUserId, fallbackUserId].filter(Boolean)) {
    const user = await db.user.findUnique({ where: { id }, select: { id: true, status: true } })
    if (user && user.status === 'active') return { ok: true, userId: user.id }
  }
  return { ok: false, message: `默认入库操作人 ${fallbackUserId} 不存在或已停用` }
}

export async function ingestOnlinePathogenResult({
  prisma,
  tenantClientFactory,
  onlineDevice,
  rawBody,
  ip = null,
}) {
  const validation = validateUploadPayload(rawBody)
  if (!validation.ok) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: validation.message,
      data: { errors: validation.errors || [validation.message] },
    }
  }
  let payload = validation.data
  if (payload.deviceNo !== onlineDevice.device_no) {
    return {
      status: 403,
      code: 'DEVICE_MISMATCH',
      message: `报文设备编号 ${payload.deviceNo} 与联机设备不一致`,
    }
  }
  if (isWriteBarrierActive(onlineDevice.school_code)) {
    return { status: 503, code: 'TENANT_WRITE_BARRIER', message: '学校正在恢复数据，请稍后重传' }
  }

  const bodyRunId = typeof rawBody?.runId === 'string' ? rawBody.runId.trim() : null
  const prefixRunId = runIdFromDetectionNumber(payload.detectionNumber)
  if (bodyRunId && !UUID.test(bodyRunId)) {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'runId 格式无效' }
  }
  if (bodyRunId && prefixRunId && bodyRunId !== prefixRunId) {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'runId 与 DetectionNumber 不一致' }
  }
  const onlineRunId = bodyRunId || prefixRunId

  let onlineRun = null
  if (onlineRunId) {
    try {
      const auth = await authorizeOnlineResult(prisma, onlineRunId, onlineDevice, payload, rawBody)
      if (!auth.run) return { status: auth.status, code: auth.code, message: auth.message }
      onlineRun = auth.run
      if (onlineRun.status === 'completed') {
        return {
          status: 200,
          code: 0,
          message: 'success',
          data: { ...onlineRun.receipt, duplicated: true, onlineMode: 'online_run' },
        }
      }
      payload = {
        ...payload,
        detectionNumber: onlineRun.parameters.sampleId,
        peopleStr: onlineRun.parameters.inspector,
        sampleStr: onlineRun.parameters.sampleInfo,
      }
    } catch (e) {
      console.error(`${TAG} 联机任务核验失败:`, e.code || e.name)
      return { status: 503, code: 'ONLINE_RUN_UNAVAILABLE', message: '联机任务暂时无法核实，请重传原报文' }
    }
  }

  const canteens = await loadSchoolCanteens(prisma, onlineDevice.school_code)
  let offlineParams = null
  if (!onlineRun && rawBody?.onlineParameters !== undefined) {
    const parsed = normalizeOfflineParameters(rawBody.onlineParameters, canteens)
    if (!parsed.ok) return { status: 422, code: 'VALIDATION_ERROR', message: parsed.message }
    offlineParams = parsed.value
    if (offlineParams) {
      payload = {
        ...payload,
        ...(offlineParams.sampleId ? { detectionNumber: offlineParams.sampleId } : {}),
        ...(offlineParams.inspector ? { peopleStr: offlineParams.inspector } : {}),
        ...(offlineParams.sampleInfo ? { sampleStr: offlineParams.sampleInfo } : {}),
      }
    }
  }

  const effectiveParams = onlineRun?.parameters || offlineParams || null
  const onlineMode = onlineRun ? 'online_run' : 'offline_backfill'
  const built = buildPathogenRecordPayload({
    payload,
    deviceNo: onlineDevice.device_no,
    canteens,
    defaultCanteen: onlineDevice.default_canteen || null,
    onlineParameters: effectiveParams,
  })
  if (!built.ok) return { status: 422, code: built.code, message: built.message }

  const factory = tenantClientFactory || createTenantClient
  const db = factory(prisma, onlineDevice.school_code)
  const operator = await resolveOperatorUserId(db, onlineRun?.requested_by, onlineDevice.binding_user_id)
  if (!operator.ok) {
    return {
      status: 422,
      code: 'BINDING_USER_MISSING',
      message: `${operator.message}；请在控制台「病原体联机」为该设备改绑有效操作人`,
    }
  }

  const commitReceipt = async (receipt) => {
    if (!onlineRun) return
    const runWhere = { id: onlineRun.id, result_digest: onlineRun.result_digest }
    const completed = await prisma.pathogenOnlineRun.updateMany({
      where: { ...runWhere, status: 'awaiting_result' },
      data: {
        status: 'completed',
        receipt,
        audit: [...onlineRun.audit, auditEvent('completed', onlineDevice.device_no, { reportId: receipt.reportId })],
        version: { increment: 1 },
      },
    })
    if (completed.count) return
    const current = await prisma.pathogenOnlineRun.findFirst({ where: { ...runWhere, status: 'completed' } })
    if (current?.receipt?.reportId !== receipt.reportId) throw new Error('online receipt conflict')
  }

  const targetChip = normalizeChipNumber(payload.chipNumber)
  const caseKeyForBuilt = buildCaseKey({
    canteen: built.data.canteen,
    sampleType: built.data.sampleType,
    sampleInfo: built.data.sampleInfo,
    deviceNo: built.data.deviceNo,
    sampleId: built.data.sampleId,
  })

  const chipRecords = await db.testRecord.findMany({
    where: { test_type: 'pathogen', chip_nos: { has: targetChip } },
    orderBy: { created_at: 'desc' },
    take: 20,
  })
  const chipHit = chipRecords[0] || null
  let chipConflictWith = null
  if (chipHit) {
    for (const rec of chipRecords) {
      const round = (Array.isArray(rec.result_data?.recheckReports) ? rec.result_data.recheckReports : [])
        .find((x) => x && normalizeChipNumber(x.chipNumber) === targetChip) || null
      const fp = round
        ? (round.contentFingerprint || null)
        : (rec.result_data?.contentFingerprint || fingerprintOfStoredRecord(rec.result_data, rec.sample_info))
      if (fp && fp === built.data.contentFingerprint) {
        const receipt = { reportId: rec.record_code, duplicated: true, onlineMode }
        try {
          await commitReceipt(receipt)
        } catch {
          return { status: 503, code: 'ONLINE_RECEIPT_PENDING', message: '结果回执暂未确认，请重传原报文' }
        }
        return { status: 200, code: 0, message: 'success', data: receipt }
      }
    }
    chipConflictWith = chipHit
  }

  let caseHit = null
  if (!chipHit) {
    const candidates = await db.testRecord.findMany({
      where: { test_type: 'pathogen', case_key: caseKeyForBuilt },
      orderBy: { created_at: 'desc' },
      take: 20,
    })
    caseHit = (candidates || []).find((r) => isSameCase(r, built.data)) || null
  }

  if (!chipConflictWith && caseHit && isSameCase(caseHit, built.data)) {
    let current = caseHit
    let roundNo = 0
    let lastRound = null
    const MAX_CAS_ATTEMPTS = 5
    const recheckArchive = await archiveDevicePayload({
      payload: rawBody,
      schoolCode: onlineDevice.school_code,
      deviceNo: onlineDevice.device_no,
      chipNumber: payload.chipNumber,
      status: 200,
      code: 'ONLINE_RECHECK',
      ip,
    })
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        const again = await db.testRecord.findFirst({
          where: { test_type: 'pathogen', chip_nos: { has: targetChip } },
          orderBy: { created_at: 'desc' },
        })
        if (again) {
          const againRound = (Array.isArray(again.result_data?.recheckReports) ? again.result_data.recheckReports : [])
            .find((x) => x && normalizeChipNumber(x.chipNumber) === targetChip) || null
          const againFp = againRound
            ? (againRound.contentFingerprint || null)
            : (again.result_data?.contentFingerprint || fingerprintOfStoredRecord(again.result_data, again.sample_info))
          if (againFp && againFp === built.data.contentFingerprint) {
            const receipt = { reportId: again.record_code, duplicated: true, onlineMode }
            try {
              await commitReceipt(receipt)
            } catch {
              return { status: 503, code: 'ONLINE_RECEIPT_PENDING', message: '结果回执暂未确认，请重传原报文' }
            }
            return { status: 200, code: 0, message: 'success', data: receipt }
          }
          chipConflictWith = again
          break
        }
      }
      const rounds = Array.isArray(current.result_data?.recheckReports) ? current.result_data.recheckReports : []
      roundNo = rounds.filter((r) => r && r.source === 'device').length + 2
      const round = buildDeviceRound({
        built: built.data,
        payload,
        deviceNo: onlineDevice.device_no,
        roundNo,
        uploadedAt: Date.now(),
        parentInspector: current.sample_info?.inspector || null,
      })
      Object.assign(round, {
        onlineDeviceId: onlineDevice.id,
        onlineMode,
        onlineRunId: onlineRun?.id || null,
        ...(effectiveParams?.sampleType ? { sampleType: effectiveParams.sampleType } : {}),
        ...(effectiveParams?.remarks ? { remarks: effectiveParams.remarks } : {}),
      })
      if (recheckArchive.ok) {
        round.rawPayloadArchive = {
          path: recheckArchive.path,
          bytes: recheckArchive.bytes,
          gzBytes: recheckArchive.gzBytes,
          sha256: recheckArchive.sha256,
          at: recheckArchive.at,
        }
      }
      const initialSummary = current.result_data?.initialSummary || {
        capturedFrom: 'first_round',
        capturedAt: new Date().toISOString(),
        testDate: current.sample_info?.testDate || null,
        inspector: current.sample_info?.inspector || null,
        positiveItems: current.result_data?.positiveItems ?? null,
        riskLevel: current.result_data?.riskLevel ?? null,
        result: current.result_data?.result ?? null,
        finalStatus: current.result_data?.finalStatus ?? null,
        riskReason: current.result_data?.riskReason ?? null,
      }
      const merged = {
        ...current.result_data,
        initialSummary,
        recheckReports: [round, ...rounds],
        finalStatus: round.isPassed ? '复检通过' : `复检${round.riskLevel}`,
        riskLevel: round.isPassed ? '无风险' : round.riskLevel,
        positiveItems: round.isPassed ? '无' : round.positiveItems,
        positiveDetails: round.positiveDetails,
        riskReason: round.riskReason,
        result: round.isPassed ? '合格' : '不合格',
        modificationLogs: [{
          time: new Date().toLocaleString('zh-CN', { hour12: false }),
          user: `联机设备 ${onlineDevice.device_no}`,
          action: '联机复测轮次入库',
          content: `${round.roundLabel}（芯片 ${payload.chipNumber}、样本 ${payload.detectionNumber}、检测员 ${round.inspector}）：${round.riskReason}`,
        }, ...(Array.isArray(current.result_data?.modificationLogs) ? current.result_data.modificationLogs : [])],
      }
      const upd = await db.testRecord.updateMany({
        where: { id: current.id, version: current.version, NOT: { chip_nos: { has: targetChip } } },
        data: { result_data: merged, version: { increment: 1 }, chip_nos: { push: [targetChip] } },
      })
      if (Number(upd?.count || 0) === 1) { lastRound = round; break }
      if (attempt >= MAX_CAS_ATTEMPTS) {
        return { status: 409, code: 'RECORD_BUSY', message: '该档案正在被并发更新，请稍后重试', data: { reportId: current.record_code } }
      }
      const fresh = await db.testRecord.findUnique({ where: { id: current.id } })
      if (!fresh) return { status: 500, code: 'INTERNAL_ERROR', message: '档案在并发更新中消失，请稍后重试' }
      current = fresh
      caseHit = fresh
    }
    if (lastRound) {
      const receipt = { reportId: caseHit.record_code, round: roundNo, appended: true, onlineMode }
      try {
        await commitReceipt(receipt)
      } catch {
        return { status: 503, code: 'ONLINE_RECEIPT_PENDING', message: '结果回执暂未确认，请重传原报文' }
      }
      await writeRecordAuditLog(db, operator.userId, 'update', 'test_record', caseHit.id, {
        test_type: 'pathogen',
        record_code: caseHit.record_code,
        source: 'device',
        online_mode: onlineMode,
        online_device_id: onlineDevice.id,
        device_no: onlineDevice.device_no,
        school_code: onlineDevice.school_code,
        round: roundNo,
        chip_number: payload.chipNumber,
      }, ip)
      prisma.pathogenOnlineDevice.update({
        where: { id: onlineDevice.id },
        data: { result_count: { increment: 1 }, last_result_at: new Date() },
      }).catch((e) => console.warn(`${TAG} 联机设备统计更新失败:`, e.message))
      return { status: 200, code: 0, message: 'success', data: receipt }
    }
  }

  const writeData = buildRecordWriteData('pathogen', built.data)
  if (!writeData.ok) return { status: 400, code: 'VALIDATION_ERROR', message: `参数校验失败：${writeData.message}` }

  const libFlags = Array.isArray(built.data.reviewFlags) ? built.data.reviewFlags : []
  const writeFlags = [...libFlags]
  let finalRecordCode = chipRecordCode(payload.chipNumber)
  if (chipConflictWith) {
    finalRecordCode = `RC-pathogen-samechip-${createHash('sha256').update(`${targetChip}|${built.data.contentFingerprint}`).digest('hex')}`
    writeFlags.push({
      type: 'chip_number_conflict',
      at: new Date().toISOString(),
      device_no: onlineDevice.device_no,
      chip_number: payload.chipNumber,
      existing_record: chipConflictWith.record_code,
      title: '同一芯片编号出现不同检测数据（已按新数据入库，待复核）',
    })
  }

  const payloadArchive = await archiveDevicePayload({
    payload: rawBody,
    schoolCode: onlineDevice.school_code,
    deviceNo: onlineDevice.device_no,
    chipNumber: payload.chipNumber,
    status: 200,
    code: 'ONLINE_OK',
    ip,
  })

  let record
  try {
    record = await db.testRecord.create({
      data: {
        record_code: finalRecordCode,
        created_by: operator.userId,
        version: 1,
        chip_nos: [targetChip],
        case_key: caseKeyForBuilt,
        ...writeData.data,
        result_data: {
          ...(writeData.data.result_data || {}),
          reviewFlags: writeFlags.slice(0, 20),
          onlineDeviceId: onlineDevice.id,
          onlineMode,
          onlineRunId: onlineRun?.id || null,
          ...(effectiveParams?.sampleType ? { sampleType: effectiveParams.sampleType } : {}),
          ...(effectiveParams?.remarks ? { remarks: effectiveParams.remarks } : {}),
          rawPayloadArchive: payloadArchive.ok
            ? { path: payloadArchive.path, bytes: payloadArchive.bytes, gzBytes: payloadArchive.gzBytes, sha256: payloadArchive.sha256, at: payloadArchive.at }
            : { ok: false, reason: payloadArchive.reason || 'unknown' },
        },
      },
    })
  } catch (e) {
    if (e.code === 'P2002' || String(e.message || '').includes('Unique constraint')) {
      const existing = await db.testRecord.findUnique({ where: { record_code: finalRecordCode } })
      if (existing) {
        const receipt = { reportId: existing.record_code, duplicated: true, onlineMode }
        try {
          await commitReceipt(receipt)
        } catch {
          return { status: 503, code: 'ONLINE_RECEIPT_PENDING', message: '结果回执暂未确认，请重传原报文' }
        }
        return { status: 200, code: 0, message: 'success', data: receipt }
      }
    }
    throw e
  }

  const receipt = { reportId: record.record_code, duplicated: false, onlineMode }
  try {
    await commitReceipt(receipt)
  } catch {
    return { status: 503, code: 'ONLINE_RECEIPT_PENDING', message: '结果回执暂未确认，请重传原报文' }
  }
  await writeRecordAuditLog(db, operator.userId, 'create', 'test_record', record.id, {
    test_type: 'pathogen',
    record_code: record.record_code,
    source: 'device',
    online_mode: onlineMode,
    online_device_id: onlineDevice.id,
    device_no: onlineDevice.device_no,
    school_code: onlineDevice.school_code,
  }, ip)
  prisma.pathogenOnlineDevice.update({
    where: { id: onlineDevice.id },
    data: { result_count: { increment: 1 }, last_result_at: new Date() },
  }).catch((e) => console.warn(`${TAG} 联机设备统计更新失败:`, e.message))

  return { status: 200, code: 0, message: 'success', data: receipt }
}
