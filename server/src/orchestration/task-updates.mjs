import { isTaskTerminal, isUserWork } from '../task/task-state.mjs'
import { TaskDomainEvent } from '../task/task-events.mjs'

function fail(code, message) { throw Object.assign(new Error(message), { code }) }

/** Admission and durable intent only; adapters own delivery and execution strategies. */
export function updateTask(operations, { taskId, instruction, inputParts = [], submissionKey }, context) {
  const { taskManager: manager, backendRuntime: backend } = operations
  const visible = operations.get(taskId, context)
  if (!visible) fail('task_not_found', 'The requested work was not found.')
  const task = manager.tasks.get(visible.id)
  const text = String(instruction || '').trim()
  if (!text || text.length > 16_000) fail('invalid_instruction', 'The adjustment must not be empty or longer than 16000 characters.')
  if (!isUserWork(task) || task.kind !== 'work') fail('update_unsupported', 'This kind of work cannot be adjusted.')
  if (submissionKey && task.updates?.some(entry => entry.submissionKey === submissionKey)) {
    return { status: 'duplicate', taskId: task.id }
  }
  if (!backend?.canUpdate?.()) fail('update_unsupported', 'The current background does not support adjusting existing work.')
  if (task.status === 'cancelling') fail('task_cancelling', 'This work is being cancelled. Wait for it to end.')
  if (task.inputRequest?.status === 'pending') fail('input_response_required', 'Answer or refuse the current background question first.')
  if (task.status === 'finalizing') fail('update_busy', 'This work is assembling its final result. Continue in a moment.')
  if ((task.updates?.length || 0) >= 100) fail('update_limit', 'This work reached the limit on adjustment records.')
  const terminal = isTaskTerminal(task.status)
  if (!terminal && task.delegation && task.backendPhase !== 'active') {
    fail('update_unsupported', 'A restored delegated work cannot be adjusted yet, so the added requirement was not submitted.')
  }
  if (terminal && !task.backendContext) fail('context_unavailable', 'The original background context is unavailable, so the work cannot be redone automatically.')
  if (terminal && task.notificationStatus === 'delivering') fail('update_busy', 'The result of the last run is being delivered. Continue in a moment.')
  if (terminal && !task.terminalHandled && task.runner) fail('update_busy', 'The last run is still wrapping up. Continue in a moment.')
  if (!terminal && task.backendPhase === 'settled') fail('update_busy', 'The current execution is wrapping up. Continue in a moment.')

  let receipt
  const conversation = operations.conversationSnapshot?.(context)
  if (!terminal && task.status !== 'queued' && task.backendPhase === 'active') {
    receipt = backend.update(task.id, {
      instruction: text, inputParts, ...(conversation ? { conversation } : {}),
    }, { ownerId: task.ownerId })
  }
  const entry = {
    instruction: text, inputParts, submissionKey: submissionKey || null,
    createdAt: Date.now(), status: receipt ? 'pending' : 'queued',
    ...(conversation ? { conversation } : {}),
  }
  manager.recordUpdate(task, entry)
  // A changed requirement is not permission for newly introduced operations.
  operations.permissionPolicy?.tasks.delete(operations.permissionPolicy.taskKey(task))
  if (terminal) {
    // Continuation is adapter-owned, including completed delegated work. Capture
    // it before resume clears the previous execution's delegation state.
    manager.resume(task, operations.executionFor(task, {
      resumeContext: task.backendContext,
    }))
  }
  if (receipt) {
    Promise.resolve(receipt.completion).then(() => {
      entry.status = 'delivered'
      manager.emit(TaskDomainEvent.UPDATED, task)
    }, error => {
      entry.status = 'failed'
      entry.error = error.message
      manager.emit(TaskDomainEvent.UPDATED, task)
    })
  }
  return { status: 'accepted', taskId: task.id }
}

export function inputWithUpdates(task, input) {
  const queued = (task.updates || []).filter(entry => entry.status === 'queued')
  if (!queued.length) return input
  const instruction = [
    input.resumeContext ? `Continue the earlier work: ${task.objective}` : task.objective,
    'The user added these requirements later, in time order. When they conflict, the newer one wins:',
    ...queued.map(entry => entry.instruction),
  ].join('\n\n')
  const conversation = [input.conversation, ...queued.map(entry => entry.conversation)].flat().filter(Boolean)
  return { ...input, instruction,
    ...(conversation.length ? { conversation } : {}),
    inputParts: [
    ...(input.inputParts || []), ...queued.flatMap(entry => entry.inputParts || []),
  ] }
}
