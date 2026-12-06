import type { Task } from "@wayford/core";
import { expect, test } from "vitest";
import type { Extraction } from "../api/runs.js";
import { bundledProfiles, bundledTasks } from "../bundled-fixtures.js";
import { dispatched, foreignTask, hardTask, sixProfiles, withPersonas } from "./fixture-race.js";
import {
  checkedFor,
  fixedSuccess,
  GOAL_PRESETS,
  goalLabel,
  initialPanel,
  MAX_PERSONAS,
  MIN_PERSONAS,
  NO_SUCCESS,
  type PanelState,
  panelReducer,
  presetOf,
  presetTaskOf,
  runsRequestOf,
  sameSuccess,
  seedOf,
  startBlocker,
  storedGoalOf,
  storedGoals,
  successBlocker,
  successOf,
  taskRequestOf,
  UNMATCHABLE_SUCCESS,
  usesGoalSuccess,
} from "./panel-state.js";

const [easy, hard] = GOAL_PRESETS;
if (!easy || !hard) throw new Error("the arena has two goal presets, easy then hard");

/** The task io would store for the hard goal, as its 201 hands it back. */
const acceptedTask: Task = {
  id: "task_ordered-three-months-ago",
  goal: "you want to see what you ordered three months ago",
  startUrl: hard.startUrl,
  success: hard.success,
  sourceStory: hard.sentence,
  strippedPaths: [],
};

const accepted: Extraction = { ok: true, task: acceptedTask, rewritten: false };

const refused: Extraction = {
  ok: false,
  error: "The goal failed the task check after one repair round",
  goal: "open Settings to see what I ordered",
  survived: ["settings"],
};

/** The hard goal checked and accepted, three personas chosen, seed 1: Start can start. */
function ready(): PanelState {
  const chosen = withPersonas(initialPanel(), bundledProfiles.slice(0, MIN_PERSONAS));
  return dispatched(chosen, {
    type: "checkAnswered",
    for: checkedFor(chosen),
    extraction: accepted,
  });
}

test("the presets are the URL tasks of tasks.json, in file order", () => {
  // A URL pattern is the one kind the panel types, so the presets are the goals that wait for a
  // page, labelled by task id: easy then hard.
  expect(GOAL_PRESETS).toStrictEqual(
    bundledTasks
      .filter((task) => task.success.type === "urlMatches")
      .map((task, index) => ({
        id: task.id,
        label: ["Easy goal", "Hard goal"][index],
        sentence: task.goal,
        startUrl: task.startUrl,
        success: task.success,
      })),
  );
  expect(GOAL_PRESETS.map((preset) => preset.id)).toStrictEqual([
    "task_next-parcel",
    "task_past-order",
  ]);
  // tasks.json's information goal (#7) waits for a value shown, which the panel cannot type, so it
  // is no preset.
  const others = bundledTasks.filter((task) => task.success.type !== "urlMatches");
  expect(others.map((task) => task.id)).toStrictEqual(["task_parcel-arrival"]);
  for (const task of others) expect(presetOf(task.id), task.id).toBeUndefined();
});

test("sameSuccess compares an information goal's expected value", () => {
  const arrival = { type: "infoShown", expected: "Friday between 10:00 and 14:00" } as const;
  expect(sameSuccess(arrival, { ...arrival })).toBe(true);
  // Another value is another condition, and so is one that differs in case alone: a value is
  // compared as written, as every other field is, though `holdsValue` folds case to match a page.
  expect(sameSuccess(arrival, { ...arrival, expected: "Saturday between 10:00 and 14:00" })).toBe(
    false,
  );
  expect(sameSuccess(arrival, { ...arrival, expected: "friday between 10:00 and 14:00" })).toBe(
    false,
  );
  // A URL pattern of the same text is another kind, whichever way round.
  const url = { type: "urlMatches", pattern: arrival.expected } as const;
  expect(sameSuccess(arrival, url)).toBe(false);
  expect(sameSuccess(url, arrival)).toBe(false);
});

test("every goal has a label of its own, so a renamed task id in tasks.json fails here", () => {
  const labels = GOAL_PRESETS.map((preset) => preset.label);
  for (const [i, label] of labels.entries()) expect(label, GOAL_PRESETS[i]?.id).not.toBe("Goal");
  expect(new Set(labels).size).toBe(labels.length);
});

