const HOOK_NAME = "opencode-orchestrator:todo-continuation"
const SKIP_AGENTS = new Set(["compaction", "plan"])
const INCOMPLETE_STATUSES = new Set(["pending", "in_progress"])
const QUESTION_TOOLS = new Set(["question", "ask_user_question", "askuserquestion"])
const COUNTDOWN_MS = 2000
const COOLDOWN_MS = 5000
const ABORT_WINDOW_MS = 3000
const MAX_STAGNATION_COUNT = 3
const MAX_FAILURES = 5

function dataOf(response, fallback) {
  if (Array.isArray(response)) return response
  if (Array.isArray(response?.data)) return response.data
  return fallback
}

function sessionIDFromEvent(event) {
  const props = event?.properties
  return props?.sessionID ?? props?.info?.id ?? props?.message?.sessionID ?? props?.session?.id
}

function messageSessionID(props) {
  return props?.sessionID ?? props?.info?.sessionID ?? props?.message?.sessionID ?? props?.part?.sessionID
}

function messageRole(message) {
  return message?.info?.role ?? message?.role ?? message?.type
}

function isInternalText(text) {
  return typeof text === "string" && text.includes("[SYSTEM: TODO CONTINUATION]")
}

function isInternalUserMessage(message) {
  if (message?.type === "synthetic") return true
  if (isInternalText(message?.text)) return true
  const parts = Array.isArray(message?.parts) ? message.parts : Array.isArray(message?.content) ? message.content : []
  return parts.some((part) => isInternalText(part?.text))
}

function partsOf(message) {
  if (Array.isArray(message?.parts)) return message.parts
  if (Array.isArray(message?.content)) return message.content
  return []
}

function toolName(part) {
  return part?.name ?? part?.tool ?? part?.toolName
}

function toolStatus(part) {
  return part?.state?.status ?? part?.status
}

function hasUnansweredQuestion(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = messageRole(message)
    if (role === "user") {
      if (isInternalUserMessage(message)) continue
      return false
    }
    if (role !== "assistant") continue
    return partsOf(message).some((part) => {
      const name = toolName(part)
      return QUESTION_TOOLS.has(String(name ?? "").toLowerCase()) && toolStatus(part) !== "completed"
    })
  }
  return false
}

function hasUnresolvedTool(message) {
  return partsOf(message).some((part) => {
    if (part?.type !== "tool" && part?.type !== "tool_use" && part?.type !== "tool-invocation") return false
    return !["completed", "error"].includes(toolStatus(part))
  })
}

function hasAssistantText(message) {
  return partsOf(message).some((part) => typeof part?.text === "string" && part.text.trim().length > 0)
}

function latestAssistantBlocksInternalPrompt(messages) {
  let sawAssistantAfterLatestUser = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = messageRole(message)
    if (role === "assistant") {
      sawAssistantAfterLatestUser = true
      if (hasUnansweredQuestion([message])) return true
      if (message.finish === "tool-calls") return hasUnresolvedTool(message)
      if (hasUnresolvedTool(message)) return true
      if (message.error) return false
      if (message.time?.completed || message.completed || message.finish === true) return false
      if (message.finish === undefined || message.finish === "unknown") return !hasAssistantText(message)
      return false
    }
    if (role === "user") {
      if (isInternalUserMessage(message)) return !sawAssistantAfterLatestUser
      return false
    }
  }
  return false
}

function getLatestAgent(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.agent) return message.agent
    if (message?.info?.agent) return message.info.agent
  }
  return undefined
}

function incompleteTodos(todos) {
  return todos.filter((todo) => INCOMPLETE_STATUSES.has(String(todo?.status ?? "")))
}

function todoSnapshot(todos) {
  return todos
    .map((todo) => `${todo?.id ?? todo?.content ?? "unknown"}=${["completed", "cancelled", "blocked", "deleted"].includes(todo?.status) ? todo.status : "open"}`)
    .sort()
    .join("|")
}

function continuationPrompt(remaining, total) {
  const todoList = remaining.map((todo) => `- [${todo.status}] ${todo.content}`).join("\n")
  return `[SYSTEM: TODO CONTINUATION]

Incomplete todos remain. Continue working on the next pending or in_progress todo now.

Rules:
- Proceed without asking for permission unless a tool/user confirmation is genuinely required.
- Keep OpenCode todos synced with the user's goal.
- Updating the todo list is not work completion. After any todo update, immediately execute the next concrete action in the same turn.
- If the next todo requires delegation, call the Task tool now. If it requires local verification, run the verification command now. Do not only rewrite todos and stop.
- Before doing new work, update the todo list if it no longer matches the current goal, then continue with the actual work immediately.
- Mark exactly one active task as in_progress while working.
- Mark each task completed only after the required work and verification are actually done.
- If a task is impossible, stale, or blocked, update its status instead of leaving it pending forever.
- Do not stop while actionable todos remain.

Status: ${total - remaining.length}/${total} completed, ${remaining.length} remaining.

Remaining todos:
${todoList}`
}

