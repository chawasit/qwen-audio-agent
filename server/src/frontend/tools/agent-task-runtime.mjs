import { createHash } from 'node:crypto'
import { PERMISSION_DECISIONS } from '../../../../shared/permission-decisions.mjs'
import { inputPartRef } from '../../../../shared/input-parts.mjs'
import { isTaskCancellable } from '../../task/task-state.mjs'
import { toolFailure as failure } from './tool-result.mjs'

const CANCEL_RECEIPT_INSTRUCTIONS = [
  'From all the cancel results in this response, give one short natural confirmation.',
  'Do not repeat the task_id for each item, do not query or cancel again, and do not call other tools.',
].join(' ')

const STATUS_RESULT_MESSAGE = 'Answer the user naturally from this query result; do not call the status tool again and do not read out task_id.'
const WORK_ACCEPTED_MESSAGE = 'The request was accepted and its result will come back separately. For now, confirm the acceptance naturally.'
const WORK_DUPLICATE_MESSAGE = 'This request was already accepted earlier. For now, confirm the acceptance naturally.'

// Frontend handlers can be replaced on reconnect while their Tasks keep
// running. Keep bounded tool receipts with that TaskManager's lifetime.
const updateReceiptsByTaskManager = new WeakMap()

function objectiveFingerprint(objective) {
  return createHash('sha256')
    .update(String(objective || '').replace(/\s+/g, ' ').trim())
    .digest('hex')
    .slice(0, 24)
}

function recentTaskUpdates(activity = [], limit = 5) {
  const updates = []
  for (const item of activity) {
    if (!item || item.kind === 'text') continue
    const detail = String(
      item.detail || item.label || item.tool || '',
    ).replace(/\s+/g, ' ').trim().slice(0, 200)
    const update = {
      kind: String(item.kind || 'activity'),
      status: String(item.status || 'running'),
      ...(item.category ? { category: String(item.category) } : {}),
      ...(detail ? { detail } : {}),
      ...(Number.isFinite(item.completed)
        ? { completed: item.completed }
        : {}),
      ...(Number.isFinite(item.total) ? { total: item.total } : {}),
    }
    const previous = updates.at(-1)
    if (previous && JSON.stringify(previous) === JSON.stringify(update)) {
      continue
    }
    updates.push(update)
  }
  return updates.slice(-limit)
}

function mergeInputParts(...groups) {
  const merged = []
  const seen = new Set()
  for (const part of groups.flat()) {
    if (part?.type !== 'file') continue
    const key = inputPartRef(part) || [part.mime, part.url].join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(part)
  }
  return merged
}

export class AgentTaskRuntime {
  constructor(host) {
    this.host = host
    this.permissionReceipts = new Map()
    const manager = host.taskOperations?.taskManager || host.taskManager || host.taskOperations || host
    if (!updateReceiptsByTaskManager.has(manager)) updateReceiptsByTaskManager.set(manager, new Map())
    this.updateResponses = updateReceiptsByTaskManager.get(manager)
  }

  pendingPermissions() {
    const permissions = this.host.taskOperations.pendingPermissions(this.host)
    for (const id of this.host.submittedBackendPermissions) permissions.delete(id)
    return permissions
  }

  rememberPermissionReceipt(id, receipt) {
    this.permissionReceipts.set(id, receipt)
    while (this.permissionReceipts.size > 200) {
      this.permissionReceipts.delete(this.permissionReceipts.keys().next().value)
    }
  }

  permissionReceipt(permissionId, turnId) {
    const id = String(permissionId || '').trim()
    if (id) return this.permissionReceipts.get(id)
    const sameTurn = [...this.permissionReceipts.values()].find(item => item.turnId === turnId)
    if (sameTurn) return sameTurn
    // While the backend is still acknowledging the sole submitted decision,
    // another user confirmation can read that receipt, not report it missing.
    if (this.host.submittedBackendPermissions.size === 1 && this.pendingPermissions().size === 0) {
      return this.permissionReceipts.get(this.host.submittedBackendPermissions.values().next().value)
    }
    return undefined
  }

  createWork({ turnId, ...input }) {
    return this.host.taskOperations.submit(input, {
      ownerId: this.host.ownerId, sessionId: this.host.sessionId, turnId,
    })
  }

