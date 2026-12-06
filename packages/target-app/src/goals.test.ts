// GOALS mirrors the tasks in core's fixtures (issue #43), the information goal among them (#7).
// target-app imports nothing from the workspace, so this reads core's tasks.json from disk instead
// of importing it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { GOALS } from "./pages.js";

const tasksFile = fileURLToPath(new URL("../../core/src/fixtures/tasks.json", import.meta.url));
const tasks: { goal: string; success: unknown }[] = JSON.parse(readFileSync(tasksFile, "utf8"));

describe("GOALS", () => {
  test("match core tasks.json: the same sentences, success conditions and order", () => {
    const goals = GOALS.map(({ sentence, success }) => ({ goal: sentence, success }));
    expect(goals).toEqual(tasks.map((task) => ({ goal: task.goal, success: task.success })));
    // Not vacuous: an information goal is among them, compared on its expected value.
    expect(goals.map((goal) => goal.success.type)).toContain("infoShown");
  });
});