test("the panel starts on the hard goal's sentence and success, with no persona, seed 1 and no check", () => {
  expect(initialPanel().goal.label).toBe("Hard goal");
  expect(initialPanel()).toStrictEqual({
    goal: hard,
    sentence: hard.sentence,
    success: "**/deliveries/archive",
    profileIds: [],
    seed: "1",
    check: { status: "unchecked" },
    starting: false,
  });
});

test("every preset's success is one the panel can type and check: a URL pattern a page can match", () => {
  for (const preset of GOAL_PRESETS) {
    const state = dispatched(initialPanel(), { type: "goalChosen", goal: preset });
    expect(successOf(state.success), preset.id).toStrictEqual(preset.success);
    expect(successBlocker(state.success), preset.id).toBeUndefined();
  }
});

test("choosing a preset takes its sentence and its success, and drops the check", () => {
  const edited = dispatched(
    ready(),
    { type: "sentenceEdited", sentence: "something else" },
    { type: "successEdited", success: "**/something" },
  );
  const state = dispatched(edited, { type: "goalChosen", goal: easy });
  expect(state.goal).toBe(easy);
  expect(state.sentence).toBe(easy.sentence);
  expect(state.success).toBe("**/account/address");
  expect(state.check).toStrictEqual({ status: "unchecked" });
  // An accepted check goes too, even when the preset is the one already chosen.
  expect(dispatched(ready(), { type: "goalChosen", goal: hard }).check).toStrictEqual({
    status: "unchecked",
  });
});

test("editing the sentence keeps it and drops the check", () => {
  const state = dispatched(ready(), { type: "sentenceEdited", sentence: "find my last order" });
  expect(state.sentence).toBe("find my last order");
  expect(state.goal).toBe(hard);
  expect(state.check).toStrictEqual({ status: "unchecked" });
});

test("editing the sentence away from the preset's empties the preset's success", () => {
  const state = dispatched(initialPanel(), {
    type: "sentenceEdited",
    sentence: "you want to verify your delivery address",
  });
  expect(state.success).toBe("");
  expect(usesGoalSuccess(state)).toBe(false);
  // Every keystroke is an edit: the next one leaves the emptied field as it is.
  expect(
    dispatched(state, { type: "sentenceEdited", sentence: "you want to verify your address" })
      .success,
  ).toBe("");
});

test("editing the sentence back to the preset's refills an empty success from the preset", () => {
  const away = dispatched(initialPanel(), { type: "sentenceEdited", sentence: "you want to se" });
  expect(away.success).toBe("");
  const back = dispatched(away, { type: "sentenceEdited", sentence: hard.sentence });
  expect(back.success).toBe(initialPanel().success);
  expect(usesGoalSuccess(back)).toBe(true);
  // A field of blanks is as empty as an empty one.
  const blanks = dispatched(
    away,
    { type: "successEdited", success: "  " },
    { type: "sentenceEdited", sentence: hard.sentence },
  );
  expect(blanks.success).toBe(initialPanel().success);
});

test("a success the person typed survives every sentence edit, back to the preset's sentence too", () => {
  const typed = "**/account/address";
  const state = dispatched(
    initialPanel(),
    { type: "successEdited", success: typed },
    { type: "sentenceEdited", sentence: "you want to verify your delivery address" },
    { type: "sentenceEdited", sentence: "you want to check your delivery address" },
  );
  expect(state.success).toBe(typed);
  expect(dispatched(state, { type: "sentenceEdited", sentence: hard.sentence }).success).toBe(
    typed,
  );
  // A pattern typed while the sentence is edited stays too.
  const away = dispatched(
    initialPanel(),
    { type: "sentenceEdited", sentence: "you want to verify your delivery address" },
    { type: "successEdited", success: "**/account/**" },
    { type: "sentenceEdited", sentence: "you want to verify where parcels go" },
  );
  expect(away.success).toBe("**/account/**");
});