  async executeUpdateToolCall({ callId, turnId, args, event, callContext = {} }) {
    const responseId = String(callContext.responseId || event?.response_id || '')
    const key = JSON.stringify([this.host.ownerId, this.host.sessionId, turnId || callId, args.task_id])
    const previous = this.updateResponses.get(key)
    let receipt
    try {
      // Keep the accepted receipt even after a pending input is resolved. A
      // repeated answer must not fall through into steering or restart work.
      if (previous) {
        const prior = await previous
        receipt = {
          ...prior,
          status: 'duplicate',
          message: prior.input_request_id
            ? 'That answer was already accepted earlier, which does not mean the action was approved or completed. For now, confirm the acceptance naturally.'
            : WORK_DUPLICATE_MESSAGE,
        }
      } else {
        const pending = this.applyTaskUpdate({ callId, turnId, args })
        this.updateResponses.set(key, pending)
        if (this.updateResponses.size > 200) this.updateResponses.delete(this.updateResponses.keys().next().value)
        receipt = await pending
      }
    } catch (error) {
      if (!previous) this.updateResponses.delete(key)
      await this.host.sendOutput(callId, failure(
        error.code || 'work_update_failed', error.message, { retryable: false },
      ), turnId, args.task_id)
      return
    }
    if (previous) this.host.markTerminalToolResponse(responseId)
    await this.host.sendOutput(callId, receipt, turnId, args.task_id,
      previous ? { createResponse: false } : undefined)
  }

  async applyTaskUpdate({ callId, turnId, args }) {
    const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : ''
    if (!instruction || instruction.length > 16_000) {
      throw Object.assign(new Error('The added requirement or answer must not be empty or longer than 16000 characters.'), { code: 'invalid_instruction' })
    }
    const task = this.host.taskOperations.get(args.task_id, this.host)
    const request = task?.inputRequest
    if (request?.status === 'pending'
      || args.input_request_id !== undefined || args.values !== undefined) {
      return this.replyToTaskInput(task, request, { ...args, instruction }, turnId)
    }
    const inputParts = mergeInputParts(
      this.host.transcripts.parts(turnId),
      this.host.inputAssets?.resolve({
        ownerId: this.host.ownerId, sessionId: this.host.sessionId, refs: args.input_refs,
      }) || [],
    )
    const receipt = this.host.taskOperations.update({
      taskId: args.task_id, instruction, inputParts,
      submissionKey: JSON.stringify(['update', this.host.sessionId, turnId || callId, args.task_id]),
    }, this.host)
    return {
      status: receipt.status, task_id: receipt.taskId,
      message: receipt.status === 'duplicate' ? WORK_DUPLICATE_MESSAGE : WORK_ACCEPTED_MESSAGE,
    }
  }

  async executeCancelToolCall({
    callId,
    turnId,
    generation,
    args,
    event,
    callContext,
  }) {
    const responseId = String(
      callContext.responseId || event.response_id || '',
    ).trim()
    const firstCancelResponse = turnId
      ? this.host.cancelResponseByTurn.get(turnId)
      : null
    if (responseId && firstCancelResponse
      && firstCancelResponse !== responseId) {
      this.host.markTerminalToolResponse(responseId)
      await this.host.sendOutput(callId, {
        status: 'duplicate',
        message: 'The cancel for this turn was already handled, so it is not run again.',
      }, turnId, null, { createResponse: false })
      return
    }
    if (responseId && turnId && !firstCancelResponse) {
      this.host.cancelResponseByTurn.set(turnId, responseId)
      if (this.host.cancelResponseByTurn.size > 100) {
        this.host.cancelResponseByTurn.delete(
          this.host.cancelResponseByTurn.keys().next().value,
        )
      }
    }
    const deferred = this.host.beginDeferredToolResponse(responseId, {
      turnId,
      turnGeneration: generation,
    }, { instructions: CANCEL_RECEIPT_INSTRUCTIONS })
    let outputFailed = false
    try {
      await this.host.cancelAgentTask(
        callId,
        turnId,
        args,
        deferred
          ? { createResponse: false }
          : { response: { instructions: CANCEL_RECEIPT_INSTRUCTIONS } },
      )
    } catch (error) {
      outputFailed = true
      throw error
    } finally {
      await this.host.completeDeferredToolResponse(deferred, {
        failed: outputFailed,
      })
    }
  }

