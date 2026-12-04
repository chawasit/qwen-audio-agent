# Nia phone fork

## Why the fork exists

Upstream `qwen-audio-agent` writes everything the realtime model reads in
Chinese: the frontend policy prompt, the packaged assistant profile, the tool
schemas, the memory instruction block, and the tool receipts. The owner runs the
Gateway as "Nia", a Thai phone agent. With Chinese instructions around a Thai
call, the model drifted: it answered off-topic and once transcribed in Japanese.

The fork keeps the upstream architecture and rewrites the model-facing text in
English. `config/frontend-agent/PROMPT.md` carries the language policy: Thai or
English only, Thai by default, plus the phone-call rules.

## What changed

Model-facing text only. Tool names, tag names (`<user_memory>`,
`<permission_request>`, `<gateway_system_event>`, ...) and JSON schema
structure are unchanged.

| Area | Files |
|---|---|
| Response instructions for results, progress, speech, permission and input requests | `server/src/frontend/frontend-tools.mjs` |
| Tool schemas and tool receipts | `server/src/frontend/tools/spawn-thinking-tool.mjs`, `server/src/frontend/tools/features/*.mjs`, `server/src/frontend/tools/agent-task-runtime.mjs`, `server/src/frontend/tools/tool-call-handler.mjs`, `server/src/frontend/tools/client-tool-source.mjs` |
| Retrieved content notices | `server/src/frontend/retrieval/frontend-retrieval-runtime.mjs`, `server/src/frontend/retrieval/safe-url-fetcher.mjs`, `server/src/frontend/tools/mcp/frontend-mcp-client.mjs`, `server/src/frontend/tools/openapi/frontend-openapi-adapter.mjs` |
| Memory and knowledge | `server/src/memory/PROMPT.md`, `server/src/memory/tools.mjs`, `server/src/memory/context.mjs`, `server/src/memory/providers/markdown/context-store.mjs`, `server/src/knowledge/tools.mjs` |
| Injected context and events | `server/src/conversation/frontend-agent-context.mjs`, `server/src/delivery/gateway-system-event.mjs`, `server/src/client/client-event-router.mjs`, `server/src/client/client-command-runtime.mjs`, `server/src/voice/announcement/announcement-manager.mjs`, `server/src/voice/announcement/progress-announcement-manager.mjs`, `server/src/voice/realtime-task-presentation.mjs`, `server/src/voice/response-guards/reserved-protocol-envelope.mjs`, `server/src/voice/providers/doubao-seeduplex.mjs` |
| Work adjustment reasons | `server/src/orchestration/task-updates.mjs` |
| Packaged persona | `config/frontend-agent/ASSISTANT.md` |

Two notices in `server/src/memory/context.mjs` keep the upstream Chinese string
in a legacy list. Documents stored before the fork still contain it, so matching
accepts both wordings and rendering always emits the English notice.

Chinese that is not model-facing stayed: the secret-detection regexes in
`personal-tools.mjs` and `memory/tools.mjs` match Chinese secret words, the
internal error matcher in `agent-task-runtime.mjs` tests text from
`input-asset-registry.mjs`, and provider configuration errors, provider registry
messages, logs and the auxiliary model prompts (memory extractor, profile
observer, session summariser) are operator-facing or a different model.

## Rebasing on upstream

Expect conflicts in every file in the table above, plus
`config/frontend-agent/PROMPT.md` and `config/frontend-agent/ASSISTANT.md`.
Take upstream code and the fork English for the string, or take upstream
wholesale and re-apply the string when upstream also edits it.

Two couplings survive a rebase and are easy to break:

1. `agent-task-runtime.mjs` matches internal input-asset errors with the regex
   `/输入.*失效|输入引用|找不到或无权访问/`. Those errors come from
   `voice/input-asset-registry.mjs` and are still Chinese. If upstream moves or
   translates them, update the matcher in the same commit.
2. `memory/context.mjs` owns the two notices and exports `TRUNCATED_NOTICE`,
   which `memory/providers/markdown/context-store.mjs` imports.
   `memory/learning/preference-promoter.mjs` still writes its own Chinese
   observed notice; the render path normalises it, so do not delete the legacy
   list.

`config.assistantProfilePath` (host env
`QWEN_AUDIO_AGENT_ASSISTANT_PROFILE_PATH`) overrides the packaged profile. A
host profile is model-facing too: check it after a rebase. On the owner's
Windows machine
`C:\Users\zalzer\.config\qwaudio\ASSISTANT.md` still holds the old Chinese
default.

`normalizeClientContext` still falls back to locale `zh-CN` when a client sends
no locale, and that value reaches the model inside `<runtime_context>`. The
phone client should send `th-TH`.