function createState() {
  return {
    countdown: undefined,
    inFlight: false,
    lastInjectedAt: 0,
    abortDetectedAt: undefined,
    wasCancelled: false,
    lastIncompleteCount: undefined,
    lastSnapshot: undefined,
    awaitingProgressCheck: false,
    stagnationCount: 0,
    failures: 0,
  }
}

const server = async ({ client, directory }) => {
  const states = new Map()
  const log = (message, details) => console.error(`[${HOOK_NAME}] ${message}${details ? ` ${JSON.stringify(details)}` : ""}`)
  const stateFor = (sessionID) => {
    const existing = states.get(sessionID)
    if (existing) return existing
    const created = createState()
    states.set(sessionID, created)
    return created
  }
  const cancelCountdown = (sessionID) => {
    const state = states.get(sessionID)
    if (!state?.countdown) return
    clearTimeout(state.countdown)
    state.countdown = undefined
    state.inFlight = false
  }
  const inject = async (sessionID, remaining, total) => {
    const state = stateFor(sessionID)
    if (state.wasCancelled) return
    state.inFlight = true
    try {
      await client.session.promptAsync({
        sessionID,
        directory,
        parts: [{ type: "text", text: continuationPrompt(remaining, total) }],
      })
      state.lastInjectedAt = Date.now()
      state.awaitingProgressCheck = true
      state.failures = 0
      log("continuation injected", { sessionID, remaining: remaining.length })
    } catch (error) {
      state.failures += 1
      log("continuation injection failed", { sessionID, error: String(error) })
    } finally {
      state.inFlight = false
      state.countdown = undefined
    }
  }

  return {
    event: async ({ event }) => {
      const sessionID = sessionIDFromEvent(event)
      if (event.type === "session.deleted") {
        if (sessionID) {
          cancelCountdown(sessionID)
          states.delete(sessionID)
        }
        return
      }

      if (event.type === "session.error") {
        if (!sessionID) return
        const error = event.properties?.error
        const name = error?.name ?? error?.data?.name
        if (name === "MessageAbortedError" || name === "AbortError") {
          const state = stateFor(sessionID)
          state.wasCancelled = true
          state.abortDetectedAt = Date.now()
          cancelCountdown(sessionID)
        }
        return
      }

      if (event.type !== "session.idle") {
        const activeSessionID = messageSessionID(event.properties)
        if (activeSessionID) {
          const state = states.get(activeSessionID)
          if (state) {
            state.wasCancelled = false
            state.abortDetectedAt = undefined
          }
          cancelCountdown(activeSessionID)
        }
        return
      }

      if (!sessionID) return
      const state = stateFor(sessionID)
      if (state.inFlight || state.countdown) return
      if (state.wasCancelled) return
      if (state.failures >= MAX_FAILURES) return
      if (state.abortDetectedAt && Date.now() - state.abortDetectedAt < ABORT_WINDOW_MS) return
      if (Date.now() - state.lastInjectedAt < COOLDOWN_MS) return

      const messages = dataOf(await client.session.messages({ sessionID, directory, limit: 20 }), [])
      const agent = getLatestAgent(messages)
      if (agent && SKIP_AGENTS.has(String(agent).toLowerCase())) return
      if (hasUnansweredQuestion(messages)) return
      if (latestAssistantBlocksInternalPrompt(messages)) return

      const todos = dataOf(await client.session.todo({ sessionID, directory }), [])
      const remaining = incompleteTodos(todos)
      if (remaining.length === 0) {
        state.lastIncompleteCount = undefined
        state.lastSnapshot = undefined
        state.awaitingProgressCheck = false
        state.stagnationCount = 0
        return
      }

      const snapshot = todoSnapshot(todos)
      const progressed = state.lastIncompleteCount !== undefined && (remaining.length < state.lastIncompleteCount || snapshot !== state.lastSnapshot)
      if (progressed) {
        state.stagnationCount = 0
        state.awaitingProgressCheck = false
      } else if (state.awaitingProgressCheck) {
        state.stagnationCount += 1
        state.awaitingProgressCheck = false
      }
      state.lastIncompleteCount = remaining.length
      state.lastSnapshot = snapshot
      if (state.stagnationCount >= MAX_STAGNATION_COUNT) return

      state.countdown = setTimeout(() => {
        inject(sessionID, remaining, todos.length)
      }, COUNTDOWN_MS)
      if (typeof state.countdown?.unref === "function") state.countdown.unref()
      log("continuation countdown started", { sessionID, remaining: remaining.length })
    },
    dispose: async () => {
      for (const sessionID of states.keys()) cancelCountdown(sessionID)
      states.clear()
    },
  }
}

export default { id: "opencode-orchestrator-todo-continuation-hook", server }