test("Use the preset's sets the preset's success, and a later sentence edit keeps it", () => {
  const edited = dispatched(initialPanel(), {
    type: "sentenceEdited",
    sentence: "you want to find an order from the spring",
  });
  const used = dispatched(edited, { type: "goalSuccessUsed" });
  expect(used.success).toBe(initialPanel().success);
  expect(usesGoalSuccess(used)).toBe(true);
  // The person chose it for this sentence: editing the sentence further never empties it again.
  expect(
    dispatched(used, { type: "sentenceEdited", sentence: "you want to find a spring order" })
      .success,
  ).toBe(initialPanel().success);
  // It drops the check, as an accepted task was stored with the success before it.
  const typed = dispatched(ready(), { type: "successEdited", success: "**/archive" });
  expect(dispatched(typed, { type: "goalSuccessUsed" }).check).toStrictEqual({
    status: "unchecked",
  });
});

test("editing the success keeps its pattern as typed and drops the check", () => {
  const text = dispatched(ready(), { type: "successEdited", success: "**/deliveries/archive " });
  expect(text.success).toBe("**/deliveries/archive ");
  expect(text.check).toStrictEqual({ status: "unchecked" });
  expect(usesGoalSuccess(text)).toBe(false);
  expect(text.sentence).toBe(hard.sentence);
});

test("a persona toggles on and off, in the order clicked", () => {
  const [ada, kai, vera] = bundledProfiles;
  if (!ada || !kai || !vera) throw new Error("the fixtures hold Ada, Kai and Vera");
  const state = withPersonas(initialPanel(), [vera, ada, kai]);
  expect(state.profileIds).toStrictEqual([vera.id, ada.id, kai.id]);
  expect(dispatched(state, { type: "personaToggled", profileId: ada.id }).profileIds).toStrictEqual(
    [vera.id, kai.id],
  );
});

test("a sixth persona is refused: the same state comes back", () => {
  expect(MAX_PERSONAS).toBe(5);
  const five = withPersonas(initialPanel(), sixProfiles.slice(0, MAX_PERSONAS));
  expect(five.profileIds).toStrictEqual(sixProfiles.slice(0, 5).map((profile) => profile.id));
  const sixth = sixProfiles[5];
  if (!sixth) throw new Error("six synthetic profiles");
  expect(panelReducer(five, { type: "personaToggled", profileId: sixth.id })).toBe(five);
  // A chosen one still comes off at five, and then the sixth goes on.
  const four = dispatched(five, { type: "personaToggled", profileId: "prof_p1" });
  expect(four.profileIds).toHaveLength(4);
  expect(
    dispatched(four, { type: "personaToggled", profileId: sixth.id }).profileIds,
  ).toStrictEqual(["prof_p2", "prof_p3", "prof_p4", "prof_p5", "prof_p6"]);
});

test("the seed is the input's text, as typed", () => {
  expect(dispatched(initialPanel(), { type: "seedEdited", seed: "42" }).seed).toBe("42");
  expect(dispatched(initialPanel(), { type: "seedEdited", seed: "" }).seed).toBe("");
});

test("a check goes checking, then takes io's answer for the current preset and sentence", () => {
  const checking = dispatched(initialPanel(), { type: "checkStarted" });
  expect(checking.check).toStrictEqual({ status: "checking" });
  expect(
    dispatched(checking, { type: "checkAnswered", for: checkedFor(checking), extraction: accepted })
      .check,
  ).toStrictEqual({ status: "accepted", task: acceptedTask, rewritten: false });
  expect(
    dispatched(checking, { type: "checkAnswered", for: checkedFor(checking), extraction: refused })
      .check,
  ).toStrictEqual({
    status: "refused",
    goal: refused.goal,
    survived: ["settings"],
    error: refused.error,
  });
  expect(
    dispatched(checking, {
      type: "checkFailed",
      for: checkedFor(checking),
      message: "io answered 502",
    }).check,
  ).toStrictEqual({ status: "failed", message: "io answered 502" });
});

