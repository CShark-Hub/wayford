/**
 * A run happens twice: once as a live stream and once as a stored record.
 *
 * `RunEvent` is the stream. The ring watches it to move avatars, the dashboard
 * replays it step by step, the Analyst reads it as evidence. It is a closed
 * union keyed by `type` so a consumer can exhaustively switch on it and a new
 * event kind cannot slip through untyped.
 *
 * `RunResult` is the record at rest. It is not authored by hand at run time; it
 * is what `runResultFromEvents` folds the stream into. That reducer is the
 * contract the ring and the dashboard depend on, so it lives here, in `core`,
 * and is pure: given the same events it returns the same result, with no clock,
 * no disk and no randomness of its own.
 *
 * The Actor/evidence split of `observation.ts` still holds. The Actor is fed
 * `Observation`; the stream and the record carry `FullObservation`, because
 * their readers — the operator, the dashboard, the Analyst — are allowed the
 * evidence the Actor is not. The Actor-facing text stored on each step is a
 * pure projection of that evidence (`toActorObservation` then
 * `renderObservationForModel`), never a second source of truth.
 */
import { z } from "zod";
import { Action, ActorResponse, checkActionRef, ElementRef } from "./action.js";
import { WayfordError } from "./error.js";
import { FullObservation, renderObservationForModel, toActorObservation } from "./observation.js";
import {
  ContrastRatio,
  HttpUrl,
  Probability,
  ProfileId,
  RuleId,
  RunId,
  Seed,
  StepIndex,
  SweepId,
  TaskId,
} from "./primitives.js";
import { infoShownIn, SuccessCondition } from "./task.js";

// ---------------------------------------------------------------------------
// Roles, cost, outcome
// ---------------------------------------------------------------------------

/** The four LLM roles (`AGENTS.md`, "Separated LLM roles"). */
export const LLM_ROLES = ["extractor", "scout", "actor", "analyst"] as const;

export const LlmRole = z.enum(LLM_ROLES);
export type LlmRole = z.infer<typeof LlmRole>;

/**
 * Which model played the Actor in this run: the LLM's model id, or Jev's on a
 * Jev run (`docs/adr/0001-jev-actor-backend.md`). Keyed by role, like the model
 * config (`docs/PLAN.md`, "AI access"). The Actor is the only role that runs
 * inside a run: the Extractor runs once per task (`POST /tasks`), and the
 * Analyst once over a whole run set. Their model ids belong on those records; a
 * run that had to carry them would invent them.
 *
 * A Scout attempt (`s2-04`) is a run too: Scout walks the task through the same
 * loop, with its own full-vision profile, and plays the Actor's part. On such a
 * run `actor` names Scout's model, which its `GroundTruth` records again as
 * `modelId`.
 */
export const ModelIds = z
  .object({
    actor: z.string().min(1),
  })
  .strict();
export type ModelIds = z.infer<typeof ModelIds>;

/**
 * Which sweep a run belongs to, and the value it ran at (issue #64). Absent on
 * a run outside a sweep. A sweep moves one of two capability axes (`docs/PLAN.md`
 * F9, A8), and each takes the range of the profile field it sets
 * (`docs/PLAN.md` F9 AC4): `contrast` sets `perception.contrast.threshold`, a
 * `ContrastRatio`; `maxElements` sets `behaviour.maxElements`, a positive
 * integer. The value is a record of the swept profile, not a second input to it.
 */
export const RunSweep = z.discriminatedUnion("axis", [
  z.object({ sweepId: SweepId, axis: z.literal("contrast"), value: ContrastRatio }).strict(),
  z
    .object({
      sweepId: SweepId,
      axis: z.literal("maxElements"),
      value: z.number().int().positive(),
    })
    .strict(),
]);
export type RunSweep = z.infer<typeof RunSweep>;

/** The most seeds one run set takes: `POST /runs` and a sweep. */
export const MAX_RUN_SET_SEEDS = 10;

/**
 * Token counts and dollars, for a run or for one step. Whole tokens; USD is a
 * real number. A run's total can exceed the sum of its steps: a step's cost
 * travels on its `actionPlanned` or its `stepWasted`, so the calls of a step
 * the run stopped in before either are billed in the run's total only.
 */
export const Cost = z
  .object({
    tokensIn: z.number().int().nonnegative(),
    tokensOut: z.number().int().nonnegative(),
    usd: z.number().nonnegative(),
  })
  .strict();
export type Cost = z.infer<typeof Cost>;

/**
 * The sampling settings one LLM call was sent. The adapter returns them for
 * every role; a run keeps the Actor's as `actorSampling`. Sent, not applied: a
 * provider may ignore either value, so they are a record, not a way to make a
 * live model answer the same twice (`docs/PLAN.md` A20, F5 AC1).
 */
export const Sampling = z
  .object({
    /** The OpenAI-compatible range. */
    temperature: z.number().min(0).max(2),
    /** Present only when the caller passed one. Not a `Seed`: it never feeds
     *  `rng`. At most 2^31 - 1, because some providers type `seed` as a signed
     *  32-bit integer and would refuse a larger one. */
    providerSeed: z
      .number()
      .int()
      .min(0)
      .max(2 ** 31 - 1)
      .optional(),
  })
  .strict();
export type Sampling = z.infer<typeof Sampling>;

/**
 * How a run ended. `gave_up` is the Actor's own decision (a `giveUp` action);
 * `budget_exceeded` is the loop cutting it off (`docs/PLAN.md` F5 AC5);
 * `error` is a crash. They are kept apart (`m0-05`, "Constraints") because
 * "the person gave up" and "the tool fell over" are different findings.
 *
 * `cancelled`: a person stopped the run's race (#6). It is not a result, so it
 * never counts in k/n, the Analyst or a sweep. Today io gives it only to a run
 * it dropped from the queue before it started. That run's stream is the one
 * `runFinished`, which never folds into a record, because a stream must open
 * with `runStarted`. It comes last, so a list printed in this order starts as
 * it did before #6.
 */
export const RUN_OUTCOMES = [
  "success",
  "gave_up",
  "budget_exceeded",
  "error",
  "cancelled",
] as const;

export const RunOutcome = z.enum(RUN_OUTCOMES);
export type RunOutcome = z.infer<typeof RunOutcome>;

/** The ways a run finishes without crashing; `error` belongs to `runFailed`. */
export const FINISHED_OUTCOMES = ["success", "gave_up", "budget_exceeded", "cancelled"] as const;

