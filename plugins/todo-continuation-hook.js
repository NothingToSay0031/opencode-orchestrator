import { tool } from "@opencode-ai/plugin"
const fs = require("fs")
const path = require("path")

const HOOK_NAME = "opencode-orchestrator:todo-continuation"
const SKIP_AGENTS = new Set(["compaction", "plan"])
const INCOMPLETE_STATUSES = new Set(["pending", "in_progress"])
const QUESTION_TOOLS = new Set(["question", "ask_user_question", "askuserquestion"])
const COUNTDOWN_MS = 2000
const COOLDOWN_MS = 5000
const ABORT_WINDOW_MS = 3000
const MAX_STAGNATION_COUNT = 3
const MAX_FAILURES = 5

const GOAL_STATE_FILE = ".opencode/goal.local.md"
const MAX_GOAL_ITERATIONS = 100
const MAX_GOAL_STAGNATION = 3
const BLOCKED_THRESHOLD = 3
const DONE_TAG = /<promise>\s*DONE\s*<\/promise>/is
const BLOCKED_TAG = /<promise>\s*BLOCKED\s*<\/promise>/is

function dataOf(response, fallback) {
  if (Array.isArray(response)) return response
  if (Array.isArray(response?.data)) return response.data
  return fallback
}

function sessionIDFromEvent(event) {
  const props = event?.properties
  return props?.sessionID ?? props?.info?.id ?? props?.info?.sessionID ?? props?.message?.sessionID ?? props?.session?.id
}

function messageRole(message) {
  return message?.info?.role ?? message?.role ?? undefined
}

function isInternalText(text) {
  if (typeof text !== "string") return false
  return text.includes("[SYSTEM: TODO CONTINUATION]") || text.includes("[SYSTEM: GOAL CONTINUATION")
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
  return part?.tool
}

function toolStatus(part) {
  return part?.state?.status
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
    if (part?.type !== "tool") return false
    return !["completed", "error"].includes(toolStatus(part))
  })
}

function hasAssistantText(message) {
  return partsOf(message).some((part) => part?.type === "text" && typeof part?.text === "string" && part.text.trim().length > 0)
}

function latestAssistantBlocksInternalPrompt(messages) {
  let sawAssistantAfterLatestUser = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = messageRole(message)
    if (role === "assistant") {
      sawAssistantAfterLatestUser = true
      if (hasUnansweredQuestion([message])) return true
      const info = message.info ?? message
      if (info.finish === "tool-calls") return hasUnresolvedTool(message)
      if (hasUnresolvedTool(message)) return true
      if (info.error) return false
      if (info.time?.completed) return false
      if (info.finish === undefined || info.finish === "unknown") return !hasAssistantText(message)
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
    const agent = messages[index]?.info?.agent
    if (agent) return agent
  }
  for (let index = 0; index < messages.length; index++) {
    const agent = messages[index]?.info?.agent
    if (agent) return agent
  }
  return undefined
}

function getLatestModel(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const info = messages[index]?.info
    if (info?.providerID && info?.modelID) return { providerID: info.providerID, modelID: info.modelID }
    if (info?.model?.providerID && info?.model?.modelID) return { providerID: info.model.providerID, modelID: info.model.modelID }
  }
  for (let index = 0; index < messages.length; index++) {
    const info = messages[index]?.info
    if (info?.providerID && info?.modelID) return { providerID: info.providerID, modelID: info.modelID }
    if (info?.model?.providerID && info?.model?.modelID) return { providerID: info.model.providerID, modelID: info.model.modelID }
  }
  return undefined
}

function goalDefaultState() {
  return { active: false, iteration: 0, maxIterations: MAX_GOAL_ITERATIONS, stagnationCount: 0, blockedTurns: 0 }
}

function parseGoalState(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return goalDefaultState()
  const frontmatter = match[1]
  const state = goalDefaultState()
  for (const line of frontmatter.split(/\r?\n/)) {
    const colon = line.indexOf(":")
    if (colon < 0) continue
    const key = line.substring(0, colon).trim()
    const value = line.substring(colon + 1).trim()
    if (key === "active") state.active = value === "true"
    if (key === "iteration") state.iteration = parseInt(value) || 0
    if (key === "maxIterations") {
      const parsed = parseInt(value)
      state.maxIterations = isNaN(parsed) || parsed < 0 ? MAX_GOAL_ITERATIONS : parsed
    }
    if (key === "sessionId") state.sessionId = value || undefined
    if (key === "stagnationCount") state.stagnationCount = parseInt(value) || 0
    if (key === "blockedTurns") state.blockedTurns = parseInt(value) || 0
    if (key === "lastSnapshot") state.lastSnapshot = value || undefined
  }
  const body = content.slice(match[0].length).trim()
  if (body) state.objective = body
  return state
}