test("an answer for an older sentence or another preset is dropped: the same state comes back", () => {
  const asked = dispatched(initialPanel(), { type: "checkStarted" });
  const askedFor = checkedFor(asked);
  const edited = dispatched(asked, { type: "sentenceEdited", sentence: "find my last order" });
  expect(panelReducer(edited, { type: "checkAnswered", for: askedFor, extraction: accepted })).toBe(
    edited,
  );
  expect(panelReducer(edited, { type: "checkFailed", for: askedFor, message: "late" })).toBe(
    edited,
  );
  const otherPreset = dispatched(asked, { type: "goalChosen", goal: easy });
  expect(
    panelReducer(otherPreset, { type: "checkAnswered", for: askedFor, extraction: accepted }),
  ).toBe(otherPreset);
});

test("an answer asked with another success is dropped: the same state comes back", () => {
  const asked = dispatched(initialPanel(), { type: "checkStarted" });
  const askedFor = checkedFor(asked);
  expect(askedFor).toStrictEqual({
    goalId: hard.id,
    sentence: hard.sentence,
    success: "**/deliveries/archive",
  });
  const edited = dispatched(asked, { type: "successEdited", success: "**/deliveries" });
  expect(panelReducer(edited, { type: "checkAnswered", for: askedFor, extraction: accepted })).toBe(
    edited,
  );
  expect(panelReducer(edited, { type: "checkFailed", for: askedFor, message: "late" })).toBe(
    edited,
  );
});

test("taskRequestOf sends the sentence, the preset's start URL and the panel's success, trimmed", () => {
  // Issue #196: an address goal on the hard preset, which opens on the archive's condition.
  const state = dispatched(
    initialPanel(),
    { type: "sentenceEdited", sentence: "you want to verify your delivery address" },
    { type: "successEdited", success: " **/account/address " },
  );
  expect(taskRequestOf(state)).toStrictEqual({
    story: "you want to verify your delivery address",
    startUrl: hard.startUrl,
    success: { type: "urlMatches", pattern: "**/account/address" },
  });
  // The sentence untouched, the request is the preset's goal as it stands.
  expect(taskRequestOf(initialPanel())).toStrictEqual({
    story: hard.sentence,
    startUrl: hard.startUrl,
    success: hard.success,
  });
});

test("taskRequestOf without a success a page can match is a bug, and throws: Check the goal is unavailable then", () => {
  const empty = dispatched(initialPanel(), { type: "successEdited", success: "   " });
  expect(successOf(empty.success)).toBeUndefined();
  expect(() => taskRequestOf(empty)).toThrow(Error);
  const relative = dispatched(initialPanel(), {
    type: "successEdited",
    success: "/account/address",
  });
  expect(() => taskRequestOf(relative)).toThrow(Error);
});

test("an empty success blocks Start first, before the check, and says what to do", () => {
  const empty = dispatched(ready(), { type: "successEdited", success: " " });
  expect(NO_SUCCESS).toBe("Say what counts as arriving: a URL pattern");
  expect(successBlocker(empty.success)).toBe(NO_SUCCESS);
  expect(startBlocker(empty)).toBe(NO_SUCCESS);
  // An edited sentence empties the preset's success, so it is the first thing to do there too.
  const edited = dispatched(ready(), { type: "sentenceEdited", sentence: "find my address" });
  expect(startBlocker(edited)).toBe(NO_SUCCESS);
  // Typed, the check is next.
  expect(
    startBlocker(dispatched(edited, { type: "successEdited", success: "**/account/address" })),
  ).toMatch(/^Check the goal first/);
});

test("a pattern no page's URL could match blocks Start before the check, saying how to start it", () => {
  // The Actor loop refuses each before its first step, so every lane would end in an error.
  expect(UNMATCHABLE_SUCCESS).toBe(
    "Start the URL pattern with **/ to match on any site, or with http:// or https://",
  );
  // Which patterns can match is core's `matchableUrlPattern`, tested there; this is the panel's use.
  const relative = dispatched(ready(), { type: "successEdited", success: "/account/address" });
  expect(successBlocker(relative.success)).toBe(UNMATCHABLE_SUCCESS);
  expect(startBlocker(relative)).toBe(UNMATCHABLE_SUCCESS);
  // Written from the start of a whole URL, the check is next. Blanks around one are trimmed.
  const whole = dispatched(ready(), { type: "successEdited", success: " **/account/address " });
  expect(successBlocker(whole.success)).toBeUndefined();
  expect(startBlocker(whole)).toMatch(/^Check the goal first/);
});

