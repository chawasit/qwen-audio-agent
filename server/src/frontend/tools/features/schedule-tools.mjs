import { normalizeRecurrence } from '../../../task/recurrence.mjs'
import { toolFailure } from '../tool-result.mjs'

export const SCHEDULE_REMINDER_TOOL_NAME = 'schedule_reminder'

const scheduleReminderTool = {
  type: 'function',
  function: {
    name: SCHEDULE_REMINDER_TOOL_NAME,
    description: 'Create a reminder or a background task that fires later. Do not use it just to record list items. Call get_current_time first to fix the current time, then work out the trigger time.',
    parameters: {
      type: 'object',
      properties: {
        execute_at: {
          type: 'string',
          description: 'The trigger time, worked out in the user local time zone, as an ISO 8601 timestamp with its time zone offset.',
        },
        reminder: {
          type: 'string',
          description: 'The reminder text or the task description. Keep what the user wants to be reminded of or executed exactly.',
        },
        type: {
          type: 'string',
          enum: ['reminder', 'task'],
          description: 'reminder = read the text out when it fires (default); task = the background agent runs it when it fires and the result is read out, which needs a configured background. Use reminder when the user only wants a reminder; use task when the user wants something done and then reported.',
        },
        recurrence: {
          type: 'string',
          enum: ['once', 'daily', 'weekly', 'weekdays'],
          description: 'Repetition pattern, default once; daily = every day, weekly = every week, weekdays = Monday to Friday. A recurring reminder keeps its local time in the client time zone.',
        },
      },
      required: ['execute_at', 'reminder'],
      additionalProperties: false,
    },
  },
}

export const scheduleToolEntries = [
  { definition: scheduleReminderTool },
]

const reminderOnlyTool = {
  ...scheduleReminderTool,
  function: {
    ...scheduleReminderTool.function,
    description: 'Create a reminder that fires later. It runs no background task. Call get_current_time first to fix the current time, then work out the trigger time.',
    parameters: {
      ...scheduleReminderTool.function.parameters,
      properties: {
        ...scheduleReminderTool.function.parameters.properties,
        type: {
          type: 'string',
          enum: ['reminder'],
          description: 'Read the reminder text out when it fires (default). It runs no background task.',
        },
      },
    },
  },
}

export function scheduleToolForContext(context) {
  return context?.frontend?.backendConfigured === false
    ? reminderOnlyTool
    : scheduleReminderTool
}

async function scheduleReminder(runtime, callId, turnId, args) {
  const executeAt = Date.parse(args.execute_at)
  if (!executeAt || executeAt <= Date.now()) {
    await runtime.sendOutput(callId, {
      status: 'error',
      error: true,
      error_code: 'invalid_time',
      user_message: 'The trigger time is invalid or already past. Use a time in the future.',
    }, turnId)
    return
  }

  const type = args.type === 'task' ? 'task' : 'reminder'
  if (type === 'task' && runtime.backendAvailability?.snapshot()?.configured === false) {
    await runtime.sendOutput(callId, toolFailure(
      'backend_unavailable',
      'No background agent is configured, so a scheduled task cannot be created; a reminder that is read out when it fires still works.',
    ), turnId)
    return
  }
  const recurrence = normalizeRecurrence(args.recurrence)
  const runner = type === 'task'
    ? (objective, context) => runtime.taskOperations.runScheduled(objective, context)
    : null

  const task = runtime.taskManager.createScheduled({
    objective: args.reminder,
    ownerId: runtime.ownerId,
    sessionId: runtime.sessionId,
    turnId,
    schedule: {
      at: executeAt,
      recurrence,
      ...(recurrence === 'once'
        ? {}
        : { timeZone: runtime.getClientContext()?.timeZone }),
    },
    type,
    runner,
  })

  await runtime.sendOutput(callId, {
    status: 'scheduled',
    task_id: task.id,
    execute_at: args.execute_at,
    type,
    recurrence,
    ...(task.seriesId ? { series_id: task.seriesId } : {}),
  }, turnId, task.id, {
    response: {
      instructions: [
        'Confirm in one natural sentence that the reminder is set, with the exact time and content.',
        'Do not call tools and do not repeat the confirmation.',
      ].join(' '),
    },
  })
}

export function scheduleToolHandlers(runtime) {
  return {
    [SCHEDULE_REMINDER_TOOL_NAME]: ({ callId, turnId, args }) => (
      scheduleReminder(runtime, callId, turnId, args)
    ),
  }
}