function serializeGoalState(state) {
  const lines = [
    "---",
    `active: ${state.active}`,
    `iteration: ${state.iteration}`,
    `maxIterations: ${state.maxIterations}`,
    `stagnationCount: ${state.stagnationCount}`,
    `blockedTurns: ${state.blockedTurns}`,
  ]
  if (state.sessionId) lines.push(`sessionId: ${state.sessionId}`)
  if (state.lastSnapshot) lines.push(`lastSnapshot: ${state.lastSnapshot}`)
  lines.push("---")
  if (state.objective) lines.push("", state.objective)
  return lines.join("\n")
}

function readGoalState(directory) {
  try {
    const file = path.join(directory, GOAL_STATE_FILE)
    if (fs.existsSync(file)) return parseGoalState(fs.readFileSync(file, "utf-8"))
  } catch (_) {}
  return goalDefaultState()
}

function writeGoalState(directory, state) {
  try {
    const file = path.join(directory, GOAL_STATE_FILE)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, serializeGoalState(state))
  } catch (e) {
    console.error(`[${HOOK_NAME}] writeGoalState failed`, String(e))
  }
}

function clearGoalState(directory) {
  try {
    const file = path.join(directory, GOAL_STATE_FILE)
    if (fs.existsSync(file)) fs.unlinkSync(file)
  } catch (_) {}
}

function startGoal(directory, objective, sessionID) {
  const state = goalDefaultState()
  state.active = true
  state.objective = objective
  state.sessionId = sessionID
  writeGoalState(directory, state)
  return state
}

function cancelGoal(directory) {
  const state = readGoalState(directory)
  if (!state.active) return undefined
  clearGoalState(directory)
  return state
}

function setTodoContinuation(directory, enabled) {
  const file = path.join(directory, ".opencode", "todo-continuation-off")
  try {
    if (enabled) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, "")
    }
  } catch (_) {}
}

function incompleteTodos(todos) {
  return todos.filter((todo) => INCOMPLETE_STATUSES.has(String(todo?.status ?? "")))
}

function todoSnapshot(todos) {
  return todos
    .map((todo) => `${todo?.id ?? todo?.content ?? "unknown"}=${todo?.status ?? "open"}`)
    .sort()
    .join("|")
}

function continuationPrompt(remaining, total) {
  const todoList = remaining.map((todo) => `- [${todo.status}] ${todo.content}`).join("\n")
  return `[SYSTEM: TODO CONTINUATION]

Incomplete todos remain. Continue working on the next pending or in_progress todo.

Rules:
- Keep todos synced with the user's actual goal. Todos done does not mean the user's intent is satisfied.
- Proceed without asking for permission unless a tool or user confirmation is required.
- After any todo update, take the next concrete action in the same turn. Todo updates alone are not work completion.
- If the next todo requires delegation, dispatch it. If it requires verification, run the command. Do not stop after updating todos.
- Update the todo list before new work when it no longer matches the current goal, then continue immediately.
- Exactly one task as in_progress at a time.
- Mark tasks completed only after the work and its verification are done.
- Update impossible, stale, or blocked tasks instead of leaving them pending.
- Do not stop while actionable todos remain.

Status: ${total - remaining.length}/${total} completed, ${remaining.length} remaining.

Remaining todos:
${todoList}`
}

function isGoalComplete(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messageRole(messages[index]) !== "assistant") continue
    const text = partsOf(messages[index])
      .filter((p) => p && p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n")
    if (text && DONE_TAG.test(text)) return true
    return false
  }
  return false
}

function isGoalBlocked(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messageRole(messages[index]) !== "assistant") continue
    const text = partsOf(messages[index])
      .filter((p) => p && p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n")
    if (text && BLOCKED_TAG.test(text)) return true
    return false
  }
  return false
}