test("a start goes starting, then clears it on success and keeps io's reason on failure", () => {
  const failed = dispatched(
    ready(),
    { type: "startStarted" },
    { type: "startFailed", message: "io answered 404: no profile prof_x" },
  );
  expect(failed.starting).toBe(false);
  expect(failed.startError).toBe("io answered 404: no profile prof_x");
  const again = dispatched(failed, { type: "startStarted" });
  expect(again.starting).toBe(true);
  expect(again.startError).toBeUndefined();
  expect(startBlocker(again)).toBeDefined();
  // After a race, "New race" comes back to a panel whose check the race spent: the next race is
  // checked again, so io mints it a task of its own.
  const raced = dispatched(again, { type: "startSucceeded" });
  expect(raced.starting).toBe(false);
  expect(raced.check).toStrictEqual({ status: "unchecked" });
  expect(startBlocker(raced)).toMatch(/^Check the goal first/);
});

test("a stored goal opens checked, and an edit of its sentence asks a check with its start URL and success", () => {
  const stored = storedGoalOf(foreignTask);
  expect(stored).toStrictEqual({
    id: foreignTask.id,
    label: "Stored goal",
    sentence: foreignTask.goal,
    startUrl: "https://example.com/",
    success: foreignTask.success,
    stored: foreignTask,
  });
  // Chosen, it takes its sentence and its own success, and its check is the stored task, accepted
  // as io stored it.
  const chosen = dispatched(initialPanel(), { type: "goalChosen", goal: stored });
  expect(chosen.goal).toBe(stored);
  expect(chosen.sentence).toBe(foreignTask.goal);
  expect(chosen.success).toBe("**/orders/history");
  expect(usesGoalSuccess(chosen)).toBe(true);
  expect(chosen.check).toStrictEqual({ status: "accepted", task: foreignTask, rewritten: false });
  // So Start waits on the personas and the seed only.
  expect(
    startBlocker(withPersonas(chosen, bundledProfiles.slice(0, MIN_PERSONAS))),
  ).toBeUndefined();
  // Issue #196 holds for a stored goal too: an edit away from its sentence drops the check and
  // empties its success, so the person says what counts as arriving.
  const edited = dispatched(chosen, { type: "sentenceEdited", sentence: "find my last order" });
  expect(edited.check).toStrictEqual({ status: "unchecked" });
  expect(edited.success).toBe("");
  expect(usesGoalSuccess(edited)).toBe(false);
  expect(startBlocker(edited)).toBe(NO_SUCCESS);
  // "Use the stored goal's" brings it back, and the check carries the stored start URL with it.
  expect(taskRequestOf(dispatched(edited, { type: "goalSuccessUsed" }))).toStrictEqual({
    story: "find my last order",
    startUrl: "https://example.com/",
    success: foreignTask.success,
  });
  // A success typed instead goes as typed, still from the stored start URL.
  expect(
    taskRequestOf(dispatched(edited, { type: "successEdited", success: "**/account/orders" })),
  ).toStrictEqual({
    story: "find my last order",
    startUrl: "https://example.com/",
    success: { type: "urlMatches", pattern: "**/account/orders" },
  });
  // Back on a preset, the check goes and the preset's start and success come back.
  const preset = dispatched(edited, { type: "goalChosen", goal: hard });
  expect(preset.check).toStrictEqual({ status: "unchecked" });
  expect(taskRequestOf(preset)).toStrictEqual({
    story: hard.sentence,
    startUrl: hard.startUrl,
    success: hard.success,
  });
});

test("storedGoals keeps io's order and leaves a preset's id out", () => {
  const second: Task = {
    ...foreignTask,
    id: "task_01k70f8x2m4n6p8q0r2s4t6v8x",
    goal: "you want to know what you paid last time",
  };
  expect(storedGoals([second, hardTask, foreignTask])).toStrictEqual([
    storedGoalOf(second),
    storedGoalOf(foreignTask),
  ]);
  // Only a preset's id is left out. tasks.json's information goal is no preset, so a list that held
  // it would offer it as a stored goal, its condition fixed. io's lists none: it stores each goal
  // it checks under an id it mints.
  expect(storedGoals(bundledTasks).map((goal) => goal.id)).toStrictEqual(["task_parcel-arrival"]);
  expect(storedGoals([])).toStrictEqual([]);
});

