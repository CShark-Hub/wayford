import { describe, expect, test } from "vitest";
import type { Action, ActorResponse } from "./action.js";
import { WayfordError } from "./error.js";
import {
  decisionRecordFixture,
  infoRunEventFixtures,
  infoRunResultFixture,
  observationFixture,
  profileFixture,
  runEventFixtures,
  runResultFixture,
  taskFixture,
  taskFixtures,
} from "./fixtures/index.js";
import { type FullObservation, type ObservedElement, toActorObservation } from "./observation.js";
import {
  CompleteRunStep,
  DecisionRecord,
  DICE_RULES,
  DiceRoll,
  diceFires,
  drawOption,
  FINISHED_OUTCOMES,
  type FinishedOutcome,
  IncompleteRunStep,
  RUN_EVENT_TYPES,
  RUN_OUTCOMES,
  RunEvent,
  type RunLimit,
  type RunOutcome,
  RunResult,
  RunStep,
  runResultFromEvents,
  type ShownRunStep,
  type WastedRunStep,
} from "./run.js";
import { infoShownIn, type SuccessCondition } from "./task.js";

/** A step the test knows is complete, narrowed so its audit fields typecheck. */
function completeStep(step: RunStep | undefined, what: string): CompleteRunStep {
  if (!step || "incomplete" in step || "wasted" in step || "infoShown" in step)
    throw new Error(`${what} must be complete`);
  return step;
}

describe("RunResult and RunEvent schemas", () => {
  test("the fixtures validate", () => {
    expect(RunResult.safeParse(runResultFixture).success).toBe(true);
    expect(RunEvent.array().safeParse(runEventFixtures).success).toBe(true);
    expect(RunResult.safeParse(infoRunResultFixture).success).toBe(true);
    expect(RunEvent.array().safeParse(infoRunEventFixtures).success).toBe(true);
  });

  test("RunEvent is a closed union: an unknown type is rejected", () => {
    expect(
      RunEvent.safeParse({
        type: "stepSkipped",
        runId: "run_x",
        stepIndex: 0,
        timestamp: "2026-09-22T10:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  test("every event carries runId, stepIndex and timestamp", () => {
    for (const event of runEventFixtures) {
      expect(typeof event.runId).toBe("string");
      expect(Number.isInteger(event.stepIndex)).toBe(true);
      expect(() => new Date(event.timestamp).toISOString()).not.toThrow();
    }
  });

  test("runFailed's outcome is error, distinct from gave_up", () => {
    // gave_up is a finished outcome; runFailed does not accept it.
    expect(
      RunEvent.safeParse({
        type: "runFailed",
        runId: "run_x",
        stepIndex: 0,
        timestamp: "2026-09-22T10:00:00.000Z",
        error: "target closed the page",
        durationMs: 10,
        cost: { tokensIn: 0, tokensOut: 0, usd: 0 },
      }).success,
    ).toBe(true);
    expect(RUN_OUTCOMES).toContain("error");
    expect(RUN_OUTCOMES).toContain("gave_up");
  });

  test("runFinished accepts only a finished outcome, never error", () => {
    const base = {
      type: "runFinished" as const,
      runId: "run_x",
      stepIndex: 0,
      timestamp: "2026-09-22T10:00:00.000Z",
      durationMs: 10,
      cost: { tokensIn: 0, tokensOut: 0, usd: 0 },
    };
    expect(RunEvent.safeParse({ ...base, outcome: "gave_up" }).success).toBe(true);
    expect(RunEvent.safeParse({ ...base, outcome: "error" }).success).toBe(false);
  });

  test("both outcome lists hold cancelled, appended last, so a printed order keeps its prefix", () => {
    expect(RUN_OUTCOMES).toEqual(["success", "gave_up", "budget_exceeded", "error", "cancelled"]);
    expect(FINISHED_OUTCOMES).toEqual(["success", "gave_up", "budget_exceeded", "cancelled"]);
    // The fold copies a runFinished's outcome onto the record, so a finished outcome is a run's.
    for (const outcome of FINISHED_OUTCOMES) expect(RUN_OUTCOMES).toContain(outcome);
  });

  test("runFinished takes cancelled, as io ends a run it dropped before it started (#6)", () => {
    // Step 0, 0 ms and no cost: the run never started. Its stream is this one event, which io
    // never folds: the fold refuses a stream that does not open with runStarted.
    const dropped: RunEvent = {
      type: "runFinished",
      runId: "run_x",
      stepIndex: 0,
      timestamp: "2026-09-22T10:00:00.000Z",
      outcome: "cancelled",
      durationMs: 0,
      cost: { tokensIn: 0, tokensOut: 0, usd: 0 },
    };
    expect(RunEvent.safeParse(dropped).success).toBe(true);
    expect(() => runResultFromEvents([dropped])).toThrow(/must open with runStarted/);
  });

  test("an extra key on an event is rejected", () => {
    expect(
      RunEvent.safeParse({
        type: "narration",
        runId: "run_x",
        stepIndex: 0,
        timestamp: "2026-09-22T10:00:00.000Z",
        text: "hi",
        mood: "cheerful",
      }).success,
    ).toBe(false);
  });

  test("a run has no runIndex: its id is its number (issue #94)", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    expect(RunEvent.safeParse({ ...started, runIndex: 1 }).success).toBe(false);
    expect(RunResult.safeParse({ ...runResultFixture, runIndex: 1 }).success).toBe(false);
  });

  test("actorSampling is optional on runStarted and RunResult: a Jev run sends none", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    expect(started.actorSampling).toBeDefined();
    expect(runResultFixture.actorSampling).toBeDefined();
    const { actorSampling: _eventSampling, ...startedWithout } = started;
    const { actorSampling: _resultSampling, ...resultWithout } = runResultFixture;
    expect(RunEvent.safeParse(startedWithout).success).toBe(true);
    expect(RunResult.safeParse(resultWithout).success).toBe(true);
  });

  test("actorSampling is a temperature in [0, 2] and, when sent, a provider seed below 2^31", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    const accepts = (actorSampling: object) =>
      RunEvent.safeParse({ ...started, actorSampling }).success;
    expect(accepts({ temperature: 0 })).toBe(true);
    expect(accepts({ temperature: 2, providerSeed: 0 })).toBe(true);
    expect(accepts({ temperature: 0.7, providerSeed: 2 ** 31 - 1 })).toBe(true);
    for (const temperature of [-0.1, 2.1]) expect(accepts({ temperature })).toBe(false);
    // Some providers type seed as a signed 32-bit integer, so the cap is 2^31 - 1, not a Seed's.
    for (const providerSeed of [-1, 1.5, 2 ** 31]) {
      expect(accepts({ temperature: 0.7, providerSeed })).toBe(false);
    }
    expect(accepts({ providerSeed: 7 })).toBe(false);
    expect(accepts({ temperature: 0.7, topP: 0.9 })).toBe(false);
    const tooBig = { temperature: 0.7, providerSeed: 2 ** 31 };
    expect(RunResult.safeParse({ ...runResultFixture, actorSampling: tooBig }).success).toBe(false);
  });

  test("a sweep's value is in the range of the profile field its axis sets", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    const accepts = (sweep: object) => RunEvent.safeParse({ ...started, sweep }).success;
    const sweepId = "swp_one";
    // contrast sets perception.contrast.threshold, a ContrastRatio in [1, 21].
    for (const value of [1, 4.5, 21])
      expect(accepts({ sweepId, axis: "contrast", value })).toBe(true);
    for (const value of [0.5, 21.5])
      expect(accepts({ sweepId, axis: "contrast", value })).toBe(false);
    // maxElements sets behaviour.maxElements, a positive integer.
    for (const value of [1, 16])
      expect(accepts({ sweepId, axis: "maxElements", value })).toBe(true);
    for (const value of [0, -2, 4.5]) {
      expect(accepts({ sweepId, axis: "maxElements", value })).toBe(false);
    }
    expect(accepts({ sweepId, axis: "fontSize", value: 12 })).toBe(false);
    expect(accepts({ sweepId: "run_one", axis: "contrast", value: 3 })).toBe(false);
    expect(accepts({ axis: "contrast", value: 3 })).toBe(false);
    expect(accepts({ sweepId, axis: "contrast" })).toBe(false);
    expect(accepts({ sweepId, axis: "contrast", value: 3, softness: 0.1 })).toBe(false);
    const extra = { sweepId, axis: "maxElements", value: 8, from: 4 };
    expect(RunResult.safeParse({ ...runResultFixture, sweep: extra }).success).toBe(false);
  });

  test("modelIds names the Actor's model and no role that runs outside the run", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    const accepts = (modelIds: object) => [
      RunEvent.safeParse({ ...started, modelIds }).success,
      RunResult.safeParse({ ...runResultFixture, modelIds }).success,
    ];
    expect(accepts({ actor: "gpt-4o-mini" })).toEqual([true, true]);
    // The Extractor, Scout and the Analyst run outside a run, so a run would invent their models.
    for (const role of ["extractor", "scout", "analyst"]) {
      expect(accepts({ actor: "gpt-4o-mini", [role]: "gpt-4o" })).toEqual([false, false]);
    }
    expect(accepts({})).toEqual([false, false]);
  });

  test("urlBefore is the observed page, so an http(s) URL like the observation's", () => {
    const step = runResultFixture.steps[0];
    if (!step) throw new Error("the fixture run must have a first step");
    expect(RunStep.safeParse(step).success).toBe(true);
    expect(RunStep.safeParse({ ...step, urlBefore: "about:blank" }).success).toBe(false);
  });

  test("urlAfter keeps where the action landed, even a page that is not http(s)", () => {
    // What page.url() reads after a back from the first page, and after a link to a dead host.
    const i = runEventFixtures.findIndex((e) => e.type === "actionPerformed");
    const performed = runEventFixtures[i];
    if (performed?.type !== "actionPerformed") {
      throw new Error("the fixture stream must perform an action");
    }
    for (const urlAfter of ["about:blank", "chrome-error://chromewebdata/"]) {
      const landed = { ...performed, urlAfter };
      expect(RunEvent.safeParse(landed).success).toBe(true);
      const result = runResultFromEvents(runEventFixtures.map((e, j) => (j === i ? landed : e)));
      const step = result.steps.find((s) => s.stepIndex === performed.stepIndex);
      expect(completeStep(step, "the landed step").urlAfter).toBe(urlAfter);
    }
  });

  test("startUrl is required on runStarted and on RunResult", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    const { startUrl: _eventUrl, ...startedWithout } = started;
    const { startUrl: _resultUrl, ...resultWithout } = runResultFixture;
    expect(RunEvent.safeParse(startedWithout).success).toBe(false);
    expect(RunResult.safeParse(resultWithout).success).toBe(false);
  });

  test("startUrl must be an http(s) URL", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    expect(RunEvent.safeParse({ ...started, startUrl: "localhost:5174" }).success).toBe(false);
    expect(RunEvent.safeParse({ ...started, startUrl: "http:///account" }).success).toBe(false);
    expect(RunResult.safeParse({ ...runResultFixture, startUrl: "localhost:5174" }).success).toBe(
      false,
    );
  });

  test("an actionPlanned in the old shape (action + diceRoll) is rejected", () => {
    expect(
      RunEvent.safeParse({
        type: "actionPlanned",
        runId: "run_x",
        stepIndex: 0,
        timestamp: "2026-09-22T10:00:00.000Z",
        action: { type: "click", ref: "e2" },
        diceRoll: 0.62,
        cost: { tokensIn: 0, tokensOut: 0, usd: 0 },
      }).success,
    ).toBe(false);
  });

  test("RunStep accepts an incomplete step and rejects a silent partial", () => {
    const step = completeStep(runResultFixture.steps[0], "fixture step 0");
    const {
      proposedAction: _proposed,
      performedAction: _performed,
      dice: _dice,
      urlAfter: _urlAfter,
      ...partial
    } = step;
    expect(RunStep.safeParse({ ...partial, incomplete: true }).success).toBe(true);
    expect(RunStep.safeParse(partial).success).toBe(false);
    expect(RunStep.safeParse({ ...partial, incomplete: false }).success).toBe(false);
  });

  test("an incomplete step carries the three audit fields together or not at all", () => {
    const step = completeStep(runResultFixture.steps[2], "fixture step 2");
    const { urlAfter: _urlAfter, ...planned } = step;
    expect(RunStep.safeParse({ ...planned, incomplete: true }).success).toBe(true);
    for (const key of ["proposedAction", "performedAction", "dice"] as const) {
      const { [key]: _dropped, ...missingOne } = planned;
      expect(RunStep.safeParse({ ...missingOne, incomplete: true }).success).toBe(false);
    }
    // The dice audit still holds on an incomplete step.
    const rewritten = { ...planned, dice: [], incomplete: true };
    expect(RunStep.safeParse(rewritten).success).toBe(false);
  });

  test("RunResult allows an incomplete step only last, and only on error or budget_exceeded", () => {
    const makeIncomplete = (i: number) =>
      runResultFixture.steps.map((s, j) => {
        if (j !== i) return s;
        const {
          proposedAction: _proposed,
          performedAction: _performed,
          dice: _dice,
          urlAfter: _urlAfter,
          ...partial
        } = completeStep(s, `fixture step ${j}`);
        return { ...partial, incomplete: true };
      });
    const last = runResultFixture.steps.length - 1;

    const notLast = RunResult.safeParse({
      ...runResultFixture,
      outcome: "error",
      steps: makeIncomplete(0),
    });
    expect(notLast.success).toBe(false);
    expect(notLast.error?.issues[0]?.path).toEqual(["steps", 0]);

    const lastSteps = makeIncomplete(last);
    expect(RunResult.safeParse({ ...runResultFixture, steps: lastSteps }).success).toBe(false);
    for (const outcome of ["error", "budget_exceeded"] as const) {
      expect(RunResult.safeParse({ ...runResultFixture, outcome, steps: lastSteps }).success).toBe(
        true,
      );
    }

    const unplanned = runResultFixture.steps.map((s, j) => {
      if (j !== last) return s;
      const {
        proposedAction: _proposed,
        performedAction: _performed,
        dice: _dice,
        ...partial
      } = completeStep(s, "the fixture's last step");
      return { ...partial, incomplete: true };
    });
    const landedUnplanned = RunResult.safeParse({
      ...runResultFixture,
      outcome: "error",
      steps: unplanned,
    });
    expect(landedUnplanned.success).toBe(false);
    expect(landedUnplanned.error?.issues[0]?.message).toMatch(/never planned/);
  });

  test("giveUp still emits actionPerformed", () => {
    const planned = runEventFixtures.find(
      (e) => e.type === "actionPlanned" && e.performedAction.type === "giveUp",
    );
    if (!planned) throw new Error("the fixture stream must give up");
    expect(
      runEventFixtures.some(
        (e) => e.type === "actionPerformed" && e.stepIndex === planned.stepIndex,
      ),
    ).toBe(true);
    const lastStep = runResultFromEvents(runEventFixtures).steps.at(-1);
    expect(completeStep(lastStep, "the last step").performedAction.type).toBe("giveUp");
  });
});

