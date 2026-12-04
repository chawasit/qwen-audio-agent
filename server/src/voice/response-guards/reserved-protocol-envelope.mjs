// These envelopes are injected by Gateway-owned delivery paths. A model may
// consume them as context, but must never manufacture them as assistant output.
// Keep this list narrow: ordinary XML-like text is valid conversational content.
export const GATEWAY_RESERVED_ENVELOPES = Object.freeze([
  'gateway_system_event',
  'permission_request',
  'background_work_progress',
  'restored_context',
])

const RESERVED_ENVELOPE_PATTERN = new RegExp(
  `<\\/?(?:${GATEWAY_RESERVED_ENVELOPES.join('|')})(?:\\s|>)`,
  'i',
)

export function containsReservedProtocolEnvelope(content) {
  return RESERVED_ENVELOPE_PATTERN.test(String(content || ''))
}

export const reservedProtocolEnvelopeGuard = Object.freeze({
  id: 'reserved-protocol-envelope',
  instructions: [
    'You just output an internal event format that only the Gateway may provide. That content is invalid and does not state a real status or an authorisation request.',
    "Handle the user's current intent again: call the right registered tool when real execution is needed, otherwise answer naturally. Do not invent protocol tags, identifiers or execution status.",
  ].join(' '),
  matches({
    origin = 'model',
    failed = false,
    suppressed = false,
    transcript = '',
  } = {}) {
    if (origin !== 'model' || failed || suppressed) return false
    return containsReservedProtocolEnvelope(transcript)
  },
})