export const FinishedOutcome = z.enum(FINISHED_OUTCOMES);
export type FinishedOutcome = z.infer<typeof FinishedOutcome>;

/**
 * Which limit cut a `budget_exceeded` run off: `steps`, the loop's step cap, or
 * `clock`, the persona's `budgetSeconds` on the simulated clock (B3,
 * `docs/RULES.md` stage 7). Kept apart because "out of time" and "stopped by
 * the engine's guard" are read differently (issue #196). Optional on the
 * record: runs stored before it carry none. A `clock` run with no
 * `simulatedMs` was ended by the wall clock, as every run before s2-09 was.
 */
export const RUN_LIMITS = ["steps", "clock"] as const;

export const RunLimit = z.enum(RUN_LIMITS);
export type RunLimit = z.infer<typeof RunLimit>;

/** The step cap a run was given: a positive whole number of steps, wasted ones included. The
 *  shown step an information goal ends on is not counted: it may stand one past the cap (#7). */
export const MaxSteps = z.number().int().positive();

/**
 * Time on B3's simulated clock (`docs/RULES.md` stage 7, "B3 in detail"), in whole ms: a step's,
 * or the sum of a run's steps. Never read off a clock.
 */
const SimulatedMs = z.number().int().nonnegative();

// ---------------------------------------------------------------------------
// Behaviour dice
// ---------------------------------------------------------------------------

/**
 * The behaviour rules that roll dice (`docs/RULES.md`, stage 7). B3 is a
 * budget on the simulated clock, not a dice, so it never appears in a step's
 * dice log.
 */
export const DICE_RULES = ["B1", "B2", "B4"] as const;
export const DiceRule = RuleId.extract(DICE_RULES);
export type DiceRule = z.infer<typeof DiceRule>;

/**
 * The firing rule: a roll fires when it is strictly below p. `rolled` is drawn
 * in [0, 1), so p 0 never fires and p 1 always does.
 */
export function diceFires(p: number, rolled: number): boolean {
  return rolled < p;
}

/**
 * One roll, as logged. `p` is the probability the rule resolved for this
 * action (the profile knob for B1 and B2, the effective-width model for B4),
 * `rolled` the value drawn, and `fired` must equal `diceFires(p, rolled)`: a
 * stored flag that disagrees with its own numbers is rejected.
 */
export const DiceRoll = z
  .object({ rule: DiceRule, p: Probability, rolled: Probability.lt(1), fired: z.boolean() })
  .strict()
  .superRefine((roll, ctx) => {
    if (roll.fired !== diceFires(roll.p, roll.rolled)) {
      ctx.addIssue({ code: "custom", path: ["fired"], message: "fired must equal rolled < p" });
    }
  });
export type DiceRoll = z.infer<typeof DiceRoll>;

/** The three audit fields, present together on a step and on `actionPlanned`. */
type DiceAudit = { proposedAction: Action; performedAction: Action; dice: DiceRoll[] };

/**
 * Whether two actions are one. Stringify is a sound equality here: every `Action` member is strict
 * and flat, and parsed objects keep the schema's key order.
 */
function sameAction(a: Action | undefined, b: Action): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Structural checks only: one roll per rule, B1 and B4 roll on a `click` alone,
 * a fired B1 performs a `doubleClick`, a fired B2 performs a `scroll`, and no
 * rewrite of the proposed action without a fired roll. Whether a rewrite is the
 * right one (which neighbour B4 hit) is s2-03's to test.
 */
function checkDice(audit: DiceAudit, ctx: z.RefinementCtx): void {
  const rules = audit.dice.map((d) => d.rule);
  if (new Set(rules).size !== rules.length) {
    ctx.addIssue({
      code: "custom",
      path: ["dice"],
      message: "a rule rolls at most once per action",
    });
  }
  for (const [i, d] of audit.dice.entries()) {
    if ((d.rule === "B1" || d.rule === "B4") && audit.proposedAction.type !== "click") {
      ctx.addIssue({
        code: "custom",
        path: ["dice", i],
        message: `${d.rule} rolls on a click only`,
      });
    }
    const performs = d.rule === "B1" ? "doubleClick" : d.rule === "B2" ? "scroll" : undefined;
    if (d.fired && performs && audit.performedAction.type !== performs) {
      ctx.addIssue({
        code: "custom",
        path: ["performedAction"],
        message: `a fired ${d.rule} performs a ${performs}`,
      });
    }
  }
  if (
    !sameAction(audit.proposedAction, audit.performedAction) &&
    !audit.dice.some((d) => d.fired)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["performedAction"],
      message: "without a fired roll the performed action is the proposed one",
    });
  }
}

// ---------------------------------------------------------------------------
// Decision draw
// ---------------------------------------------------------------------------

/**
 * The option a rolled value in [0, 1) lands on: the first whose running total exceeds
 * `rolled × total`. Scaled by the total because Jev rounds each probability, so the sum misses 1
 * (s2-05). An option with probability 0 is never drawn. Throws a `RangeError` when nothing can be
 * drawn (a total of 0, or `rolled` outside [0, 1)); `checkDecision` calls it only on a record
 * `DecisionRecord` accepts, so a schema never throws it.
 */
export function drawOption(probabilities: readonly number[], rolled: number): number {
  if (!(rolled >= 0 && rolled < 1)) {
    throw new RangeError(`a rolled value is in [0, 1), not ${rolled}`);
  }
  const running: number[] = [];
  let sum = 0;
  for (const p of probabilities) {
    sum += p;
    running.push(sum);
  }
  // The total is the last running total itself, so the two agree to the last bit.
  const total = running.at(-1) ?? 0;
  if (!(total > 0)) {
    throw new RangeError(`nothing can be drawn: the probabilities sum to ${total}`);
  }
  const reached = rolled * total;
  // Strictly below, as in `diceFires`: an option of probability 0 adds nothing to the running
  // total, so a value that reaches its start has already reached its end.
  const drawn = running.findIndex((runningTotal) => reached < runningTotal);
  // `rolled × total` is below the total unless the total is subnormal, where it can round up to
  // it. The value then lands on the option that brought the running total to the total, which
  // has a probability above 0.
  return drawn === -1 ? running.indexOf(total) : drawn;
}

/**
 * One option a decision backend was offered: the action it stands for, and the words it was
 * offered under.
 */
export const DecisionOption = z.object({ action: Action, description: z.string().min(1) }).strict();
export type DecisionOption = z.infer<typeof DecisionOption>;