describe("behaviour dice audit", () => {
  const baseStep = runResultFixture.steps[2] as RunStep;
  const plannedEvent = (fields: object) => ({
    type: "actionPlanned",
    runId: "run_x",
    stepIndex: 2,
    timestamp: "2026-09-22T10:00:00.000Z",
    cost: { tokensIn: 0, tokensOut: 0, usd: 0 },
    ...fields,
  });
  const b1Fired = { rule: "B1", p: 0.8, rolled: 0.62, fired: true };
  const b1Unfired = { rule: "B1", p: 0.8, rolled: 0.91, fired: false };
  const b4Fired = { rule: "B4", p: 0.4, rolled: 0.1, fired: true };

  test("the firing rule is rolled < p, strictly", () => {
    expect(diceFires(0.8, 0.62)).toBe(true);
    expect(diceFires(0.8, 0.8)).toBe(false);
    expect(diceFires(0, 0)).toBe(false);
    expect(diceFires(1, 0.999)).toBe(true);
  });

  test("a roll's fired flag must agree with its numbers", () => {
    expect(DiceRoll.safeParse(b1Fired).success).toBe(true);
    expect(DiceRoll.safeParse({ ...b1Fired, fired: false }).success).toBe(false);
    expect(DiceRoll.safeParse({ ...b1Unfired, fired: true }).success).toBe(false);
    expect(DiceRoll.safeParse({ ...b1Fired, rolled: 1.5 }).success).toBe(false);
    // rolled is drawn in [0, 1), so a p 1 rule always fires.
    expect(DiceRoll.safeParse({ ...b1Fired, p: 1, rolled: 1, fired: false }).success).toBe(false);
  });

  test("only the behaviour dice rules can roll", () => {
    expect(DICE_RULES).toEqual(["B1", "B2", "B4"]);
    for (const rule of ["B1", "B2", "B4"]) {
      expect(DiceRoll.safeParse({ ...b1Fired, rule }).success).toBe(true);
    }
    for (const rule of ["B3", "P1"]) {
      expect(DiceRoll.safeParse({ ...b1Fired, rule }).success).toBe(false);
    }
  });

  test("B1 and B4 can both be recorded on one click", () => {
    const audit = {
      proposedAction: { type: "click", ref: "e2" },
      performedAction: { type: "doubleClick", ref: "e3" },
      dice: [b1Fired, b4Fired],
    };
    expect(RunStep.safeParse({ ...baseStep, ...audit }).success).toBe(true);
    expect(RunEvent.safeParse(plannedEvent(audit)).success).toBe(true);
  });

  test("B2 is representable: a scroll performed in place of a giveUp", () => {
    const audit = {
      proposedAction: { type: "giveUp" },
      performedAction: { type: "scroll", direction: "down" },
      dice: [{ rule: "B2", p: 0.3, rolled: 0.1, fired: true }],
    };
    expect(RunStep.safeParse({ ...baseStep, ...audit }).success).toBe(true);
    expect(RunEvent.safeParse(plannedEvent(audit)).success).toBe(true);
  });

  test("without a fired roll the performed action is the proposed one", () => {
    const rewrite = {
      proposedAction: { type: "click", ref: "e2" },
      performedAction: { type: "doubleClick", ref: "e2" },
    };
    for (const dice of [[], [b1Unfired]]) {
      expect(RunStep.safeParse({ ...baseStep, ...rewrite, dice }).success).toBe(false);
      expect(RunEvent.safeParse(plannedEvent({ ...rewrite, dice })).success).toBe(false);
    }
    // A fired roll may still leave the action as proposed (B4 landing on the same target).
    const same = {
      proposedAction: { type: "click", ref: "e2" },
      performedAction: { type: "click", ref: "e2" },
      dice: [{ ...b4Fired }],
    };
    expect(RunStep.safeParse({ ...baseStep, ...same }).success).toBe(true);
  });

  test("a roll must fit the rule: B1 and B4 on a click, fired B1 doubles, fired B2 scrolls", () => {
    const wrong = [
      {
        proposedAction: { type: "scroll", direction: "down" },
        performedAction: { type: "giveUp" },
        dice: [b1Fired],
      },
      {
        proposedAction: { type: "click", ref: "e2" },
        performedAction: { type: "type", ref: "e9", text: "hi" },
        dice: [b1Fired],
      },
      {
        proposedAction: { type: "giveUp" },
        performedAction: { type: "back" },
        dice: [{ rule: "B2", p: 0.3, rolled: 0.1, fired: true }],
      },
      {
        proposedAction: { type: "back" },
        performedAction: { type: "back" },
        dice: [{ ...b4Fired, fired: false, rolled: 0.9 }],
      },
    ];
    for (const audit of wrong) {
      expect(RunStep.safeParse({ ...baseStep, ...audit }).success).toBe(false);
      expect(RunEvent.safeParse(plannedEvent(audit)).success).toBe(false);
    }
  });

  test("a rule rolls at most once per action", () => {
    const twice = {
      proposedAction: { type: "click", ref: "e2" },
      performedAction: { type: "doubleClick", ref: "e2" },
      dice: [b1Fired, b1Fired],
    };
    expect(RunStep.safeParse({ ...baseStep, ...twice }).success).toBe(false);
  });

  test("the fixture's dice agree with Vera's profile", () => {
    const vera = profileFixture("prof_vera");
    for (const step of runResultFixture.steps) {
      if ("incomplete" in step) throw new Error("the fixture run has no incomplete step");
      if ("infoShown" in step) throw new Error("the fixture run has no shown step");
      // A wasted step rolls nothing: no action was performed.
      if ("wasted" in step) continue;
      const b1 = step.dice.filter((d) => d.rule === "B1");
      if (step.proposedAction.type === "click") {
        expect(b1).toHaveLength(1);
        expect(b1[0]?.p).toBe(vera.behaviour.doubleClick);
      } else {
        expect(b1).toHaveLength(0);
      }
    }
    const step0 = completeStep(runResultFixture.steps[0], "fixture step 0");
    const step2 = completeStep(runResultFixture.steps[2], "fixture step 2");
    expect(step0.performedAction).toEqual({ type: "click", ref: "e3" });
    expect(step0.dice[0]?.fired).toBe(false);
    expect(step2.proposedAction).toEqual({ type: "click", ref: "e2" });
    expect(step2.performedAction).toEqual({ type: "doubleClick", ref: "e2" });
    expect(step2.dice[0]).toEqual({ rule: "B1", p: 0.8, rolled: 0.62, fired: true });
  });

  test("the reducer carries the audit from the event to the step", () => {
    const planned = runEventFixtures.find((e) => e.type === "actionPlanned" && e.stepIndex === 2);
    if (planned?.type !== "actionPlanned") throw new Error("step 2 must have an actionPlanned");
    const step = completeStep(runResultFromEvents(runEventFixtures).steps[2], "step 2");
    expect(step.proposedAction).toEqual(planned.proposedAction);
    expect(step.performedAction).toEqual(planned.performedAction);
    expect(step.dice).toEqual(planned.dice);
  });
});

