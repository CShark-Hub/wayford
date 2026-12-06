// GOALS mirrors the tasks in core's fixtures (issue #43), the information goal among them (#7).
// target-app imports nothing from the workspace, so this reads core's tasks.json from disk instead
// of importing it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { GOALS, type Goal } from "./pages.js";

const tasksFile = fileURLToPath(new URL("../../core/src/fixtures/tasks.json", import.meta.url));
const tasks: { goal: string; success: unknown }[] = JSON.parse(readFileSync(tasksFile, "utf8"));

/** The success condition a goal stands for in `tasks.json`: core's `urlMatches` or `infoShown`. */
function successOf(
  goal: Goal,
): { type: "urlMatches"; pattern: string } | { type: "infoShown"; expected: string } {
  return "pattern" in goal
    ? { type: "urlMatches", pattern: goal.pattern }
    : { type: "infoShown", expected: goal.expected };
}

describe("GOALS", () => {
  test("mirror core tasks.json in order, each goal's condition included, the information goal's expected among them", () => {
    const goals = GOALS.map((goal) => ({ goal: goal.sentence, success: successOf(goal) }));
    expect(goals).toEqual(tasks.map((task) => ({ goal: task.goal, success: task.success })));
    // Not vacuous: an information goal is among them, compared on its expected value.
    expect(goals.map((goal) => goal.success.type)).toContain("infoShown");
  });
});