test("a stored goal's element success is fixed: a sentence edit keeps it and the check sends it", () => {
  // The Target screen stores goals that wait for an element; the panel types URL patterns only.
  const element = { type: "selectorPresent" as const, selector: "#order-history" };
  const goal = storedGoalOf({
    ...foreignTask,
    id: "task_01k70f8x2m4n6p8q0r2s4t6v8y",
    success: element,
  });
  expect(fixedSuccess(goal)).toStrictEqual(element);
  expect(fixedSuccess(storedGoalOf(foreignTask))).toBeUndefined();
  for (const preset of GOAL_PRESETS) expect(fixedSuccess(preset), preset.id).toBeUndefined();
  // Chosen, there is nothing to type and nothing to bring back: Start waits on the cast alone.
  const chosen = withPersonas(
    dispatched(initialPanel(), { type: "goalChosen", goal }),
    bundledProfiles.slice(0, MIN_PERSONAS),
  );
  expect(chosen.success).toBe("");
  expect(usesGoalSuccess(chosen)).toBe(true);
  expect(startBlocker(chosen)).toBeUndefined();
  // A sentence edit drops the check and keeps the element: the check is next, not a pattern.
  const edited = dispatched(chosen, { type: "sentenceEdited", sentence: "find my last order" });
  expect(edited.check).toStrictEqual({ status: "unchecked" });
  expect(usesGoalSuccess(edited)).toBe(true);
  expect(startBlocker(edited)).toMatch(/^Check the goal first/);
  expect(panelReducer(edited, { type: "goalSuccessUsed" })).toBe(edited);
  expect(taskRequestOf(edited)).toStrictEqual({
    story: "find my last order",
    startUrl: "https://example.com/",
    success: element,
  });
  // Back to its own sentence, it is the element still.
  const back = dispatched(edited, { type: "sentenceEdited", sentence: foreignTask.goal });
  expect(taskRequestOf(back).success).toStrictEqual(element);
});

test("a race on a stored goal spends its check, and choosing it back after another goal accepts it", () => {
  const stored = storedGoalOf(foreignTask);
  const chosen = withPersonas(
    dispatched(initialPanel(), { type: "goalChosen", goal: stored }),
    bundledProfiles.slice(0, MIN_PERSONAS),
  );
  const raced = dispatched(chosen, { type: "startStarted" }, { type: "startSucceeded" });
  // As for a preset: the next race is checked again, and io mints it a task of its own from the
  // stored start URL and success.
  expect(raced.goal).toBe(stored);
  expect(raced.check).toStrictEqual({ status: "unchecked" });
  expect(startBlocker(raced)).toMatch(/^Check the goal first/);
  expect(taskRequestOf(raced)).toStrictEqual({
    story: foreignTask.goal,
    startUrl: "https://example.com/",
    success: foreignTask.success,
  });
  // The select holds it and fires no change on the option it holds, so the way to race the stored
  // task itself again is another goal, then this one back.
  const again = dispatched(
    raced,
    { type: "goalChosen", goal: hard },
    { type: "goalChosen", goal: stored },
  );
  expect(again.check).toStrictEqual({ status: "accepted", task: foreignTask, rewritten: false });
  expect(again.profileIds).toStrictEqual(chosen.profileIds);
  expect(startBlocker(again)).toBeUndefined();
});

test("seedOf reads digits only, within a 32-bit seed", () => {
  expect(seedOf("0")).toBe(0);
  expect(seedOf("1")).toBe(1);
  expect(seedOf("007")).toBe(7);
  expect(seedOf("4294967295")).toBe(4294967295);
  for (const text of ["", " ", " 1", "1.5", "1e3", "0x10", "-1", "4294967296", "1".repeat(30)]) {
    expect(seedOf(text), JSON.stringify(text)).toBeUndefined();
  }
});