describe("the fixture run", () => {
  test("has at least four steps and gives up", () => {
    expect(runResultFixture.steps.length).toBeGreaterThanOrEqual(4);
    expect(runResultFixture.outcome).toBe("gave_up");
  });

  test("carries a wasted step mid-run, so every consumer of the fixture meets one", () => {
    const [, , , wasted, last] = runResultFixture.steps;
    if (!wasted || !("wasted" in wasted)) throw new Error("fixture step 3 must be wasted");
    // One answer, then the retry: both name a ref /settings does not show.
    expect(wasted.rejected.map((answer) => answer.action)).toEqual([
      { type: "click", ref: "e3" },
      { type: "click", ref: "e5" },
    ]);
    expect(wasted.actorObservationText).not.toMatch(/\[e3\]|\[e5\]/);
    // The page did not change, so the next step observes it again and gives up there.
    expect(last?.urlBefore).toBe(wasted.urlBefore);
    expect(completeStep(last, "fixture step 4").performedAction.type).toBe("giveUp");
  });

  test("the stored steps keep the full evidence, hidden elements and all", () => {
    // Step 1 saw an element the filter removed; the Actor never did.
    const step = runResultFixture.steps[1];
    if (!step) throw new Error("the fixture run must have a second step");
    const invisible = step.fullObservation.elements.filter((e) => e.state === "invisible");
    expect(invisible.length).toBeGreaterThan(0);
    expect(step.actorObservationText).not.toContain(invisible[0]?.name ?? "");
  });

  test("the start URL is the goto URL, all three target parameters included", () => {
    expect(runResultFixture.startUrl).toBe(
      "http://localhost:5174/?contrast=2&fontPx=16&targetPx=36",
    );
    // Not a task's bare start URL: the harness appends the run's parameters.
    expect(taskFixtures.map((t) => t.startUrl)).not.toContain(runResultFixture.startUrl);
  });

  test("serializes to JSON well under 200 KB", () => {
    const bytes = Buffer.byteLength(JSON.stringify(runResultFixture), "utf8");
    expect(bytes).toBeLessThan(200_000);
  });
});

describe("runResultFromEvents", () => {
  test("replaying the fixture events yields the fixture result", () => {
    expect(runResultFromEvents(runEventFixtures)).toEqual(runResultFixture);
  });

  test("is pure: replaying twice yields equal, independent results", () => {
    const a = runResultFromEvents(runEventFixtures);
    const b = runResultFromEvents(runEventFixtures);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });

  test("recomputes each step's Actor-facing text from the evidence", () => {
    // The reducer never trusts a text off the wire; it projects the full
    // observation itself, so the stored text cannot drift from the filter.
    const result = runResultFromEvents(runEventFixtures);
    for (const step of result.steps) {
      expect(step.actorObservationText).toContain(`URL: ${step.fullObservation.url}`);
    }
  });

  test("carries startUrl from runStarted, not from the first observation", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    const result = runResultFromEvents(runEventFixtures);
    expect(result.startUrl).toBe(started.startUrl);
    // The first observation's URL is page.url(), with the parameters stripped.
    expect(result.startUrl).not.toBe(result.steps[0]?.urlBefore);
  });

  test("carries actorSampling from runStarted, and leaves it out when runStarted has none", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    expect(started.actorSampling).toBeDefined();
    expect(runResultFromEvents(runEventFixtures).actorSampling).toEqual(started.actorSampling);
    // A Jev run sends no sampling settings: its record has no key, not an undefined one.
    const { actorSampling: _sampling, ...jevStart } = started;
    const jevRun = runResultFromEvents([jevStart, ...runEventFixtures.slice(1)]);
    expect(jevRun).not.toHaveProperty("actorSampling");
  });

  test("carries sweep from runStarted, and leaves it out when runStarted has none", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    expect(runResultFromEvents(runEventFixtures)).not.toHaveProperty("sweep");
    const sweep = { sweepId: "swp_kai-attention", axis: "maxElements", value: 12 } as const;
    const swept = runResultFromEvents([{ ...started, sweep }, ...runEventFixtures.slice(1)]);
    expect(swept.sweep).toEqual(sweep);
  });

  test("a stream must open with runStarted", () => {
    const withoutStart = runEventFixtures.slice(1);
    expect(() => runResultFromEvents(withoutStart)).toThrow(/runStarted/);
  });

  test("a stream must end with a terminal event", () => {
    const withoutEnd = runEventFixtures.filter(
      (e) => e.type !== "runFinished" && e.type !== "runFailed",
    );
    expect(() => runResultFromEvents(withoutEnd)).toThrow(/runFinished or runFailed/);
  });

  test("a runFailed stream reduces to outcome error", () => {
    const started = runEventFixtures[0];
    if (started?.type !== "runStarted")
      throw new Error("the fixture stream must open with runStarted");
    const failed: RunEvent[] = [
      started,
      {
        type: "runFailed",
        runId: "run_vera-hard-1",
        stepIndex: 0,
        timestamp: "2026-09-22T10:00:01.000Z",
        error: "browser context crashed",
        durationMs: 900,
        cost: { tokensIn: 10, tokensOut: 0, usd: 0.0001 },
      },
    ];
    const result = runResultFromEvents(failed);
    expect(result.outcome).toBe("error");
    expect(result.steps).toHaveLength(0);
    expect(result.startUrl).toBe(started.startUrl);
  });

  test("RUN_EVENT_TYPES lists exactly the union members", () => {
    // Read off the union itself, so a kind added to one and not the other fails here. The web
    // subscribes by this list, so an unlisted kind would never reach it.
    const members = RunEvent.options.map((option) => option.shape.type.value);
    expect([...RUN_EVENT_TYPES].sort()).toEqual(members.sort());
  });
});

describe("step times and cost", () => {
  const timestampOf = (type: RunEvent["type"], stepIndex: number): string => {
    const event = runEventFixtures.find((e) => e.type === type && e.stepIndex === stepIndex);
    if (!event) throw new Error(`the fixture stream has no ${type} at step ${stepIndex}`);
    return event.timestamp;
  };

  test("a step starts at its stepObserved and ends at its actionPerformed, or its stepWasted", () => {
    // Every event of a step has its own timestamp, so taking the wrong one fails.
    const { steps } = runResultFromEvents(runEventFixtures);
    expect(steps).toHaveLength(5);
    for (const step of steps) {
      const end = "wasted" in step ? "stepWasted" : "actionPerformed";
      expect(step.startedAt).toBe(timestampOf("stepObserved", step.stepIndex));
      expect(step.endedAt).toBe(timestampOf(end, step.stepIndex));
    }
  });

  test("a step's cost is its actionPlanned's, or its stepWasted's", () => {
    const { steps } = runResultFromEvents(runEventFixtures);
    for (const step of steps) {
      if ("infoShown" in step) throw new Error("the fixture run has no shown step");
      const type = "wasted" in step ? "stepWasted" : "actionPlanned";
      const source = runEventFixtures.find(
        (e) => e.type === type && e.stepIndex === step.stepIndex,
      );
      if (source?.type !== "actionPlanned" && source?.type !== "stepWasted") {
        throw new Error(`the fixture stream has no ${type} at step ${step.stepIndex}`);
      }
      expect(step.cost).toEqual(source.cost);
    }
    // The five costs differ, so a step carrying another step's cost fails too.
    const costs = steps.map((s) => JSON.stringify("cost" in s ? s.cost : undefined));
    expect(new Set(costs).size).toBe(steps.length);
  });

  test("a stored step needs ISO start and end times, and a complete step its cost", () => {
    const step = runResultFixture.steps[0];
    if (!step || "incomplete" in step || "infoShown" in step) {
      throw new Error("fixture step 0 must be complete");
    }
    for (const key of ["startedAt", "endedAt", "cost"] as const) {
      const { [key]: _dropped, ...without } = step;
      expect(RunStep.safeParse(without).success, key).toBe(false);
    }
    for (const key of ["startedAt", "endedAt"] as const) {
      expect(RunStep.safeParse({ ...step, [key]: "2026-09-22T10:00:01Z" }).success, key).toBe(true);
      expect(RunStep.safeParse({ ...step, [key]: "2026-09-22 10:00:01" }).success, key).toBe(false);
    }
  });

  test("actionPlanned must carry a cost", () => {
    const planned = runEventFixtures.find((e) => e.type === "actionPlanned");
    if (planned?.type !== "actionPlanned") {
      throw new Error("the fixture stream must plan an action");
    }
    expect(RunEvent.safeParse(planned).success).toBe(true);
    const { cost: _cost, ...without } = planned;
    expect(RunEvent.safeParse(without).success).toBe(false);
  });

  test("the fixture run's step costs add up to its total", () => {
    // A property of this fixture, not a contract rule: the calls of a step the
    // run stopped in before planning its action are billed in the run's total
    // only, so a real run's total can exceed the sum of its steps.
    const sum = (key: keyof RunResult["cost"]) =>
      runResultFixture.steps.reduce(
        (total, step) => total + ("cost" in step ? (step.cost?.[key] ?? 0) : 0),
        0,
      );
    expect(sum("tokensIn")).toBe(runResultFixture.cost.tokensIn);
    expect(sum("tokensOut")).toBe(runResultFixture.cost.tokensOut);
    expect(sum("usd")).toBeCloseTo(runResultFixture.cost.usd, 10);
  });

  test("an element keeps one roll for the whole run", () => {
    // Perception is resolved once per element per run (docs/RULES.md, "The roll").
    const rolls = new Map<string, number>();
    for (const step of runResultFixture.steps) {
      for (const element of step.fullObservation.elements) {
        for (const decision of element.decisions) {
          if (decision.stage !== "perception" || decision.rolled === undefined) continue;
          const seen = rolls.get(element.key);
          if (seen !== undefined) expect(decision.rolled, element.key).toBe(seen);
          rolls.set(element.key, decision.rolled);
        }
      }
    }
    expect(rolls.size).toBeGreaterThan(0);
  });
});

