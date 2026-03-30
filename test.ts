/**
 * Manual test for the idle-debounce fix.
 *
 * Simulates the event sequences that triggered false "Done" notifications
 * on OpenCode v1.3.x and verifies the plugin behaves correctly.
 */

// Make isInCmux() return true so notify/log/clearStatus don't bail early
process.env.CMUX_WORKSPACE_ID = "test"

import plugin from "./src/index.ts"

// ─── Mocks ────────────────────────────────────────────────────────────────────

const fired: string[] = []

// Mock $ as a tagged template literal that captures the command string
const mockShell: any = (strings: TemplateStringsArray, ...values: any[]) => {
  const cmd = strings.reduce(
    (acc, str, i) =>
      acc + str + (i < values.length ? (Array.isArray(values[i]) ? values[i].join(" ") : String(values[i])) : ""),
    "",
  )
  fired.push(cmd.trim())
  return { quiet: () => ({ nothrow: () => Promise.resolve() }) }
}

// Mock client.session.get
const mockClient: any = {
  session: {
    get: async ({ path }: { path: { id: string } }) => ({
      data: { title: `Session ${path.id}`, parentID: undefined },
    }),
  },
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function makePlugin() {
  fired.length = 0
  return plugin({ client: mockClient, $: mockShell })
}

function makeStatusEvent(sessionID: string, type: "busy" | "idle") {
  return {
    event: {
      type: "session.status",
      properties: { sessionID, status: { type } },
    },
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

function doneNotifications() {
  return fired.filter((f) => f.includes("notify") && f.includes("Done"))
}

function assertNoNotify(label: string) {
  const notifies = doneNotifications()
  if (notifies.length > 0) {
    console.error(`\nFAIL [${label}]: unexpected Done notification fired:\n  ${notifies.join("\n  ")}`)
    process.exit(1)
  }
}

function assertNotified(label: string) {
  const notifies = doneNotifications()
  if (notifies.length === 0) {
    console.error(`\nFAIL [${label}]: expected Done notification but none fired.\nAll fired:\n  ${fired.join("\n  ")}`)
    process.exit(1)
  }
}

// ─── Tests ────────────────────────────────────────────────────────────────────

console.log("Running tests...\n")

// ── Test 1: idle → busy within 800ms → NO Done notification ─────────────────
{
  const handler = await makePlugin()
  await handler.event(makeStatusEvent("session-1", "idle"))
  assertNoNotify("T1: idle fires: no immediate Done")
  await sleep(200) // well within debounce window
  await handler.event(makeStatusEvent("session-1", "busy"))
  await sleep(1000) // wait past original timer deadline
  assertNoNotify("T1: idle→busy within window: no Done should fire")
  console.log("PASS  T1: idle→busy within 800ms cancels Done notification")
}

// ── Test 2: idle with no following busy → Done fires after debounce ──────────
{
  const handler = await makePlugin()
  await handler.event(makeStatusEvent("session-2", "idle"))
  assertNoNotify("T2: no immediate Done on idle")
  await sleep(900) // past the 800ms debounce
  assertNotified("T2: Done should fire after 800ms with no busy")
  console.log("PASS  T2: idle with no busy fires Done after 800ms")
}

// ── Test 3: rapid idle/busy flickers → exactly one Done at the end ───────────
{
  const handler = await makePlugin()

  // Simulate inter-tool-call idle flickers (the regression pattern)
  await handler.event(makeStatusEvent("session-3", "busy"))
  await sleep(50)
  await handler.event(makeStatusEvent("session-3", "idle")) // flicker 1
  await sleep(100)
  await handler.event(makeStatusEvent("session-3", "busy"))
  await sleep(50)
  await handler.event(makeStatusEvent("session-3", "idle")) // flicker 2
  await sleep(100)
  await handler.event(makeStatusEvent("session-3", "busy"))
  await sleep(50)
  await handler.event(makeStatusEvent("session-3", "idle")) // final idle

  assertNoNotify("T3: no premature Done during rapid idle/busy cycle")

  await sleep(900) // let final timer expire
  assertNotified("T3: Done fires exactly once after final idle")

  const count = doneNotifications().length
  if (count !== 1) {
    console.error(`\nFAIL T3: expected exactly 1 Done, got ${count}`)
    process.exit(1)
  }
  console.log("PASS  T3: rapid idle/busy cycle fires exactly one Done at the end")
}

// ── Test 4: parallel sessions — independent timers ───────────────────────────
{
  const handler = await makePlugin()

  await handler.event(makeStatusEvent("session-A", "idle"))
  await sleep(200)
  await handler.event(makeStatusEvent("session-B", "idle"))
  await sleep(200)

  // Cancel A — B should still complete
  await handler.event(makeStatusEvent("session-A", "busy"))

  await sleep(700) // 200+700=900ms from B's idle — B's timer should have fired
  const notifies = doneNotifications()
  if (notifies.length !== 1) {
    console.error(`\nFAIL T4: expected 1 Done (B only), got ${notifies.length}:\n  ${notifies.join("\n  ")}`)
    process.exit(1)
  }
  if (!notifies[0].includes("session-B")) {
    console.error(`\nFAIL T4: expected Done for session-B, got: ${notifies[0]}`)
    process.exit(1)
  }
  console.log("PASS  T4: parallel sessions — only session-B fires, session-A cancelled")
}

// ── Test 5: session.error clears pending timer — no Done after error ──────────
{
  const handler = await makePlugin()
  await handler.event(makeStatusEvent("session-5", "idle"))
  await sleep(100) // timer ticking...
  await handler.event({
    event: {
      type: "session.error",
      properties: { sessionID: "session-5" },
    },
  })
  await sleep(900) // past where Done would have fired
  assertNoNotify("T5: session.error clears pending timer")
  console.log("PASS  T5: session.error cancels pending Done timer")
}

console.log("\nAll 5 tests passed.")
