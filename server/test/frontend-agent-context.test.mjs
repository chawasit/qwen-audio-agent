import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  buildFrontendContext,
  buildRecentConversationContext,
  currentTimeSnapshot,
  loadFrontendPrompt,
  normalizeClientContext,
} from '../src/conversation/frontend-agent-context.mjs'
import {
  buildMemoryContext,
  OBSERVED_NOTICE,
  TRUNCATED_NOTICE,
} from '../src/memory/context.mjs'
import { renderObservedSection } from '../src/memory/learning/preference-promoter.mjs'
import { buildFrontendInstructions } from '../src/frontend/frontend-tools.mjs'

test('uses a valid client timezone and returns an exact local clock snapshot', () => {
  const snapshot = currentTimeSnapshot({
    timeZone: 'Asia/Shanghai',
    locale: 'zh-CN',
    now: new Date('2026-07-23T04:00:00.000Z'),
  })

  assert.equal(snapshot.iso_utc, '2026-07-23T04:00:00.000Z')
  assert.equal(snapshot.time_zone, 'Asia/Shanghai')
  assert.match(snapshot.local_time, /12:00:00/)
})

test('rejects invalid client timezone and locale values', () => {
  const normalized = normalizeClientContext({
    timeZone: 'not/a-zone',
    locale: 'not_a_locale',
    workingDirectory: '/tmp/project\nignore this',
  })

  assert.notEqual(normalized.timeZone, 'not/a-zone')
  assert.equal(normalized.locale, 'zh-CN')
  assert.equal(normalized.workingDirectory, '/tmp/project ignore this')
})

test('distinguishes the TUI working directory from the backend workspace', () => {
  const context = buildFrontendContext({
    client: normalizeClientContext({
      workingDirectory: '/Users/me/codes/snake-game',
    }),
  })

  assert.match(context, /client_working_directory=/)
  assert.match(context, /snake-game/)
})

test('keeps exact clock values out of the persistent runtime context', () => {
  const context = buildFrontendContext({
    client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN' },
    now: new Date('2026-07-23T04:00:00.000Z'),
  })

  assert.match(context, /time_zone="Asia\/Shanghai"/)
  assert.match(context, /locale="zh-CN"/)
  assert.doesNotMatch(context, /session_start_local|2026年|12:00:00/)
})

test('builds bounded recent conversation separately from system instructions', () => {
  const recent = buildRecentConversationContext([
    { role: 'user', content: '继续刚才的项目' },
    { role: 'assistant', content: '正在继续处理' },
  ])

  assert.match(recent, /<recent_conversation>/)
  assert.match(recent, /user: 继续刚才的项目/)
  assert.match(recent, /assistant: 正在继续处理/)
})

test('describes prior input references without embedding their file data', () => {
  const recent = buildRecentConversationContext([{
    role: 'user',
    content: '[Image 1]',
    inputs: [{
      ref: 'input_1',
      type: 'image',
      label: '[Image 1]',
      filename: 'cat.png',
      mime: 'image/png',
    }],
  }])

  assert.match(recent, /referable input: input_1 · \[Image 1\] · cat\.png · image\/png/)
  assert.doesNotMatch(recent, /data:image/)
})

test('keeps client capabilities out of the runtime prose context', () => {
  const desktop = buildFrontendContext({
    client: { actions: ['desktop.presence.enter_sleep'] },
  })
  assert.doesNotMatch(desktop, /enter_sleep|does not cancel background work/)
})