describe("a run that stops mid-step", () => {
  const started = runEventFixtures[0];
  if (started?.type !== "runStarted")
    throw new Error("the fixture stream must open with runStarted");
  const stepEvents = (i: number) =>
    runEventFixtures.filter(
      (e) =>
        e.stepIndex === i &&
        e.type !== "runStarted" &&
        e.type !== "runFinished" &&
        e.type !== "runFailed",
    );
  const observed = (i: number) => stepEvents(i).filter((e) => e.type === "stepObserved");
  const upToPlanned = (i: number) => stepEvents(i).filter((e) => e.type !== "actionPerformed");
  const ending = {
    runId: "run_vera-hard-1",
    timestamp: "2026-09-22T10:00:20.000Z",
    durationMs: 20000,
    cost: { tokensIn: 10, tokensOut: 0, usd: 0.0001 },
  };
  const failedAt = (i: number): RunEvent => ({
    ...ending,
    type: "runFailed",
    stepIndex: i,
    error: "llm timeout",
  });
  const finishedAt = (i: number, outcome: FinishedOutcome): RunEvent => ({
    ...ending,
    type: "runFinished",
    stepIndex: i,
    outcome,
  });

  test("runFailed after stepObserved stores the last step as incomplete", () => {
    const result = runResultFromEvents([started, ...observed(0), failedAt(0)]);
    expect(result.outcome).toBe("error");
    expect(result.steps).toHaveLength(1);
    const step = result.steps[0];
    if (!step || !("incomplete" in step)) throw new Error("step 0 must be incomplete");
    expect(step.incomplete).toBe(true);
    expect(step.proposedAction).toBeUndefined();
    expect(step.performedAction).toBeUndefined();
    expect(step.dice).toBeUndefined();
    expect(step.urlAfter).toBeUndefined();
    expect(step.urlBefore).toBe(step.fullObservation.url);
    expect(step.actorObservationText).toContain(`URL: ${step.fullObservation.url}`);
  });

  test("budget_exceeded after stepObserved stores the last step as incomplete", () => {
    const result = runResultFromEvents([
      started,
      ...stepEvents(0),
      ...observed(1),
      finishedAt(1, "budget_exceeded"),
    ]);
    expect(result.outcome).toBe("budget_exceeded");
    expect(result.steps).toHaveLength(2);
    const [first, last] = result.steps;
    expect(first && "incomplete" in first).toBe(false);
    if (!last || !("incomplete" in last)) throw new Error("step 1 must be incomplete");
    expect(last.performedAction).toBeUndefined();
  });

  test("an action planned but never performed is kept on the incomplete step", () => {
    const planned = stepEvents(2).find((e) => e.type === "actionPlanned");
    if (planned?.type !== "actionPlanned" || planned.dice.length === 0) {
      throw new Error("fixture step 2 must plan an action with a dice roll");
    }
    const result = runResultFromEvents([
      started,
      ...stepEvents(0),
      ...stepEvents(1),
      ...upToPlanned(2),
      failedAt(2),
    ]);
    const step = result.steps.at(-1);
    if (!step || !("incomplete" in step)) throw new Error("step 2 must be incomplete");
    expect(step.proposedAction).toEqual(planned.proposedAction);
    expect(step.performedAction).toEqual(planned.performedAction);
    expect(step.dice).toEqual(planned.dice);
    expect(step.urlAfter).toBeUndefined();
  });

  test("an incomplete step that is not the last one throws", () => {
    expect(() =>
      runResultFromEvents([started, ...observed(0), ...stepEvents(1), failedAt(1)]),
    ).toThrow(/step 0 is incomplete but is not the last step/);
  });

  test.each(["gave_up", "success", "cancelled"] as const)(
    "an incomplete last step under %s throws",
    (outcome) => {
      expect(() => runResultFromEvents([started, ...observed(0), finishedAt(0, outcome)])).toThrow(
        /is incomplete but the run ended/,
      );
    },
  );

  test("a complete last step under runFailed stays complete", () => {
    const events = [...runEventFixtures.filter((e) => e.type !== "runFinished"), failedAt(4)];
    const result = runResultFromEvents(events);
    expect(result.outcome).toBe("error");
    expect(result.steps).toHaveLength(5);
    for (const step of result.steps) expect("incomplete" in step).toBe(false);
  });

  test("a step without an observation still throws, even last under runFailed", () => {
    const narration = stepEvents(0).filter((e) => e.type === "narration");
    expect(() => runResultFromEvents([started, ...narration, failedAt(0)])).toThrow(
      /missing an observation/,
    );
  });

  test("an action performed but never planned throws, even last under runFailed", () => {
    const noPlan = stepEvents(0).filter((e) => e.type !== "actionPlanned");
    expect(() => runResultFromEvents([started, ...noPlan, failedAt(0)])).toThrow(
      /step 0 performed an action it never planned/,
    );
  });

  test("an incomplete step ends when the run stopped, and has a cost only if it was planned", () => {
    const [observation] = observed(0);
    if (!observation) throw new Error("the fixture stream must observe step 0");
    const failed = failedAt(0);
    const unplanned = runResultFromEvents([started, observation, failed]).steps[0];
    if (!unplanned || !("incomplete" in unplanned)) throw new Error("step 0 must be incomplete");
    expect(unplanned.startedAt).toBe(observation.timestamp);
    expect(unplanned.endedAt).toBe(failed.timestamp);
    // runResultFromEvents parses what it returns, so RunResult accepts a step with no cost.
    expect(unplanned).not.toHaveProperty("cost");
    for (const key of ["startedAt", "endedAt"] as const) {
      const { [key]: _dropped, ...without } = unplanned;
      expect(RunStep.safeParse(without).success, key).toBe(false);
    }

    const planned = upToPlanned(1).find((e) => e.type === "actionPlanned");
    if (planned?.type !== "actionPlanned") throw new Error("fixture step 1 must plan an action");
    const cut = finishedAt(1, "budget_exceeded");
    const events = [started, ...stepEvents(0), ...upToPlanned(1), cut];
    const last = runResultFromEvents(events).steps.at(-1);
    if (!last || !("incomplete" in last)) throw new Error("step 1 must be incomplete");
    expect(last.endedAt).toBe(cut.timestamp);
    expect(last.cost).toEqual(planned.cost);
  });

  test("an action planned but never performed keeps its simulated time on the incomplete step", () => {
    const planned = upToPlanned(2);
    const result = runResultFromEvents([
      started,
      ...stepEvents(0),
      ...stepEvents(1),
      ...planned,
      failedAt(2),
    ]);
    const step = result.steps.at(-1);
    if (!step || !("incomplete" in step)) throw new Error("step 2 must be incomplete");
    const event = planned.find((e) => e.type === "actionPlanned");
    if (event?.type !== "actionPlanned") throw new Error("fixture step 2 must plan an action");
    expect(step.simulatedMs).toBe(event.simulatedMs);
    const steps = result.steps.map((s) => s.simulatedMs ?? 0);
    expect(result.simulatedMs).toBe(steps.reduce((a, b) => a + b, 0));
  });

  test("a step that planned nothing has no simulated time, and adds none to the run's", () => {
    const result = runResultFromEvents([started, ...stepEvents(0), ...observed(1), failedAt(1)]);
    const [first, last] = result.steps;
    if (!last || !("incomplete" in last)) throw new Error("step 1 must be incomplete");
    expect(last).not.toHaveProperty("simulatedMs");
    expect(result.simulatedMs).toBe(first?.simulatedMs);
  });

  test("a run that failed before its first plan has no simulated time", () => {
    expect(runResultFromEvents([started, ...observed(0), failedAt(0)])).not.toHaveProperty(
      "simulatedMs",
    );
    expect(runResultFromEvents([started, failedAt(0)])).not.toHaveProperty("simulatedMs");
  });
});