  async executeStatusToolCall({
    callId,
    turnId,
    args,
    event,
    callContext,
  }) {
    const responseId = String(
      callContext.responseId || event.response_id || '',
    ).trim()
    const spawnResponse = turnId
      ? this.host.spawnResponseByTurn.get(turnId)
      : null
    const firstStatusResponse = turnId
      ? this.host.statusResponseByTurn.get(turnId)
      : null
    const followsSpawnReceipt = Boolean(
      responseId && spawnResponse && responseId !== spawnResponse,
    )
    const repeatsStatusQuery = Boolean(
      responseId && firstStatusResponse && responseId !== firstStatusResponse,
    )
    if (followsSpawnReceipt || repeatsStatusQuery) {
      this.host.markTerminalToolResponse(responseId)
      await this.host.sendOutput(callId, {
        status: 'duplicate',
        message: 'This turn does not need another work status query.',
      }, turnId, null, { createResponse: false })
      return
    }
    if (responseId && turnId && !firstStatusResponse) {
      this.host.statusResponseByTurn.set(turnId, responseId)
      if (this.host.statusResponseByTurn.size > 100) {
        this.host.statusResponseByTurn.delete(
          this.host.statusResponseByTurn.keys().next().value,
        )
      }
    }
    this.host.onAgentActivity({ activity: 'query', turnId })
    await this.host.getAgentTaskStatus(callId, turnId, args)
  }

