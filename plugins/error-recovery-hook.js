const HOOK_NAME = "opencode-orchestrator:error-recovery"
const ABORT_NAMES = new Set(["MessageAbortedError", "AbortError"])
const MAX_ERROR_INJECTIONS = 10
const COOLDOWN_MS = 30000

function createState() {
  return {
    errorInjections: 0,
    lastErrorInjection: 0,
    inFlight: false,
  }
}

function sessionIDFromEvent(event) {
  const props = event?.properties
  return props?.sessionID ?? props?.info?.id ?? props?.info?.sessionID ?? props?.message?.sessionID ?? props?.session?.id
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

  return {
    event: async ({ event }) => {
      if (event.type === "session.deleted") {
        const sessionID = sessionIDFromEvent(event)
        if (sessionID) states.delete(sessionID)
        return
      }

      if (event.type === "session.error") {
        const sessionID = sessionIDFromEvent(event)
        if (!sessionID) return

        const error = event.properties?.error
        const name = error?.name ?? error?.data?.name
        if (ABORT_NAMES.has(name)) return

        const state = stateFor(sessionID)
        if (state.inFlight) return
        if (state.errorInjections >= MAX_ERROR_INJECTIONS) return
        if (Date.now() - state.lastErrorInjection < COOLDOWN_MS) return

        state.inFlight = true
        state.lastErrorInjection = Date.now()
        try {
          await client.session.promptAsync({
            path: { id: sessionID },
            query: { directory },
            body: {
              parts: [{ type: "text", text: "[SYSTEM: ERROR RECOVERY]\n\nThe previous response encountered an error. Continue from where you left off without repeating completed work." }],
            },
          })
          state.errorInjections += 1
          log("error recovery injected", { sessionID, error: name, injections: state.errorInjections })
        } catch (injectError) {
          log("error recovery injection failed", { sessionID, error: String(injectError) })
        } finally {
          state.inFlight = false
        }
        return
      }

      if (event.type === "session.idle") {
        const sessionID = sessionIDFromEvent(event)
        if (sessionID) {
          const state = states.get(sessionID)
          if (state) state.errorInjections = 0
        }
      }
    },

    dispose: async () => {
      states.clear()
    },
  }
}

export default { id: "opencode-orchestrator-error-recovery-hook", server }