describe("a wasted step (issue #114)", () => {
  // Step 1 of the fixture run is on /deliveries, where the Actor was shown e1 to e4.
  // Here it is wasted instead: both answers name a ref that page does not show.
  const started = runEventFixtures[0];
  if (started?.type !== "runStarted")
    throw new Error("the fixture stream must open with runStarted");
  const stepEvents = (i: number) =>
    runEventFixtures.filter(
      (e) =>
        e.stepIndex === i &&
        e.type !== "runStarted" &&
        e.type !== "runFinished" &&
        e.type !== "runFailed",
    );
  const observedAt = (i: number): Extract<RunEvent, { type: "stepObserved" }> => {
    const event = stepEvents(i).find((e) => e.type === "stepObserved");
    if (event?.type !== "stepObserved")
      throw new Error(`the fixture stream must observe step ${i}`);
    return event;
  };
  const eventOf = (type: RunEvent["type"], i: number): RunEvent => {
    const event = stepEvents(i).find((e) => e.type === type);
    if (!event) throw new Error(`the fixture stream has no ${type} at step ${i}`);
    return event;
  };
  const answers: ActorResponse[] = [
    {
      narration: "The order history should be the next link down.",
      action: { type: "click", ref: "e5" },
    },
    { narration: "Then the one after that.", action: { type: "click", ref: "e6" } },
  ];
  const wasted = (rejected: ActorResponse[] = answers): RunEvent => ({
    type: "stepWasted",
    runId: started.runId,
    stepIndex: 1,
    timestamp: "2026-09-22T10:00:06.000Z",
    rejected,
    cost: { tokensIn: 2500, tokensOut: 410, usd: 0.0061 },
  });
  const ending = { runId: started.runId, timestamp: "2026-09-22T10:00:20.000Z", durationMs: 20000 };
  const total = { tokensIn: 9000, tokensOut: 1000, usd: 0.02 };
  const endAt = (stepIndex: number, outcome: RunOutcome): RunEvent =>
    outcome === "error"
      ? { ...ending, type: "runFailed", stepIndex, error: "llm timeout", cost: total }
      : { ...ending, type: "runFinished", stepIndex, outcome, cost: total };
  /** Step 0 lands, step 1 is wasted, step 2 lands: the run carries on. */
  const carriedOn = (rejected: ActorResponse[] = answers): RunEvent[] => [
    started,
    ...stepEvents(0),
    observedAt(1),
    wasted(rejected),
    ...stepEvents(2),
    endAt(2, "gave_up"),
  ];
  const wastedStep = (): WastedRunStep => {
    const step = runResultFromEvents(carriedOn()).steps[1];
    if (!step || !("wasted" in step)) throw new Error("step 1 must be wasted");
    return step;
  };

  test("a run that carries on after a wasted step folds and parses", () => {
    const result = runResultFromEvents(carriedOn());
    expect(result.outcome).toBe("gave_up");
    expect(result.steps.map((s) => s.stepIndex)).toEqual([0, 1, 2]);
    const [first, middle, last] = result.steps;
    expect(middle && "wasted" in middle).toBe(true);
    for (const step of [first, last]) {
      expect(step && ("wasted" in step || "incomplete" in step)).toBe(false);
    }
    expect(RunResult.safeParse(result).success).toBe(true);
  });

  test("stepWasted carries every rejected answer and the step's cost", () => {
    const event = wasted();
    expect(RunEvent.safeParse(event).success).toBe(true);
    expect(RunEvent.safeParse({ ...event, rejected: [] }).success).toBe(false);
    // No stored rejection reason: it follows from the answer.
    expect(RunEvent.safeParse({ ...event, reason: "unknown_ref" }).success).toBe(false);
  });

  test("a wasted step stores its answers and no action, and is never also incomplete", () => {
    const step = wastedStep();
    expect(RunStep.safeParse(step).success).toBe(true);
    const planned = runResultFixture.steps[1];
    if (!planned || "incomplete" in planned || "wasted" in planned || "infoShown" in planned) {
      throw new Error("fixture step 1 must be complete");
    }
    for (const extra of [
      { proposedAction: planned.proposedAction },
      { performedAction: planned.performedAction },
      { dice: [] },
      { urlAfter: planned.urlAfter },
      { screenshotPath: "runs/x/step-1.png" },
      { narration: "x" },
      { incomplete: true },
    ]) {
      expect(RunStep.safeParse({ ...step, ...extra }).success, Object.keys(extra)[0]).toBe(false);
    }
    const { cost: _cost, ...withoutCost } = step;
    expect(RunStep.safeParse(withoutCost).success).toBe(false);
    expect(RunStep.safeParse({ ...step, rejected: [] }).success).toBe(false);
  });

  test.each(["before", "after"] as const)(
    "a narration event on a wasted step, %s its stepWasted, throws",
    (where) => {
      // A refused answer keeps its narration in `rejected`; a narration event would show it twice.
      const events = carriedOn();
      const at = events.findIndex((e) => e.type === "stepWasted") + (where === "after" ? 1 : 0);
      const said: RunEvent = {
        type: "narration",
        runId: started.runId,
        stepIndex: 1,
        timestamp: "2026-09-22T10:00:05.000Z",
        text: answers[0]?.narration ?? "",
      };
      const stream = [...events.slice(0, at), said, ...events.slice(at)];
      expect(() => runResultFromEvents(stream)).toThrow(
        /step 1 is wasted but has a narration event/,
      );
    },
  );

  test.each(["actionPlanned", "actionPerformed"] as const)(
    "a wasted step that also has an %s throws",
    (type) => {
      const events = carriedOn();
      const at = events.findIndex((e) => e.type === "stepWasted");
      const stream = [...events.slice(0, at + 1), eventOf(type, 1), ...events.slice(at + 1)];
      expect(() => runResultFromEvents(stream)).toThrow(/step 1 is wasted but also has an action/);
    },
  );

  test("a wasted answer must name a ref the Actor was not shown", () => {
    const shown: ActorResponse = { narration: "Home.", action: { type: "click", ref: "e1" } };
    expect(() => runResultFromEvents(carriedOn([answers[0] as ActorResponse, shown]))).toThrow(
      /step 1 wasted an answer naming e1, which the Actor was shown/,
    );
    const noRef: ActorResponse = {
      narration: "Down.",
      action: { type: "scroll", direction: "down" },
    };
    expect(() => runResultFromEvents(carriedOn([noRef]))).toThrow(
      /step 1 wasted a scroll, which names no ref/,
    );
  });

  test.each(["budget_exceeded", "error"] as const)(
    "a wasted last step is allowed under %s",
    (outcome) => {
      const stream = [started, ...stepEvents(0), observedAt(1), wasted(), endAt(1, outcome)];
      const result = runResultFromEvents(stream);
      expect(result.outcome).toBe(outcome);
      expect(result.steps.at(-1)).toHaveProperty("wasted", true);
    },
  );

  test.each(["success", "gave_up", "cancelled"] as const)(
    "a wasted last step under %s throws: that ending needs an action that landed",
    (outcome) => {
      const stream = [started, ...stepEvents(0), observedAt(1), wasted(), endAt(1, outcome)];
      expect(() => runResultFromEvents(stream)).toThrow(
        new RegExp(`step 1 is wasted but the run ended ${outcome}`),
      );
    },
  );
});

describe("a stream that is not exactly one run", () => {
  // Each stream is the fixture stream with one event added, copied or changed.
  // The ones that throw would fold but for the single rule they break.
  const indexOf = (type: RunEvent["type"], stepIndex: number): number => {
    const i = runEventFixtures.findIndex((e) => e.type === type && e.stepIndex === stepIndex);
    if (i < 0) throw new Error(`the fixture stream has no ${type} at step ${stepIndex}`);
    return i;
  };
  const eventAt = (i: number): RunEvent => {
    const event = runEventFixtures[i];
    if (!event) throw new Error(`the fixture stream has no event ${i}`);
    return event;
  };
  const replacedAt = (i: number, event: RunEvent): RunEvent[] =>
    runEventFixtures.map((e, j) => (j === i ? event : e));
  const insertedAfter = (i: number, ...extra: RunEvent[]): RunEvent[] => [
    ...runEventFixtures.slice(0, i + 1),
    ...extra,
    ...runEventFixtures.slice(i + 1),
  ];
  const failed: RunEvent = {
    type: "runFailed",
    runId: "run_vera-hard-1",
    stepIndex: 4,
    timestamp: "2026-09-22T10:00:16.000Z",
    error: "browser context crashed",
    durationMs: 16000,
    cost: { tokensIn: 8020, tokensOut: 1180, usd: 0.0201 },
  };

  test.each([
    "stepObserved",
    "actionPlanned",
    "actionPerformed",
    "stepWasted",
    "narration",
    "runFinished",
  ] as const)("%s from another run throws", (type) => {
    const i = runEventFixtures.findIndex((e) => e.type === type);
    const foreign = { ...eventAt(i), runId: "run_other-1" };
    expect(() => runResultFromEvents(replacedAt(i, foreign))).toThrow(
      /belongs to run_other-1, not run_vera-hard-1/,
    );
  });

  test("another run's event names both runs, even after the end", () => {
    // Step 4's actionPerformed again, after runFinished: it breaks the end and
    // duplicate rules too, but the runId check comes first.
    const foreign = { ...eventAt(indexOf("actionPerformed", 4)), runId: "run_other-1" };
    expect(() => runResultFromEvents([...runEventFixtures, foreign])).toThrow(
      /belongs to run_other-1, not run_vera-hard-1/,
    );
  });

  test("narration after runFinished throws instead of joining the last step", () => {
    const late: RunEvent = {
      type: "narration",
      runId: "run_vera-hard-1",
      stepIndex: 4,
      timestamp: "2026-09-22T10:00:16.000Z",
      text: "Maybe one more look.",
    };
    expect(() => runResultFromEvents([...runEventFixtures, late])).toThrow(
      /narration at step 4 comes after runFinished/,
    );
  });

  test("a step observed after runFailed throws instead of becoming its incomplete last step", () => {
    const observed = eventAt(indexOf("stepObserved", 4));
    if (observed.type !== "stepObserved") throw new Error("the fixture stream must observe step 4");
    // Re-indexed whole, the observation too, so only its place in the stream is wrong.
    const next: RunEvent = {
      ...observed,
      stepIndex: 5,
      timestamp: "2026-09-22T10:00:17.000Z",
      observation: { ...observed.observation, stepIndex: 5 },
    };
    const unfinished = runEventFixtures.filter((e) => e.type !== "runFinished");
    expect(() => runResultFromEvents([...unfinished, failed, next])).toThrow(
      /stepObserved at step 5 comes after runFailed/,
    );
  });

  test("a second end throws", () => {
    expect(() => runResultFromEvents([...runEventFixtures, failed])).toThrow(
      /runFailed at step 4 comes after runFinished/,
    );
  });

  test("a stepObserved holding another step's observation throws", () => {
    const i = indexOf("stepObserved", 1);
    const observed = eventAt(i);
    if (observed.type !== "stepObserved") throw new Error("the fixture stream must observe step 1");
    const mismatched = { ...observed, observation: { ...observed.observation, stepIndex: 2 } };
    expect(() => runResultFromEvents(replacedAt(i, mismatched))).toThrow(
      /step 1 holds the observation of step 2/,
    );
  });

  test.each([
    ["stepObserved", 1],
    ["actionPlanned", 1],
    ["actionPerformed", 1],
    ["stepWasted", 3],
  ] as const)("a second %s in one step throws, even an exact copy", (type, step) => {
    const i = indexOf(type, step);
    expect(() => runResultFromEvents(insertedAfter(i, eventAt(i)))).toThrow(
      new RegExp(`step ${step} has a second ${type}`),
    );
  });

  test("narration may repeat in one step and is appended in order", () => {
    const i = indexOf("narration", 1);
    const said = eventAt(i);
    if (said.type !== "narration") throw new Error("the fixture stream must narrate step 1");
    const result = runResultFromEvents(insertedAfter(i, { ...said, text: "Still looking." }));
    expect(result.steps[1]?.narration).toBe(`${said.text}\nStill looking.`);
  });
});

describe("simulated time (s2-09)", () => {
  // The incomplete-step cases sit with "a run that stops mid-step", beside its helpers.
  const timed = (e: RunEvent): e is Extract<RunEvent, { type: "actionPlanned" | "stepWasted" }> =>
    e.type === "actionPlanned" || e.type === "stepWasted";
  /** The fixture stream with each timed event's `simulatedMs` set by `ms`, or dropped for undefined. */
  const retimed = (ms: (stepIndex: number) => number | undefined): RunEvent[] =>
    runEventFixtures.map((e) => {
      if (!timed(e)) return e;
      const { simulatedMs: _old, ...bare } = e;
      const value = ms(e.stepIndex);
      return value === undefined ? bare : { ...bare, simulatedMs: value };
    });

  test("the fold puts each event's simulatedMs on its step, complete or wasted, and sums them", () => {
    // A different time per step, so a step carrying another step's time fails.
    const result = runResultFromEvents(retimed((i) => 1000 * (i + 1) + 7));
    expect(result.steps.map((s) => s.simulatedMs)).toEqual([1007, 2007, 3007, 4007, 5007]);
    expect("wasted" in (result.steps[3] ?? {})).toBe(true);
    expect(result.simulatedMs).toBe(1007 + 2007 + 3007 + 4007 + 5007);
  });

  test("a run recorded before s2-09 has no simulatedMs, on the run or on a step", () => {
    const old = runResultFromEvents(retimed(() => undefined));
    expect(old).not.toHaveProperty("simulatedMs");
    for (const step of old.steps) expect(step).not.toHaveProperty("simulatedMs");
    expect(RunResult.safeParse(old).success).toBe(true);
  });

  test("a time of 0 is a time: the run's sum is 0, not absent", () => {
    const result = runResultFromEvents(retimed(() => 0));
    expect(result.simulatedMs).toBe(0);
  });
});