function goalSnapshot(messages) {
  const lastAssistant = messages.filter((m) => messageRole(m) === "assistant").pop()
  if (!lastAssistant) return ""
  let hash = 0
  const raw = partsOf(lastAssistant)
    .map((p) => {
      if (!p) return "[null]"
      return p.type === "text" ? (p.text ?? "") : `[${p.type}]`
    })
    .join("|")
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash) + raw.charCodeAt(i)
    hash |= 0
  }
  return String(hash)
}

function goalContinuationPrompt(state) {
  return `[SYSTEM: GOAL CONTINUATION — ITERATION ${state.iteration}/${state.maxIterations}]

You are the Orchestrator supervisor. An active goal is in progress. Continue executing it.

<objective>
${state.objective || "(no objective recorded)"}
</objective>

SUPERVISOR PROTOCOL:
1. Frame: assess current state against objective. Identify remaining gaps.
2. Decompose: split remaining work into non-overlapping lanes.
3. Dispatch: delegate to specialist subagents.
4. Accept or Correct: compare results against acceptance criteria.
5. Verify: run checks to confirm completion.
6. Repeat until objective is fully satisfied.

RULES:
- This goal persists across turns. Do NOT shrink the objective to fit what's done.
- Do NOT substitute a narrower, safer, or easier solution.
- Temporary rough edges are acceptable only while moving toward the real end state.
- Completion requires the objective to be true AND verified against current state.

COMPLETION AUDIT:
- Derive concrete, verifiable requirements from the objective.
- For each requirement, inspect actual current-state evidence: files, test output, runtime behavior.
- Do NOT treat weak, indirect, or merely-consistent-with-completion evidence as proof.
- Only mark complete when every requirement is proven satisfied.

Use \`todowrite\` to track concrete next steps. Execute them. Update progress as you go.

STOP CONDITIONS:
- When the objective is fully and verifiably complete, output: <promise>DONE</promise>
- If truly blocked by the SAME external factor for ${BLOCKED_THRESHOLD} consecutive turns, output: <promise>BLOCKED</promise>
- Do NOT output DONE or BLOCKED unless the strict audit above is satisfied.`
}