  async executeSpawnThinkingToolCall({
    callId,
    turnId,
    generation,
    args,
    event,
    callContext,
  }) {
    // A pending request belongs to its Task, not the entire conversation.
    // Independent work can use another execution slot without approving or
    // resolving that request. Replies use the explicit update/permission tools.
    // Receipt-based acceptance: this receipt only acknowledges intake, so it
    // must not wait on ASR timing or a live backend round trip. Availability
    // comes from the cached snapshot; a backend that looks healthy here but
    // fails at dispatch surfaces through the failed-task announcement path.
    const availability = this.host.backendAvailability?.snapshot()
      || { configured: true, ok: true, known: false }
    if (availability.configured === false) {
      await this.host.sendOutput(
        callId,
        failure(
          'backend_unavailable',
          'No background agent is configured, so a task that needs background processing cannot run. You can still carry on with ordinary chat.',
          { retryable: false },
        ),
        turnId,
        null,
        {
          response: {
            instructions: [
              'Tell the user directly that no background agent is configured, so this background task cannot run.',
              'Do not call a background tool again and never claim the task was created or is running.',
              'You can still carry on with chat and answers that need no background agent.',
            ].join('\n'),
          },
        },
      )
      return
    }
    if (availability.known && availability.ok === false) {
      await this.host.sendOutput(
        callId,
        failure(
          'backend_unavailable',
          'The background agent is not connected right now. You can still carry on with ordinary chat, and this work can run once the background is back.',
          { retryable: true },
        ),
        turnId,
        null,
        {
          response: {
            instructions: [
              'Tell the user directly that the background agent is not connected, so this background task cannot run right now.',
              'Do not call a background tool again and never claim the task was created or is running.',
              'You can still carry on with chat and answers that need no background agent.',
            ].join('\n'),
          },
        },
      )
      return
    }

    let objective = String(args.objective || '').replace(/\s+/g, ' ').trim()
    if (!objective) {
      // Rare model slip: only this fallback path waits for the transcript.
      const resolved = await this.host.transcripts.resolveDelegation(turnId, '')
      if (this.host.isStale(turnId, generation)) {
        await this.host.closeStaleCall(callId, turnId)
        return
      }
      objective = String(resolved.originalRequest || '').trim()
    }
    if (!objective) {
      await this.host.sendOutput(
        callId,
        failure(
          'missing_objective',
          'No complete, executable goal was obtained. The user needs to supply the missing information.',
          { retryable: true },
        ),
        turnId,
      )
      return
    }

    const responseId = String(
      callContext.responseId || event.response_id || '',
    ).trim()
    const firstSpawnResponse = turnId
      ? this.host.spawnResponseByTurn.get(turnId)
      : null
    if (responseId && firstSpawnResponse && firstSpawnResponse !== responseId) {
      this.host.markTerminalToolResponse(responseId)
      const existing = this.host.taskOperations.list({
        ownerId: this.host.ownerId,
        sessionId: this.host.sessionId,
      }).find(item => item.turnId === turnId)
      await this.host.sendOutput(callId, {
        status: 'duplicate',
        ...(existing?.id ? { task_id: existing.id } : {}),
        message: 'The work for this turn was already submitted, so no further task is created from a tool receipt.',
      }, turnId, existing?.id, { createResponse: false })
      return
    }
    if (responseId && turnId && !firstSpawnResponse) {
      this.host.spawnResponseByTurn.set(turnId, responseId)
      if (this.host.spawnResponseByTurn.size > 100) {
        this.host.spawnResponseByTurn.delete(
          this.host.spawnResponseByTurn.keys().next().value,
        )
      }
    }

    let task
    try {
      const historicalInputParts = this.host.inputAssets?.resolve({
        ownerId: this.host.ownerId,
        sessionId: this.host.sessionId,
        refs: args.input_refs,
      }) || []
      const delegatedInputParts = mergeInputParts(
        this.host.transcripts.parts(turnId),
        historicalInputParts,
      )
      const submissionKey = [
        'delegation',
        this.host.sessionId,
        turnId || callId,
        objectiveFingerprint(objective),
      ].join(':')
      task = this.host.createWork({
        turnId,
        objective,
        submissionKey,
        inputParts: delegatedInputParts,
      })
    } catch (error) {
      const message = String(error?.message || error || '')
      // The matcher below tests internal error text from the input asset
      // registry, which is still Chinese. It never reaches the model: this
      // branch replaces it with the English receipt below.
      if (/输入.*失效|输入引用|找不到或无权访问/.test(message)) {
        await this.host.sendOutput(
          callId,
          failure(
            'invalid_input_ref',
            'The referenced image or file is no longer valid. The user needs to send it again.',
            { retryable: true },
          ),
          turnId,
        )
        return
      }
      await this.host.sendOutput(
        callId,
        failure(
          'work_submission_failed',
          'This request could not be submitted right now. Try again later.',
          { retryable: true },
        ),
        turnId,
      )
      return
    }
    const deferred = this.host.beginDeferredToolResponse(responseId, {
      turnId,
      turnGeneration: generation,
    })
    let outputFailed = false
    try {
      await this.host.sendOutput(
        callId,
        task.reused
          ? {
              status: 'duplicate',
              task_id: task.id,
              message: WORK_DUPLICATE_MESSAGE,
            }
          : {
              status: 'accepted',
              task_id: task.id,
              message: WORK_ACCEPTED_MESSAGE,
            },
        turnId,
        task.id,
        deferred
          ? { createResponse: false }
          : undefined,
      )
    } catch (error) {
      outputFailed = true
      throw error
    } finally {
      await this.host.completeDeferredToolResponse(deferred, {
        failed: outputFailed,
      })
    }
  }

