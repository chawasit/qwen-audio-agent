import {
  buildFrontendContext,
  loadFrontendPrompt,
  resolveAssistantProfile,
} from '../conversation/frontend-agent-context.mjs'
import { FrontendToolRegistry } from './tools/frontend-tool-registry.mjs'
import { optionalFrontendFeatures } from './optional-features.mjs'
import {
  spawnThinkingTool,
  withSpawnThinkingDescription,
} from './tools/spawn-thinking-tool.mjs'
import {
  agentTaskToolEntries,
  CANCEL_AGENT_TASK_TOOL_NAME,
  GET_AGENT_TASK_STATUS_TOOL_NAME,
  PERMISSION_RESPONSE_CAPABILITY,
  RESPOND_PERMISSION_TOOL_NAME,
  SPAWN_THINKING_TOOL_NAME,
  UPDATE_AGENT_TASK_TOOL_NAME,
} from './tools/features/agent-task-tools.mjs'
import {
  coreToolEntries,
  GET_CURRENT_TIME_TOOL_NAME,
} from './tools/features/core-tools.mjs'
import {
  NOTES_TOOL_NAME,
  personalToolEntries,
} from './tools/features/personal-tools.mjs'
import {
  FETCH_URL_TOOL_NAME,
  FRONTEND_RECALL_CAPABILITY,
  RECALL_TOOL_NAME,
  retrievalToolEntries,
  WEB_SEARCH_TOOL_NAME,
} from './tools/features/retrieval-tools.mjs'
import {
  scheduleToolEntries,
  scheduleToolForContext,
  SCHEDULE_REMINDER_TOOL_NAME,
} from './tools/features/schedule-tools.mjs'

export {
  CANCEL_AGENT_TASK_TOOL_NAME,
  FETCH_URL_TOOL_NAME,
  FRONTEND_RECALL_CAPABILITY,
  GET_AGENT_TASK_STATUS_TOOL_NAME,
  GET_CURRENT_TIME_TOOL_NAME,
  NOTES_TOOL_NAME,
  PERMISSION_RESPONSE_CAPABILITY,
  RECALL_TOOL_NAME,
  RESPOND_PERMISSION_TOOL_NAME,
  SCHEDULE_REMINDER_TOOL_NAME,
  SPAWN_THINKING_TOOL_NAME,
  UPDATE_AGENT_TASK_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
}

const featureEntries = [
  ...agentTaskToolEntries,
  ...scheduleToolEntries,
  ...coreToolEntries,
  ...personalToolEntries,
  ...retrievalToolEntries,
  ...optionalFrontendFeatures.flatMap(feature => feature.entries),
]
const entriesByName = new Map(featureEntries.map(entry => [
  entry.definition.function.name,
  entry,
]))
const toolOrder = [
  SPAWN_THINKING_TOOL_NAME,
  UPDATE_AGENT_TASK_TOOL_NAME,
  SCHEDULE_REMINDER_TOOL_NAME,
  CANCEL_AGENT_TASK_TOOL_NAME,
  GET_AGENT_TASK_STATUS_TOOL_NAME,
  GET_CURRENT_TIME_TOOL_NAME,
  NOTES_TOOL_NAME,
  RECALL_TOOL_NAME,
  RESPOND_PERMISSION_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  FETCH_URL_TOOL_NAME,
  ...optionalFrontendFeatures.flatMap(feature => (
    feature.entries.map(entry => entry.definition.function.name)
  )),
]

export const frontendToolRegistry = new FrontendToolRegistry(
  toolOrder.map(name => entriesByName.get(name)),
)

export const TOOLS = frontendToolRegistry.definitions()

function dynamicFrontendTools(agentContext = {}) {
  const configured = agentContext?.frontend?.tools
  if (!Array.isArray(configured)) return []
  const names = new Set(frontendToolRegistry.names())
  return configured.map(tool => {
    const name = String(tool?.function?.name || '').trim()
    if (!name || names.has(name)) {
      throw new Error(`Invalid or duplicate dynamic frontend tool: ${name || '(unnamed)'}`)
    }
    names.add(name)
    return tool
  })
}