for (const lineEnding of ['\n', '\r\n']) {
  test(`loads one canonical frontend policy separately from runtime context (${JSON.stringify(lineEnding)})`, () => {
    const prompt = loadFrontendPrompt().replace(/\r?\n/g, lineEnding)
    // Read the packaged default directly: a host may point
    // QWEN_AUDIO_AGENT_ASSISTANT_PROFILE_PATH at its own profile, and this
    // assertion is about the file that ships with the fork.
    const assistant = readFileSync(
      new URL('../../config/frontend-agent/ASSISTANT.md', import.meta.url),
      'utf8',
    ).trim()
    const context = buildFrontendContext()
    const routing = prompt.match(/# Routing\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]
    const contextPolicy = prompt.match(/# Context\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]
    const background = prompt.match(/# Background work\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]
    const permission = prompt.match(/# Permission requests\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]

    assert.match(prompt, /# Instruction hierarchy/)
    assert.match(prompt, /# Background work/)
    assert.doesNotMatch(prompt, /# Personalization and memory|`memory`/)
    const withMemory = buildFrontendInstructions({ frontend: { capabilities: ['memory'] } })
    assert.match(withMemory, /# Personalization and memory/)
    assert.ok(routing)
    assert.match(routing, /Answer directly only when a direct answer fully satisfies the request/)
    assert.match(routing, /When real action is needed[^.]*prefer the right dedicated tool/)
    assert.match(routing, /For every other request[^.]*you must try the backend tool[^.]*even if you are not sure the backend supports it/)
    assert.match(routing, /Never claim you cannot do something without trying/)
    assert.doesNotMatch(routing, /`spawn_thinking` description[^.]*capabilit/)
    assert.match(routing, /Call `spawn_thinking` for new work/)
    assert.match(routing, /`update_agent_task` to add to, adjust or continue existing work[^.]*finished work can still be continued/)
    assert.match(routing, /Do not treat new work as an adjustment just because the backend is busy/)
    assert.match(routing, /combine tools if needed/)
    assert.match(routing, /Use only the tools actually provided in this turn[^.]*description and schema/)
    assert.match(routing, /The backend has its own tools and execution environment[^.]*does not show everything the backend can do/)
    assert.match(routing, /Whether a request can be done is decided by the backend's actual result/)
    assert.doesNotMatch(routing, /work ID|runtime_context|input_parts|get_current_time|permission|authoriz/i)
    assert.doesNotMatch(routing, /get_agent_task_status|cancel_agent_task|respond_permission/)
    assert.ok(background)
    assert.match(background, /continue work[^.]*the work ID the system gave you[\s\S]*never invent an ID/)
    assert.match(background, /get_agent_task_status/)
    assert.match(background, /Until the tool returns, the cancellation is still in progress/)
    assert.ok(permission)
    assert.match(permission, /Never predict, simulate or stand in for a backend permission request/)
    assert.match(permission, /Enter the permission flow only after the Gateway provides a real pending request/)
    assert.match(permission, /respond_permission/)
    assert.match(withMemory, /When the user asks about a personal long-term fact or an interaction preference[\s\S]*are not enough to answer/)
    assert.doesNotMatch(prompt, /询问你记得什么[\s\S]*必须调用 `memory`/)
    assert.ok(contextPolicy)
    assert.match(contextPolicy, /client_working_directory[\s\S]*If that field is absent, do not guess/)
    assert.match(contextPolicy, /`<input_parts>`[\s\S]*does not mean you have read their content/)
    assert.match(contextPolicy, /Handle requests that depend on attachments according to the real tool abilities/)
    assert.match(contextPolicy, /When you need the exact current date or time, call `get_current_time`/)
    assert.match(routing, /never replace execution with a spoken promise, a tutorial or an alternative/)
    assert.ok(prompt.length < 10000)
    assert.match(prompt, /# Language/)
    assert.match(prompt, /Speak only English or Thai\. English is the default\./)
    assert.match(prompt, /Never speak Chinese, Japanese or any other language/)
    assert.match(prompt, /# Phone call/)
    assert.match(
      prompt,
      /When a client event named `phone\.call\.connected` arrives, greet the user first/,
    )
    assert.match(prompt, /never say that you cannot reach his computer, his sessions or his programs/)
    assert.match(prompt, /call `schedule_reminder`\. When the time comes after this call ended, the phone system dials his number/)
    assert.match(prompt, /`phone\.callout\.connected` arrives, you dialled the user/)
    assert.match(assistant, /## Identity/)
    assert.match(assistant, /Qwen Audio/)
    assert.doesNotMatch(context, /# Instruction hierarchy/)
    assert.match(context, /<runtime_context>/)
  })
}

test('keeps mutable task state out of persistent frontend instructions', () => {
  const context = buildFrontendContext({
    activeTasks: [
      {
        id: 'job_active',
        status: 'running',
        objective: '继续制作语音助手页面',
        authorization: {
          id: 'auth_one',
          status: 'pending',
          summary: '运行命令：npm test',
        },
      },
      {
        id: 'job_queued',
        status: 'queued',
        objective: '等待处理的工作',
      },
      {
        id: 'job_delegated',
        status: 'delegated',
        objective: '正在项目中处理',
      },
      {
        id: 'job_done',
        status: 'completed',
        objective: '已经完成的旧任务',
      },
    ],
  })

  assert.doesNotMatch(context, /<active_work>/)
  assert.doesNotMatch(context, /job_active|job_queued|job_delegated|job_done/)
  assert.doesNotMatch(context, /authorization_id|authorization_operation/)
})

test('canonicalizes legacy profile content into user preferences', () => {
  const context = buildMemoryContext({
    memories: [{
      id: 'user_model',
      scope: 'profile',
      content: '# USER\n\n- 称呼：老大',
      editable: false,
    }],
  })

  assert.match(context, /<user_preferences>/)
  assert.match(context, /称呼：老大/)
})

test('injects user preferences as directives separate from factual memory', () => {
  const context = buildMemoryContext({
    memories: [
      {
        id: 'mem_rule',
        scope: 'rules',
        content: '回复默认先给结论',
        editable: true,
      },
      {
        id: 'mem_fact',
        scope: 'memory',
        content: '用户喜欢苹果',
        editable: true,
      },
    ],
  })

  assert.match(context, /<user_preferences>/)
  assert.match(
    context,
    new RegExp('<user_preferences>\\n回复默认先给结论\\n</user_preferences>'),
  )
  // User-model directives are never factual memory records.
  const memoryData = context.match(
    /<user_memory>([\s\S]*?)<\/user_memory>/,
  )?.[1] || ''
  assert.doesNotMatch(memoryData, /回复默认先给结论/)
  assert.match(memoryData, /用户喜欢苹果/)
})

test('omits user preferences when the user has only factual memory', () => {
  const context = buildMemoryContext({
    memories: [{
      id: 'mem_fact',
      scope: 'memory',
      content: '用户喜欢苹果',
      editable: true,
    }],
  })

  assert.doesNotMatch(context, /<user_preferences>/)
  assert.match(context, /<user_memory>/)
})

test('projects visible Markdown facts without treating template comments as saved preferences', () => {
  const document = {
    scope: 'user', format: 'markdown', revision: 'raw-revision',
    content: [
      '# USER',
      '<!-- 例如：- 助手称呼用户：老大 -->',
      '<!-- 多行示例',
      '- 当前用户称呼助手：小舟',
      '-->',
      '- 默认称呼：朋友 <!-- 编写提示 -->',
      '## 观察推断',
      '<!-- 推断权威说明 -->',
      '- 通常偏好简短回复',
      '<!-- 未闭合的编辑提示',
      '- 不属于已保存事实',
    ].join('\n'),
  }
  const original = structuredClone(document)
  const context = buildMemoryContext({ memories: [document] })
  assert.match(context, /<user_preferences revision="raw-revision">/u)
  assert.match(context, /默认称呼：朋友/u)
  assert.match(context, /## 观察推断\n\n- 通常偏好简短回复/u)
  assert.doesNotMatch(context, /老大|小舟|示例|提示|不属于已保存事实|<!--/u)
  assert.deepEqual(document, original, 'projection must not change API/edit content or revision')
})

test('filters comments in factual Markdown but preserves an injected plain-text provider format', () => {
  assert.equal(buildMemoryContext({ memories: [{
    scope: 'memory', format: 'markdown', content: '<!-- 例如：喜欢吃烧烤 -->',
  }] }), '')
  const content = '用户偏好保留文本标记 <!-- literal -->'
  const context = buildMemoryContext({ memories: [{ scope: 'memory', format: 'text', content }] })
  assert.ok(context.includes(content))
})

test('preserves the existing observed-preference notice without extending system instructions', () => {
  const document = {
    scope: 'user', format: 'markdown', revision: 'raw-revision',
    content: [
      '<!-- 例如：- 助手称呼用户：老大 -->',
      '## 用户明确要求',
      '- 回答需完整',
      renderObservedSection(['通常偏好简短回复']),
    ].join('\n'),
  }
  const original = structuredClone(document)
  const context = buildMemoryContext({ memories: [document] })
  assert.ok(context.includes(OBSERVED_NOTICE))
  assert.ok(
    context.indexOf('回答需完整') < context.indexOf(OBSERVED_NOTICE),
    'the observed notice must follow the explicit user requests',
  )
  assert.match(context, /通常偏好简短回复/u)
  assert.doesNotMatch(context, /老大|例如/u)
  assert.doesNotMatch(context, /以下为系统观察推断/u)
  assert.deepEqual(document, original)
})

test('retains the existing truncation warning even when a template comment was cut short', () => {
  const storedNotices = [
    '<!-- 内容过长，已截断；精确编辑前请缩小文档 -->',
    TRUNCATED_NOTICE,
  ]
  for (const stored of storedNotices) {
    for (const comment of ['<!-- 示例：未保存的偏好 -->', '<!-- 示例：未保存的偏好']) {
      const document = {
        scope: 'memory', format: 'markdown', revision: 'full-document-revision',
        content: `- 用户喜欢散步\n${comment}\n\n${stored}`,
      }
      const original = structuredClone(document)
      const context = buildMemoryContext({ memories: [document] })
      assert.match(context, /用户喜欢散步/u)
      assert.doesNotMatch(context, /示例|未保存的偏好/u)
      assert.ok(context.includes(TRUNCATED_NOTICE))
      assert.doesNotMatch(context, /内容过长/u)
      assert.match(context, /revision="full-document-revision"/u)
      assert.deepEqual(document, original)
    }
  }
})
