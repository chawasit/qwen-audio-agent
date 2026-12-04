import { MEMORY_DOCUMENTS, canonicalScope, isMemoryDocument } from './scopes.mjs'
import { toolFailure } from '../frontend/tools/tool-result.mjs'

export const MEMORY_TOOL_NAME = 'memory'
const SENSITIVE_MEMORY = /(?:pass(?:word)?|secret|api[_ -]?key|access[_ -]?token|credential|验证码|密码|密钥|令牌|\bsk-[a-z0-9_-]+)/i

const MEMORY_TOOL_DESCRIPTION = [
  'Read or edit the long-term personalisation preferences and stable facts of the current user. It is not a query over conversation history, work progress, named lists or library documents.',
  'When you are unsure what old content to change, read first, then edit with the exact original text.',
  'Never store passwords, secrets, one-time codes, tokens, payment information, ID numbers or sensitive exact addresses.',
].join('')

const memoryTool = {
  type: 'function',
  function: {
    name: MEMORY_TOOL_NAME,
    description: MEMORY_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'append', 'replace'],
          description: 'read reads the existing content; append adds one item; replace changes or deletes one item using the exact original text.',
        },
        document: {
          type: 'string',
          enum: [...MEMORY_DOCUMENTS, 'all'],
          description: 'user stores interaction preferences such as the form of address, the relationship, the name the assistant uses, the way of speaking and default behaviour; memory stores the long-term facts, interests and goals that help you understand the user. read may use all; append and replace must name user or memory.',
        },
        old_text: { type: 'string', description: 'For replace: the original text that appears exactly once in the relevant context you were given or that read returned.' },
        new_text: { type: 'string', description: 'For replace: the content after the change; an empty string deletes it.' },
        content: { type: 'string', description: 'For append: the concise, readable Markdown content to add.' },
        query: { type: 'string', description: 'Optional for read: a short natural-language question describing what to look for in long-term memory.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
}

export const memoryToolEntries = [{
  definition: memoryTool,
  policy: { requiredCapabilities: ['memory'] },
}]

async function executeMemoryToolCall(runtime, {
  callId,
  turnId,
  generation,
  args,
  event,
  callContext,
}) {
  const responseId = callContext.responseId || event.response_id || ''
  const deferred = runtime.beginDeferredToolResponse(responseId, {
    turnId,
    turnGeneration: generation,
  })
  try {
    await memory(runtime, callId, turnId, args, deferred
      ? { createResponse: false }
      : undefined)
  } catch (error) {
    await runtime.completeDeferredToolResponse(deferred, { failed: true })
    throw error
  }
  await runtime.completeDeferredToolResponse(deferred)
}

function notifyMemoryChanged(runtime) {
  try {
    runtime.onMemoryChanged()
  } catch {
    // Persistence succeeded even if a live prompt refresh did not.
  }
}

async function memory(runtime, callId, turnId, args, responseOptions) {
  const action = String(args.action || '').trim().toLowerCase()
  const document = canonicalScope(String(args.document || (action === 'read' ? 'all' : '')))
  const oldText = String(args.old_text || '')
  const newText = String(args.new_text || '')
  const hasNewText = Object.prototype.hasOwnProperty.call(args, 'new_text')
  const content = String(args.content || '').trim()
  const query = String(args.query || '').trim()
  const proposedContent = action === 'append' ? content : newText
  let output
  if (!runtime.memoryService) {
    output = toolFailure('memory_unavailable', 'The frontend memory feature is not available right now.')
  } else if (!['read', 'append', 'replace'].includes(action)) {
    output = toolFailure('invalid_memory_action', 'Could not recognise which memory action to run.')
  } else if (action === 'read') {
    const scope = document === 'all' ? null : document
    if (scope && !isMemoryDocument(scope)) {
      await runtime.sendOutput(callId, toolFailure(
        'invalid_memory_document',
        'Could not recognise the memory document to read.',
      ), turnId, null, responseOptions)
      return
    }
    try {
      const result = query && typeof runtime.memoryService.query === 'function'
        ? await runtime.memoryService.query(runtime.ownerId, query, {
            ...(scope ? { scope } : {}),
            limit: 8,
          }, {
            source: 'realtime-tool',
            sessionId: runtime.sessionId,
            turnId,
            traceId: callId,
          })
        : {
            memories: scope
              ? runtime.memoryService.list(runtime.ownerId, { scope })
              : runtime.memoryService.list(runtime.ownerId),
            context: '',
          }
      const memories = result.memories
      output = {
        status: memories.length || result.context ? 'ok' : 'not_found',
        count: memories.length,
        documents: memories,
        ...(result.context ? { context: result.context } : {}),
      }
    } catch {
      output = toolFailure(
        'memory_read_failed',
        'Memory could not be read right now. Try again later.',
        { retryable: true },
      )
    }
  } else if (!isMemoryDocument(document)) {
    output = toolFailure('invalid_memory_document', 'Writing memory must name user or memory.')
  } else if (action === 'append' && !content) {
    output = toolFailure('invalid_memory_edit', 'append needs an explicit content.')
  } else if (action === 'replace' && (!oldText || !hasNewText)) {
    output = toolFailure('invalid_memory_edit', 'replace needs an exact old_text and an explicit new_text.')
  } else if (SENSITIVE_MEMORY.test(proposedContent)) {
    output = toolFailure(
      'sensitive_memory',
      'For safety, passwords, secrets, one-time codes and tokens are not stored.',
      { status: 'rejected' },
    )
  } else {
    try {
      const change = {
        document,
        edits: action === 'replace' ? [{ old_text: oldText, new_text: newText }] : [],
        append: action === 'append' ? content : '',
      }
      const result = await runtime.memoryService.apply(runtime.ownerId, [change], {
        source: 'realtime-tool',
        sessionId: runtime.sessionId,
        turnId,
        traceId: callId,
      })
      if (result.changed) notifyMemoryChanged(runtime)
      output = {
        status: result.changed ? 'updated' : 'unchanged',
        changed: result.changed,
        documents: result.documents,
      }
    } catch (error) {
      if (['stale_document', 'edit_not_found', 'ambiguous_edit'].includes(error.code)) {
        output = toolFailure(
          error.code,
          'The memory document changed or the original text did not match exactly. Read it again before editing.',
          {
            retryable: true,
            documents: runtime.memoryService.list(runtime.ownerId),
          },
        )
      } else {
        output = toolFailure(
          'memory_write_failed',
          'Memory could not be changed right now. Try again later.',
          { retryable: true },
        )
      }
    }
  }
  await runtime.sendOutput(callId, output, turnId, null, responseOptions)
}

export function memoryToolHandlers(runtime) {
  return { [MEMORY_TOOL_NAME]: context => executeMemoryToolCall(runtime, context) }
}