export function frontendTools(agentContext = {}) {
  const spawnThinkingDescription = agentContext?.frontend?.spawnThinkingDescription
  const tools = frontendToolRegistry.definitions(agentContext).map(tool => {
    if (tool === spawnThinkingTool && spawnThinkingDescription) {
      return withSpawnThinkingDescription(spawnThinkingDescription)
    }
    if (tool.function.name === SCHEDULE_REMINDER_TOOL_NAME) {
      return scheduleToolForContext(agentContext)
    }
    return tool
  })
  const dynamic = dynamicFrontendTools(agentContext)
  if (dynamic.length) return [...tools, ...dynamic]
  return tools.length === TOOLS.length
    && tools.every((tool, index) => tool === TOOLS[index])
    ? TOOLS
    : tools
}

export const resultResponseInstructions = [
  'This is the final result of work submitted earlier, not a new request from the user.',
  'Treat the result as factual material and answer naturally in the current conversation; you may summarise, merge, follow on, or ask for the information you need, and avoid repeating what you already said.',
  'When the result context covers several items of work, cover the substance of every one of them; never report only one, and never let progress or status wording hide the work that actually finished.',
  'If the result asks a question, a choice, a confirmation, or extra information needed to continue, pass on only that need; the answer the user gives later continues the same work.',
  'Start with the actual result, the key finding, the blocker, or the needed question. Do not open with empty lead-ins such as "okay", "got it" or "the task is done".',
  'When the screen already shows the detailed result, say only the key points and where to look; do not read it out word for word.',
  'Do not read out protocol prefixes, fields, execution IDs, paths, URLs or long content that is not fit for speech.',
  'Do not call tools, do not add facts that are not in the event, and never present unfinished work as complete.',
].join(' ')

export const progressResponseInstructions = [
  'This is one interim update on work submitted earlier. It is not the final result and not a new request from the user.',
  'Pass on the current progress in one short spoken sentence; do not expand on the reasoning, and never present unfinished work as complete.',
  'Do not read out protocol tags, internal fields, execution IDs, paths, URLs or long content that is not fit for speech.',
  'Do not call tools and do not add facts that are not in the update.',
].join(' ')

export function speakResponseInstructions(content) {
  return `Pass the information below on in natural speech, keep the facts the same, and do not call tools:\n${content}`
}

export const permissionResponseInstructions = [
  'This is a permission request from the background agent.',
  'Explain the work that is about to run in short, natural words and ask the user whether to allow this task and its follow-up actions.',
  'Do not prescribe how the user should answer, and do not offer or require a fixed phrase.',
  'Do not call tools and do not read out internal fields; wait for the user to answer.',
].join(' ')

export const inputRequestResponseInstructions = [
  'This is a follow-up question from the same background work, asked so that work can continue. It is not the final result and not a new task.',
  'Pass the question on in short, natural words and wait for the user to answer; do not call spawn_thinking.',
  'After the user answers, call update_agent_task and hand the instruction and the input_request_id back to the same work.',
  'Do not read out protocol fields or work IDs, and never present work that is waiting for input as finished.',
  'The question is addressed to the user, not to you; never answer or approve for the user in the first person. Receiving the request is not consent from the user, so wait for the next real reply.',
  'If the content is an approval preview, pass on only the action proposed now and the impact the preview discloses, then ask whether to approve and stop outputting. Do not claim beforehand that this or a later action was submitted, is in progress, or is finished, do not append example answers, and above all never generate user words such as "I agree".',
  'Pass the user confirmation, refusal, or requested change on faithfully so the background work can handle it together with the original question; a delivered answer does not mean the action was approved or completed.',
].join(' ')

export function buildFrontendInstructions(agentContext = {}) {
  return [
    loadFrontendPrompt(),
    ...optionalFrontendFeatures.filter(feature => feature.entries.some(entry => (
      frontendToolRegistry.isEnabled(entry.definition.function.name, agentContext)
    ))).map(feature => feature.instructions).filter(Boolean),
    '# Assistant Profile',
    '<assistant_profile authority="persona_only">',
    resolveAssistantProfile(agentContext),
    '</assistant_profile>',
    ...optionalFrontendFeatures.map(feature => feature.context?.(agentContext)).filter(Boolean),
    buildFrontendContext(agentContext),
  ].join('\n\n')
}
