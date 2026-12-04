import { canonicalScope, isDirectiveScope } from './scopes.mjs'

// These existing document notices carry context semantics, not template facts.
// The fork writes them in English. Documents stored before the fork still carry
// the upstream Chinese wording, so matching accepts both and rendering always
// emits the English notice.
export const OBSERVED_NOTICE = '<!-- The text below is inferred by system observation. It carries less authority than the explicit user requests above; where they conflict, the text above wins. -->'
export const TRUNCATED_NOTICE = '<!-- The content was too long and has been truncated; narrow the document before an exact edit. -->'
const LEGACY_OBSERVED_NOTICES = [
  '<!-- 以下为系统观察推断，权威低于上方用户明确要求；如与其冲突，以上方为准 -->',
]
const LEGACY_TRUNCATED_NOTICES = [
  '<!-- 内容过长，已截断；精确编辑前请缩小文档 -->',
]
const OBSERVED_NOTICES = new Set([OBSERVED_NOTICE, ...LEGACY_OBSERVED_NOTICES])

function trailingTruncationNotice(content) {
  return [TRUNCATED_NOTICE, ...LEGACY_TRUNCATED_NOTICES]
    .find(notice => content.endsWith(notice)) || ''
}

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim()
}

function visibleContent(document) {
  const content = String(document?.content || '').trim()
  if (document?.format === 'text') return content

  // A truncation can end inside an unfinished template comment. Detach the
  // appended notice first so clearing that comment cannot swallow the warning.
  const legacyNotice = trailingTruncationNotice(content)
  const body = legacyNotice
    ? content.slice(0, -legacyNotice.length)
    : content
  // Markdown template comments are editing guidance, not saved user facts.
  // Keep raw documents/revisions unchanged for the API and exact-edit tools.
  const visible = body.replace(/<!--[\s\S]*?(?:-->|$)/g, comment => (
    OBSERVED_NOTICES.has(comment) ? OBSERVED_NOTICE : ''
  )).trim()
  return [visible, legacyNotice ? TRUNCATED_NOTICE : ''].filter(Boolean).join('\n\n')
}

function userPreferencesSection(memories = []) {
  const document = memories.find(memory => (
    isDirectiveScope(clean(memory.scope))
  ))
  const content = visibleContent(document)
  if (!content) return ''
  const opening = document.revision
    ? `<user_preferences revision="${clean(document.revision)}">`
    : '<user_preferences>'
  return [
    opening,
    content,
    '</user_preferences>',
  ].join('\n')
}

function memorySection(memories = []) {
  const document = memories.find(memory => (
    canonicalScope(clean(memory.scope)) === 'memory'
  ))
  const content = visibleContent(document)
  if (!content) return ''
  const opening = document.revision
    ? `<user_memory revision="${clean(document.revision)}">`
    : '<user_memory>'
  return [
    opening,
    content,
    '</user_memory>',
  ].join('\n')
}

export function buildMemoryContext({ memories = [] } = {}) {
  return [userPreferencesSection(memories), memorySection(memories)].filter(Boolean).join('\n\n')
}