  async respondAgentPermission({
    callId,
    turnId,
    generation,
    args,
    callContext,
  }) {
    const requestedPermissionId = String(args.permission_id || '').trim()
    const decision = String(args.decision || '').trim()
    const responseId = String(
      callContext?.responseId || callContext?.event?.response_id || '',
    ).trim()
    const response = PERMISSION_DECISIONS.includes(decision)
      ? {
          instructions: decision === 'reject'
            ? [
                'The permission decision was submitted.',
                'Confirm it in one short spoken sentence: it was refused and the background will not run this action.',
                'Do not restate the action, ask again, or call a tool.',
              ].join(' ')
            : decision === 'always'
              ? [
                'The permission decision was submitted and takes effect in this session right away.',
                'Confirm it in one short spoken sentence: it was allowed and the background carries on.',
                'Do not restate the action, ask again, or call a tool.',
              ].join(' ')
              : [
                'This task is allowed to continue, and later permission requests are handled automatically by the gateway.',
                'Confirm it in one short spoken sentence: it was allowed and the background carries on.',
                'Do not restate the action, ask again, or call a tool.',
              ].join(' '),
        }
      : null
    const deferred = this.host.beginDeferredToolResponse(responseId, {
      turnId,
      turnGeneration: generation,
    })
    const responseOptions = instructions => {
      if (deferred) {
        this.host.addDeferredToolResponseInstructions(deferred, instructions)
        return { createResponse: false }
      }
      return { response: { instructions } }
    }
    const invalidPermissionInstructions = [
      'There is no real background permission request still waiting for a decision, so no related action was authorised or started because of this.',
      'Say briefly that this authorisation did not take effect. Do not invent a permission request, work ID or execution status, and do not call a tool.',
    ].join(' ')
    let failed = false
    const pending = this.pendingPermissions()
    try {
      const transcript = String(await this.host.transcripts.transcript(turnId)).trim()
      if (!response || !transcript) {
        await this.host.sendOutput(
          callId,
          failure('invalid_permission_response', 'No valid permission request or decision was found.'),
          turnId,
          null,
          responseOptions(invalidPermissionInstructions),
        )
        return
      }
      // An omitted ID binds to one request, not a queue-draining operation.
      // Repeated model calls in the same user turn reuse that receipt even if
      // the backend has since requested permission for its next operation.
      const receipt = this.permissionReceipt(requestedPermissionId, turnId)
      if (receipt) {
        await this.host.sendOutput(callId, {
          status: 'already_submitted',
          permission_id: receipt.permissionId,
          task_id: receipt.taskId,
          decision: receipt.decision,
        }, turnId, receipt.taskId, responseOptions(
          'That permission decision was already submitted. Answer from the decision in the receipt, and do not authorise twice or claim the work is finished.',
        ))
        return
      }
      if (!requestedPermissionId && pending.size > 1) {
        await this.host.sendOutput(callId, failure(
          'permission_ambiguous',
          'Several requests are waiting. Say which one to handle.',
          { permissions: [...pending.values()].map(({ task, permission }) => ({
            permission_id: permission.id,
            task_id: task.id,
            operation: permission.summary,
          })) },
        ), turnId, null, responseOptions(
          'Several requests are waiting and nothing is authorised yet. Ask the user which action to handle instead of guessing.',
        ))
        return
      }
      const selected = requestedPermissionId
        ? pending.get(requestedPermissionId)
        : pending.values().next().value
      const pendingTask = selected?.task
      const authorizationId = selected?.permission.id
      // Never retarget an ID-less response if its original request disappeared
      // while waiting for the current turn's transcript.
      if (!pendingTask || !authorizationId || !this.pendingPermissions().has(authorizationId)) {
        await this.host.sendOutput(
          callId,
          failure(
            'permission_not_pending',
            'This work has no real permission request waiting for a decision, so the related action was neither authorised nor started.',
            { retryable: false },
          ),
          turnId,
          null,
          responseOptions(invalidPermissionInstructions),
        )
        return
      }
      if (!this.host.taskOperations.respondAuthorization) {
        await this.host.sendOutput(
          callId,
          failure('permission_unavailable', 'The background cannot receive a permission decision right now.'),
          turnId,
          null,
          responseOptions('The background cannot receive a permission decision right now. Say briefly that the authorisation did not take effect, do not claim the action ran, and do not call a tool.'),
        )
        return
      }
      const admission = this.host.taskOperations.submitPermission(
        authorizationId, decision, this.host, {
          onFailure: ({ permissionId, taskId, decision, error }) => {
            this.host.submittedBackendPermissions.delete(permissionId)
            this.permissionReceipts.delete(permissionId)
            this.host.onPermissionDeliveryFailed({
              authorizationId: permissionId, taskId, decision,
              error: String(error?.message || error),
            })
          },
        },
      )
      for (const id of admission.permissionIds) {
        this.host.submittedBackendPermissions.add(id)
        this.rememberPermissionReceipt(id, {
          permissionId: id, taskId: admission.taskId, decision: admission.decision, turnId,
        })
      }
      // Voice confirms local acceptance without blocking on the backend. Client
      // commands await their request's acknowledgement before replying to the card.
      admission.completion.catch(() => {}).finally(() => {
        for (const id of admission.permissionIds) this.host.submittedBackendPermissions.delete(id)
      })
      const outputOptions = responseOptions(response.instructions)
      await this.host.sendOutput(callId, {
        status: 'submitted',
        permission_id: authorizationId,
        task_id: pendingTask.id,
        decision,
      }, turnId, pendingTask.id, outputOptions)
    } catch (error) {
      failed = true
      throw error
    } finally {
      await this.host.completeDeferredToolResponse(deferred, { failed })
    }
  }