describe("drawOption", () => {
  const table: [
    what: string,
    probabilities: readonly number[],
    [rolled: number, option: number][],
  ][] = [
    // The fixture's sum is 0.99, as Jev rounds them: 0.725 and 0.995 land where an unscaled
    // draw would not.
    [
      "a sum below 1",
      decisionRecordFixture.probabilities,
      [
        [0, 0],
        [0.05, 1],
        [0.4, 2],
        [0.725, 3],
        [0.732, 4],
        [0.9, 6],
        [0.995, 9],
      ],
    ],
    // Running sums 0.6 and 1.2: 0.55 scales to 0.66, past the first option.
    [
      "a sum above 1",
      [0.6, 0.6],
      [
        [0.45, 0],
        [0.55, 1],
        [0.99, 1],
      ],
    ],
    [
      "a value on a running sum, which belongs to the option after it",
      [0.25, 0.25, 0.5],
      [
        [0.25, 1],
        [0.5, 2],
      ],
    ],
    // Rolled 0 included: a zero first, between or last is never drawn.
    [
      "zeros, never drawn",
      [0, 0.5, 0, 0.5, 0],
      [
        [0, 1],
        [0.499, 1],
        [0.5, 3],
        [0.999, 3],
      ],
    ],
    // So small that 0.7 of it rounds up to all of it.
    ["a subnormal total", [5e-324, 0], [[0.7, 0]]],
  ];

  test.each(table)(
    "lands where the rolled value, scaled by the total, falls in the running sums: %s",
    (_what, probabilities, cases) => {
      for (const [rolled, option] of cases) {
        expect(drawOption(probabilities, rolled), `rolled ${rolled}`).toBe(option);
      }
    },
  );

  test("throws a RangeError when nothing can be drawn", () => {
    expect(() => drawOption([0, 0], 0.5)).toThrow(RangeError);
    expect(() => drawOption([], 0.5)).toThrow(RangeError);
    for (const rolled of [1, 1.5, -0.1, Number.NaN]) {
      expect(() => drawOption([0.5, 0.5], rolled), `rolled ${rolled}`).toThrow(RangeError);
    }
  });
});

describe("DecisionRecord", () => {
  const record = decisionRecordFixture;
  const click = (ref: string): Action => ({ type: "click", ref });
  const started = runEventFixtures[0];
  if (started?.type !== "runStarted")
    throw new Error("the fixture stream must open with runStarted");
  // A Jev run sends no sampling settings.
  const { actorSampling: _sampling, ...jevStart } = started;
  const runId = started.runId;
  const at = (second: number) => `2026-09-22T10:00:0${second}.000Z`;
  // The observation fixture's /deliveries page, as the run's first step.
  const observed: RunEvent = {
    type: "stepObserved",
    runId,
    stepIndex: 0,
    timestamp: at(1),
    observation: { ...observationFixture, stepIndex: 0 },
  };
  /** Jev's draw on that page: Deliveries, which B1 left a click. */
  const planned = (decision: DecisionRecord = record): RunEvent => ({
    type: "actionPlanned",
    runId,
    stepIndex: 0,
    timestamp: at(2),
    proposedAction: click("e3"),
    performedAction: click("e3"),
    dice: [],
    cost: { tokensIn: 476, tokensOut: 0, usd: 0.00002 },
    decision,
  });
  const performed: RunEvent = {
    type: "actionPerformed",
    runId,
    stepIndex: 0,
    timestamp: at(3),
    urlAfter: "http://localhost:5174/deliveries",
  };
  const ending = {
    runId,
    stepIndex: 0,
    timestamp: at(4),
    durationMs: 4000,
    cost: { tokensIn: 476, tokensOut: 0, usd: 0.00002 },
  };
  const finished: RunEvent = { ...ending, type: "runFinished", outcome: "budget_exceeded" };
  const failed: RunEvent = { ...ending, type: "runFailed", error: "browser context crashed" };
  const plannedEvent = (fields: object) => ({ ...planned(), ...fields });
  // Fixture step 0 proposed and performed a click on e3, B1 unfired.
  const baseStep = completeStep(runResultFixture.steps[0], "fixture step 0");

  test("a record with fewer probabilities than options fails to parse", () => {
    const fewer = DecisionRecord.safeParse({
      ...record,
      probabilities: record.probabilities.slice(0, -1),
    });
    expect(fewer.success).toBe(false);
    expect(fewer.error?.issues).toEqual([
      expect.objectContaining({
        path: ["probabilities"],
        message: "one probability per option: 10 options, 9 probabilities",
      }),
    ]);
    const more = { ...record, probabilities: [...record.probabilities, 0.01] };
    expect(DecisionRecord.safeParse(more).success).toBe(false);
  });

  test("an actionPlanned whose decision draws another option than its proposedAction fails", () => {
    expect(RunEvent.safeParse(planned()).success).toBe(true);
    // B1 may still double the drawn click: the decision names what was proposed, not what ran.
    const doubled = plannedEvent({
      performedAction: { type: "doubleClick", ref: "e3" },
      dice: [{ rule: "B1", p: 0.8, rolled: 0.62, fired: true }],
    });
    expect(RunEvent.safeParse(doubled).success).toBe(true);

    const other = RunEvent.safeParse(
      plannedEvent({ proposedAction: click("e2"), performedAction: click("e2") }),
    );
    expect(other.success).toBe(false);
    expect(other.error?.issues.map((issue) => issue.path)).toEqual([["decision"]]);
    // The same numbers rolled elsewhere: 0.9 lands on scrolling down.
    const elsewhere = plannedEvent({ decision: { ...record, rolled: 0.9 } });
    expect(RunEvent.safeParse(elsewhere).success).toBe(false);

    // A stored step holds to the same rule.
    expect(CompleteRunStep.safeParse({ ...baseStep, decision: record }).success).toBe(true);
    const step = { ...baseStep, proposedAction: click("e2"), performedAction: click("e2") };
    expect(CompleteRunStep.safeParse(step).success).toBe(true);
    expect(CompleteRunStep.safeParse({ ...step, decision: record }).success).toBe(false);
  });

  test.each([
    ["rolled 1", { ...record, rolled: 1 }],
    [
      "a negative probability",
      { ...record, probabilities: [-0.02, ...record.probabilities.slice(1)] },
    ],
    ["fewer probabilities than options", { ...record, probabilities: [0.02, 0.05] }],
    ["every probability 0", { ...record, probabilities: record.probabilities.map(() => 0) }],
  ])(
    "an actionPlanned whose decision has %s fails to parse with zod issues and no RangeError",
    (_what, decision) => {
      // Zod runs the event's own refine past the record's failed checks, so the draw must not run:
      // a RangeError out of it would throw from these `safeParse` calls and fail the test.
      const event = plannedEvent({ decision });
      const parsed = RunEvent.safeParse(event);
      expect(parsed.success).toBe(false);
      for (const issue of parsed.error?.issues ?? []) expect(issue.path[0]).toBe("decision");

      const step = { ...baseStep, decision };
      expect(RunStep.safeParse(step).success).toBe(false);
      const { urlAfter: _urlAfter, ...unlanded } = step;
      const cut = { ...unlanded, incomplete: true };
      expect(IncompleteRunStep.safeParse(cut).success).toBe(false);
    },
  );

  test("a malformed decision on an unparsed event folds to invalid_run_events, never a RangeError", () => {
    // The fold takes events as typed; RunResult.parse is the first to read the record.
    const unparsed = planned({ ...record, rolled: 1 });
    expect(() => runResultFromEvents([jevStart, observed, unparsed, performed, finished])).toThrow(
      WayfordError,
    );
  });

  test("the fold copies a decision from actionPlanned onto the step, complete or cut off", () => {
    const landed = runResultFromEvents([jevStart, observed, planned(), performed, finished]);
    const step = completeStep(landed.steps[0], "the drawn step");
    expect(step.decision).toEqual(record);
    expect(step.proposedAction).toEqual(click("e3"));

    const cut = runResultFromEvents([jevStart, observed, planned(), failed]);
    expect(cut.outcome).toBe("error");
    const last = cut.steps[0];
    if (!last || !("incomplete" in last)) throw new Error("the cut-off step must be incomplete");
    expect(last.decision).toEqual(record);
    expect(last.proposedAction).toEqual(click("e3"));
    expect(last.urlAfter).toBeUndefined();
  });

  test("a step planned without a decision has no decision key, so an LLM run folds as before", () => {
    // toEqual skips a key set to undefined, so the fixture replay alone would not catch one.
    for (const step of runResultFromEvents(runEventFixtures).steps) {
      expect(step).not.toHaveProperty("decision");
    }
  });

  test("an incomplete step with a decision and no audit fields fails", () => {
    const cut = runResultFromEvents([jevStart, observed, planned(), failed]).steps[0];
    if (!cut || !("incomplete" in cut)) throw new Error("the cut-off step must be incomplete");
    expect(IncompleteRunStep.safeParse(cut).success).toBe(true);
    const {
      proposedAction: _proposed,
      performedAction: _performed,
      dice: _dice,
      cost: _cost,
      ...unplanned
    } = cut;
    const drewNothing = IncompleteRunStep.safeParse(unplanned);
    expect(drewNothing.success).toBe(false);
    expect(drewNothing.error?.issues.map((issue) => issue.path)).toEqual([["decision"]]);
    const { decision: _decision, ...bare } = unplanned;
    expect(IncompleteRunStep.safeParse(bare).success).toBe(true);
    // The drawn option must still be the proposed action.
    const other = { ...cut, proposedAction: click("e2"), performedAction: click("e2") };
    expect(IncompleteRunStep.safeParse(other).success).toBe(false);
  });
});

