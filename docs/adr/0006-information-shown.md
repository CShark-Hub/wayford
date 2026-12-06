---
status: proposed
date: 2026-12-06
decided-by: pending, on approval of the pull request for #7, slice 1
---

# 0006 — Information shown: success on a value the persona was shown

Until now a task succeeded on where a run ended up: a URL reached, an element in the DOM, a request observed. From #7, slice 1, a task can also succeed on a value the persona was shown. It declares `success: { type: "infoShown", expected: "Friday between 10:00 and 14:00" }`, and the condition holds when a visible element of the filtered observation of a page an action left holds the expected text. Code decides it, and the stored run proves it again.

The Target screen does not offer the kind yet: slice 2 adds it ("Consequences"). The `answer` action, part 2 of the issue, is left for an issue of its own ("Considered options").

## Context

`SuccessCondition` (`packages/core/src/task.ts`) had three members, and the browser decided each one after every action (`packages/agent/src/success.ts`):

- `urlMatches` passes once the glob accepts the page an action landed on. Whether that page shows the information, or whether the persona could perceive it, is never checked.
- `selectorPresent` checks that an element exists in the DOM, not what it says, and not whether it passed the perception filter.
- `requestObserved` covers actions, not information.

So a goal that asks for a value was graded on navigation alone. "Find the price of the oak desk" succeeded on `**/products/oak-desk`, even for a persona whose filter cut the price for its font size or its contrast. That hides the finding Wayford exists to show: the persona got to the page but could not read the answer.

What the design had to keep:

- **The persona is a filter, not a prompt.** The check reads what passed the filter for this persona and adds nothing to the Actor's prompt (`AGENTS.md`). The same page can give each persona its own verdict.
- **Success stays deterministic.** `SuccessCondition` is closed on purpose against a fourth member taking free text that a model would grade. A member that takes text has to be compared in code, and the issue rules out fuzzy matching: "`$249.00` does not match `$249`".
- **Core imports nothing from the workspace** (`docs/STACK.md`), so the check cannot read the filter's internals. It reads the Actor-facing projection, `Observation`.
- **A stored run keeps parsing.** A field added is optional, and a check that depends on the projection stays in the fold, not the schema, as `WastedRunStep`'s does (`packages/core/src/run.ts`).
- **The cap and the stop.** Success on the last allowed step still ends `success` (`docs/PLAN.md` F5 AC5). #6 adds a stop that ends a run under way after its current step, and an outcome that step reaches stands (PR #49).

## Decision

| # | Decision |
|---|---|
| D1 | **The condition.** `{ type: "infoShown", expected }`. `expected` is trimmed and must hold a letter or a digit: punctuation alone matches nearly any page. `Task` refuses a goal that holds its own expected value, on `goal`, since the value is the task's solution. The message never quotes the value: the Extractor's repair round sends it to a model that never sees `success`. The condition is the caller's, declared by hand: the Extractor never writes one. It is named `infoShown`, not the issue's `infoFound`: it measures that the value was shown to the persona, and "found" is the answer action's word. |
| D2 | **What counts.** An element counts when the Actor-facing projection (`toActorObservation`) shows it `visible` and its name holds the value. One the projection shows `degraded` never counts, and the projection leaves invisible ones out. A renamed element counts: the projection shows it `visible`, even when perception degraded it ("Consequences"). Only names are read: never the title, the URL, a position, or a degraded element's masked name. The title and the URL come from the measurement, unfiltered. `infoShownIn(observation, expected)` returns the first such element in the observation's order, so a replay names the same one. It takes an `Observation`, so a `FullObservation`, whose elements may lack a ref or be invisible, does not typecheck. |
| D3 | **The match rule.** `holdsValue(text, expected)` folds both texts: every run of whitespace, Unicode's included, becomes one space, then the text is trimmed and lower-cased with `toLowerCase`, never a locale's. The folded value must occur in the folded text as a whole value, with nothing glued to it: no letter, mark or digit next to an end of the value that is one; after a value that ends in a digit, no `.` or `,` followed by a decimal digit; before a value that starts with a digit, no decimal digit followed by a `.` or `,`. Each occurrence is tried in turn, and an empty folded value is held by nothing. So `$249` is held by "Price: $249." and "$249, with delivery", but not by "$249.00" or "$2490", and `249` is not held by "1,249". `12 Orchard Lane` is held by "Sam Taylor 12 Orchard Lane, Flat 3" but not by "112 Orchard Lane", and `Lane` is not held by "planet". That is the issue's "`$249.00` does not match `$249`" in both directions, while "Lane," still holds `Lane`. Both functions live in core's `task.ts`: one rule for the loop, the fold, the goal check and slice 2's forms. |
| D4 | **When it is checked.** The Actor loop decides it, not the browser, which cannot see what the persona was shown: the browser's watch for this kind is never met. Once a step's action has landed, the loop measures the page the action left, once, and filters it as the next step's observation (the peek). It checks the peek where a URL goal's `met` is read, before the give-up, the cap and the budget's second check. On a hit, the peek is emitted as the next step's `stepObserved`, and the run ends `success` with no model asked. So success on the last step the cap allows still ends `success`, and so does a give-up on a page that shows the value, since a give-up is an action that lands. A check at the top of the next step would lose the last allowed action to the cap, and lose to a stop. |
| D5 | **Only pages an action left.** Step 0's observation is never checked, nor one after a wasted step. A value already on the start page counts once an action has landed and the page still shows it, as a matching start URL counts only on the first action's `urlAfter`. |
| D6 | **A miss.** The peek becomes the next step's observation, so the observation checked is the one the record keeps, and no page an action left is measured twice. If a give-up, the cap, the budget or a stop ends the run, the peek is dropped. A measure that throws ends the run `error`, as a failed settle does (`docs/CONVENTIONS.md`, "Errors"). A page that is not http(s) is not measured: its `off_http_page` failure is kept, and the next step's observation throws it, so a give-up, the cap, the budget or a stop still ends the run first, as before. The peek draws nothing, so the same seed and answers give the same observations (F5 AC1). URL, selector and request goals never peek, and their runs do not change. |
| D7 | **The shown step.** A success on an information goal ends on a `ShownRunStep`: the page the last action left, measured and filtered as a step's observation, with `infoShown` naming the element that holds the value. No model was asked and no action ran, so it has no audit fields, no `urlAfter`, cost or screenshot, an empty narration, and no simulated time (`docs/RULES.md`, B3). It is the last step and follows a complete step, so it is never step 0. The cap allows one step more when the last step is a shown step, and `limit: "steps"` still needs exactly `maxSteps` steps. It is a member of its own, not an `IncompleteRunStep`: that one means cut short, and every reader, the Analyst's model included, would call the success stopped. A new member also makes the compiler find every reader. |
| D8 | **What the record keeps.** `runStarted` and `RunResult` carry the task's whole `success`, for every kind, so the verdict can be derived again from the run: fixture tasks are read from code, not stored. It is optional only for runs stored before #7. A condition that fails its schema is now refused with `invalid_run_input` before any event, where it used to end in a `runFailed` after `runStarted`. `runFinished` carries nothing new. |
| D9 | **The fold names the element.** It names the shown step's element from the step's observation and the recorded condition, with `infoShownIn`, and throws when it finds none. Under an information goal it also checks every observation the run went on from, the observation of a step with an `actionPlanned` or a `stepWasted`, when the step before it landed its action: one that holds the value throws, since the loop should have ended the run there. It checks no other observation. So the record of a success whose close then failed, or whose listener threw on the shown step's `stepObserved`, still folds: that run ends `error` on an incomplete step, and keeps its terminal event. |
| D10 | **The refine checks structure only.** A shown step is the last step, follows a complete step, sits under `success` and an `infoShown` condition, and names a ref of its own observation. A success under an `infoShown` condition ends on a shown step. The refine never runs the projection or the matcher: that would tie stored runs to today's code. |