/**
 * How a decision backend chose a step's action (ADR 0001 §4): the options in the order offered,
 * one probability per option as the backend sent it (unnormalised), its confidence, and the value
 * rolled on the run's decision stream. The action is `options[drawOption(probabilities, rolled)]`.
 * The probabilities must number one per option, and at least one must be above zero, or nothing
 * could be drawn. The confidence is stored, and nothing reads it during a run.
 */
export const DecisionRecord = z
  .object({
    options: z.array(DecisionOption).min(1),
    probabilities: z.array(Probability),
    confidence: Probability,
    rolled: Probability.lt(1),
  })
  .strict()
  .superRefine((record, ctx) => {
    const { options, probabilities } = record;
    if (probabilities.length !== options.length) {
      ctx.addIssue({
        code: "custom",
        path: ["probabilities"],
        message: `one probability per option: ${options.length} options, ${probabilities.length} probabilities`,
      });
    }
    if (!probabilities.some((p) => p > 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["probabilities"],
        message: "at least one probability must be above zero, or nothing can be drawn",
      });
    }
  });
export type DecisionRecord = z.infer<typeof DecisionRecord>;

/**
 * A stored decision replays to its action: the option it draws must be the proposed action, the
 * rule `DiceRoll.fired` applies to a roll. Proposed, not performed: stage 7 runs on what was
 * drawn, so B1 may still double a drawn click.
 */
function checkDecision(
  planned: { proposedAction: Action; decision?: DecisionRecord | undefined },
  ctx: z.RefinementCtx,
): void {
  // Zod 4 runs this refine past a failed check inside the record (`rolled` 1, a negative
  // probability, one probability too few), and drawing on such a record could throw out of a
  // parse. The record's own issues report it, so it is not drawn here. Nor is an absent one.
  const parsed = DecisionRecord.safeParse(planned.decision);
  if (!parsed.success) return;
  const { options, probabilities, rolled } = parsed.data;
  const drawn = drawOption(probabilities, rolled);
  const action = options[drawn]?.action;
  if (!sameAction(action, planned.proposedAction)) {
    ctx.addIssue({
      code: "custom",
      path: ["decision"],
      message: `the proposed action must be the option the decision draws: option ${drawn}, ${JSON.stringify(action)}`,
    });
  }
}

/**
 * Every check on a planned action, wherever one is stored: its dice and, when a decision backend
 * drew it, its draw.
 */
function checkPlanned(
  planned: DiceAudit & { decision?: DecisionRecord | undefined },
  ctx: z.RefinementCtx,
): void {
  checkDice(planned, ctx);
  checkDecision(planned, ctx);
}