describe("the limit and the step cap (issue #196)", () => {
  const started = runEventFixtures[0];
  if (started?.type !== "runStarted")
    throw new Error("the fixture stream must open with runStarted");
  const finished = runEventFixtures.at(-1);
  if (finished?.type !== "runFinished") throw new Error("the fixture stream must end finished");
  const middle = runEventFixtures.slice(1, -1);
  /** The fixture's five steps on a cap of `maxSteps`, ended `budget_exceeded` by `limit`. */
  const ranOut = (maxSteps: number | undefined, limit: RunLimit | undefined): RunEvent[] => {
    const { maxSteps: _cap, ...bare } = started;
    return [
      maxSteps === undefined ? bare : { ...bare, maxSteps },
      ...middle,
      { ...finished, outcome: "budget_exceeded", ...(limit === undefined ? {} : { limit }) },
    ];
  };

  test("the record carries the cap from runStarted and the limit from runFinished", () => {
    const result = runResultFromEvents(ranOut(5, "steps"));
    expect(result.maxSteps).toBe(5);
    expect(result.limit).toBe("steps");
    expect(runResultFromEvents(ranOut(20, "clock")).limit).toBe("clock");
  });

  test("a run recorded before either field still folds, with neither key", () => {
    const result = runResultFromEvents(ranOut(undefined, undefined));
    expect(result.outcome).toBe("budget_exceeded");
    expect(result).not.toHaveProperty("maxSteps");
    expect(result).not.toHaveProperty("limit");
  });

  test.each(["success", "gave_up", "cancelled"] as const)(
    "runFinished refuses a limit beside %s",
    (outcome) => {
      expect(RunEvent.safeParse({ ...finished, outcome, limit: "clock" }).success).toBe(false);
      expect(RunEvent.safeParse({ ...finished, outcome }).success).toBe(true);
    },
  );

  test("the record refuses a limit on an outcome no limit gives", () => {
    // The fixture gave up within its cap, so only the limit is wrong; "steps" would also break
    // the cap's own rule, and pass without this one.
    expect(RunResult.safeParse({ ...runResultFixture, limit: "clock" }).success).toBe(false);
  });

  test("no run has more steps than its cap, and one the cap ended has exactly that many", () => {
    // Five steps on a cap of four: a step ran past the cap.
    expect(() => runResultFromEvents(ranOut(4, "clock"))).toThrow(/more than its cap of 4/);
    // The cap of six never came, so the clock ended the run, not the cap.
    expect(() => runResultFromEvents(ranOut(6, "steps"))).toThrow(/not its cap of 6/);
    expect(runResultFromEvents(ranOut(6, "clock")).limit).toBe("clock");
  });
});

