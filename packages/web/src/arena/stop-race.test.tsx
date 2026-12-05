import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { attributesOf, classesOf, decode, lineOf } from "../preview/rendered-markup.js";
import {
  StopRace,
  StopRaceBody,
  stopAnswerLine,
  stopFaultLine,
  stopRecordLine,
} from "./stop-race.js";

/** The confirmation's words as the open dialog says them, with `counts` if the screen has them. */
function body(counts: { running?: number; waiting?: number } = {}): string {
  return lineOf(renderToStaticMarkup(<StopRaceBody {...counts} />));
}

/**
 * The trigger as a static render draws it: its attributes and its text. The dialog itself sits in
 * a portal, which a static render leaves out, so the trigger is the only button.
 */
function trigger(pending: boolean) {
  const html = renderToStaticMarkup(
    <StopRace running={3} waiting={2} pending={pending} onConfirm={() => {}} />,
  );
  const buttons = [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)];
  expect(buttons).toHaveLength(1);
  const [, tag, text] = buttons[0] ?? [];
  return { html, attributes: attributesOf(tag ?? ""), text: lineOf(text ?? "") };
}

test("with the lanes' counts: the runs under way first, which stop after their step and keep their steps, then those that won't start, then that a stopped run never counts", () => {
  expect(body({ running: 3, waiting: 2 })).toBe(
    "3 runs under way stop after their current step, and keep the steps they took. 2 runs still waiting for a slot won't start. A stopped run never counts toward results.",
  );
});

test("one run each: one run, and the verbs agree with it", () => {
  expect(body({ running: 1, waiting: 1 })).toBe(
    "1 run under way stops after its current step, and keeps the steps it took. 1 run still waiting for a slot won't start. A stopped run never counts toward results.",
  );
});

test("a sentence whose count is 0 is left out", () => {
  // Every run under way, the common case on the Race screen: nothing waits for a slot.
  expect(body({ running: 3, waiting: 0 })).toBe(
    "3 runs under way stop after their current step, and keep the steps they took. A stopped run never counts toward results.",
  );
  expect(body({ running: 0, waiting: 2 })).toBe(
    "2 runs still waiting for a slot won't start. A stopped run never counts toward results.",
  );
});

test("without counts, on a screen that follows no stream: the same, said of runs in general", () => {
  expect(body()).toBe(
    "Runs under way stop after their current step, and keep the steps they took. Runs still waiting for a slot won't start. A stopped run never counts toward results.",
  );
});

test("the trigger is an outline button named Stop race that opens a dialog: quiet, never ink or fault", () => {
  const { html, attributes, text } = trigger(false);
  expect(text).toBe("Stop race");
  expect(attributes).toMatchObject({
    type: "button",
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    "data-variant": "outline",
  });
  expect(attributes).not.toHaveProperty("disabled");
  const classes = classesOf(attributes);
  expect(classes).not.toContain("bg-ink");
  expect(classes.some((name) => /fault|destructive/.test(name))).toBe(false);
  // A static render draws no portal, so the confirmation is the browser test's to open.
  expect(html).not.toContain("alertdialog");
  expect(html).not.toContain("Stop this race?");
});

test("while the stop is pending, the trigger reads Stopping… and cannot be pressed again", () => {
  const { attributes, text } = trigger(true);
  expect(text).toBe("Stopping…");
  expect(attributes).toHaveProperty("disabled");
  expect(attributes["data-variant"]).toBe("outline");
});

test("a screen with no lanes tells the stop from the race's record: the runs it dropped, if any, and that the runs under way stop", () => {
  expect(stopRecordLine(1)).toBe(
    "Stopped: 1 run never started, and the runs under way stop after their current step.",
  );
  expect(stopRecordLine(3)).toBe(
    "Stopped: 3 runs never started, and the runs under way stop after their current step.",
  );
  // A stop on a race whose runs were all under way drops none. The record names no run under way,
  // so the line counts none either.
  expect(stopRecordLine(0)).toBe("Stopped: the runs under way stop after their current step.");
});

test("a screen with no lanes tells io's answer: the runs under way first, then those that won't start, each only when io counted any", () => {
  expect(stopAnswerLine({ stopped: 3, dequeued: 2 })).toBe(
    "Stopped: 3 runs under way stop after their current step, and 2 runs waiting for a slot won't start.",
  );
  expect(stopAnswerLine({ stopped: 1, dequeued: 1 })).toBe(
    "Stopped: 1 run under way stops after its current step, and 1 run waiting for a slot won't start.",
  );
  expect(stopAnswerLine({ stopped: 4, dequeued: 0 })).toBe(
    "Stopped: 4 runs under way stop after their current step.",
  );
  expect(stopAnswerLine({ stopped: 0, dequeued: 1 })).toBe(
    "Stopped: 1 run waiting for a slot won't start.",
  );
  // io stopped nothing: every run had ended or was already stopping or closing out, or the race
  // had finished.
  expect(stopAnswerLine({ stopped: 0, dequeued: 0 })).toBe(
    "Nothing was left to stop: every run had ended or was already stopping.",
  );
});

test("a stop io did not confirm: its reason, and the way to see where the race stands", () => {
  expect(stopFaultLine("io answered 404: no race race_gone")).toBe(
    "io did not confirm the stop: io answered 404: no race race_gone. Open the race again to see where it stands.",
  );
});

test("nothing the stop says reads disabled", () => {
  const said = [
    body({ running: 3, waiting: 2 }),
    body({ running: 1, waiting: 1 }),
    body(),
    trigger(false).text,
    trigger(true).text,
    stopRecordLine(2),
    stopRecordLine(0),
    stopAnswerLine({ stopped: 3, dequeued: 2 }),
    stopAnswerLine({ stopped: 0, dequeued: 0 }),
    stopFaultLine("io answered 502"),
  ].join(" ");
  expect(decode(said).toLowerCase()).not.toContain("disabled");
});