/** A limit ends a run `budget_exceeded` and nothing else, on `runFinished` and the record alike. */
function checkLimit(
  ended: { outcome: RunOutcome; limit?: RunLimit | undefined },
  ctx: z.RefinementCtx,
): void {
  if (ended.limit !== undefined && ended.outcome !== "budget_exceeded") {
    ctx.addIssue({
      code: "custom",
      path: ["limit"],
      message: `a limit ends a run budget_exceeded, but this one ended ${ended.outcome}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Stored per-step record
// ---------------------------------------------------------------------------

/**
 * One step, as stored. `fullObservation` is the evidence, hidden elements and
 * all; `actorObservationText` is exactly what the model was shown, so a
 * reviewer can read the same lines the Actor read without re-deriving them.
 * `urlBefore` is the page the step observed; `urlAfter` is where the action
 * landed. `proposedAction` is the model's output, `performedAction` what ran
 * after the behaviour dice, and `dice` every roll in the order rolled (`[]`
 * when no rule applied). On a step a decision backend (Jev) chose, `decision`
 * records the options and the draw that gave `proposedAction`.
 *
 * A step is complete unless the run stopped partway through it: a crash
 * (`runFailed`) or the budget running out (`budget_exceeded`) after the
 * observation but before the action landed. That step, and only the last one,
 * is stored as `IncompleteRunStep`: `incomplete: true`, with the three audit
 * fields present together and only if the action was planned, `urlAfter`
 * only if it also landed. `RunResult` enforces the "last step, those two
 * endings" rule.
 *
 * A step where no action ran because every answer named a ref the Actor was
 * not shown is stored as `WastedRunStep` (`stepWasted`, issue #114);
 * `RunResult` says where it may stand.
 *
 * The step an information goal ended on is stored as `ShownRunStep` (#7): the
 * page the last action left, measured and filtered as a step's observation,
 * and `infoShown`, the visible element of it that holds the goal's value. No
 * model was asked and no action ran, so it has no audit fields, `urlAfter`,
 * cost, screenshot or narration, and no simulated time. `RunResult` says where
 * it may stand. Narrow with `"incomplete" in step`, `"wasted" in step` and
 * `"infoShown" in step`, not `step.incomplete`: a complete step has none of
 * these keys.
 */
const stepBase = {
  stepIndex: StepIndex,
  fullObservation: FullObservation,
  actorObservationText: z.string(),
  narration: z.string(),
  /** When the step's observation was ready: its `stepObserved` timestamp. */
  startedAt: z.iso.datetime(),
  /** When the action landed: its `actionPerformed` timestamp. On a wasted
   *  step, its `stepWasted` timestamp. On an incomplete step, the timestamp of
   *  the `runFailed` or `runFinished` that stopped the run, so the last step of
   *  a cut-short run keeps its length. On a shown step, as on an incomplete
   *  one, the timestamp of the `runFinished` that ended the run on it. */
  endedAt: z.iso.datetime(),
  screenshotPath: z.string().min(1).optional(),
  /** `fullObservation.url`, so an `HttpUrl`. `urlAfter` is any URL: see `actionPerformed`. */
  urlBefore: HttpUrl,
  /** The step's simulated time, from its `actionPlanned` or its `stepWasted`. Absent on an
   *  incomplete step that planned nothing, on a shown step, which decided and pressed nothing,
   *  and on a step of a run recorded before s2-09. */
  simulatedMs: SimulatedMs.optional(),
};

/** A step whose action landed: the audit fields and `urlAfter` all present. See `RunStep`. */
export const CompleteRunStep = z
  .object({
    ...stepBase,
    proposedAction: Action,
    performedAction: Action,
    dice: z.array(DiceRoll),
    /** How a decision backend (Jev) chose `proposedAction`, from `actionPlanned`.
     *  Absent when the LLM chose it. */
    decision: DecisionRecord.optional(),
    cost: Cost,
    urlAfter: z.url(),
  })
  .strict()
  .superRefine(checkPlanned);
export type CompleteRunStep = z.infer<typeof CompleteRunStep>;

/** The last step of a run that crashed or ran out of budget mid-step. See `RunStep`. */
export const IncompleteRunStep = z
  .object({
    ...stepBase,
    proposedAction: Action.optional(),
    performedAction: Action.optional(),
    dice: z.array(DiceRoll).optional(),
    /** From `actionPlanned`, as on a complete step, so only beside the
     *  three audit fields: a step that planned nothing drew nothing. */
    decision: DecisionRecord.optional(),
    urlAfter: z.url().optional(),
    incomplete: z.literal(true),
    /** Present exactly when the audit fields are: the reducer sets all from
     *  `actionPlanned`. The schema does not check the pairing. */
    cost: Cost.optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    const { proposedAction, performedAction, dice, decision } = step;
    if (proposedAction === undefined && performedAction === undefined && dice === undefined) {
      if (decision !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["decision"],
          message: "a decision comes with proposedAction, performedAction and dice",
        });
      }
      return;
    }
    if (proposedAction === undefined || performedAction === undefined || dice === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["proposedAction"],
        message: "proposedAction, performedAction and dice are present together or not at all",
      });
      return;
    }
    checkPlanned({ proposedAction, performedAction, dice, decision }, ctx);
  });
export type IncompleteRunStep = z.infer<typeof IncompleteRunStep>;

/**
 * A step where no action ran: every answer the Actor gave named a ref the
 * observation it was shown lacks, the retry included (s2-03). `rejected` holds
 * each answer exactly as parsed, in the order given; why each was refused is
 * not stored, because it follows from the answer (`checkActionRef`: its ref is
 * not shown). The fold checks that against the evidence; this schema does not,
 * so a stored run keeps parsing if the projection changes. No dice were
 * rolled, no `urlAfter` and no screenshot: nothing ran. `cost` is every model
 * call of the step. See `RunResult` for where a wasted step may stand.
 */
export const WastedRunStep = z
  .object({
    ...stepBase,
    wasted: z.literal(true),
    rejected: z.array(ActorResponse).min(1),
    cost: Cost,
    /** A refused answer gets no `narration` event; its narration stays on it in `rejected`. */
    narration: z.literal(""),
    /** Nothing ran, so there is no post-action screenshot to keep. */
    screenshotPath: z.never().optional(),
  })
  .strict();
export type WastedRunStep = z.infer<typeof WastedRunStep>;

/**
 * The step an information goal ended on (#7). Once an action lands on a task with an `infoShown`
 * condition, the Actor loop measures and filters the page it left as the next step's observation.
 * When a visible element of that observation holds the expected value, the loop emits it as this
 * step's `stepObserved` and ends the run `success`, asking no model. So its page is the one the
 * step before it left, which that step's post-action screenshot shows. No action ran: no audit
 * fields, no `urlAfter`, no cost, no screenshot or narration of its own, and no simulated time,
 * since nothing was decided or pressed (B3, `docs/RULES.md` stage 7). `infoShown` names the
 * element, and the fold derives it again from the observation and the run's condition
 * (`infoShownIn`). See `RunResult` for where a shown step may stand.
 */
export const ShownRunStep = z
  .object({
    ...stepBase,
    /** The first visible element of the observation, in its order, whose name holds the value. */
    infoShown: ElementRef,
    /** No model was asked, so nothing was said. */
    narration: z.literal(""),
    /** No action ran, so there is no post-action screenshot to keep. */
    screenshotPath: z.never().optional(),
    /** Nothing was decided or pressed, so the step takes no simulated time. */
    simulatedMs: z.never().optional(),
  })
  .strict();
export type ShownRunStep = z.infer<typeof ShownRunStep>;

/**
 * One stored step: `CompleteRunStep`; `IncompleteRunStep` for the last step of
 * a crashed or timed-out run; `WastedRunStep`; or `ShownRunStep` for the step
 * an information goal ended on (details above `stepBase`). Narrow with
 * `"incomplete" in step`, `"wasted" in step` and `"infoShown" in step`.
 */
export const RunStep = z.union([CompleteRunStep, IncompleteRunStep, WastedRunStep, ShownRunStep]);
export type RunStep = z.infer<typeof RunStep>;

/**
 * Where a shown step may stand (#7): last, after a step whose action landed, in a `success`
 * checked against an `infoShown` condition, naming a ref of its own observation. Structure only:
 * whether that element holds the value is the fold's to check, as a wasted step's refs are, so a
 * stored run keeps parsing if the projection or the matcher changes. A shown step is never step 0,
 * then, since no step comes before it.
 */
function checkShownStep(
  run: { steps: readonly RunStep[]; outcome: RunOutcome; success?: SuccessCondition | undefined },
  i: number,
  step: ShownRunStep,
  ctx: z.RefinementCtx,
): void {
  const shows = `step ${step.stepIndex} shows the information`;
  if (i !== run.steps.length - 1) {
    ctx.addIssue({
      code: "custom",
      path: ["steps", i],
      message: `${shows} but is not the last step`,
    });
  }
  const before = run.steps[i - 1];
  if (
    before === undefined ||
    "incomplete" in before ||
    "wasted" in before ||
    "infoShown" in before
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["steps", i],
      message: `${shows} but does not follow a step whose action landed`,
    });
  }
  if (run.outcome !== "success") {
    ctx.addIssue({
      code: "custom",
      path: ["steps", i],
      message: `${shows} but the run ended ${run.outcome}; only a success ends on the step that showed it`,
    });
  }
  if (run.success?.type !== "infoShown") {
    const checked =
      run.success === undefined
        ? "recorded no condition"
        : `was checked against ${run.success.type}`;
    ctx.addIssue({
      code: "custom",
      path: ["steps", i],
      message: `${shows} but the run ${checked}; only an infoShown condition ends on a shown step`,
    });
  }
  if (!step.fullObservation.elements.some((element) => element.ref === step.infoShown)) {
    ctx.addIssue({
      code: "custom",
      path: ["steps", i, "infoShown"],
      message: `step ${step.stepIndex} shows the information in ${step.infoShown}, a ref its observation lacks`,
    });
  }
}

// ---------------------------------------------------------------------------
// Stored result
// ---------------------------------------------------------------------------

/**
 * The record at rest. `seed`, `startUrl` and the ids fix one run's inputs, and
 * `id` makes it addressable: the run has no other number (the `run #` of
 * `docs/PLAN.md` F7 AC4 is `id`). A live model can still answer differently
 * when the seed runs again (`docs/PLAN.md` F5 AC1). `videoPath` and `tracePath`
 * are the recording (`F12`); `cost`, `modelIds` and `actorSampling` are the
 * provenance the report needs.
 *
 * At most the last step is incomplete, and only when the outcome is `error` or
 * `budget_exceeded`. A wasted step may stand anywhere, but as the last step
 * under those two outcomes only: `success` and `gave_up` end on an action that
 * landed, or, for an information goal, on the step that showed the
 * information. A shown step is the last step of a `success` checked against an
 * `infoShown` condition, follows a complete step and names a ref of its own
 * observation, and such a success always ends on one. Those rules are a
 * refine, so `.omit`, `.pick` and `.partial`
 * throw on this schema (`.extend` with new keys still works; overwriting a
 * key needs `.safeExtend`); derive a summary schema some
 * other way.
 *
 * `limit` stands only beside `budget_exceeded`. With `maxSteps` recorded, no
 * run has more steps than its cap, save the shown step past it that an
 * information goal ends on after the last action the cap allows, and one the
 * cap ended has exactly that many.
 */
export const RunResult = z
  .object({
    id: RunId,
    taskId: TaskId,
    profileId: ProfileId,
    /** The run seed, not the profile's: it drives every perception decision and
     *  every dice roll of this run (`docs/PLAN.md` A20). */
    seed: Seed,
    /** Exactly the URL passed to `goto`, target parameters included. Not
     *  `page.url()`: the target app strips its parameters from the address bar
     *  (`packages/target-app/README.md`), so the first observation's URL is not
     *  it. Not `Task.startUrl` either: the harness appends the run's target
     *  parameters to it (`s2-02`). */
    startUrl: HttpUrl,
    steps: z.array(RunStep),
    outcome: RunOutcome,
    /** The wall clock, from `runFinished` or `runFailed`: how long the tool took, model and
     *  machine included. Kept as evidence; it decides nothing. */
    durationMs: z.number().int().nonnegative(),
    /** The run's simulated time (B3): the sum of its steps' `simulatedMs`. The fold is its producer,
     *  and no refine ties it to the steps. Absent when no step has one: a run recorded before
     *  s2-09, or one that stopped before its first plan. */
    simulatedMs: SimulatedMs.optional(),
    videoPath: z.string().min(1).optional(),
    tracePath: z.string().min(1).optional(),
    cost: Cost,
    modelIds: ModelIds,
    /** The Actor's temperature and the provider seed every Actor call was sent
     *  (`docs/PLAN.md` A20), from `runStarted`. Absent on a Jev run, which
     *  sends neither. */
    actorSampling: Sampling.optional(),
    /** The sweep this run belongs to, from `runStarted`. Absent outside a sweep. */
    sweep: RunSweep.optional(),
    /** The step cap the run was given, from `runStarted`. Absent on a run stored before issue
     *  #196, which ran on the loop's fixed default. */
    maxSteps: MaxSteps.optional(),
    /** The success condition the run was checked against, from `runStarted`. Absent on a run
     *  stored before #7. */
    success: SuccessCondition.optional(),
    /** Which limit ended a `budget_exceeded` run, from `runFinished`. Absent on any other
     *  outcome, and on a run stored before issue #196. */
    limit: RunLimit.optional(),
  })
  .strict()
  .superRefine((run, ctx) => {
    checkLimit(run, ctx);
    const last = run.steps.length - 1;
    const lastStep = run.steps[last];
    // An information goal is checked on the page each landed action leaves, so its shown step
    // stands one past the cap when the action before it was the last the cap allowed (F5 AC5).
    const endsShown = lastStep !== undefined && "infoShown" in lastStep;
    const capped = endsShown ? run.steps.length - 1 : run.steps.length;
    if (run.maxSteps !== undefined && capped > run.maxSteps) {
      ctx.addIssue({
        code: "custom",
        path: ["steps"],
        message: `the run has ${run.steps.length} steps, more than its cap of ${run.maxSteps}${endsShown ? " and the shown step past it" : ""}`,
      });
    }
    // The cap ends a run budget_exceeded, which never ends on a shown step, so every step counts.
    if (run.limit === "steps" && run.maxSteps !== undefined && run.steps.length !== run.maxSteps) {
      ctx.addIssue({
        code: "custom",
        path: ["limit"],
        message: `the step cap ended the run, but it has ${run.steps.length} steps, not its cap of ${run.maxSteps}`,
      });
    }
    if (run.outcome === "success" && run.success?.type === "infoShown" && !endsShown) {
      ctx.addIssue({
        code: "custom",
        path: ["steps"],
        message: "a success on an infoShown condition ends on the step that showed the information",
      });
    }
    run.steps.forEach((step, i) => {
      if ("infoShown" in step) {
        checkShownStep(run, i, step, ctx);
        return;
      }
      if ("wasted" in step) {
        if (i === last && run.outcome !== "error" && run.outcome !== "budget_exceeded") {
          ctx.addIssue({
            code: "custom",
            path: ["steps", i],
            message: `step ${step.stepIndex} is wasted but the run ended ${run.outcome}; success and gave_up end on an action that landed`,
          });
        }
        return;
      }
      if (!("incomplete" in step)) return;
      if (step.urlAfter !== undefined && step.performedAction === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i],
          message: `step ${step.stepIndex} performed an action it never planned`,
        });
      }
      if (i !== last) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i],
          message: `step ${step.stepIndex} is incomplete but is not the last step`,
        });
      } else if (run.outcome !== "error" && run.outcome !== "budget_exceeded") {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i],
          message: `step ${step.stepIndex} is incomplete but the run ended ${run.outcome}; only error or budget_exceeded may leave the last step incomplete`,
        });
      }
    });
  });