  async replyToTaskInput(task, request, args, turnId) {
    const fail = (code, message) => { throw Object.assign(new Error(message), { code }) }
    if (
      !task
      || task.sessionId !== this.host.sessionId
      || request?.status !== 'pending'
      || (args.input_request_id !== undefined && args.input_request_id !== request.id)
    ) {
      fail('input_not_pending', 'The matching background question expired or is not in this session, so the answer was not submitted.')
    }
    if (!this.host.taskOperations.respondInput) {
      fail('input_unavailable', 'The background cannot receive extra input right now.')
    }
    if (args.values !== undefined && (!args.values || typeof args.values !== 'object' || Array.isArray(args.values))) {
      fail('invalid_input_values', 'A form answer must be an object.')
    }
    if (args.input_refs?.length || this.host.transcripts.parts(turnId)?.some(part => part?.type === 'file')) {
      fail('input_attachments_unsupported', 'This background follow-up question only accepts a text or form answer, so no attachment was submitted.')
    }
    // Deliver the user's answer, not an inferred approval. Its business meaning
    // belongs to the backend holding the original question or operation preview.
    await this.host.taskOperations.respondToInput(task.id, request.id, {
      text: args.instruction,
      values: args.values,
    }, this.host)
    return {
      status: 'accepted',
      task_id: task.id,
      input_request_id: request.id,
      message: 'The answer went back to the original work, which does not mean the action was approved or completed. For now, confirm the acceptance naturally.',
    }
  }

  async cancelAgentTask(callId, turnId, args, responseOptions) {
    if (args.all === true) {
      const targets = this.host.taskOperations.list({
        ownerId: this.host.ownerId,
        sessionId: this.host.sessionId,
      }).filter(task => isTaskCancellable(task.status))
      if (!targets.length) {
        await this.host.sendOutput(callId, {
          status: 'not_found',
          message: 'Nothing is still queued or running right now.',
        }, turnId, null, responseOptions)
        return
      }
      const results = await Promise.all(targets.map(target => (
        this.host.taskOperations.cancel(target.id, { ownerId: this.host.ownerId })
      )))
      const cancelledCount = results.filter(result => (
        result?.status === 'cancelled'
      )).length
      await this.host.sendOutput(callId, {
        status: cancelledCount === targets.length ? 'cancelled' : 'partial',
        cancelled_count: cancelledCount,
        requested_count: targets.length,
        message: cancelledCount === targets.length
          ? 'All work in this session is cancelled.'
          : 'The work that could still be cancelled is cancelled; the rest had already ended.',
      }, turnId, null, responseOptions)
      return
    }
    const requestedSeriesId = String(args.series_id || '').trim()
    if (requestedSeriesId) {
      const existing = this.host.taskOperations.list({ ownerId: this.host.ownerId })
        .filter(task => task.seriesId === requestedSeriesId)
      if (!existing.length) {
        await this.host.sendOutput(callId, {
          status: 'not_found',
          series_id: requestedSeriesId,
          message: 'That recurring reminder series was not found.',
        }, turnId, null, responseOptions)
        return
      }
      const results = await this.host.taskOperations.cancelSeries(requestedSeriesId, {
        ownerId: this.host.ownerId,
      })
      const cancelledCount = results.filter(result => (
        result?.status === 'cancelled'
      )).length
      const taskId = results[0]?.id || existing[0].id
      await this.host.sendOutput(callId, {
        status: cancelledCount ? 'cancelled' : 'not_active',
        series_id: requestedSeriesId,
        task_id: taskId,
        cancelled_count: cancelledCount,
        requested_count: existing.filter(task => isTaskCancellable(task.status)).length,
        message: cancelledCount
          ? 'That recurring reminder series is stopped.'
          : 'That recurring reminder series had already ended, so it cannot be cancelled now.',
      }, turnId, taskId, responseOptions)
      return
    }
    const requestedTaskId = String(args.task_id || '').trim()
    const target = requestedTaskId
      ? this.host.taskOperations.get(requestedTaskId, { ownerId: this.host.ownerId })
      : this.host.taskOperations.list({
        ownerId: this.host.ownerId,
        sessionId: this.host.sessionId,
        }).find(task => isTaskCancellable(task.status))
    if (!target) {
      await this.host.sendOutput(callId, {
        status: 'not_found',
        message: 'Nothing is still queued or running right now.',
      }, turnId, null, responseOptions)
      return
    }
    const task = await this.host.taskOperations.cancel(target.id, {
      ownerId: this.host.ownerId,
    })
    if (!task) {
      await this.host.sendOutput(callId, {
        status: 'not_active',
        task_id: target.id,
        message: 'This work had already ended, so it cannot be cancelled now.',
      }, turnId, null, responseOptions)
      return
    }
    await this.host.sendOutput(callId, task.status === 'cancelled' ? {
      status: task.status,
      task_id: task.id,
      ...(task.seriesId ? { series_id: task.seriesId } : {}),
      message: 'This work is cancelled.',
    } : failure(
      'work_cancellation_failed',
      task.error || 'This work could not be cancelled.',
    ), turnId, task.id, responseOptions)
  }