## Considered options

- **The `answer` action, part 2 of #7.** Deferred, not rejected: it changes the Actor's actions and prompt, so it gets its own issue once this one lands. It is what would tell "the value was on screen" from "the persona picked it out".
- **Raw DOM text.** Rejected: the DOM is the same for every persona, so it cannot give the persona whose filter cut the value a verdict of its own.
- **A selector with text.** Rejected: the browser decides it on the DOM, and the browser cannot see what the filter showed this persona.
- **A model's judgement.** Rejected: `SuccessCondition` is closed on purpose against a run graded by asking a model whether it went well, and every task has a deterministic success condition (`AGENTS.md`).
- **A page pattern on the condition.** Left out for now: where the persona reads the value does not matter, and a pattern can come later if a task needs one.
- **Checking every observation.** Rejected: like a URL goal, read on an action's `urlAfter`, the condition is checked only on a page an action left, and a success at step 0, with no action, would break `ScoutPath`'s one step, the run's simulated time and the Race's order.
- **Counting degraded elements.** Rejected: a degraded element is seen but misread, and whether its mask spares the value hangs on the seed and on what else the element says.
- **Substring matching.** Rejected: it lets `$249` match "$249.00", which the issue rules out, and so does `wholeTerm`, the rule screen names are matched by.

## Consequences

- **What the check gets wrong.** It is wrong in known ways, in both directions.
  - It misses a value the persona could read:
    - text the collector does not measure (images, canvas, iframes, shadow roots);
    - a value split across two measured elements;
    - drawn text whose element takes its name from `aria-label` or `aria-labelledby`;
    - a form field's value, which no name reads;
    - a value in a degraded element, even where the mask spared it;
    - text inside a text block's nested control, which the block's own text leaves out.
  - It finds a value the persona may not have seen:
    - a name drawn nowhere (screen-reader-only text, `alt`, `title`, a child's `aria-label`);
    - text with no font size or contrast, which P1 and P3 cannot cut (#125);
    - a box only partly in the viewport, which V2 reads whole;
    - Wayford's own words in a renamed element (K1 and K4's role, K2's `[unfamiliar term]`);
    - the other words of a degraded element that K2 renamed, which the projection shows as `visible` and unmasked (the known leak in `docs/RULES.md`, "Several rules").
- **Which counts read the shown step as a step.** The Race lane, the Runs list, run detail's header and the Analyst digest's header count it in their step counts, as the record does, and so does every other count of a run's steps. The cap does not, and neither does Scout's path.
- **What the record cannot prove again.** In a run that does not succeed, the page the last action left is peeked, misses and is dropped: the cap, a give-up, the budget or a stop ends the run before it becomes a step. The loop checked it, but the record does not keep it. So "this page did not show the value" is derived from the record for every page the run went on from, and only claimed by the loop for the last one.
- **The Target screen does not offer the kind yet.** Slice 2 adds it as a third kind, "Information shown". Until then an information goal is declared by hand, in a fixture or through `POST /tasks`, and the Race's start panel offers none as a preset: slice 2 decides whether it offers the target app's information task.
- **Docs.** `docs/PLAN.md` (F3 AC2, F5 AC3 to AC5), `AGENTS.md`, the review lenses (`.claude/skills/pr-review/references/lenses.md`), `docs/HOW-IT-WORKS.md` (the loop), `docs/RULES.md` ("B3 in detail") and the target app's README (its goals) change to match. The root README and the landing page change with slice 2, once the Target screen offers the kind.