describe("the step an information goal ends on (#7)", () => {
  // Fixture step 0 clicks Deliveries. On the /deliveries page that click leaves, Quillmere draws
  // the parcel's arrival, so a run checked against it is shown the information there.
  const started = runEventFixtures[0];
  if (started?.type !== "runStarted")
    throw new Error("the fixture stream must open with runStarted");
  // As a run recorded before #7 opens: with no condition. The runs below set their own.
  const { success: _success, ...bareStart } = started;
  const runId = started.runId;
  const expected = "Friday between 10:00 and 14:00";
  const checkedOn = (value = expected): RunEvent => ({
    ...bareStart,
    success: { type: "infoShown", expected: value },
  });
  const urlGoal: SuccessCondition = { type: "urlMatches", pattern: "**/deliveries" };
  const stepEvents = (i: number) =>
    runEventFixtures.filter(
      (e) =>
        e.stepIndex === i &&
        e.type !== "runStarted" &&
        e.type !== "runFinished" &&
        e.type !== "runFailed",
    );
  /** The arrival sentence as Quillmere draws it: `measurement.json`'s listitem, 17 px at 15.797:1. */
  const arrival: ObservedElement = {
    ref: "e7",
    key: "main//listitem:1 parcel in transit, expected Friday between 10:00 and 14:00.",
    role: "listitem",
    name: "1 parcel in transit, expected Friday between 10:00 and 14:00.",
    bbox: { x: 224, y: 271.40625, width: 832, height: 50.5 },
    metrics: { contrast: 15.797, fontPx: 17 },
    state: "visible",
    decisions: [],
  };
  /** The observation fixture's /deliveries page as step `stepIndex`, `added` after its elements. */
  const deliveries = (
    stepIndex: number,
    added: ObservedElement[] = [arrival],
  ): FullObservation => ({
    ...observationFixture,
    stepIndex,
    elements: [...observationFixture.elements, ...added],
  });
  const at = (second: number) => `2026-09-22T10:00:${String(second).padStart(2, "0")}.000Z`;
  const cost = { tokensIn: 1200, tokensOut: 220, usd: 0.0035 };
  const observedAt = (stepIndex: number, observation: FullObservation): RunEvent => ({
    type: "stepObserved",
    runId,
    stepIndex,
    timestamp: at(1 + 3 * stepIndex),
    observation,
  });
  /** Step `stepIndex` plans `action` and performs it, landing on `urlAfter`. */
  const actedAt = (stepIndex: number, action: Action, urlAfter: string): RunEvent[] => [
    {
      type: "actionPlanned",
      runId,
      stepIndex,
      timestamp: at(2 + 3 * stepIndex),
      proposedAction: action,
      performedAction: action,
      dice: [],
      cost,
      simulatedMs: 2700,
    },
    { type: "actionPerformed", runId, stepIndex, timestamp: at(3 + 3 * stepIndex), urlAfter },
  ];
  /** Step `stepIndex` wasted: its one answer names a ref no page here shows. */
  const wastedAt = (stepIndex: number): RunEvent => ({
    type: "stepWasted",
    runId,
    stepIndex,
    timestamp: at(3 + 3 * stepIndex),
    rejected: [
      { narration: "The tracking link should be next.", action: { type: "click", ref: "e9" } },
    ],
    cost,
    simulatedMs: 2700,
  });
  const endAt = (stepIndex: number, outcome: RunOutcome): RunEvent => {
    const ending = { runId, stepIndex, timestamp: at(10), durationMs: 10000, cost };
    return outcome === "error"
      ? { ...ending, type: "runFailed", error: "the browser context would not close" }
      : { ...ending, type: "runFinished", outcome };
  };
  /** Step 0 clicks Deliveries, and step 1 is shown `value` on `page`, the page that click left. */
  const shownRun = (value = expected, page = deliveries(1)): RunEvent[] => [
    checkedOn(value),
    ...stepEvents(0),
    observedAt(1, page),
    endAt(1, "success"),
  ];
  /** A step the test knows is a shown step, narrowed so its element typechecks. */
  const shownStep = (step: RunStep | undefined, what: string): ShownRunStep => {
    if (!step || !("infoShown" in step)) throw new Error(`${what} must be a shown step`);
    return step;
  };
  /** Every message `RunResult` refuses `record` with: none when it parses. */
  const messagesOf = (record: object): string[] => {
    const parsed = RunResult.safeParse(record);
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
  };

  test("runStarted and RunResult take success, and a record without it still parses", () => {
    const infoGoal: SuccessCondition = { type: "infoShown", expected };
    const { success: _resultSuccess, ...bareResult } = runResultFixture;
    for (const success of [infoGoal, urlGoal]) {
      expect(RunEvent.safeParse({ ...bareStart, success }).success).toBe(true);
      expect(RunResult.safeParse({ ...bareResult, success }).success).toBe(true);
    }
    // The condition is held to its own schema: a blank value, a letterless one, an unknown kind.
    for (const success of [
      { type: "infoShown", expected: " " },
      { type: "infoShown", expected: "$" },
      { type: "answerGiven", expected },
    ]) {
      expect(RunEvent.safeParse({ ...bareStart, success }).success).toBe(false);
      expect(RunResult.safeParse({ ...bareResult, success }).success).toBe(false);
    }
    // A run recorded before #7 carries none.
    expect(RunEvent.safeParse(bareStart).success).toBe(true);
    expect(RunResult.safeParse(bareResult).success).toBe(true);
    // The fold copies it from runStarted, and leaves the key out when runStarted has none.
    const rest = runEventFixtures.slice(1);
    const checked = runResultFromEvents([{ ...bareStart, success: urlGoal }, ...rest]);
    expect(checked.success).toEqual(urlGoal);
    expect(runResultFromEvents([bareStart, ...rest])).not.toHaveProperty("success");
  });

  test("a shown step parses as the last step of a success under an infoShown condition after a complete step, and each break is refused with its message", () => {
    const run = runResultFromEvents(shownRun());
    expect(RunResult.safeParse(run).success).toBe(true);
    const landed = completeStep(run.steps[0], "step 0");
    const shown = shownStep(run.steps[1], "step 1");
    const wasted = runResultFixture.steps[3];
    if (!wasted || !("wasted" in wasted)) throw new Error("fixture step 3 must be wasted");
    const { success: _success, ...unchecked } = run;
    const outcomes = ["gave_up", "budget_exceeded", "error", "cancelled"] as const;
    const breaks: [what: string, record: object, message: string][] = [
      [
        "not last",
        { ...run, steps: [landed, shown, { ...landed, stepIndex: 2 }] },
        "step 1 shows the information but is not the last step",
      ],
      [
        "after a wasted step",
        { ...run, steps: [landed, { ...wasted, stepIndex: 1 }, { ...shown, stepIndex: 2 }] },
        "step 2 shows the information but does not follow a step whose action landed",
      ],
      [
        "first",
        { ...run, steps: [{ ...shown, stepIndex: 0 }] },
        "step 0 shows the information but does not follow a step whose action landed",
      ],
      ...outcomes.map((outcome): [string, object, string] => [
        `ended ${outcome}`,
        { ...run, outcome },
        `step 1 shows the information but the run ended ${outcome}; only a success ends on the step that showed it`,
      ]),
      [
        "a URL condition",
        { ...run, success: urlGoal },
        "step 1 shows the information but the run was checked against urlMatches; only an infoShown condition ends on a shown step",
      ],
      [
        "no condition",
        unchecked,
        "step 1 shows the information but the run recorded no condition; only an infoShown condition ends on a shown step",
      ],
      [
        "a ref its observation lacks",
        { ...run, steps: [landed, { ...shown, infoShown: "e9" }] },
        "step 1 shows the information in e9, a ref its observation lacks",
      ],
    ];
    for (const [what, record, message] of breaks) {
      expect(messagesOf(record), what).toContain(message);
    }
    const lacking = RunResult.safeParse({ ...run, steps: [landed, { ...shown, infoShown: "e9" }] });
    expect(lacking.error?.issues.map((issue) => issue.path)).toEqual([["steps", 1, "infoShown"]]);
    // Structure only: a ref its observation has parses, whatever its element says. Which element
    // holds the value is the fold's to derive, as a wasted step's refs are its to check.
    const degraded = { ...run, steps: [landed, { ...shown, infoShown: "e6" }] };
    expect(messagesOf(degraded)).toEqual([]);
  });

  test("a success under an infoShown condition that ends on a complete step is refused", () => {
    const run = runResultFromEvents(shownRun());
    const message =
      "a success on an infoShown condition ends on the step that showed the information";
    expect(messagesOf({ ...run, steps: run.steps.slice(0, 1) })).toEqual([message]);
    expect(messagesOf({ ...run, steps: [] })).toEqual([message]);
    // A URL goal's success ends on the action that landed, as before.
    expect(messagesOf({ ...run, success: urlGoal, steps: run.steps.slice(0, 1) })).toEqual([]);
    // The fold refuses the stream too: the run says it succeeded, and no page showed the value.
    const landedOnly = [checkedOn(), ...stepEvents(0), endAt(0, "success")];
    expect(() => runResultFromEvents(landedOnly)).toThrow(message);
  });

  test("the cap allows maxSteps + 1 steps when the last is shown, and limit steps still needs exactly maxSteps", () => {
    const run = runResultFromEvents(shownRun());
    const [landed, shown] = run.steps;
    if (!landed || !shown) throw new Error("the shown run has two steps");
    // One click, the last the cap allows, then the step that showed the information.
    expect(messagesOf({ ...run, maxSteps: 1 })).toEqual([]);
    // Only the shown step stands past the cap: a second click does not.
    const twice = [landed, { ...landed, stepIndex: 1 }, { ...shown, stepIndex: 2 }];
    expect(messagesOf({ ...run, maxSteps: 1, steps: twice })).toEqual([
      "the run has 3 steps, more than its cap of 1 and the shown step past it",
    ]);
    // The cap ends a run budget_exceeded, which never ends on a shown step: it counts every step.
    const capped = { ...run, outcome: "budget_exceeded", limit: "steps", maxSteps: 1 };
    expect(messagesOf(capped)).toContain(
      "the step cap ended the run, but it has 2 steps, not its cap of 1",
    );
    expect(messagesOf({ ...capped, steps: [landed] })).toEqual([]);
  });

  test("the fold derives the shown step's element from its observation and the run's condition", () => {
    const elementOf = (events: RunEvent[]) =>
      shownStep(runResultFromEvents(events).steps.at(-1), "the last step").infoShown;
    expect(elementOf(shownRun())).toBe("e7");
    // Another value on the same page: the heading holds it.
    expect(elementOf(shownRun("Your deliveries"))).toBe("e5");
    // The same value said twice on the page: the first element in observation order holds it.
    const said = "Your parcel comes Friday between 10:00 and 14:00";
    const restated = deliveries(1).elements.map((element) =>
      element.ref === "e5" ? { ...element, key: `main//heading:${said}`, name: said } : element,
    );
    expect(elementOf(shownRun(expected, { ...deliveries(1), elements: restated }))).toBe("e5");
    // So the record alone names it again: the stored observation and the stored condition.
    const run = runResultFromEvents(shownRun());
    expect(run.success).toEqual({ type: "infoShown", expected });
    const step = shownStep(run.steps.at(-1), "the last step");
    if (run.success?.type !== "infoShown") throw new Error("the record keeps its condition");
    const again = infoShownIn(toActorObservation(step.fullObservation), run.success.expected);
    expect(again).toBe(step.infoShown);
  });

  test("the fold refuses a run that went on from a page an action left that already showed the value", () => {
    const message =
      "step 1 went on from a page that already showed the information in e7; the run ends on the first page an action leaves that shows it";
    const deliveriesUrl = "http://localhost:5174/deliveries";
    const shownAndLeft = [checkedOn(), ...stepEvents(0), observedAt(1, deliveries(1))];
    // Shown the arrival on the page step 0's click left, the run planned an action there anyway.
    const planned = [...shownAndLeft, ...actedAt(1, { type: "giveUp" }, deliveriesUrl)];
    expect(() => runResultFromEvents([...planned, endAt(1, "gave_up")])).toThrow(message);
    // Or wasted the step there.
    expect(() =>
      runResultFromEvents([...shownAndLeft, wastedAt(1), endAt(1, "budget_exceeded")]),
    ).toThrow(message);
    // A run that failed is held to it too: it planned on that page before it fell over.
    const cut = [...shownAndLeft, ...actedAt(1, { type: "giveUp" }, deliveriesUrl).slice(0, 1)];
    expect(() => runResultFromEvents([...cut, endAt(1, "error")])).toThrow(message);

    // On a page that does not show the value, or for a goal of another kind, the run went on.
    const ran = [
      [...planned, endAt(1, "gave_up")],
      [...shownAndLeft, wastedAt(1), endAt(1, "budget_exceeded")],
    ];
    const unshown = (events: RunEvent[]) =>
      events.map((e) =>
        e.type === "stepObserved" && e.stepIndex === 1 ? observedAt(1, deliveries(1, [])) : e,
      );
    for (const events of ran) {
      expect(() => runResultFromEvents(unshown(events))).not.toThrow();
      const urlRun = [{ ...bareStart, success: urlGoal }, ...events.slice(1)];
      expect(() => runResultFromEvents(urlRun)).not.toThrow();
    }
  });

  test("the fold refuses a shown step whose observation shows no element holding it", () => {
    const message = `step 1 ended the run on information shown, but no visible element of its observation holds "${expected}"`;
    // A page that does not say it.
    expect(() => runResultFromEvents(shownRun(expected, deliveries(1, [])))).toThrow(message);
    // A page that says it where the persona cannot read it: cut by P3, or partly legible, even
    // where the mask spared the value.
    const { ref: _ref, ...unnumbered } = arrival;
    const cut: ObservedElement = {
      ...unnumbered,
      metrics: { contrast: 15.797, fontPx: 12 },
      state: "invisible",
      decisions: [
        {
          stage: "perception",
          rule: "P3",
          metric: "fontPx",
          value: 12,
          threshold: 16,
          state: "invisible",
        },
      ],
    };
    const misread: ObservedElement = {
      ...arrival,
      metrics: { contrast: 2.1, fontPx: 17 },
      state: "degraded",
      maskedName: "1 p▒rcel in tr▒nsit, expected Friday between 10:00 and 14:00.",
      decisions: [
        {
          stage: "perception",
          rule: "P1",
          metric: "contrast",
          value: 2.1,
          threshold: 3,
          rolled: 0.37,
          state: "degraded",
        },
      ],
    };
    for (const element of [cut, misread]) {
      expect(() => runResultFromEvents(shownRun(expected, deliveries(1, [element])))).toThrow(
        message,
      );
    }
  });

  test("a success whose close then failed folds to an error run that ends on an unchecked incomplete step", () => {
    // The loop emitted the shown step's observation and then failed to close the run. A listener
    // that threw on that stepObserved leaves the same stream.
    const run = runResultFromEvents([
      checkedOn(),
      ...stepEvents(0),
      observedAt(1, deliveries(1)),
      endAt(1, "error"),
    ]);
    expect(run.outcome).toBe("error");
    const last = run.steps.at(-1);
    if (!last || !("incomplete" in last)) throw new Error("step 1 must be incomplete");
    expect(last).not.toHaveProperty("infoShown");
    expect(last.proposedAction).toBeUndefined();
    // Its page holds the value, and the fold neither names an element nor throws.
    expect(infoShownIn(toActorObservation(last.fullObservation), expected)).toBe("e7");
  });

  test("step 0's observation holding the value is not checked, nor one after a wasted step", () => {
    // The run starts on a page that already shows the value. No action left it, so the run goes
    // on from it, and succeeds on the page its first click leaves.
    const startShown = stepEvents(0).map((e) =>
      e.type === "stepObserved" ? observedAt(0, deliveries(0)) : e,
    );
    const fromStart = [
      checkedOn(),
      ...startShown,
      observedAt(1, deliveries(1)),
      endAt(1, "success"),
    ];
    expect(shownStep(runResultFromEvents(fromStart).steps.at(-1), "step 1").infoShown).toBe("e7");
    // A wasted step lands no action, so the page the run observes after it is not checked either.
    const afterWasted = [
      checkedOn(),
      ...stepEvents(0),
      observedAt(1, deliveries(1, [])),
      wastedAt(1),
      observedAt(2, deliveries(2)),
      ...actedAt(2, { type: "click", ref: "e1" }, "http://localhost:5174/"),
      endAt(2, "budget_exceeded"),
    ];
    expect(runResultFromEvents(afterWasted).outcome).toBe("budget_exceeded");
  });

  test('the shown step\'s narration is "" and it adds no simulated time', () => {
    const run = runResultFromEvents(shownRun());
    const landed = completeStep(run.steps[0], "step 0");
    const shown = shownStep(run.steps[1], "step 1");
    expect(shown.narration).toBe("");
    expect(shown).not.toHaveProperty("simulatedMs");
    expect(shown).not.toHaveProperty("screenshotPath");
    expect(run.simulatedMs).toBe(landed.simulatedMs);
    // It starts when its observation was ready and ends with the run, as an incomplete step does.
    expect(shown.startedAt).toBe(at(4));
    expect(shown.endedAt).toBe(at(10));
    // No model was asked and no action ran: the schema takes none of another step's fields.
    for (const extra of [
      { narration: "There it is: Friday." },
      { simulatedMs: 0 },
      { screenshotPath: "runs/run_vera-hard-1/step-1.png" },
      { urlAfter: "http://localhost:5174/deliveries" },
      { cost: landed.cost },
      { proposedAction: landed.proposedAction },
      { incomplete: true },
      { wasted: true },
    ]) {
      expect(RunStep.safeParse({ ...shown, ...extra }).success, Object.keys(extra)[0]).toBe(false);
    }
    expect(RunStep.safeParse({ ...shown, infoShown: "the arrival" }).success).toBe(false);
    expect(RunStep.safeParse(shown).success).toBe(true);
  });

  test("the info fixture's events fold to its result", () => {
    expect(runResultFromEvents(infoRunEventFixtures)).toEqual(infoRunResultFixture);
    // Step 0 clicks Deliveries, and step 1 is the page that click left, which shows the arrival.
    expect(infoRunResultFixture.steps).toHaveLength(2);
    const [first, second] = infoRunResultFixture.steps;
    const landed = completeStep(first, "info step 0");
    const shown = shownStep(second, "info step 1");
    expect(shown.urlBefore).toBe(landed.urlAfter);
    expect(shown.infoShown).toBe("e7");
    // The one model call was step 0's.
    expect(infoRunResultFixture.cost).toEqual(landed.cost);
  });

  test("each fixture run's success is its task's", () => {
    const infoStarted = infoRunEventFixtures[0];
    if (infoStarted?.type !== "runStarted") {
      throw new Error("the info fixture stream must open with runStarted");
    }
    const runs = [
      { name: "run-events.json", run: started },
      { name: "run-result.json", run: runResultFixture },
      { name: "run-events-info.json", run: infoStarted },
      { name: "run-result-info.json", run: infoRunResultFixture },
    ];
    for (const { name, run } of runs) {
      expect(run.success, name).toBeDefined();
      expect(run.success, name).toEqual(taskFixture(run.taskId).success);
    }
  });
});