export type RunResult = z.infer<typeof RunResult>;

// ---------------------------------------------------------------------------
// Live stream
// ---------------------------------------------------------------------------

export const RUN_EVENT_TYPES = [
  "runStarted",
  "stepObserved",
  "actionPlanned",
  "actionPerformed",
  "stepWasted",
  "narration",
  "runFinished",
  "runFailed",
] as const;

export const RunEventType = z.enum(RUN_EVENT_TYPES);
export type RunEventType = z.infer<typeof RunEventType>;

/**
 * Every event carries where it happened. `runId` names the run, `stepIndex`
 * the step it belongs to (run-level events point at the boundary they mark),
 * `timestamp` an ISO instant used for ordering and elapsed time only — never
 * for a decision (`docs/CONVENTIONS.md`, determinism rules).
 */
const eventBase = {
  runId: RunId,
  stepIndex: StepIndex,
  timestamp: z.iso.datetime(),
};

export const RunEvent = z.discriminatedUnion("type", [
  /** The run opens. Carries everything the result is keyed by, and the inputs
   *  fixed before the first step (`seed`, `startUrl`, `actorSampling`,
   *  `sweep`, `maxSteps`, `success`). */
  z
    .object({
      ...eventBase,
      type: z.literal("runStarted"),
      taskId: TaskId,
      profileId: ProfileId,
      seed: Seed,
      startUrl: HttpUrl,
      modelIds: ModelIds,
      actorSampling: Sampling.optional(),
      sweep: RunSweep.optional(),
      /** The step cap, so the same seed and answers end a capped run the same.
       *  Optional only for runs recorded before issue #196: the loop always sends it. */
      maxSteps: MaxSteps.optional(),
      /** The task's success condition, so the verdict can be derived again from the run (#7).
       *  Optional only for runs recorded before #7: the loop always sends it. */
      success: SuccessCondition.optional(),
    })
    .strict(),
  /** The filter has produced a step's observation. Full evidence; the
   *  Actor-facing view is the projection stored on the step. */
  z
    .object({ ...eventBase, type: z.literal("stepObserved"), observation: FullObservation })
    .strict(),
  /** The Actor proposed an action; the behaviour dice may have rewritten it.
   *  Both are carried, with every roll. */
  z
    .object({
      ...eventBase,
      type: z.literal("actionPlanned"),
      proposedAction: Action,
      performedAction: Action,
      dice: z.array(DiceRoll),
      /** How `proposedAction` was drawn, set by a decision backend (Jev): the
       *  options it was offered, their probabilities and the rolled value. The
       *  LLM backend never sets it. When present, `proposedAction` must be the
       *  option it draws. */
      decision: DecisionRecord.optional(),
      /** Every model call made to choose this action, a repair or a retry
       *  included. Here, not on `actionPerformed`, so a run that stops before
       *  the action lands still keeps the step's bill. */
      cost: Cost,
      /** The step's simulated time, decided once its action is planned (B3, `docs/RULES.md`
       *  stage 7, "B3 in detail"). Optional only for runs recorded before s2-09: the loop always
       *  sends it. */
      simulatedMs: SimulatedMs.optional(),
    })
    .strict()
    .superRefine(checkPlanned),
  /** The action ran. Carries where it landed and the post-action screenshot.
   *  Every action emits it, `giveUp` included: a give-up is a step whose
   *  performed action is `giveUp`, and `urlAfter` is the page the person gave
   *  up on. A missing `actionPerformed` means the run stopped mid-step or, for
   *  an information goal, ended on the step that showed the information
   *  (`ShownRunStep`), never that the action was `giveUp`. */
  z
    .object({
      ...eventBase,
      type: z.literal("actionPerformed"),
      /** `page.url()` after the action, so any URL, not an `HttpUrl`: a `back`
       *  from the first page lands on `about:blank`, a link to a dead host on
       *  the browser's error page (`chrome-error://chromewebdata/` in Chromium).
       *  An `HttpUrl` would reject this event and store an action that landed
       *  as one that never did. */
      urlAfter: z.url(),
      screenshotPath: z.string().min(1).optional(),
    })
    .strict(),
  /** The step ended with no action: every answer named a ref the observation
   *  lacks, the retry included (s2-03). Emitted in place of `actionPlanned`
   *  and `actionPerformed`; the next step observes again. A rejected answer
   *  rolls no dice and gets no `narration` event: its narration stays on it. */
  z
    .object({
      ...eventBase,
      type: z.literal("stepWasted"),
      /** Each refused answer exactly as parsed, in the order given. */
      rejected: z.array(ActorResponse).min(1),
      /** Every model call of the step, repairs and the retry included. */
      cost: Cost,
      /** The wasted step's simulated time: one decision at the persona's pace (B3). Optional only
       *  for runs recorded before s2-09: the loop always sends it. */
      simulatedMs: SimulatedMs.optional(),
    })
    .strict(),
  /** Free text the model produced, labelled as narration — interpretation
   *  after the fact, never a measurement (`AGENTS.md`, "Traps"). */
  z.object({ ...eventBase, type: z.literal("narration"), text: z.string() }).strict(),
  /** The run ended without crashing. */
  z
    .object({
      ...eventBase,
      type: z.literal("runFinished"),
      outcome: FinishedOutcome,
      /** Which limit ended a `budget_exceeded` run. Optional only for runs
       *  recorded before issue #196: the loop always sends it with that outcome. */
      limit: RunLimit.optional(),
      /** The wall clock since the run started, kept as evidence; it decides nothing. B3 reads the
       *  simulated clock, which the steps' `simulatedMs` carry. */
      durationMs: z.number().int().nonnegative(),
      cost: Cost,
      videoPath: z.string().min(1).optional(),
      tracePath: z.string().min(1).optional(),
    })
    .strict()
    .superRefine(checkLimit),
  /** The run crashed. Distinct from `gave_up`: the outcome is always `error`. */
  z
    .object({
      ...eventBase,
      type: z.literal("runFailed"),
      error: z.string().min(1),
      /** The wall clock since the run started, kept as evidence, as on `runFinished`. */
      durationMs: z.number().int().nonnegative(),
      cost: Cost,
      videoPath: z.string().min(1).optional(),
      tracePath: z.string().min(1).optional(),
    })
    .strict(),
]);
export type RunEvent = z.infer<typeof RunEvent>;

