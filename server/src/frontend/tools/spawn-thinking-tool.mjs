export const SPAWN_THINKING_TOOL_NAME = 'spawn_thinking'

export const spawnThinkingTool = {
  type: 'function',
  function: {
    name: SPAWN_THINKING_TOOL_NAME,
    // Customer customisation point: only the background agent capability
    // description changes here. The fixed calling rules live in PROMPT.md and
    // the parameter protocol is defined by the schema below.
    description: 'Start a new item of background work. The background agent handles the request with its own tools and execution environment. A new item never replaces or cancels work that already exists.',
    parameters: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'The request the user made now, with references resolved from context when needed; do not add requirements the user did not raise.',
        },
        input_refs: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 8,
          description: 'Fill in the matching input_N only when the task depends on an image or file an earlier turn marked as a referable input; input submitted this turn travels automatically. Omit it when there is no relevant input, and never invent a reference.',
        },
      },
      required: ['objective'],
      additionalProperties: false,
    },
  },
}

export function withSpawnThinkingDescription(description) {
  const customized = String(description || '').trim()
  if (!customized || customized === spawnThinkingTool.function.description) {
    return spawnThinkingTool
  }
  return {
    ...spawnThinkingTool,
    function: {
      ...spawnThinkingTool.function,
      description: customized,
    },
  }
}
