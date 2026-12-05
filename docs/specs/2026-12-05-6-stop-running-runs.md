# #6 — Stop a race from the Race screen, slice 2: spec

Task: issue [CShark-Hub/wayford#6](https://github.com/CShark-Hub/wayford/issues/6), "Stop a race from the Race screen", slice 2 of the issue's two ("Possible slicing"): stopping the runs under way at the step boundary. Slice 1 is PR #48, merged 2026-11-23 (`docs/specs/2026-11-08-6-stop-race.md`). This slice closes the issue, so the PR is `Fix #6`. Size: the top of L. It touches one of the seven contracts (`RunResult`'s refine) and two schemas beside them (`Race`, `Report`), the Actor loop, io's runner, its race and report code, and the Race and Report screens: about forty files, most by a few lines · Branch: `feature/6-stop-running-runs` · Date: 2026-12-05
Status: approved 2026-12-05 (auto)

## Goal

Stop race ends every run of the race. A run still waiting for a slot never starts, as in slice 1. A run under way stops at the end of its current step, and is stored as `cancelled` with the steps it took, unless that step ended it first. A stopped run counts toward nothing: not k/n, not the Analyst, not a sweep.

## Constraints that bind

- Slice 2 is "Stopping running runs at the step boundary" (issue, "Possible slicing"). The issue's design for it: the runner gives each running run an `AbortController` and passes its `signal` through `RunFn` to `runActor`. The Actor loop "checks `signal.aborted` at the top of each step: the run stops after its current step, a few seconds at worst". "The browser's `finally` still runs, so the partial run's video and trace are kept." "Jev backend: same loop, same signal."
- The issue comment of 2026-11-08 settles the open question on partial runs: they are "kept with outcome `cancelled`, outside k/n, the Analyst and the sweep".
- PR #48's follow-ups list slice 2 as four items: stop runs under way at the step boundary (an agent change); store them as `cancelled`, kept out of k/n, the Analyst and the sweep; narrow `ReportSeed`; show Stop race whenever the race runs. Slice 1's spec left one rule to this slice: whether a cancelled run may end on a wasted or incomplete step ("slice 2, which stops a run at the step boundary, decides whether that changes").
- Out of scope (issue): stopping every running race at once; sweep runs, "which belong to no race"; "Aborting the in-flight LLM request: left out of v1, since its tokens are billed anyway"; a stored record for a run dropped from the queue.
- Edge cases (issue): "A run that ends between the click and the request: skipped, since the endpoint is idempotent." "io restarted: the in-flight runs are already gone and the race reads `finished`, so the cancel is a no-op." "Analysing a race with cancelled runs: only its finished runs are analysed; with none finished, the Analyst refuses."
- "A cancelled run is **not a result** (`AGENTS.md`, 'Seed'): it never counts in k/n, the Analyst or a sweep" (issue, "core"). A report reads "the latest run per persona and seed on one backend that is no sweep run", and "Everything else stored for the task is left out and counted, so a reader knows it exists" (`packages/io/src/analyst-runs.ts`, header).
- The seven contracts outrank new shapes, and a stored record keeps parsing: a field added is optional, and a rule may widen but must not refuse a record already stored. New shape, new fixture, same PR (`docs/CONVENTIONS.md`, "Tests").
- `docs/PLAN.md` F5 AC1: the same seed and Actor answers give identical observations and rolls "on every step both runs reach". F5 AC5: "success on the last allowed step still ends `success`". F6 AC2: six avatar states; "A stopped run (`cancelled`) shows the persona dimmed, with no state".
- `Date.now()` never decides (`docs/CONVENTIONS.md`, "Determinism rules"). A stop is a person's input, read off a signal at a step boundary, never a clock. io keeps importing agent as types only (`packages/io/src/index.test.ts`).
- DESIGN.md: outcomes are fixed words; a stopped lane is neutral, never `fault`; one ink primary per view. Three lanes and the header fit 1280 × 720 with no scroll, and check:self passes on `/race` (issue, box 6).

## Design

### Data flow

1. The Race screen shows Stop race whenever the race is not over. Its confirmation gives the counts the lanes know: the runs under way and the runs still waiting for a slot.
2. Confirming sends `POST /api/races/:id/cancel`. In one synchronous call, io's runner drops each run still waiting, as in slice 1, and aborts the signal of each run under way. The route records the stop in the race, if it stopped or dropped any run, and answers `202 { stopped, dequeued }`.
3. Each run under way finishes the step it is in: the model's answer, the action, the end checks. At the top of its next step the loop reads the aborted signal and ends the run `runFinished` `cancelled`. The run's context closes as for any end, so its video and trace are kept, and io folds and stores it as any run.
4. The lanes read each stopped run's `runFinished` from its stream: Stopped, neutral, its steps kept. The k/n line leaves it out. The race reads `finished` once every run has ended.
5. A report on the task leaves every stopped run out and counts them. With none left to read on the backend, the Analyst refuses before any model call.

### agent: the loop (`packages/agent/src/actor-loop.ts`)

```ts
export interface RunActorOptions {
  // …
  /**
   * A stop (#6): once aborted, the run ends `cancelled` at the top of its next step. The step under
   * way finishes, and no call in flight is aborted. Read only at a step boundary, never a clock.
   */
  signal?: AbortSignal;
}
```

- `walk` reads `loop.signal?.aborted` at the top of each step, before `observe`, and returns `{ outcome: "cancelled" }` when it is set. One info line, "the run was stopped", logs the step and both clocks, as `ranOut` logs a limit.
- So a stop never interrupts a step. The checks at the end of a step come first: a step that reaches the goal ends `success`, a performed `giveUp` ends `gave_up`, and the cap or the budget ends `budget_exceeded`. Only a run that would go on to another step is stopped. A stop that lands before step 0 ends the run with no step, after its context opened.
- `runActor` passes the signal into `Loop`. Nothing else changes: the terminal event is the usual `runFinished`, pointing at the last step observed, with the run's cost and, when the context opened, its video and trace.
- Jev takes the same path: the check is in the loop, before any backend is asked.
- The header's account of how a run ends, and `runActor`'s doc, gain `cancelled`.

### core: the record (`packages/core/src/run.ts`)

- A stopped run lands at a step boundary, so its last step is complete or wasted, never incomplete. `RunResult`'s refine lets a `cancelled` run end on a wasted step: a step whose every answer named a ref the Actor was not shown can be followed by a stop, as by the cap. The incomplete-step rule stays as it is: only `error` and `budget_exceeded` may leave the last step incomplete.
- `RUN_OUTCOMES`' doc: io gives `cancelled` to a run it dropped before it started, whose stream is one `runFinished` and is never folded, and to a run under way that a stop ended at the top of a step. That run is folded and stored with the steps it took. Either is no result.
- `RunResult`'s doc and `runResultFromEvents`' doc say the same. No other shape changes: `runFinished` already takes `cancelled` (slice 1).

### core: the stop record (`packages/core/src/race.ts`)

```ts
export const RaceCancel = z.object({ at: z.iso.datetime(), dequeued: z.array(RunId) }).strict();
```

- `dequeued` loses its `.min(1)`. A stop on a race whose runs were all under way, the common case on the Race screen, drops none. It still writes the record, so a race opened again while its runs finish their step shows that it was stopped.
- `at` is when the stop that stopped or dropped runs was confirmed. Records stored by slice 1 still parse.
- The record names no run under way. Each one keeps its own record, with the outcome `cancelled`, so the race need not.
- The refine is unchanged: every id in `dequeued` is one of the race's runs, and named once.

### core: the report (`packages/core/src/report.ts`)

- `ReportSeed.outcome` becomes `RunOutcome.exclude(["cancelled"])`: a report never reads a stopped run. No report stored before this holds one, since no run was stored `cancelled` before this slice.
- `Report.leftOut` gains `cancelledRuns: Count.default(0)`: the stopped runs the report left out, on either backend. A report written from now on carries it, 0 included. A report stored before this slice has none, and parses as 0, as a viewport stored without `deviceScaleFactor` parses as 1. `otherBackend`'s doc says it counts results only. No report stored before this slice can tell the difference, since no run was stored `cancelled` before it.
- The fixture `reports.json`'s first report, the full one, gains `"cancelledRuns": 1`.

### io: the runner (`packages/io/src/runner.ts`)

```ts
export interface Runner {
  // …
  /**
   * Stops each of `ids` (#6). A run still waiting for a slot is dropped: it never starts, its stream
   * ends with one `runFinished` `cancelled`, and nothing is stored. A run under way is told to stop:
   * its signal is aborted, so it ends at the top of its next step, `cancelled` unless that step
   * ended it first, and is stored as any run. A run already told to stop, one that has ended, or
   * one in close-out is left as it is. Synchronous, so no run can take a slot or start between the
   * check and the stop.
   */
  cancel(ids: readonly string[]): { dequeued: RunId[]; stopped: RunId[] };
}
```

- `start` makes one `AbortController` per run as it queues the run, kept in a map by run id, and hands its signal to `job`. It is made with the run's queue place, not when the run takes its slot. Otherwise a run handed a slot whose job has not yet resumed would be neither waiting nor stoppable, and a stop in that moment would miss it.
- `job` passes `signal` to `run` (`RunFn` is `Omit<RunActorOptions, "browser">`, so it takes the key). The job deletes the controller as it leaves its slot, right before `slots.free()` and `closeOut`, on both paths: once `run` settles, and when the set's cap read rejected and `run` was never called. So a run that has finished is never counted as stopped.
- `cancel` drops the waiting runs first, as in slice 1, and deletes their controllers. Then, for each other id, it aborts a controller that is held and not yet aborted. It returns the runs dropped, in queue order as in slice 1, and the runs told to stop, in `ids`' order. It acts on the ids it is given and on no other run.
- A run told to stop that ends `success`, `gave_up` or `budget_exceeded` in its current step keeps that outcome: the stop came too late to change it. `stopped` counts runs told to stop, not runs that end `cancelled`.
- The header's account of a run's life gains the stop of a run under way.

### io: the routes (`packages/io/src/routes/races.ts`, `packages/io/src/routes/runs.ts`)

- `POST /races/:id/cancel` keeps its steps: load the race, answer 404 or 200 as in slice 1, then call `runner.cancel` with nothing awaited between the status read and the call.
- It answers `202 { stopped: stopped.length, dequeued: dequeued.length }`.
- When the stop stopped or dropped any run, it writes `cancelled: { at, dequeued }` with `updateRace` and logs "race stopped" with both counts. Only that stop can make the write: it reaches every run of the race, and no run joins the race later. A later stop answers `{ 0, 0 }` and writes nothing.
- A failed write still answers 500, logged at error. Its message names both counts, such as "3 runs under way and 2 waiting for a slot were stopped, but the stop could not be recorded". The runs under way are stored all the same, each as `cancelled`. Only the race's record of the stop is lost.
- `routes/races.ts`'s header and `routes/runs.ts`'s docs say what a stop now does: a run under way ends after its current step and is stored, and `GET /runs/:id` serves it once it ends.

### io: the report (`packages/io/src/analyst-runs.ts`, `packages/io/src/analyst.ts`, `packages/io/src/analyst-text.ts`)

- `selectRuns` leaves out a `cancelled` run and counts it in `leftOut.cancelledRuns`. The reasons are checked in this order: a sweep run, a stopped run, a run on the other backend, an older run of a persona and seed already chosen. A stopped run is no result on either backend, so it counts as stopped wherever it ran, and `otherBackend` counts only results the other backend could read. A stopped run never takes its persona and seed's place either: the latest run of that pair that is a result is read in its stead.
- `defaultBackend` reads the backends of the results: the runs that are neither sweep runs nor stopped. With no result, it reads every run that is no sweep run, stopped ones included, as today. So a task whose only Jev runs were stopped defaults to the LLM, whose runs it can read, and a race whose runs were all stopped refuses on the backend it ran on. Jev, as today, when the runs are on both backends or there is none.
- `analyseAndStore` still refuses with no run chosen, before any model call: the issue's "with none finished, the Analyst refuses". Its error, today "no runs of task_x on llm; none on jev", adds the stopped runs when there are any: "no runs of task_x on llm; none on jev; 3 stopped runs left out". A Race-screen race runs on the LLM and "Analyse this race" names no backend, so a race whose runs were all stopped gets exactly that line in the Report screen's fault. `routes/reports.ts`'s 404 doc says so.
- `reportText`'s left-out line adds ", N stopped runs" when `cancelledRuns` is above zero. A report stored before this reads 0, so it prints none.
- `personaResults` is unchanged. It reads only chosen runs, and `PersonaResult.parse` now refuses a cancelled seed, which `selectRuns` keeps out.

### web: the stop (`packages/web/src/arena/stop-race.tsx`)

- `StopRaceBody({ running, waiting })` puts the runs under way first, as the issue's example does, and leaves out each sentence whose count is 0:
  - "3 runs under way stop after their current step, and keep the steps they took." For one run: "1 run under way stops after its current step, and keeps the steps it took."
  - "2 runs still waiting for a slot won't start."
  - "A stopped run never counts toward results."

  Without counts (`TooManyToFollow`): "Runs under way stop after their current step, and keep the steps they took. Runs still waiting for a slot won't start. A stopped run never counts toward results."
- `stopRecordLine(dequeued)`, for a race whose record names a stop: "Stopped: 2 runs never started, and the runs under way stop after their current step." With none dequeued: "Stopped: the runs under way stop after their current step."
- `stopAnswerLine({ stopped, dequeued })`, for io's answer: "Stopped: 3 runs under way stop after their current step, and 2 runs waiting for a slot won't start.", each clause only when its count is above 0. With both 0: "Nothing was left to stop: every run had ended or was already stopping." That covers the 202 for a race whose runs were all already stopping or closing out, and the 200 for one that finished meanwhile.
- The module's header says what a stop does now.

### web: the lane and the race (`packages/web/src/arena/race-view.tsx`, `packages/web/src/arena/race.ts`, `packages/web/src/arena/avatar-state.ts`)

- Stop race shows when a `stop` is offered and the race is not `over`. That is whenever a run is under way or waiting: a race that is not over has a run that has not ended.
- A stopped lane's detail line depends on whether the run started. One io stored had started, and a stop ended it at a step's end: "Stopped with the race: the steps it took are kept". One with no record, dropped before it started, keeps "Never started: it was still waiting for a slot". `detailOf` takes the fold's `stored`. A live lane's `stored` is `runStored(events)`: `runStarted` and a terminal event. So a dropped run, whose stream is one `runFinished`, reads as never started, and a stopped run under way as stopped. `STOPPED_LANE`, from the race's record, is not stored, and `storedLane` always is.
- The issue's "Stopped at step N" is the lane as it stands: the outcome word Stopped beside the steps line, "3 steps", with a pip for each step taken. The lane is neutral and its avatar dimmed with no state, as slice 1 drew a dropped run.
- The note under New race, while the race runs: "io keeps running this race, and the Race tab brings you back to it. A new race queues behind it unless you stop it." That is the issue's offer to stop in that note, which slice 1 left for this slice. It keeps the note to three lines in its 320 px column (decision log, "(build)").
- `race-view.tsx`'s header ("that a stopped run never started", and the avatar of "a run a stop dropped before it started") and `stopped()`'s doc ("io gives `cancelled` only to a run it dropped…") say what a stop under way does too.
- k/n, the finish order and the avatar are as slice 1 left them. A stopped run is left out of k/n and listed with its word and clock among the runs that did not get through. `ENDED_STATES.cancelled` stays `idle`, drawn dimmed with no state. `avatar-state.ts`'s and `race.ts`'s comments that say a cancelled run never started now say what a stop under way does.

### web: the screens (`packages/web/src/screens/arena.tsx`, `packages/web/src/screens/report.tsx`)

- `LiveRace`: `pending` is `stop.isPending || stop.isSuccess || race.cancelled !== undefined`. After a stop, the trigger reads "Stopping…" until the last lane ends and the race is over, when it goes. A race opened again while its stopped runs finish their step reads "Stopping…" from the record, and offers no second stop.
- `TooManyToFollow` offers Stop race whenever it has no record line and no answer line. It is drawn only for a running race, so it no longer needs `race.waiting` to have a run. Its lines are the new `stopRecordLine` and `stopAnswerLine`.
- `StoredRace` is unchanged. A stored `cancelled` run is drawn by `storedLane`, Stopped with its steps. A run the record lists as dequeued is drawn as `STOPPED_LANE`, as in slice 1.
- `report.tsx`'s `leftOutLine` adds "N stopped runs" when `cancelledRuns` is above 0.
- `api/races.ts`'s docs: `RaceStop.stopped` counts the runs under way io told to stop, and `Race`'s `cancelled` is present once a stop stopped or dropped any run.

### web: the self-check (`packages/web/scripts/self-check.browser.test.ts`)

- `race-live` and `race-detail` each hold a run under way (Kai's step in `race-live`, Ada's stuck run in `race-detail`), so their headers now offer Stop race, as `race-waiting`'s does. The 1280 × 720 fit table expects the button in all three, and its comment says why. `self-check.ts`'s entries are unchanged: none is ready on Stop race but `race-waiting`, which already shows it.
- The dialog `race-stop` measures now reads the runs under way first. It stays axe-scanned as it is.

### Docs

- `docs/PLAN.md`:
  - **F5 AC5**'s last two sentences: "Stop race" on the Race screen ends each run of the race. A run still waiting for a slot ends `cancelled` before it starts. A run under way ends after its current step, `cancelled` unless that step ended it first, and its record keeps the steps it took. A stopped run is no result, so it never counts in k/n, the Analyst or a sweep (#6).
  - **F7 AC2**: "sweep runs left out" becomes "sweep runs and stopped runs left out".
- `docs/DESIGN.md`, the Race row: "Stop race" shows while the race runs. Once confirmed, the waiting runs never start and the runs under way stop after their current step (#6).

## Files

| File | Why |
|---|---|
| `packages/core/src/run.ts` | The refine lets a `cancelled` run end on a wasted step; the docs |
| `packages/core/src/run.test.ts` | `cancelled` moves from the outcomes a wasted last step throws under to those it is allowed under; an incomplete last step under it still throws |
| `packages/core/src/race.ts`, `race.test.ts` | `dequeued` may be empty; the docs; the record naming no run is accepted |
| `packages/core/src/report.ts`, `report.test.ts` | `ReportSeed.outcome` narrowed; `leftOut.cancelledRuns`; the tests |
| `packages/core/src/fixtures/reports.json` | The full report gains `cancelledRuns` |
| `packages/agent/src/actor-loop.ts` | The `signal` option, the check at the top of each step, the docs |
| `packages/agent/src/actor-loop.browser.test.ts` | Stop after a landed step, after a wasted step, before step 0, and during the step that reaches the goal |
| `packages/io/src/runner.ts`, `runner.test.ts` | Controllers, `cancel`'s new answer, the signal through `RunFn`, the header. Slice 1's test that leaves a run holding a slot alone now has it told to stop |
| `packages/io/src/test-app.ts` | `fakeRun` ends `cancelled` once its gate opens on an aborted signal, as `runActor` ends at its next step |
| `packages/io/src/routes/races.ts`, `routes/races.test.ts` | `stopped` counted; the record for a stop that dropped none; the 500's message; the docs |
| `packages/io/src/routes/runs.ts` | Docs: a run stopped under way is stored |
| `packages/io/src/db/races.ts` | Docs: `updateRace` records a stop, which may have dropped no run |
| `packages/io/src/analyst-runs.ts`, `analyst-runs.test.ts` | Stopped runs left out and counted; `defaultBackend` over results |
| `packages/io/src/analyst.ts`, `analyst.test.ts` | The refusal's message names stopped runs |
| `packages/io/src/analyst-text.ts`, and its test | The left-out line names stopped runs |
| `packages/io/src/routes/reports.ts` | Docs: the 404 when every run was stopped |
| `packages/web/src/arena/stop-race.tsx`, `stop-race.test.tsx` | The body's copy, the record and answer lines |
| `packages/web/src/arena/race-view.tsx`, `race-view.test.tsx` | The button whenever the race runs, the stopped lane's detail, the note under New race; the header and `stopped()`'s doc, which say a stopped run never started |
| `packages/web/src/arena/race.ts`, `race.test.tsx` | Docs; the folds of a run stopped under way, live and stored |
| `packages/web/src/arena/avatar-state.ts` | Docs |
| `packages/web/src/screens/arena.tsx`, `arena.test.tsx` | `pending` from the record; `TooManyToFollow` offers the stop while running; its lines |
| `packages/web/src/screens/arena.browser.test.ts` | A race with every run under way offers Stop race, and its dialog names the runs under way; the stop by URL also finds a run under way, and reads Stopping… until its step ends |
| `packages/web/src/screens/report.tsx`, `report.test.tsx` | The left-out line |
| `packages/web/src/api/races.ts` | Docs |
| `packages/web/scripts/self-check.browser.test.ts` | `race-live` and `race-detail` now offer Stop race in the fit table |
| Other web tests whose copy changes | The dialog body and the note under New race read differently |
| `docs/PLAN.md`, `docs/DESIGN.md` | Above |
| `docs/specs/2026-12-05-6-stop-running-runs.md`, `docs/plans/2026-12-05-6-stop-running-runs.md` | This spec and its plan |

## Acceptance mapping

Slice 1 met boxes 4 and 5 and part of box 1, 2 and 3. This slice finishes all six, so every box is listed.

| Acceptance box | Proven by (test name or command) |
|---|---|
| 1. Confirming "Stop race" ends every lane of the race; none stays running in `GET /races/:id` | `routes/races.test.ts`: "a stop on a race whose runs are under way answers 202 with them stopped, each ends cancelled and is stored, and the race then reads finished". Slice 1's "a stop drops every waiting run and the race finishes" still passes. `arena.browser.test.ts`: "a race opened by its URL stops: the dialog's Stop race posts /api/races/<id>/cancel once, and the trigger reads Stopping… until every lane has ended", whose run under way reads Stopped once its step ends |
| 2. Queued runs never start; running runs stop after at most one more step | Queued: slice 1's `runner.test.ts` tests. Running: `actor-loop.browser.test.ts`, "a stop during step 0 ends the run at the top of step 1, cancelled, with step 0 kept and no second observation" and "a stop before step 0 ends the run with no step". `runner.test.ts`: "cancel aborts the signal of a run under way, which ends cancelled and is stored" |
| 3. Cancelled runs are stored with outcome `cancelled` and excluded from k/n, the Analyst and the sweep | Stored: the runner and route tests above, and `run.test.ts`, "a wasted last step is allowed under cancelled". k/n: slice 1's `race-view.test.tsx` "the k/n line leaves stopped runs out", plus a run stopped under way. The Analyst: `analyst-runs.test.ts`, "a stopped run is left out and counted on either backend, and the latest result of its persona and seed is read in its stead", and "defaultBackend reads the results' backend, and with every run stopped the backend they ran on"; `analyst.test.ts`, "with every run of an LLM race stopped, the Analyst refuses before any model call", its error pinned as "no runs of <task> on llm; none on jev; 3 stopped runs left out". The sweep: by construction. A sweep starts from the CLI (`routes/sweeps.ts` has no `POST`), so its runs run on the CLI process's own runner, belong to no race, and are never named to `cancel`, whose only caller is `racesRoute`. `runner.test.ts`, "cancel stops only the runs it names: a run under way it does not name runs on, its signal never aborted", shows a stop touches no other set |
| 4. Cancel is idempotent, and works after a page reload | Slice 1's tests, among them `routes/races.test.ts`'s, now "a second stop stops nothing and keeps the first record", whose second stop comes while a run the first stopped still holds its step, and `arena.test.tsx`, "a race opened again after its stop reads Stopping… and offers no second stop" |
| 5. Dismissing the dialog stops nothing | Slice 1's `arena.browser.test.ts` test, run against a race whose runs are all under way |
| 6. `pnpm lint`, `pnpm typecheck`, `pnpm test` pass; `check:self` passes on `/race` | The commands, and `pnpm --filter @wayford/web check:self`. `self-check.browser.test.ts`'s fit test: `race-live`, `race-detail` and `race-waiting` each show Stop race, and their three lanes fit 1280 × 720 with no scroll |

## Decision log

| Question | Taken | Why |
|---|---|---|
| One PR or two | This is the second; `Fix #6` | Slice 1 shipped the first, and this one finishes the issue's boxes |
| Where the loop reads the stop | At the top of each step, before `observe`, and nowhere else | The issue's design; a step stays whole, so its record is a complete or wasted step, never a new kind of incomplete one, and no call in flight is aborted (Out of scope) |
| A check before the run's context opens | None: a run stopped before step 0 opens its context, then ends at the top of step 0 | One check site, as the issue names it. The cost is a few seconds and a short recording of the start page, and a stop that early is rare |
| A stop against the end checks of the step under way | The end checks win: `success`, `gave_up` and `budget_exceeded` stand | F5 AC5's "success on the last allowed step still ends `success`"; a run that ended on its own is a result |
| A cancelled run's last step | Complete or wasted; the refine allows wasted, as for `error` and `budget_exceeded`; incomplete stays refused | A stop lands only between steps, and the step before can be wasted |
| What the run keeps | Every step taken, its cost, its video and trace | The issue: "The browser's `finally` still runs, so the partial run's video and trace are kept"; the 2026-11-08 comment keeps partial runs as evidence |
| When the controller is made | When `start` queues the run | A run handed a slot whose job has not resumed is neither waiting nor stoppable otherwise, so a stop could miss it |
| When the controller goes | Once `run` settles, before close-out; at once for a run `cancel` drops | A run that has finished is never counted as stopped, and a dropped run's never as both |
| `cancel`'s answer | `{ dequeued, stopped }`, run ids | The route needs both counts, and `stopped` was always 0 in slice 1 |
| `stopped`'s meaning | Runs told to stop, which may still end `success`, `gave_up` or `budget_exceeded` in their current step | The runner cannot know how the step under way will end; the lanes and the records say how each did |
| The record for a stop that dropped none | Written, with `dequeued: []`; `.min(1)` goes | The Race screen's races never queue, so most stops drop none. Without the record, a reopened race would offer the stop again and `TooManyToFollow` would not say it was stopped |
| Naming the stopped runs in the record | No | Each keeps its own `cancelled` record, which a finished race reads |
| A report's stopped runs | Left out in `selectRuns` right after sweep runs, before the backend and older-run checks, and counted in `leftOut.cancelledRuns` | "A cancelled run is not a result"; "Everything else stored for the task is left out and counted". Before the backend check, so `otherBackend` counts only runs the other backend could read, and the refusal never points at stopped runs as readable; before the older-run check, so the latest result of the persona and seed is read |
| `cancelledRuns` on older reports (simplify) | `Count.default(0)`: a report stored without it parses as 0 | A stored report keeps parsing, and no reader handles a missing count. First taken as optional; the simplify pass moved the default into the schema |
| `ReportSeed.outcome` | Narrowed to exclude `cancelled` | Slice 1's follow-up; the schema then proves what `selectRuns` keeps out. No stored report can hold one |
| `defaultBackend` | The results' backends; with no result, every run that is no sweep run, as today | Results only, a task whose only Jev runs were stopped would default to Jev and refuse while its LLM runs could be read. With no fallback, a race whose runs were all stopped would default to Jev and refuse naming the wrong backend (spec review) |
| The refusal with every run stopped | The existing 404 before any model call, its error adding "N stopped runs left out" | The issue's "with none finished, the Analyst refuses"; one path, a clearer reason, worded as the report's own "Left out" line |
| `reportText`'s count | Printed only when above zero | A report stored before this has none, and a stop is rare; the other three counts keep their wording |
| When Stop race shows | Whenever the race is not over | Slice 1's follow-up; a race not over has a run under way or waiting |
| The dialog's order | Runs under way first, then waiting runs; a sentence whose count is 0 is left out | The issue's example copy; on the Race screen most stops have no waiting run |
| "Stopped at step N" | The lane's outcome word beside its steps line; the detail says why | The lane already shows both; a second count would repeat them |
| The detail of a stopped lane | "Stopped with the race: the steps it took are kept" for a run that started; slice 1's "Never started…" for one dropped | The reader needs to know a person ended it, and that its steps are evidence, not a result |
| Telling the two apart | The fold's `stored` | Live, it is `runStarted` and a terminal event, so a dropped run is not stored and a stopped one is. From records, `STOPPED_LANE` is not stored and `storedLane` is |
| Stopping… after a reload | `pending` also when the race has a record | The record says a stop was confirmed; a second stop would do nothing |
| The note under New race | "…until they end or the race is stopped" | The issue's offer to stop in that note, true while a stop is pending too |
| The note under New race (build) | "A new race queues behind it unless you stop it." in place of the row above | The longer wording wrapped to a fourth line in the note's 320 px column, which made the header 12 px taller and `race-live` 722 px, over the 720 px fit (box 6). The shorter one keeps three lines and still offers the stop |
| "Analyse this race" once every run was stopped (review) | Not offered, with a stored report on the goal or none | A Race-screen race mints its own task and never queues, so a stop on it usually ends every run `cancelled`, and the link could only lead to the Analyst's refusal; found by the branch review. A race with any run that counts keeps it, whether or not one got through |
| `fakeRun`'s scripted end against a stop (build) | The stop wins: a signal aborted by the time the gate opens ends the fake `cancelled`, whatever its `end` says; `throws: "afterStart"` still throws | `end` is how the run would end had it gone on, and the stop lands at the top of the next step, as in `runActor` |
| The avatar of a run stopped under way | Unchanged: `idle`, drawn dimmed with no state | F6 AC2 keeps six states; a stopped run's state is no persona's |
| Jev | No change: same loop, same check | The issue's edge case |
| Scout and calibration runs | Never handed a signal; `ScoutAttempt.outcome` keeps taking `cancelled`, as slice 1 left it | Neither is in a race; calibration's line for `cancelled` stays a bug's. Narrowing Scout's schema too is no box of this issue |
| The Target screen | Unchanged | A run stopped under way is now stored, so a set's poll finds it. A dropped run still never is, so slice 1's drafted follow-up stands |

## Risks

- **A race on load flakes.** The browser tests that follow lanes to their end can time out on this machine (issue #23). Rerun a failing file alone before calling it a failure.
- **`walk`'s invariants in the loop's tests.** Every `walk` call checks the fold, the model's messages and the simulated times. A cancelled run must pass all three, which it should, since its steps are ordinary steps.
- **The header of the tightest race.** `race-detail` draws a detail line in every lane, and its page is the closest to 720 px. Stop race in its header narrows the goal beside the buttons, as it does in `race-waiting`, and could wrap the goal onto another line. The plan runs the fit test right after the button change, so a page pushed over 720 shows early. The fix would be in the header's layout, not in the lanes.
- **Fixtures that build a report.** `cancelledRuns` in `reports.json` reaches web's report tests and io's text tests. The plan finds them by grep.
- **#10 Layer 2 edits `actor-loop.ts` and `run.ts` too**, if the team agrees to build it: other hunks. Whichever lands second rebases.

## Review note

Reviewed by `spec-reviewer` on 2026-12-05: ready after fixes, nothing blocking. Every finding was taken.

- **A race whose runs were all stopped** (should) would get a refusal naming Jev and calling its stopped LLM runs readable ("no runs of task_x on jev; 3 on llm"). `defaultBackend` now falls back to every run that is no sweep run when there is no result. `selectRuns` also counts a stopped run before the backend check, and the refusal adds "N stopped runs left out". Those two go a step past the finding: `otherBackend` never counts a stopped run, so the refusal never points at one as readable.
- **The Goal and PLAN F5 AC5** (should) said every run under way ends `cancelled`, against the decision that the end checks win. Both now say "unless that step ended it first".
- **Stale docs** (nit): `db/races.ts`'s `updateRace` doc, and `race-view.tsx`'s header and `stopped()` doc, join the Files.
- **The controller's lifecycle** (nit): the job deletes it as it leaves its slot, on the path where the set's cap read rejected too.