test("startBlocker gives a reason for each thing missing, and none when the panel is ready", () => {
  expect(startBlocker(ready())).toBeUndefined();
  const reasons: [string, PanelState][] = [
    ["no check", dispatched(ready(), { type: "goalChosen", goal: hard })],
    ["no success", dispatched(ready(), { type: "successEdited", success: "" })],
    [
      "a relative pattern",
      dispatched(ready(), { type: "successEdited", success: "/account/address" }),
    ],
    ["a check under way", dispatched(ready(), { type: "checkStarted" })],
    [
      "a refused check",
      dispatched(ready(), { type: "checkAnswered", for: checkedFor(ready()), extraction: refused }),
    ],
    [
      "a failed check",
      dispatched(ready(), {
        type: "checkFailed",
        for: checkedFor(ready()),
        message: "io answered 502",
      }),
    ],
    ["two personas", { ...ready(), profileIds: ready().profileIds.slice(0, 2) }],
    ["a blank seed", dispatched(ready(), { type: "seedEdited", seed: "" })],
    ["seed 1e3", dispatched(ready(), { type: "seedEdited", seed: "1e3" })],
    ["seed 2^32", dispatched(ready(), { type: "seedEdited", seed: "4294967296" })],
    ["starting", dispatched(ready(), { type: "startStarted" })],
  ];
  for (const [what, state] of reasons) {
    const reason = startBlocker(state);
    expect(reason, what).toBeTypeOf("string");
    expect(reason, what).not.toMatch(/disabled/i);
  }
  expect(startBlocker({ ...ready(), profileIds: ready().profileIds.slice(0, 2) })).toMatch(
    /1 more/,
  );
});

test("runsRequestOf sends the checked task, the personas in the list's order and one seed", () => {
  const [ada, kai, milo, vera] = bundledProfiles;
  if (!ada || !kai || !milo || !vera) throw new Error("the fixtures hold Ada, Kai, Milo and Vera");
  const clicked = withPersonas(initialPanel(), [vera, ada, milo, kai]);
  const state = dispatched(
    clicked,
    { type: "checkAnswered", for: checkedFor(clicked), extraction: accepted },
    { type: "seedEdited", seed: "7" },
  );
  expect(runsRequestOf(state, bundledProfiles)).toStrictEqual({
    taskId: acceptedTask.id,
    profileIds: [ada.id, kai.id, milo.id, vera.id],
    seeds: [7],
  });
});

test("runsRequestOf without an accepted check or a seed is a bug, and throws", () => {
  expect(() => runsRequestOf(initialPanel(), bundledProfiles)).toThrow(Error);
  expect(() =>
    runsRequestOf(dispatched(ready(), { type: "seedEdited", seed: "" }), bundledProfiles),
  ).toThrow(Error);
});

test("goalLabel names the preset a stored task was checked from by its start URL and success", () => {
  // The Extractor stores each checked sentence under a new id, which names no preset.
  expect(goalLabel(acceptedTask)).toBe("Hard goal");
  expect(goalLabel({ startUrl: easy.startUrl, success: easy.success })).toBe("Easy goal");
  // Another success condition on the same page, or another site, is no preset's.
  expect(
    goalLabel({
      startUrl: hard.startUrl,
      success: { type: "urlMatches", pattern: "**/elsewhere" },
    }),
  ).toBe("Goal");
  expect(goalLabel({ startUrl: "https://example.com/", success: hard.success })).toBe("Goal");
});

test("presetTaskOf names the preset's own task only when the goal is its sentence word for word", () => {
  // The check minted a new task id, but the goal is the hard preset's sentence as it stands.
  expect(acceptedTask.goal).toBe(hard.sentence);
  expect(presetTaskOf(acceptedTask)).toBe(hard.id);
  // An edited sentence, or one the check rewrote, is no longer the goal the stored report is on.
  expect(presetTaskOf({ ...acceptedTask, goal: "find what you ordered in the summer" })).toBe(
    undefined,
  );
  // Nor is the preset's sentence with a success of the person's own: the preset's report counts
  // arriving at the preset's page, so it is on another goal.
  const typed = { type: "urlMatches" as const, pattern: "**/account/address" };
  expect(presetTaskOf({ ...acceptedTask, success: typed })).toBe(undefined);
});
