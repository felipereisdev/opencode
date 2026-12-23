export * as BoardAgentsPlugin from "./board.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Permission } from "@opencode/schema/permission"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Task } from "../task.js"
import * as Prompts from "../task/prompts.js"

const deny = (action: string, resource = "*"): Permission.Rule => ({ action, resource, effect: "deny" })
const allow = (action: string, resource = "*"): Permission.Rule => ({ action, resource, effect: "allow" })

/** Board tools no role needs: only the person creates, edits, starts and deletes tasks. */
const BOARD_WRITES = [
  "board_task_create",
  "board_task_update",
  "board_task_start",
  "board_task_delete",
  "board_comment_update",
  "board_comment_delete",
  "board_attachment_remove",
].map((tool) => deny(tool))

/**
 * A role never starts another board role. The person's `question` tool is hidden from every board agent (see
 * `BoardOrchestratorTools.hidden`): a run is unattended, so doubts go to `jev_ask` or become recorded assumptions.
 */
const UNATTENDED = [deny("subagent", "board-*"), ...BOARD_WRITES]

/** Read-only roles: no file edits, no files saved from the task, and only the search subagent. */
const READ_ONLY = [deny("edit"), deny("board_attachment_save"), deny("subagent"), allow("subagent", "explore")]

/**
 * The board's agents. `board-orchestrator` runs a task's one Session and delegates each role to its subagent; it
 * never edits files. The roles are subagents with today's stage prompts as their instructions. All are hidden: only
 * the board starts them, and they stay out of the agent picker and of other Sessions' subagent lists.
 */
export const Plugin = define({
  id: "opencode.board",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.agent.transform((editor) => {
      editor.update(Task.ORCHESTRATOR, (item) => {
        item.name = Agent.Name.make("Board orchestrator")
        item.description =
          "Runs one board task from plan to pull request, delegating each role to the board's subagents."
        item.mode = "primary"
        item.hidden = true
        item.instructions = Prompts.ORCHESTRATOR
        item.permissions.push(
          ...UNATTENDED,
          deny("edit"),
          deny("board_attachment_save"),
          deny("subagent"),
          ...Object.values(Task.ROLE_AGENTS).map((role) => allow("subagent", role)),
          allow("subagent", "explore"),
        )
      })

      editor.update(Task.DIRECT, (item) => {
        item.name = Agent.Name.make("Board direct")
        item.description = "Solves one board task directly, without the plan, review and QA stages."
        item.mode = "primary"
        item.hidden = true
        item.instructions = Prompts.DIRECT
        item.permissions.push(...UNATTENDED, deny("subagent"), allow("subagent", "explore"))
      })

      editor.update(Task.ROLE_AGENTS.plan, (item) => {
        item.name = Agent.Name.make("Board planner")
        item.description = "Investigates the repository read-only and writes a board task's plan."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = Prompts.PLANNER
        item.permissions.push(...UNATTENDED, ...READ_ONLY)
      })

      editor.update(Task.ROLE_AGENTS.implement, (item) => {
        item.name = Agent.Name.make("Board implementer")
        item.description =
          "Implements one subtask of a board task, or its direct plan, or a review's fixes, test first."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = Prompts.IMPLEMENTER
        item.permissions.push(...UNATTENDED)
      })

      editor.update(Task.ROLE_AGENTS.review, (item) => {
        item.name = Agent.Name.make("Board reviewer")
        item.description = "Reviews a board task's change read-only and returns APPROVED, REJECTED or BLOCKED."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = Prompts.REVIEWER
        item.permissions.push(...UNATTENDED, ...READ_ONLY)
      })

      editor.update(Task.ROLE_AGENTS.qa, (item) => {
        item.name = Agent.Name.make("Board QA")
        item.description = "Checks a board task's whole branch before publishing and reports READY or BLOCKED."
        item.mode = "subagent"
        item.hidden = true
        item.instructions = Prompts.QA
        item.permissions.push(...UNATTENDED)
      })
    })
  }),
})