function createState() {
  return {
    countdown: undefined,
    inFlight: false,
    lastInjectedAt: Date.now(),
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
  const log = () => {}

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
  }

  const shouldInject = (state) => {
    if (state.inFlight || state.countdown) return false
    if (state.failures >= MAX_FAILURES) return false
    if (state.abortDetectedAt && Date.now() - state.abortDetectedAt < ABORT_WINDOW_MS) return false
    if (Date.now() - state.lastInjectedAt < COOLDOWN_MS) return false
    return true
  }

  const inject = async (sessionID, remaining, total, agent, model) => {
    const state = stateFor(sessionID)
    if (state.wasCancelled || state.inFlight) return
    state.inFlight = true
    try {
      await client.session.promptAsync({
        path: { id: sessionID },
        query: { directory },
        body: {
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
          parts: [{ type: "text", text: continuationPrompt(remaining, total) }],
        },
      })
      state.lastInjectedAt = Date.now()
      state.awaitingProgressCheck = true
      state.failures = 0
      log("continuation injected", { sessionID, remaining: remaining.length, agent })
    } catch (error) {
      state.failures += 1
      log("continuation injection failed", { sessionID, error: String(error) })
    } finally {
      state.inFlight = false
      state.countdown = undefined
    }
  }

  const injectGoal = async (sessionID, goalState, agent, model) => {
    const state = stateFor(sessionID)
    if (state.wasCancelled || state.inFlight) return
    state.inFlight = true
    try {
      await client.session.promptAsync({
        path: { id: sessionID },
        query: { directory },
        body: {
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
          parts: [{ type: "text", text: goalContinuationPrompt(goalState) }],
        },
      })
      state.lastInjectedAt = Date.now()
      state.failures = 0
      log("goal continuation injected", { sessionID, iteration: goalState.iteration, agent })
    } catch (error) {
      state.failures += 1
      log("goal continuation injection failed", { sessionID, error: String(error) })
    } finally {
      state.inFlight = false
      state.countdown = undefined
    }
  }

  const handleGoalIdle = async (sessionID, messages, agent, model, state) => {
    const goalState = readGoalState(directory)
    if (!goalState.active) return "none"
    if (goalState.sessionId && goalState.sessionId !== sessionID) return "none"

    if (isGoalComplete(messages)) {
      clearGoalState(directory)
      log("goal complete", { sessionID })
      return "done"
    }

    if (isGoalBlocked(messages)) {
      goalState.blockedTurns = (goalState.blockedTurns || 0) + 1
      writeGoalState(directory, goalState)
      if (goalState.blockedTurns >= BLOCKED_THRESHOLD) {
        log("goal blocked threshold reached", { sessionID, blockedTurns: goalState.blockedTurns })
        goalState.active = false
        writeGoalState(directory, goalState)
        return "done"
      }
    } else {
      goalState.blockedTurns = 0
      writeGoalState(directory, goalState)
    }

    if (goalState.iteration >= goalState.maxIterations) {
      clearGoalState(directory)
      log("goal max iterations reached", { sessionID })
      return "done"
    }

    const snap = goalSnapshot(messages)
    if (snap && snap === goalState.lastSnapshot) {
      goalState.stagnationCount = (goalState.stagnationCount || 0) + 1
      writeGoalState(directory, goalState)
    } else {
      goalState.stagnationCount = 0
    }
    goalState.lastSnapshot = snap
    writeGoalState(directory, goalState)

    if (goalState.stagnationCount >= MAX_GOAL_STAGNATION) {
      log("goal stagnation", { sessionID })
      goalState.active = false
      writeGoalState(directory, goalState)
      return "done"
    }

    goalState.iteration += 1
    goalState.sessionId = sessionID
    writeGoalState(directory, goalState)

    state.countdown = setTimeout(() => {
      injectGoal(sessionID, goalState, agent, model)
    }, COUNTDOWN_MS)
    if (typeof state.countdown?.unref === "function") state.countdown.unref()
    log("goal countdown started", { sessionID, iteration: goalState.iteration })
    return "pending"
  }

  return {
    config: async (input) => {
      input.command = input.command ?? {}

      if (!input.command["goal"]) {
        input.command["goal"] = {
          description: "Start a persistent goal loop — auto-continues until complete or blocked",
          template: `Call the goal-start tool, then begin executing the objective. Follow the Orchestrator supervisor protocol. When complete output <promise>DONE</promise>. If blocked 3 consecutive turns output <promise>BLOCKED</promise>. Use todowrite. Do not shrink the objective.

Objective: $ARGUMENTS`,
          agent: "Orchestrator",
          subtask: false,
        }
      }

      if (!input.command["cancel-goal"]) {
        input.command["cancel-goal"] = {
          description: "Cancel the active goal loop",
          template: `Call the cancel-goal tool. Report the result to the user.`,
          agent: "Orchestrator",
          subtask: false,
        }
      }

      if (!input.command["todo-off"]) {
        input.command["todo-off"] = {
          description: "Disable todo continuation loop",
          template: `Call the todo-off tool. Report the result to the user.`,
          agent: "Orchestrator",
          subtask: false,
        }
      }

      if (!input.command["todo-on"]) {
        input.command["todo-on"] = {
          description: "Enable todo continuation loop",
          template: `Call the todo-on tool. Report the result to the user.`,
          agent: "Orchestrator",
          subtask: false,
        }
      }
    },

    "command.execute.before": async (input, output) => {
      const replaceParts = (...parts) => {
        output.parts.length = 0
        output.parts.push(...parts)
      }

      if (input.command === "goal") {
        const objective = input.arguments.trim()
        if (!objective) {
          replaceParts({ type: "text", text: "Usage: /goal <objective>" })
          return
        }
        cancelCountdown(input.sessionID)
        replaceParts({ type: "text", text: goalContinuationPrompt(startGoal(directory, objective, input.sessionID)) })
        return
      }

      if (input.command === "cancel-goal") {
        cancelCountdown(input.sessionID)
        const state = cancelGoal(directory)
        replaceParts({ type: "text", text: state ? `Goal cancelled after ${state.iteration} iteration(s).` : "No active goal to cancel." })
        return
      }

      if (input.command === "todo-off") {
        cancelCountdown(input.sessionID)
        setTodoContinuation(directory, false)
        replaceParts({ type: "text", text: "Todo continuation disabled." })
        return
      }

      if (input.command === "todo-on") {
        setTodoContinuation(directory, true)
        replaceParts({ type: "text", text: "Todo continuation enabled." })
      }
    },

    tool: {
      "goal-start": tool({
        description: "Write the goal state file to start a persistent goal loop",
        args: {
          objective: tool.schema.string().min(1).describe("The goal objective"),
        },
        async execute({ objective }, context) {
          cancelCountdown(context.sessionID)
          startGoal(directory, objective, context.sessionID)
          return `Goal started. Objective: ${objective}`
        },
      }),
      "cancel-goal": tool({
        description: "Cancel the active goal loop and delete its state file",
        args: {},
        async execute(_args, context) {
          cancelCountdown(context.sessionID)
          const state = cancelGoal(directory)
          return state ? `Goal cancelled after ${state.iteration} iteration(s).` : "No active goal to cancel."
        },
      }),
      "todo-off": tool({
        description: "Disable todo continuation by creating the marker file",
        args: {},
        async execute(_args, context) {
          try {
            cancelCountdown(context.sessionID)
            setTodoContinuation(directory, false)
            return "Todo continuation disabled."
          } catch (e) {
            return `Failed: ${e.message}`
          }
        },
      }),
      "todo-on": tool({
        description: "Enable todo continuation by removing the marker file",
        args: {},
        async execute() {
          try {
            setTodoContinuation(directory, true)
            return "Todo continuation enabled."
          } catch (e) {
            return `Failed: ${e.message}`
          }
        },
      }),
    },

    event: async ({ event }) => {
      const sessionID = sessionIDFromEvent(event)

      if (event.type === "session.deleted") {
        if (sessionID) {
          const state = states.get(sessionID)
          if (state) state.wasCancelled = true
          cancelCountdown(sessionID)
          states.delete(sessionID)
          const goalState = readGoalState(directory)
          if (goalState.sessionId === sessionID) {
            clearGoalState(directory)
          }
        }
        return
      }

      if (event.type === "session.error") {
        if (sessionID) {
          const error = event.properties?.error
          const name = error?.name ?? error?.data?.name
          if (name === "MessageAbortedError" || name === "AbortError") {
            const state = stateFor(sessionID)
            state.wasCancelled = true
            state.abortDetectedAt = Date.now()
            cancelCountdown(sessionID)
          }
          log("session error", { sessionID, name })
        }
        return
      }

      if (event.type !== "session.idle") {
        const activeSessionID = sessionIDFromEvent(event)
        if (activeSessionID) {
          cancelCountdown(activeSessionID)
        }
        return
      }

      if (!sessionID) return
      const state = stateFor(sessionID)
      if (!shouldInject(state)) return

      if (state.wasCancelled) {
        if (state.abortDetectedAt && Date.now() - state.abortDetectedAt < ABORT_WINDOW_MS) return
        state.wasCancelled = false
        state.abortDetectedAt = undefined
      }

      const messages = dataOf(await client.session.messages({ path: { id: sessionID }, query: { directory, limit: 20 } }), [])
      const agent = getLatestAgent(messages)
      const model = getLatestModel(messages)
      if (agent && SKIP_AGENTS.has(String(agent).toLowerCase())) return
      if (hasUnansweredQuestion(messages)) return
      if (latestAssistantBlocksInternalPrompt(messages)) return

      const goalResult = await handleGoalIdle(sessionID, messages, agent, model, state)
      if (goalResult === "pending") return
      if (goalResult === "done") {
        state.lastIncompleteCount = undefined
        state.lastSnapshot = undefined
        state.awaitingProgressCheck = false
        state.stagnationCount = 0
      }

      let todoDisabled = false
      try {
        todoDisabled = fs.existsSync(path.join(directory, ".opencode", "todo-continuation-off"))
      } catch (_) {}
      if (todoDisabled) return

      const todos = dataOf(await client.session.todo({ path: { id: sessionID }, query: { directory } }), [])
      const remaining = incompleteTodos(todos)
      if (remaining.length === 0) {
        state.lastIncompleteCount = undefined
        state.lastSnapshot = undefined
        state.awaitingProgressCheck = false
        state.stagnationCount = 0
        return
      }

      const todoSnap = todoSnapshot(todos)
      const progressed = state.lastIncompleteCount !== undefined && (remaining.length < state.lastIncompleteCount || todoSnap !== state.lastSnapshot)
      if (progressed) {
        state.stagnationCount = 0
        state.awaitingProgressCheck = false
      } else if (state.awaitingProgressCheck) {
        state.stagnationCount += 1
        state.awaitingProgressCheck = false
      }
      state.lastIncompleteCount = remaining.length
      state.lastSnapshot = todoSnap
      if (state.stagnationCount >= MAX_STAGNATION_COUNT) return

      state.countdown = setTimeout(() => {
        inject(sessionID, remaining, todos.length, agent, model)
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
