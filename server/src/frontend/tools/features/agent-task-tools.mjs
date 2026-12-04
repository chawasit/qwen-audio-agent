import { PERMISSION_DECISIONS } from '../../../../../shared/permission-decisions.mjs'
import {
  spawnThinkingTool,
} from '../spawn-thinking-tool.mjs'

export { SPAWN_THINKING_TOOL_NAME } from '../spawn-thinking-tool.mjs'
export const CANCEL_AGENT_TASK_TOOL_NAME = 'cancel_agent_task'
export const UPDATE_AGENT_TASK_TOOL_NAME = 'update_agent_task'
export const GET_AGENT_TASK_STATUS_TOOL_NAME = 'get_agent_task_status'
export const RESPOND_PERMISSION_TOOL_NAME = 'respond_permission'
export const PERMISSION_RESPONSE_CAPABILITY = 'permission.respond'

const cancelAgentTaskTool = {
  type: 'function',
  function: {
    name: CANCEL_AGENT_TASK_TOOL_NAME,
    description: 'Cancel asynchronous work, a scheduled task or a reminder that the user started earlier and that can still be cancelled. You can cancel one item, a whole recurring reminder series, or all work in the current session.',
    parameters: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'The task_id to cancel. Use only an ID the system returned and never invent one; omit it to cancel the most recent item in this voice session that can still be cancelled.',
        },
        series_id: {
          type: 'string',
          description: 'The series_id returned when a recurring reminder was created. Use it when the user asks to stop the whole recurring series; never invent it, and do not fill it in together with task_id.',
        },
        all: {
          type: 'boolean',
          description: 'Set to true only when the user explicitly asks to cancel all work, scheduled tasks and reminders in the current session; then do not fill in task_id or series_id.',
        },
      },
      additionalProperties: false,
    },
  },
}

const updateAgentTaskTool = {
  type: 'function',
  function: {
    name: UPDATE_AGENT_TASK_TOOL_NAME,
    description: 'Add a requirement to existing work, change its goal, or answer a follow-up question. It also starts follow-up work on a finished result, keeping the context of the original work.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The ID of the target work, as given by the system; when the reference is unclear, query or ask first and never invent an ID.' },
        instruction: { type: 'string', description: 'What the user adds or changes now, or the answer to a follow-up question.' },
        input_request_id: { type: 'string', description: 'When answering a follow-up question, use the ID from that request exactly, so an answer cannot land on a stale question. Leave it out for a normal adjustment.' },
        values: { type: 'object', description: 'Optional form answer. Its fields must come from the schema the background request provided.', additionalProperties: true },
        input_refs: spawnThinkingTool.function.parameters.properties.input_refs,
      },
      required: ['task_id', 'instruction'],
      additionalProperties: false,
    },
  },
}

const getAgentTaskStatusTool = {
  type: 'function',
  function: {
    name: GET_AGENT_TASK_STATUS_TOOL_NAME,
    description: 'Query the latest status and result of work, a scheduled task or a reminder that was already created, or list recent records to identify the target. It is not for recalling chat content.',
    parameters: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'The work ID the system returned, from the current conversation or from a tool result. Never invent one; when omitted, prefer the most recent item in this voice session that is still running, and otherwise the most recent item.',
        },
        list_all: {
          type: 'boolean',
          description: 'List up to 20 of the most recent records for the current user, including work, scheduled tasks and reminders from other sessions. Set it to true when you need the list or must identify the target; then do not fill in task_id.',
        },
      },
      additionalProperties: false,
    },
  },
}

const respondPermissionTool = {
  type: 'function',
  function: {
    name: RESPOND_PERMISSION_TOOL_NAME,
    description: 'Answer the permission request that is waiting for the user decision right now. Judge it from the action just proposed and from what the user said naturally this turn; ask first when the meaning is unclear. Never guess where the permission came from, never decide for the user, and never require a fixed phrase.',
    parameters: {
      type: 'object',
      properties: {
        permission_id: {
          type: 'string',
          description: 'You may omit it when only one request is pending; when several are, use the permission_id the Gateway provided exactly and never invent one.',
        },
        decision: {
          type: 'string',
          enum: PERMISSION_DECISIONS,
          description: 'task: allow the current task and its follow-up actions, for a normal yes; always: allow later permission requests for every task in this session automatically, choose it only when the user explicitly asks for that; reject: refuse the current action.',
        },
      },
      required: ['decision'],
      additionalProperties: false,
    },
  },
}

export const agentTaskToolEntries = [
  {
    definition: spawnThinkingTool,
    policy: { repeatHandling: 'handler' },
  },
  { definition: cancelAgentTaskTool },
  { definition: updateAgentTaskTool, policy: { repeatHandling: 'handler' } },
  { definition: getAgentTaskStatusTool },
  {
    definition: respondPermissionTool,
    policy: {
      requiredCapabilities: [PERMISSION_RESPONSE_CAPABILITY],
    },
  },
]

export function agentTaskToolHandlers(runtime) {
  return {
    spawn_thinking: context => runtime.executeSpawnThinkingToolCall(context),
    [UPDATE_AGENT_TASK_TOOL_NAME]: context => runtime.executeUpdateToolCall(context),
    [CANCEL_AGENT_TASK_TOOL_NAME]: context => runtime.executeCancelToolCall(context),
    [GET_AGENT_TASK_STATUS_TOOL_NAME]: context => runtime.executeStatusToolCall(context),
    [RESPOND_PERMISSION_TOOL_NAME]: context => runtime.respondPermission(context),
  }
}