// ---------------------------------------------------------------------------
// The reducer: stream -> record
// ---------------------------------------------------------------------------

type StepDraft = {
  stepIndex: number;
  fullObservation?: FullObservation;
  proposedAction?: Action;
  performedAction?: Action;
  dice?: DiceRoll[];
  /** Set by `actionPlanned` when a decision backend drew its action. */
  decision?: DecisionRecord;
  narration: string;
  startedAt?: string;
  endedAt?: string;
  cost?: Cost;
  screenshotPath?: string;
  urlBefore?: string;
  urlAfter?: string;
  /** Set by `stepWasted`, its answers and its cost together. */
  wasted?: { rejected: ActorResponse[]; cost: Cost };
  /** Set by `actionPlanned` or `stepWasted`, when the event carries one. */
  simulatedMs?: number;
};

/**
 * Fold a run's events into its `RunResult`. Pure: no clock, no disk, no RNG.
 *
 * The events are the whole story of one run, so the same stream always folds
 * to the same record. Each step's Actor-facing text is recomputed from its
 * evidence here, so it can never drift from what the filter would have shown.
 *
 * The first event is `runStarted` and every other carries its `runId`; the
 * last is a `runFinished` or `runFailed`, and nothing follows it. A step has
 * at most one `stepObserved`, holding that step's own observation, one
 * `actionPlanned` and one `actionPerformed`, or else one `stepWasted`, whose
 * answers each name a ref the Actor-facing view of that observation lacks;
 * `narration` may repeat, and appends. A stream that breaks one of these rules
 * throws instead of folding: several runs stream at once (`docs/PLAN.md` F6),
 * and a misrouted event must fail here, not land quietly in another run's
 * record.
 *
 * A run io dropped from its queue before it started streams one `runFinished`
 * `cancelled` and nothing else (#6); io never folds that stream, which opens
 * with no `runStarted`.
 *
 * A wasted step is stored as `WastedRunStep`, and the step an information goal
 * ended on as `ShownRunStep` (below). Any other step missing its action or
 * `urlAfter` is stored as incomplete; `RunResult` then rejects it unless it is
 * the last step of a run that failed or ran out of budget.
 *
 * `runStarted`'s `success` is copied onto the record. A run checked against an
 * `infoShown` condition (#7) is checked again here as the Actor loop decides
 * it, on the page each landed action leaves:
 * - The last step of a `success`, when it holds only its observation, is the
 *   step that showed the information, stored as `ShownRunStep`. Its element is
 *   derived from that observation as the Actor was shown it and from the
 *   condition (`infoShownIn`); finding none throws.
 * - Every observation the run went on from, that of a step with an
 *   `actionPlanned` or a `stepWasted`, is checked when the step before it
 *   landed its action. One that holds the value throws: the loop ends the run
 *   on the first such page. This holds for a run that did not succeed too, so
 *   for each page an action left that the record keeps and the run went on
 *   from, "it did not show the value" is derived, not claimed.
 * - No other observation is checked. Step 0's and one after a wasted step
 *   come from no action. A last step with only its observation under any other
 *   ending stays incomplete, even when it holds the value: the record of a
 *   success whose close then failed, which must still fold.
 *
 * A step's simulated time is its `actionPlanned`'s or its `stepWasted`'s, and
 * the run's is the sum over the steps that have one (B3); a shown step has
 * none. The fold is the only producer of that sum; the schema does not check
 * it.
 *
 * A rejected stream throws a `WayfordError` with code `invalid_run_events`,
 * the original error on `cause`. Any other error is a bug and passes through
 * unchanged, never relabelled as the caller's bad input.
 */