  async getAgentTaskStatus(callId, turnId, args) {
    if (args.list_all === true) {
      // Do not filter by sessionId: when the user asks about a report from
      // last week the session is already new, and filtering would make older
      // work impossible to find.
      const tasks = this.host.taskOperations.list({
        ownerId: this.host.ownerId,
      }).slice(0, 20).map(task => ({
        task_id: task.id,
        status: task.status,
        kind: task.kind,
        ...(task.seriesId ? { series_id: task.seriesId } : {}),
        objective: String(task.objective || '').slice(0, 300),
        execute_at: task.schedule?.at
          ? new Date(task.schedule.at).toISOString()
          : null,
        recurrence: task.schedule?.recurrence || null,
      }))
      await this.host.sendOutput(callId, {
        status: tasks.length ? 'ok' : 'empty',
        count: tasks.length,
        tasks,
        message: STATUS_RESULT_MESSAGE,
      }, turnId)
      return
    }
    const requestedTaskId = String(args.task_id || '').trim()
    const sessionTasks = this.host.taskOperations.list({
      ownerId: this.host.ownerId,
      sessionId: this.host.sessionId,
    })
    const task = requestedTaskId
      ? this.host.taskOperations.get(requestedTaskId, { ownerId: this.host.ownerId })
      : sessionTasks.find(item => [
          'scheduled',
          'queued',
          'running',
          'delegated',
          'finalizing',
        ].includes(item.status)) || sessionTasks[0]
    if (!task) {
      await this.host.sendOutput(callId, {
        status: 'not_found',
        message: 'There is no background work to report on yet.',
      }, turnId)
      return
    }
    const consumesTaskNotification = (
      ['completed', 'failed'].includes(task.status)
      && ['pending', 'delivering'].includes(task.notificationStatus)
    )
    await this.host.sendOutput(callId, {
      status: 'ok',
      task_id: task.id,
      task_status: task.status,
      objective: task.objective.slice(0, 300),
      elapsed_ms: task.elapsedMs,
      delegation: task.delegation
        ? {
            status: task.delegation.status,
            title: task.delegation.title,
          }
        : null,
      authorization_pending: task.authorization?.status === 'pending',
      recent_updates: recentTaskUpdates(task.activity),
      ...(task.updates?.length ? { instruction_updates: task.updates.slice(-5) } : {}),
      latest_update: task.message
        ? String(task.message).slice(0, 1_000)
        : null,
      artifacts: (task.artifacts || []).slice(-8).map(artifact => ({
        artifact_id: artifact.artifactId,
        name: artifact.name || null,
        description: artifact.description || null,
      })),
      result: task.status === 'completed'
        ? String(task.result || '').slice(0, 500)
        : null,
      error: ['failed', 'cancelled'].includes(task.status)
        ? task.error
        : null,
      message: STATUS_RESULT_MESSAGE,
    }, turnId, task.id, {
      ...(consumesTaskNotification
        ? { responseContext: { consumesTaskNotification: true } }
        : {}),
    })
  }
}