export function runResultFromEvents(events: readonly RunEvent[]): RunResult {
  try {
    return foldRunEvents(events);
  } catch (cause) {
    if (cause instanceof z.ZodError) {
      throw new WayfordError("invalid_run_events", z.prettifyError(cause), { cause });
    }
    if (cause instanceof Error && Object.getPrototypeOf(cause) === Error.prototype) {
      throw new WayfordError("invalid_run_events", cause.message, { cause });
    }
    throw cause;
  }
}

// The fold throws a plain `Error` for every rule a stream breaks, and
// `RunResult.parse` a `ZodError`: that is how the wrapper above tells a
// rejection from a bug, so a check added here throws a plain `Error` too.
function foldRunEvents(events: readonly RunEvent[]): RunResult {
  const start = events[0];
  if (start?.type !== "runStarted") {
    throw new Error("a run's events must open with runStarted");
  }

  const drafts = new Map<number, StepDraft>();
  const draftFor = (stepIndex: number): StepDraft => {
    let draft = drafts.get(stepIndex);
    if (draft === undefined) {
      draft = { stepIndex, narration: "" };
      drafts.set(stepIndex, draft);
    }
    return draft;
  };

  let terminal: Extract<RunEvent, { type: "runFinished" | "runFailed" }> | undefined;
  // `stepObserved`, `actionPlanned`, `actionPerformed` and `stepWasted` come at
  // most once per step, and an exact copy counts as a second. `seen` holds each one met so
  // far as `type@stepIndex`. Narration may repeat: a copied narration cannot be
  // told from a second one, so it is appended like any other.
  const oncePerStep = new Set<RunEventType>([
    "stepObserved",
    "actionPlanned",
    "actionPerformed",
    "stepWasted",
  ]);
  const seen = new Set<string>();

  for (const event of events.slice(1)) {
    if (event.runId !== start.runId) {
      throw new Error(
        `${event.type} at step ${event.stepIndex} belongs to ${event.runId}, not ${start.runId}`,
      );
    }
    if (terminal !== undefined) {
      throw new Error(`${event.type} at step ${event.stepIndex} comes after ${terminal.type}`);
    }
    if (oncePerStep.has(event.type)) {
      const key = `${event.type}@${event.stepIndex}`;
      if (seen.has(key)) throw new Error(`step ${event.stepIndex} has a second ${event.type}`);
      seen.add(key);
    }
    switch (event.type) {
      case "runStarted":
        throw new Error("a run has exactly one runStarted, at the start");
      case "stepObserved": {
        if (event.observation.stepIndex !== event.stepIndex) {
          throw new Error(
            `step ${event.stepIndex} holds the observation of step ${event.observation.stepIndex}`,
          );
        }
        const draft = draftFor(event.stepIndex);
        draft.startedAt = event.timestamp;
        draft.fullObservation = event.observation;
        draft.urlBefore = event.observation.url;
        break;
      }
      case "actionPlanned": {
        const draft = draftFor(event.stepIndex);
        draft.proposedAction = event.proposedAction;
        draft.performedAction = event.performedAction;
        draft.dice = event.dice;
        if (event.decision !== undefined) draft.decision = event.decision;
        draft.cost = event.cost;
        if (event.simulatedMs !== undefined) draft.simulatedMs = event.simulatedMs;
        break;
      }
      case "actionPerformed": {
        const draft = draftFor(event.stepIndex);
        draft.urlAfter = event.urlAfter;
        if (event.screenshotPath !== undefined) draft.screenshotPath = event.screenshotPath;
        draft.endedAt = event.timestamp;
        break;
      }
      case "stepWasted": {
        const draft = draftFor(event.stepIndex);
        draft.wasted = { rejected: event.rejected, cost: event.cost };
        draft.endedAt = event.timestamp;
        if (event.simulatedMs !== undefined) draft.simulatedMs = event.simulatedMs;
        break;
      }
      case "narration": {
        const draft = draftFor(event.stepIndex);
        draft.narration = draft.narration === "" ? event.text : `${draft.narration}\n${event.text}`;
        break;
      }
      case "runFinished":
      case "runFailed": {
        terminal = event;
        break;
      }
    }
  }

  if (terminal === undefined) {
    throw new Error("a run's events must end with runFinished or runFailed");
  }

  // An information goal's value, which the loop checked on the page each landed action left (#7).
  const expected = start.success?.type === "infoShown" ? start.success.expected : undefined;
  const succeeded = terminal.type === "runFinished" && terminal.outcome === "success";
  const steps: RunStep[] = [...drafts.values()]
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((draft, i, sorted) => {
      if (
        draft.fullObservation === undefined ||
        draft.urlBefore === undefined ||
        draft.startedAt === undefined
      ) {
        throw new Error(`step ${draft.stepIndex} is missing an observation`);
      }
      const shown = toActorObservation(draft.fullObservation);
      const base = {
        stepIndex: draft.stepIndex,
        fullObservation: draft.fullObservation,
        actorObservationText: renderObservationForModel(shown),
        narration: draft.narration,
        startedAt: draft.startedAt,
        // A step with no actionPerformed ends when the run did: the run stopped it, or, on a
        // shown step, ended on it.
        endedAt: draft.endedAt ?? terminal.timestamp,
        urlBefore: draft.urlBefore,
        // From actionPlanned or stepWasted, so a complete, a wasted and a planned incomplete step
        // carry it, and a step that planned nothing does not.
        ...(draft.simulatedMs === undefined ? {} : { simulatedMs: draft.simulatedMs }),
      };
      // `actionPlanned` sets the three audit fields together, so one stands for all. Its
      // decision, when it has one, travels with them onto a complete or an incomplete step.
      const { proposedAction, performedAction, dice, decision } = draft;
      const planned =
        proposedAction !== undefined && performedAction !== undefined && dice !== undefined
          ? {
              proposedAction,
              performedAction,
              dice,
              ...(decision === undefined ? {} : { decision }),
            }
          : undefined;
      if (expected !== undefined) {
        // The loop checks the page each landed action leaves and ends the run on the first that
        // shows the value, so no page an action left that the run went on from may show it.
        const wentOn = planned !== undefined || draft.wasted !== undefined;
        const ref = infoShownIn(shown, expected);
        if (wentOn && sorted[i - 1]?.urlAfter !== undefined && ref !== undefined) {
          throw new Error(
            `step ${draft.stepIndex} went on from a page that already showed the information in ${ref}; the run ends on the first page an action leaves that shows it`,
          );
        }
        // The last step of a success that holds only its observation is the one that showed it.
        const onlyObserved = !wentOn && draft.urlAfter === undefined && draft.narration === "";
        if (succeeded && i === sorted.length - 1 && onlyObserved) {
          if (ref === undefined) {
            throw new Error(
              `step ${draft.stepIndex} ended the run on information shown, but no visible element of its observation holds ${JSON.stringify(expected)}`,
            );
          }
          // Only the type needs the key gone: a step that planned nothing has no time in `base`.
          const { simulatedMs: _none, ...untimed } = base;
          const step: ShownRunStep = { ...untimed, narration: "", infoShown: ref };
          return step;
        }
      }
      if (draft.wasted !== undefined) {
        if (planned !== undefined || draft.urlAfter !== undefined) {
          throw new Error(`step ${draft.stepIndex} is wasted but also has an action`);
        }
        if (base.narration !== "") {
          throw new Error(`step ${draft.stepIndex} is wasted but has a narration event`);
        }
        // A wasted answer is one `checkActionRef` refuses against what the Actor was shown.
        for (const { action } of draft.wasted.rejected) {
          if (!("ref" in action)) {
            throw new Error(`step ${draft.stepIndex} wasted a ${action.type}, which names no ref`);
          }
          if (checkActionRef(action, shown).ok) {
            throw new Error(
              `step ${draft.stepIndex} wasted an answer naming ${action.ref}, which the Actor was shown`,
            );
          }
        }
        const step: WastedRunStep = { ...base, narration: "", wasted: true, ...draft.wasted };
        return step;
      }
      if (draft.urlAfter !== undefined && planned === undefined) {
        throw new Error(`step ${draft.stepIndex} performed an action it never planned`);
      }
      let step: RunStep;
      if (planned !== undefined && draft.cost !== undefined && draft.urlAfter !== undefined) {
        step = { ...base, ...planned, cost: draft.cost, urlAfter: draft.urlAfter };
      } else {
        // The run stopped mid-step. RunResult.parse below decides whether that is allowed.
        const partial: IncompleteRunStep = { ...base, incomplete: true };
        if (planned !== undefined) Object.assign(partial, planned);
        if (draft.urlAfter !== undefined) partial.urlAfter = draft.urlAfter;
        if (draft.cost !== undefined) partial.cost = draft.cost;
        step = partial;
      }
      if (draft.screenshotPath !== undefined) step.screenshotPath = draft.screenshotPath;
      return step;
    });

  const result: RunResult = {
    id: start.runId,
    taskId: start.taskId,
    profileId: start.profileId,
    seed: start.seed,
    startUrl: start.startUrl,
    steps,
    outcome: terminal.type === "runFailed" ? "error" : terminal.outcome,
    durationMs: terminal.durationMs,
    cost: terminal.cost,
    modelIds: start.modelIds,
  };
  if (terminal.videoPath !== undefined) result.videoPath = terminal.videoPath;
  if (terminal.tracePath !== undefined) result.tracePath = terminal.tracePath;
  if (start.actorSampling !== undefined) result.actorSampling = start.actorSampling;
  if (start.sweep !== undefined) result.sweep = start.sweep;
  if (start.maxSteps !== undefined) result.maxSteps = start.maxSteps;
  if (start.success !== undefined) result.success = start.success;
  if (terminal.type === "runFinished" && terminal.limit !== undefined) {
    result.limit = terminal.limit;
  }
  // The run's simulated time is its steps', summed over those that have one: none on a run
  // recorded before s2-09, or one that stopped before its first plan.
  const timed = steps.flatMap((step) => (step.simulatedMs === undefined ? [] : [step.simulatedMs]));
  if (timed.length > 0) result.simulatedMs = timed.reduce((sum, ms) => sum + ms, 0);

  // Parse before returning: the fold above builds the shape, this proves it.
  return RunResult.parse(result);
}
