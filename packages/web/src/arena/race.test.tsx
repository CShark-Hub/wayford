import { createMemoryHistory, RouterContextProvider } from "@tanstack/react-router";
import {
  type Action,
  RunEvent,
  type RunId,
  type RunLimit,
  type RunOutcome,
  runResultFromEvents,
  type StartedRun,
} from "@wayford/core";
import { profileFixtures, runEventFixtures } from "@wayford/core/fixtures";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { OutcomeKind } from "#components/outcome";
import type { Pip } from "#components/race-lane";
import { FakeEventSource } from "../api/fake-event-source.js";
import type { StreamStatus } from "../api/run-events.js";
import { attributesOf, lineOf } from "../preview/rendered-markup.js";
import { createAppRouter } from "../router.js";
import { demoRace, droppedBy } from "./demo-race.js";
import {
  atStep,
  avatarStateOf,
  beforeEnd,
  failed,
  finished,
  fixtureEvent,
  hardTask,
  shifted,
  stuckRun,
  tileOf,
} from "./fixture-race.js";
import {
  clockText,
  EMPTY_SNAPSHOT,
  finishOrder,
  followRace,
  laneOutcome,
  liveLane,
  type RaceSnapshot,
  type RunView,
  raceOver,
  runStored,
  runView,
  STOPPED_LANE,
  stepPips,
  stepsText,
  stillWaiting,
  storedLane,
  throughPlaces,
  UNSTORED_LANE,
  underWay,
} from "./race.js";
import { RaceView } from "./race-view.js";

/** The fixture's run id, which its events and its file paths carry. */
const FIXTURE_RUN = "run_vera-hard-1";
const SEED = 424242;

/**
 * Fixture events rewritten as `run`'s: every mention of the fixture's run id, its `runId` and its
 * file paths, becomes `run.id`, `runStarted` names `run.profileId`, and every timestamp moves
 * `shiftMs` later. Each is re-parsed, so it is an event core's contract accepts.
 */
function rewritten(events: readonly RunEvent[], run: StartedRun, shiftMs: number): RunEvent[] {
  return events.map((event) => {
    const renamed = JSON.parse(JSON.stringify(event).replaceAll(FIXTURE_RUN, run.id));
    const profile = event.type === "runStarted" ? { profileId: run.profileId } : {};
    return RunEvent.parse({
      ...renamed,
      ...profile,
      timestamp: shifted(event.timestamp, shiftMs),
    });
  });
}

/**
 * `events` as a run recorded before s2-09 streamed them: no `actionPlanned` or `stepWasted`
 * carries a simulated time.
 */
function untimed(events: readonly RunEvent[]): RunEvent[] {
  return events.map((event) =>
    RunEvent.parse(JSON.parse(JSON.stringify({ ...event, simulatedMs: undefined }))),
  );
}

/**
 * Steps 0 to 2 of the fixture, then the goal reached at 9.5 s on the wall clock, 11.1 s on the
 * simulated one (4182 + 3120 + 3774 ms).
 */
const reachesTheGoal = [
  ...runEventFixtures.slice(0, 13),
  RunEvent.parse({
    ...finished,
    stepIndex: 2,
    timestamp: "2026-09-22T10:00:09.500Z",
    outcome: "success",
    durationMs: 9500,
  }),
];

/**
 * Step 0 of the fixture and step 1's observation, then a crash at 4.5 s on the wall clock, 4.2 s
 * on the simulated one: step 1 planned nothing, so it has no time.
 */
const crashes = [
  ...runEventFixtures.slice(0, 6),
  RunEvent.parse({
    type: "runFailed",
    runId: FIXTURE_RUN,
    stepIndex: 1,
    timestamp: "2026-09-22T10:00:04.500Z",
    error: "Target page, context or browser has been closed",
    durationMs: 4500,
    cost: finished.cost,
  }),
];

const ada: StartedRun = { id: "run_ada-race-1", profileId: "prof_ada", seed: SEED };
const kai: StartedRun = { id: "run_kai-race-1", profileId: "prof_kai", seed: SEED };
const vera: StartedRun = { id: "run_vera-race-1", profileId: "prof_vera", seed: SEED };

/**
 * Three runs of one race, started in the order Ada, Kai, Vera, 100 ms apart. On the wall clock Ada
 * reaches the goal after 9.5 s, Kai crashes after 4.5 s, and Vera, stuck on /settings after two
 * wasted steps, gives up after 18.5 s (`stuckRun`): Kai ends first, though he started second. The
 * fixture's steps are 500 ms apart, so no two runs share a timestamp. On the simulated clock, which
 * the lanes show, the order is the same: Kai at 4.2 s, Ada at 11.1 s, Vera at 19.2 s.
 */
const RACE: { run: StartedRun; events: RunEvent[]; outcome: RunOutcome }[] = [
  { run: ada, events: rewritten(reachesTheGoal, ada, 100), outcome: "success" },
  { run: kai, events: rewritten(crashes, kai, 200), outcome: "error" },
  { run: vera, events: rewritten(stuckRun, vera, 300), outcome: "gave_up" },
];
const runs = RACE.map(({ run }) => run);

/** One event as a stream delivers it: its run, and its index in that run, which io sends as `id`. */
type Delivery = { run: StartedRun; event: RunEvent; index: number };

function isTerminal(event: RunEvent): boolean {
  return event.type === "runFinished" || event.type === "runFailed";
}

/** Every event of the race, in timestamp order. */
const byTimestamp: Delivery[] = RACE.flatMap(({ run, events }) =>
  events.map((event, index) => ({ run, event, index })),
).sort((a, b) => Date.parse(a.event.timestamp) - Date.parse(b.event.timestamp));

/**
 * The order the streams deliver the race in: by timestamp, except Kai's crash, the first run to
 * end, which arrives after everything else. Each run has its own stream, so nothing orders one
 * run's events against another's.
 */
const delivery: Delivery[] = [
  ...byTimestamp.filter(({ run, event }) => !(run === kai && isTerminal(event))),
  ...byTimestamp.filter(({ run, event }) => run === kai && isTerminal(event)),
];

/** The fake source `followRace` opened for `run`. */
function sourceOf(run: StartedRun): FakeEventSource {
  return FakeEventSource.byUrl(`/api/runs/${run.id}/events`);
}

/** Send `delivered` down its run's stream, numbered as io numbers it. */
function deliver({ run, event, index }: Delivery) {
  sourceOf(run).emit(event.type, JSON.stringify(event), String(index));
}

/** The race drawn from `snapshot`, inside the app's router, so its links build their hrefs. */
function render(snapshot: RaceSnapshot): string {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: ["/race"] }) });
  return renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <RaceView
        task={hardTask}
        label="Hard goal"
        seeds={[SEED]}
        runs={runs}
        foldOf={(run) => liveLane(snapshot, run.id)}
        source="live"
        over={raceOver(runs, snapshot)}
        profiles={profileFixtures}
        reportTask={hardTask.id}
        onNewRace={() => {}}
      />
    </RouterContextProvider>,
  );
}

/** Each tile's heading text, in the order the tiles are drawn. */
function tileNames(html: string): string[] {
  return [...html.matchAll(/<article [^>]*aria-labelledby="([^"]+)"/g)].map(([, id]) =>
    lineOf(html.match(new RegExp(`<h3 [^>]*id="${id}"[^>]*>(.*?)</h3>`, "s"))?.[1] ?? ""),
  );
}

/** Each run's avatar state, in start order. */
function avatarStates(html: string): string[] {
  return runs.map((run) => avatarStateOf(html, run));
}

/** Each entry of the live finish order list, on one line. */
function finishLines(html: string): string[] {
  const list = html.match(/<ol [^>]*aria-live="polite"[^>]*>(.*?)<\/ol>/s)?.[1];
  if (list === undefined) throw new Error("no live finish order list");
  return [...list.matchAll(/<li(?:\s[^>]*)?>(.*?)<\/li>/gs)].map(([, item]) => lineOf(item ?? ""));
}

/** `states` with each run of one repeated state kept once. */
function changes(states: readonly string[]): string[] {
  return states.filter((state, i) => i === 0 || state !== states[i - 1]);
}

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test("each run built from the fixture is a whole run that folds to its outcome", () => {
  for (const { run, events, outcome } of RACE) {
    const result = runResultFromEvents(events);
    expect(result.id).toBe(run.id);
    expect(result.profileId).toBe(run.profileId);
    expect(result.outcome).toBe(outcome);
  }
});

test("replays the fixture events as three runs through a stubbed EventSource: three tiles, avatars change state, the finish order follows the simulated clock", () => {
  const snapshots: RaceSnapshot[] = [];
  followRace(runs, (snapshot) => snapshots.push(snapshot));
  const latest = () => {
    const snapshot = snapshots.at(-1);
    if (snapshot === undefined) throw new Error("followRace handed out no snapshot");
    return snapshot;
  };

  // One EventSource per run, on the run's own stream.
  expect(FakeEventSource.instances.map((source) => source.url)).toStrictEqual([
    "/api/runs/run_ada-race-1/events",
    "/api/runs/run_kai-race-1/events",
    "/api/runs/run_vera-race-1/events",
  ]);
  for (const run of runs) sourceOf(run).emit("open");

  const start = render(latest());
  expect(tileNames(start)).toStrictEqual(["Ada", "Kai", "Vera"]);
  expect(avatarStates(start)).toStrictEqual(["idle", "idle", "idle"]);
  expect(finishLines(start)).toStrictEqual([]);

  // The terminal events arrive in an order unlike their timestamps.
  const terminals = (deliveries: Delivery[]) =>
    deliveries.filter(({ event }) => isTerminal(event)).map(({ run }) => run.id);
  expect(terminals(byTimestamp)).toStrictEqual([kai.id, ada.id, vera.id]);
  expect(terminals(delivery)).toStrictEqual([ada.id, vera.id, kai.id]);

  /** The race as drawn after each delivery, by `<run id>#<index>`. */
  const after = new Map<string, string>();
  const states: string[][] = [avatarStates(start)];
  for (const delivered of delivery) {
    deliver(delivered);
    const html = render(latest());
    after.set(`${delivered.run.id}#${delivered.index}`, html);
    states.push(avatarStates(html));
  }
  const at = (run: StartedRun, index: number): string => {
    const html = after.get(`${run.id}#${index}`);
    if (html === undefined) throw new Error(`${run.id} delivered no event ${index}`);
    return html;
  };

  // Mid-race: each run's step 0 has landed, the last of them Vera's.
  expect(avatarStates(at(vera, 4))).toStrictEqual(["moving", "moving", "moving"]);
  // Vera's give-up lands on /settings, where she has been stuck since step 5's observation: steps 3
  // and 4 both left the page as it was. Ada is done, and Kai's crash has not arrived yet.
  expect(avatarStates(at(vera, 17))).toStrictEqual(["done", "moving", "stuck"]);
  expect(avatarStates(at(vera, 20))).toStrictEqual(["done", "moving", "stuck"]);
  // The end.
  const end = render(latest());
  expect(avatarStates(end)).toStrictEqual(["done", "error", "gaveUp"]);

  // Each avatar changed state, one static variant at a time.
  expect(runs.map((_, i) => changes(states.map((tiles) => tiles[i] ?? "")))).toStrictEqual([
    ["idle", "moving", "done"],
    ["idle", "moving", "error"],
    ["idle", "moving", "stuck", "gaveUp"],
  ]);

  // The finish order follows each run's simulated time, from its own events, whatever order the
  // terminal events arrived in. Only a run that got through is numbered, as its post is; the others
  // follow it with no number.
  expect(finishLines(at(ada, 13))).toStrictEqual(["1. Ada Got through 0:11.1"]);
  expect(finishLines(at(vera, 21))).toStrictEqual([
    "1. Ada Got through 0:11.1",
    "– Vera Gave up 0:19.2",
  ]);
  expect(finishLines(end)).toStrictEqual([
    "1. Ada Got through 0:11.1",
    "– Kai Error 0:04.2",
    "– Vera Gave up 0:19.2",
  ]);

  // Every stream closed on its run's last event.
  expect([...latest().streams.values()]).toStrictEqual(["ended", "ended", "ended"]);
  for (const source of FakeEventSource.instances) {
    expect(source.readyState).toBe(FakeEventSource.CLOSED);
  }
});

test("a snapshot once handed out never changes: each event and each status makes a new one", () => {
  const handedOut: { snapshot: RaceSnapshot; copy: RaceSnapshot }[] = [];
  followRace(runs, (snapshot) => handedOut.push({ snapshot, copy: structuredClone(snapshot) }));
  for (const run of runs) sourceOf(run).emit("open");
  for (const delivered of delivery) deliver(delivered);

  for (const { snapshot, copy } of handedOut) expect(snapshot).toStrictEqual(copy);
  // Connecting, open and ended for each run, and one per event.
  const eventCount = RACE.reduce((sum, { events }) => sum + events.length, 0);
  expect(handedOut).toHaveLength(3 * runs.length + eventCount);
  expect(new Set(handedOut.map(({ snapshot }) => snapshot)).size).toBe(handedOut.length);
});

test("a stream lost mid-run: its tile says what was last seen, its avatar has no state, and it is listed after the runs that ended", () => {
  const snapshots: RaceSnapshot[] = [];
  followRace(runs, (snapshot) => snapshots.push(snapshot));
  for (const run of runs) sourceOf(run).emit("open");
  // Kai's step 0 lands, then his stream fails for good. Ada and Vera run to their ends.
  for (const delivered of delivery.filter(({ run, index }) => run === kai && index <= 4)) {
    deliver(delivered);
  }
  sourceOf(kai).fail();
  for (const delivered of delivery.filter(({ run }) => run !== kai)) deliver(delivered);

  const snapshot = snapshots.at(-1);
  if (snapshot === undefined) throw new Error("followRace handed out no snapshot");
  expect(Object.fromEntries(snapshot.streams)).toStrictEqual({
    [ada.id]: "ended",
    [kai.id]: "failed",
    [vera.id]: "ended",
  });
  const html = render(snapshot);
  const tile = tileOf(html, kai);
  expect(lineOf(tile)).toContain("Stream lost: last seen moving");
  // No live state: the avatar is plain, with no badge and no `data-state`, and dimmed on its tile.
  const avatar = attributesOf(tile.match(/<svg[^>]*>/)?.[0] ?? "");
  expect(avatar).not.toHaveProperty("data-state");
  const avatarTile = attributesOf(tile.match(/<div[^>]*>(?=<svg)/)?.[0] ?? "");
  expect(avatarTile.class).toContain("opacity-50");
  expect(tile).not.toContain('data-part="state"');
  // The others carry on to their ends, listed; the lost run comes after them, with no place.
  expect(avatarStateOf(html, ada)).toBe("done");
  expect(avatarStateOf(html, vera)).toBe("gaveUp");
  expect(finishLines(html)).toStrictEqual([
    "1. Ada Got through 0:11.1",
    "– Vera Gave up 0:19.2",
    "– Kai Stream lost",
  ]);
  // Nothing more will come from any stream, so the race is over.
  expect(raceOver(runs, snapshot)).toBe(true);
});

test("the function followRace returns closes every stream", () => {
  const stop = followRace(runs, () => {});
  for (const run of runs) sourceOf(run).emit("open");
  for (const delivered of delivery.slice(0, 6)) deliver(delivered);
  expect(FakeEventSource.instances).toHaveLength(runs.length);
  for (const source of FakeEventSource.instances) {
    expect(source.readyState).toBe(FakeEventSource.OPEN);
  }

  stop();
  for (const source of FakeEventSource.instances) {
    expect(source.readyState).toBe(FakeEventSource.CLOSED);
  }
});

/** Each run's view, folded from its events. */
function viewsOf(events: ReadonlyMap<RunId, readonly RunEvent[]>): Map<RunId, RunView> {
  return new Map([...events].map(([id, runEvents]) => [id, runView(runEvents)]));
}

describe("finishOrder", () => {
  /** `RACE`'s events, every run's in full or only the ones before its end. */
  function eventsOf(cut: readonly StartedRun[] = []): Map<RunId, RunEvent[]> {
    return new Map(
      RACE.map(({ run, events }) => [run.id, cut.includes(run) ? events.slice(0, -1) : events]),
    );
  }

  test("lists the runs that ended, shortest simulated time first, with end state and time", () => {
    expect(finishOrder(runs, viewsOf(eventsOf()))).toStrictEqual([
      { run: kai, place: 1, state: "error", simulatedMs: 4182 },
      { run: ada, place: 2, state: "done", simulatedMs: 11_076 },
      { run: vera, place: 3, state: "gaveUp", simulatedMs: 19_176 },
    ]);
  });

  test("a run that has not ended, or has no events yet, is not listed", () => {
    expect(finishOrder(runs, viewsOf(eventsOf([kai]))).map(({ run }) => run)).toStrictEqual([
      ada,
      vera,
    ]);
    expect(finishOrder(runs, new Map())).toStrictEqual([]);
  });

  test("a run that started late and ran shorter ranks first, though it ended later", () => {
    // Ada starts at once and gives up after 16.5 s of simulated time. Kai waits 10 s for a slot in
    // io, then reaches the goal in 11.1 s: he ends after Ada, and still ranks first.
    const views = viewsOf(
      new Map([
        [ada.id, rewritten(runEventFixtures, ada, 0)],
        [kai.id, rewritten(reachesTheGoal, kai, 10_000)],
      ]),
    );
    const endOf = (run: StartedRun) => Date.parse(views.get(run.id)?.ended?.at ?? "");
    expect(endOf(kai)).toBeGreaterThan(endOf(ada));
    expect(finishOrder([ada, kai], views)).toStrictEqual([
      { run: kai, place: 1, state: "done", simulatedMs: 11_076 },
      { run: ada, place: 2, state: "gaveUp", simulatedMs: 16_476 },
    ]);
  });

  test("ranks by the simulated clock, not the wall clock: a run slower on the wall but quicker to decide and point ranks first", () => {
    // The same three steps to the goal. Ada's take 9.5 s on the wall clock and 11.1 s simulated.
    // Kai's model answers slowly, so his run takes 59.5 s on the wall clock, but he decides and
    // points at twice Ada's pace, 5.5 s simulated.
    const slowModel = rewritten(reachesTheGoal, kai, 0).map((event) =>
      event.type === "runFinished"
        ? RunEvent.parse({ ...event, timestamp: shifted(event.timestamp, 50_000) })
        : event.type === "actionPlanned" && event.simulatedMs !== undefined
          ? RunEvent.parse({ ...event, simulatedMs: event.simulatedMs / 2 })
          : event,
    );
    const views = viewsOf(
      new Map([
        [ada.id, rewritten(reachesTheGoal, ada, 0)],
        [kai.id, slowModel],
      ]),
    );
    const wallOf = (run: StartedRun) =>
      Date.parse(views.get(run.id)?.ended?.at ?? "") - Date.parse(fixtureEvent(0).timestamp);
    expect(wallOf(kai)).toBeGreaterThan(wallOf(ada));
    expect(finishOrder([ada, kai], views)).toStrictEqual([
      { run: kai, place: 1, state: "done", simulatedMs: 5538 },
      { run: ada, place: 2, state: "done", simulatedMs: 11_076 },
    ]);
  });

  test("runs with the same simulated time share the lower place, in start order; the next counts both", () => {
    // Milo and Zoya run Vera's fixture, 16.5 s each, Zoya starting a second later, so they end at
    // different instants. Ada ends first, in 11.1 s, and Kai, stuck, gives up after 19.2 s.
    const milo: StartedRun = { id: "run_milo-race-1", profileId: "prof_milo", seed: SEED };
    const zoya: StartedRun = { id: "run_zoya-race-1", profileId: "prof_zoya", seed: SEED };
    const views = viewsOf(
      new Map([
        // The map's order is not the start order: the start order decides a tie.
        [kai.id, rewritten(stuckRun, kai, 0)],
        [zoya.id, rewritten(runEventFixtures, zoya, 1000)],
        [milo.id, rewritten(runEventFixtures, milo, 0)],
        [ada.id, rewritten(reachesTheGoal, ada, 0)],
      ]),
    );
    expect(
      finishOrder([milo, kai, zoya, ada], views).map(({ run, place }) => [run.profileId, place]),
    ).toStrictEqual([
      ["prof_ada", 1],
      ["prof_milo", 2],
      ["prof_zoya", 2],
      ["prof_kai", 4],
    ]);
  });

  test("an ended run with no timed step has no time and ranks last", () => {
    // Ada's run as one recorded before s2-09 streamed it: her 11.1 s cannot be told.
    const views = viewsOf(
      new Map([
        [ada.id, untimed(rewritten(reachesTheGoal, ada, 0))],
        [vera.id, rewritten(stuckRun, vera, 0)],
      ]),
    );
    expect(finishOrder([ada, vera], views)).toStrictEqual([
      { run: vera, place: 1, state: "gaveUp", simulatedMs: 19_176 },
      { run: ada, place: 2, state: "done", simulatedMs: undefined },
    ]);
  });
});

describe("raceOver", () => {
  /** A snapshot of `RACE` with `cut` runs not yet ended, and the given stream statuses. */
  function snapshotOf(
    cut: readonly StartedRun[],
    streams: readonly [StartedRun, StreamStatus][] = [],
  ): RaceSnapshot {
    return {
      events: new Map(
        RACE.map(({ run, events }) => [run.id, cut.includes(run) ? events.slice(0, -1) : events]),
      ),
      streams: new Map(streams.map(([run, status]) => [run.id, status])),
    };
  }

  test("is over once every run has ended or lost its stream for good, and not before", () => {
    expect(raceOver(runs, EMPTY_SNAPSHOT)).toBe(false);
    expect(raceOver(runs, snapshotOf([]))).toBe(true);
    // Kai is still running, his stream open or reconnecting: io runs him on.
    expect(raceOver(runs, snapshotOf([kai], [[kai, "open"]]))).toBe(false);
    expect(raceOver(runs, snapshotOf([kai], [[kai, "connecting"]]))).toBe(false);
    // Kai's stream failed for good before his end: nothing more will come from it.
    expect(raceOver(runs, snapshotOf([kai], [[kai, "failed"]]))).toBe(true);
    // A stream that fails after its run's end changes nothing.
    expect(raceOver(runs, snapshotOf([], [[kai, "failed"]]))).toBe(true);
    // One lost stream does not end the others' runs.
    expect(raceOver(runs, snapshotOf([ada, kai], [[kai, "failed"]]))).toBe(false);
  });
});

describe("runStored", () => {
  test("holds once a run that started has its terminal event, runFinished or runFailed", () => {
    expect(runStored(runEventFixtures)).toBe(true);
    expect(runStored([...beforeEnd, failed])).toBe(true);
  });

  test("does not hold before the terminal event, nor for a run that never sent runStarted", () => {
    expect(runStored([])).toBe(false);
    expect(runStored(beforeEnd)).toBe(false);
    expect(runStored([failed])).toBe(false);
  });
});

/** The pips Vera's fixture steps make once each has landed or been wasted. */
const CLICK: Pip = { kind: "act", word: "click" };
const SCROLL: Pip = { kind: "scroll", word: "scroll" };
const DOUBLE_CLICK: Pip = { kind: "act", word: "doubleClick" };
const WASTED: Pip = { kind: "wasted", word: "wasted" };
/** The step under way: observed, neither landed nor wasted, in a run that has not ended. */
const NOW: Pip = { kind: "now", word: "under way" };

/** `events` cut after each of them: the first none, the first one, and so on to all. */
function prefixes(events: readonly RunEvent[]): RunEvent[][] {
  return Array.from({ length: events.length + 1 }, (_, n) => events.slice(0, n));
}

/** Steps 0 and 1 of the fixture, then the budget runs out at 7.5 s, once step 2 is observed. */
const overBudget = [
  ...runEventFixtures.slice(0, 10),
  RunEvent.parse({
    ...finished,
    stepIndex: 2,
    timestamp: "2026-09-22T10:00:07.500Z",
    outcome: "budget_exceeded",
    durationMs: 7500,
  }),
];

/** `overBudget` with the limit that cut it off, as the loop has recorded it since #196. */
function cutOffBy(limit: RunLimit): RunEvent[] {
  return [...overBudget.slice(0, -1), RunEvent.parse({ ...overBudget.at(-1), limit })];
}

/**
 * Vera's fixture run as a stop ends it under way (#6): her steps up to `last` as the fixture took
 * them, then the `runFinished` `cancelled` the loop sends at the top of the next step, 500 ms after
 * that step's last event, pointing at `last`, the last step it observed. With no `last` the stop
 * came before step 0: the run started, took no step, and its end points at step 0.
 */
function stoppedAfter(last: number | undefined): RunEvent[] {
  const taken =
    last === undefined
      ? runEventFixtures.slice(0, 1)
      : beforeEnd.filter((event) => event.stepIndex <= last);
  const start = fixtureEvent(0).timestamp;
  const at = shifted(taken.at(-1)?.timestamp ?? start, 500);
  return [
    ...taken,
    RunEvent.parse({
      ...finished,
      stepIndex: last ?? 0,
      timestamp: at,
      outcome: "cancelled",
      durationMs: Date.parse(at) - Date.parse(start),
    }),
  ];
}

/** `demoRace`'s events for `run`. */
function demoEventsOf(run: StartedRun): readonly RunEvent[] {
  const events = demoRace.events.get(run.id);
  if (events === undefined) throw new Error(`demoRace has no events for ${run.id}`);
  return events;
}

describe("stepPips", () => {
  test("Vera's run, cut after each of its events: one pip per step, in step order", () => {
    expect(prefixes(runEventFixtures).map((events) => stepPips(events, false))).toStrictEqual([
      // No event, then runStarted: no step has begun.
      [],
      [],
      // Step 0 observed, narrated and planned: under way until its click lands.
      [NOW],
      [NOW],
      [NOW],
      [CLICK],
      // Step 1, a scroll.
      [CLICK, NOW],
      [CLICK, NOW],
      [CLICK, NOW],
      [CLICK, SCROLL],
      // Step 2, a click the dice made a double click: the performed action names the pip.
      [CLICK, SCROLL, NOW],
      [CLICK, SCROLL, NOW],
      [CLICK, SCROLL, NOW],
      [CLICK, SCROLL, DOUBLE_CLICK],
      // Step 3, observed, then wasted.
      [CLICK, SCROLL, DOUBLE_CLICK, NOW],
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED],
      // Step 4 observed, narrated, the give-up planned; once the give-up lands, it makes no pip.
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED, NOW],
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED, NOW],
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED, NOW],
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED],
      // runFinished.
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED],
    ]);
  });

  test("Kai's run, cut once step 4 is observed, ends on the step under way", () => {
    const [, kaiRun] = demoRace.runs;
    if (kaiRun === undefined) throw new Error("demoRace has no second run");
    expect(stepPips(demoEventsOf(kaiRun), false)).toStrictEqual([
      CLICK,
      SCROLL,
      DOUBLE_CLICK,
      WASTED,
      NOW,
    ]);
  });

  test("once the run has ended, a step observed but never landed makes no pip", () => {
    // Step 1 is observed, then the run crashes; until the crash, step 1 is under way.
    expect(stepPips(crashes.slice(0, -1), false)).toStrictEqual([CLICK, NOW]);
    expect(stepPips(crashes, false)).toStrictEqual([CLICK]);
    // Step 2 is observed, then the budget runs out.
    expect(stepPips(overBudget.slice(0, -1), false)).toStrictEqual([CLICK, SCROLL, NOW]);
    expect(stepPips(overBudget, false)).toStrictEqual([CLICK, SCROLL]);
  });

  test("the performed action names the pip: click, double click and type act; scroll and wait scroll; back goes back; a give-up makes none", () => {
    const cases: [Action, Pip[]][] = [
      [{ type: "click", ref: "e3" }, [{ kind: "act", word: "click" }]],
      [{ type: "doubleClick", ref: "e3" }, [{ kind: "act", word: "doubleClick" }]],
      [{ type: "type", ref: "e3", text: "order" }, [{ kind: "act", word: "type" }]],
      [{ type: "scroll", direction: "up" }, [{ kind: "scroll", word: "scroll" }]],
      [{ type: "wait", ms: 500 }, [{ kind: "scroll", word: "wait" }]],
      [{ type: "back" }, [{ kind: "back", word: "back" }]],
      [{ type: "giveUp" }, []],
    ];
    /** The fixture's steps 0 and 1, step 1's scroll replaced by `action`, landed. */
    const withStep1 = (action: Action) => [
      ...runEventFixtures.slice(0, 7),
      atStep(fixtureEvent(7), 1, { proposedAction: action, performedAction: action }),
      fixtureEvent(8),
    ];
    expect(cases.map(([action]) => stepPips(withStep1(action), false))).toStrictEqual(
      cases.map(([, step1]) => [CLICK, ...step1]),
    );
  });
});

describe("throughPlaces", () => {
  const milo: StartedRun = { id: "run_milo-race-1", profileId: "prof_milo", seed: SEED };
  const zoya: StartedRun = { id: "run_zoya-race-1", profileId: "prof_zoya", seed: SEED };
  /** Vera's fixture run with the goal reached where she gave up, at 16.5 s. */
  const reachesItLate = [
    ...runEventFixtures.slice(0, -1),
    RunEvent.parse({ ...finished, outcome: "success" }),
  ];

  test("ranks the runs that got through among themselves: equal times share the lower place, and the next counts both", () => {
    // Kai crashes after 4.2 s and Vera runs over budget after 7.3 s, before anyone gets through:
    // neither counts. Ada and Milo get through in 11.1 s each, Zoya in 16.5 s.
    const views = viewsOf(
      new Map([
        [kai.id, rewritten(crashes, kai, 0)],
        [ada.id, rewritten(reachesTheGoal, ada, 0)],
        [vera.id, rewritten(overBudget, vera, 0)],
        [milo.id, rewritten(reachesTheGoal, milo, 1000)],
        [zoya.id, rewritten(reachesItLate, zoya, 0)],
      ]),
    );
    expect([...throughPlaces([kai, ada, vera, milo, zoya], views)]).toStrictEqual([
      [ada.id, 1],
      [milo.id, 1],
      [zoya.id, 3],
    ]);
  });

  test("no run got through: no places", () => {
    expect(throughPlaces(runs, new Map())).toStrictEqual(new Map());
    const views = viewsOf(new Map([[kai.id, RACE[1]?.events ?? []]]));
    expect(finishOrder(runs, views).map(({ state }) => state)).toStrictEqual(["error"]);
    expect(throughPlaces(runs, views)).toStrictEqual(new Map());
  });
});

describe("clockText", () => {
  test("m:ss.d from the time rounded to tenths once, or a dash with no time", () => {
    const cases: [number | undefined, string][] = [
      [undefined, "—"],
      [0, "0:00.0"],
      [3000, "0:03.0"],
      [9449, "0:09.4"],
      [9450, "0:09.5"],
      [15_500, "0:15.5"],
      [75_400, "1:15.4"],
      // Rounded once, not seconds and tenths apart, so never "0:60.0".
      [59_960, "1:00.0"],
      [600_000, "10:00.0"],
    ];
    expect(cases.map(([ms]) => clockText(ms))).toStrictEqual(cases.map(([, text]) => text));
  });
});

describe("stepsText", () => {
  test("counts the steps begun, the give-up's included: so far while the run runs", () => {
    expect(stepsText([], false)).toBe("0 steps so far");
    expect(stepsText(runEventFixtures.slice(0, 1), false)).toBe("0 steps so far");
    expect(stepsText(runEventFixtures.slice(0, 2), false)).toBe("1 step so far");
    expect(stepsText(runEventFixtures.slice(0, 16), false)).toBe("5 steps so far");
  });

  test("once the run has ended, the count alone, a step observed but never landed included", () => {
    expect(stepsText(runEventFixtures, true)).toBe("5 steps");
    expect(stepsText(crashes, true)).toBe("2 steps");
    const crashOnStep0 = RunEvent.parse({
      ...crashes.at(-1),
      stepIndex: 0,
      timestamp: "2026-09-22T10:00:01.500Z",
      durationMs: 1500,
    });
    expect(stepsText([...runEventFixtures.slice(0, 2), crashOnStep0], true)).toBe("1 step");
  });

  test("a step observed twice is one step", () => {
    expect(stepsText([...runEventFixtures.slice(0, 2), fixtureEvent(1)], false)).toBe(
      "1 step so far",
    );
  });
});

describe("laneOutcome", () => {
  const idle = runView(runEventFixtures.slice(0, 2));
  const moving = runView(runEventFixtures.slice(0, 6));
  // Step 5 observed: steps 3 and 4 both left /settings as it was.
  const stuck = runView(stuckRun.slice(0, 18));

  test("a run still running: its live state", () => {
    expect(
      [idle, moving, stuck].map((view) => [view.state, laneOutcome(view, false)]),
    ).toStrictEqual([
      ["idle", "waiting"],
      ["moving", "moving"],
      ["stuck", "stuck"],
    ]);
  });

  test("a run that ended: its stored outcome, a budget run out told from Gave up and by its limit", () => {
    const ended: [readonly RunEvent[], OutcomeKind][] = [
      [reachesTheGoal, "through"],
      [runEventFixtures, "gaveUp"],
      [cutOffBy("steps"), "stepCap"],
      [cutOffBy("clock"), "outOfTime"],
      // No limit on its runFinished, as before #196: Over budget.
      [overBudget, "overBudget"],
      [crashes, "error"],
    ];
    expect(ended.map(([events]) => laneOutcome(runView(events), false))).toStrictEqual(
      ended.map(([, kind]) => kind),
    );
  });

  test("a lost stream: Stream lost, never a live state", () => {
    expect([idle, moving, stuck].map((view) => laneOutcome(view, true))).toStrictEqual([
      "lost",
      "lost",
      "lost",
    ]);
  });
});

describe("storedLane: a finished run's lane from its stored record", () => {
  /**
   * Every way a run ends: through, crashed mid-run, gave up after wasted steps, over budget as
   * recorded before #196, out of time, and stopped under way (#6), after a step that landed, after
   * a wasted one, and before its first. A step-cap end needs as many steps as the fixture's cap of
   * 20, so the clock stands for a budget run out that names its limit.
   */
  const ENDINGS: [string, readonly RunEvent[]][] = [
    ...RACE.map(({ run, events }): [string, readonly RunEvent[]] => [run.id, events]),
    ["over budget", overBudget],
    ["out of time", cutOffBy("clock")],
    ["stopped after a step that landed", stoppedAfter(1)],
    ["stopped after a wasted step", stoppedAfter(3)],
    ["stopped before its first step", stoppedAfter(undefined)],
  ];

  test("draws what the live lane drew at the run's end: pips, steps, clock, state, narration, screenshot, outcome word", () => {
    for (const [name, events] of ENDINGS) {
      const id = events[0]?.runId ?? "";
      const live = liveLane({ events: new Map([[id, events]]), streams: new Map() }, id);
      const stored = storedLane(runResultFromEvents(events));
      expect(stored.pips, name).toStrictEqual(live.pips);
      expect(stored.steps, name).toBe(live.steps);
      expect(stored.lost, name).toBe(false);
      expect(stored.stored, name).toBe(live.stored);
      expect(laneOutcome(stored.view, stored.lost), name).toBe(laneOutcome(live.view, live.lost));
      // The record keeps the outcome and its limit: no end time and no error text.
      const { ended, ...view } = live.view;
      const limit = ended?.limit === undefined ? {} : { limit: ended.limit };
      expect(stored.view, name).toStrictEqual({
        ...view,
        ended: { outcome: ended?.outcome, ...limit },
      });
    }
  });

  test("the clock is the record's simulated time, and no time on a run stored before s2-09", () => {
    const timed = storedLane(runResultFromEvents(runEventFixtures));
    expect(timed.view.simulatedMs).toBe(16_476);
    expect(clockText(timed.view.simulatedMs)).toBe("0:16.5");
    // Its wall-clock time is evidence of the model and the machine, not the persona's time.
    expect(runResultFromEvents(runEventFixtures).durationMs).toBe(15_500);

    const before = runResultFromEvents(untimed(runEventFixtures));
    expect(before).not.toHaveProperty("simulatedMs");
    expect(storedLane(before).view.simulatedMs).toBeUndefined();
    expect(clockText(storedLane(before).view.simulatedMs)).toBe("—");
  });

  test("a crash's lane keeps its Error, but not the message the stream carried", () => {
    const kaiCrash = RACE[1]?.events ?? [];
    expect(runView(kaiCrash).ended?.error).toBe("Target page, context or browser has been closed");
    const stored = storedLane(runResultFromEvents(kaiCrash));
    expect(laneOutcome(stored.view, stored.lost)).toBe("error");
    expect(stored.view.ended).toStrictEqual({ outcome: "error" });
  });

  test("a run io kept no record of is a lost lane that says why, with no step", () => {
    expect(UNSTORED_LANE.lost).toBe(true);
    expect(laneOutcome(UNSTORED_LANE.view, UNSTORED_LANE.lost)).toBe("lost");
    expect(UNSTORED_LANE.pips).toStrictEqual([]);
    expect(UNSTORED_LANE.steps).toBe("no steps stored");
    expect(UNSTORED_LANE.note).toBe(
      "No record: the run never started, or io stopped or failed to store it",
    );
  });
});

describe("a run a stop dropped from io's queue before it started (#6)", () => {
  test("its stream is one runFinished cancelled: the avatar stays idle, the lane reads Stopped, the finish order lists it with no place, and the race is over", () => {
    const snapshots: RaceSnapshot[] = [];
    followRace(runs, (snapshot) => snapshots.push(snapshot));
    const latest = () => {
      const snapshot = snapshots.at(-1);
      if (snapshot === undefined) throw new Error("followRace handed out no snapshot");
      return snapshot;
    };
    for (const run of runs) sourceOf(run).emit("open");
    // Ada gets through and Kai crashes while Vera waits for a slot: her stream is open and empty.
    for (const delivered of delivery.filter(({ run }) => run !== vera)) deliver(delivered);
    expect(latest().events.get(vera.id)).toBeUndefined();
    expect(raceOver(runs, latest())).toBe(false);

    // The stop drops her. Her stream brings its one event, numbered 0, and ends there: not lost.
    deliver({ run: vera, event: droppedBy(vera), index: 0 });
    const snapshot = latest();
    expect(snapshot.streams.get(vera.id)).toBe("ended");
    expect(sourceOf(vera).readyState).toBe(FakeEventSource.CLOSED);

    // She never moved, and stopping was no decision of hers: her avatar stays idle, not gave up.
    const lane = liveLane(snapshot, vera.id);
    expect(lane.view.state).toBe("idle");
    expect(laneOutcome(lane.view, lane.lost)).toBe("stopped");
    expect(lane.pips).toStrictEqual([]);
    expect(lane.steps).toBe("0 steps");
    expect(lane.lost).toBe(false);
    // io stores no run that never started, so her lane links to no run detail.
    expect(lane.stored).toBe(false);

    // Listed among the runs that ended, last, with no time; no place among those that got through.
    const views = viewsOf(snapshot.events);
    expect(finishOrder(runs, views)).toStrictEqual([
      { run: kai, place: 1, state: "error", simulatedMs: 4182 },
      { run: ada, place: 2, state: "done", simulatedMs: 11_076 },
      { run: vera, place: 3, state: "idle", simulatedMs: undefined },
    ]);
    expect([...throughPlaces(runs, views)]).toStrictEqual([[ada.id, 1]]);
    expect(finishLines(render(snapshot))).toStrictEqual([
      "1. Ada Got through 0:11.1",
      "– Kai Error 0:04.2",
      "– Vera Stopped —",
    ]);
    // Nothing more will come from any stream, so the race is over.
    expect(raceOver(runs, snapshot)).toBe(true);
  });

  test("reopened from the race's stop record, its lane is STOPPED_LANE: what its live lane drew at the end", () => {
    const live = liveLane(
      {
        events: new Map([[vera.id, [droppedBy(vera)]]]),
        streams: new Map<RunId, StreamStatus>([[vera.id, "ended"]]),
      },
      vera.id,
    );
    // The live lane's end has the time its event carries; the stop record keeps none per run. The
    // two lanes differ in that alone.
    const { ended, ...view } = live.view;
    expect(ended).toStrictEqual({ outcome: "cancelled", at: "2026-09-22T10:00:05.000Z" });
    expect(STOPPED_LANE).toStrictEqual({
      ...live,
      view: { ...view, ended: { outcome: "cancelled" } },
    });
  });
});

describe("runs a stop ended under way (#6)", () => {
  test("each stream brings its steps, then its runFinished cancelled once its step ends: the avatars idle, each lane Stopped with the steps it took and stored, listed with its time and no place, and the race over", () => {
    const snapshots: RaceSnapshot[] = [];
    followRace(runs, (snapshot) => snapshots.push(snapshot));
    const latest = () => {
      const snapshot = snapshots.at(-1);
      if (snapshot === undefined) throw new Error("followRace handed out no snapshot");
      return snapshot;
    };
    for (const run of runs) sourceOf(run).emit("open");
    // Ada stops once her scroll at step 1 has landed, Kai once his step 3 was wasted, and Vera
    // before her step 0: she had started, and took no step.
    const streams: [StartedRun, RunEvent[]][] = [
      [ada, rewritten(stoppedAfter(1), ada, 0)],
      [kai, rewritten(stoppedAfter(3), kai, 0)],
      [vera, rewritten(stoppedAfter(undefined), vera, 0)],
    ];
    // Until the stop, each stream brings its steps and no end: every run is under way.
    for (const [run, events] of streams) {
      for (const [index, event] of events.slice(0, -1).entries()) deliver({ run, event, index });
    }
    expect(underWay(runs, [], latest())).toStrictEqual(runs);
    expect(raceOver(runs, latest())).toBe(false);

    // The stop: each run ends at the top of its next step, and its stream ends there, not lost.
    for (const [run, events] of streams) {
      const end = events.at(-1);
      if (end === undefined) throw new Error(`no end for ${run.id}`);
      deliver({ run, event: end, index: events.length - 1 });
    }
    const snapshot = latest();
    expect([...snapshot.streams.values()]).toStrictEqual(["ended", "ended", "ended"]);
    expect(underWay(runs, [], snapshot)).toStrictEqual([]);
    expect(raceOver(runs, snapshot)).toBe(true);

    // Stopping was no decision of theirs: each avatar idle, as a dropped run's. Each lane keeps the
    // steps its run took, its last a landed or a wasted one, and io stored the run it started.
    const lanes = runs.map((run) => liveLane(snapshot, run.id));
    expect(
      lanes.map(({ view, lost, steps, stored }) => [
        view.state,
        laneOutcome(view, lost),
        steps,
        stored,
        lost,
      ]),
    ).toStrictEqual([
      ["idle", "stopped", "2 steps", true, false],
      ["idle", "stopped", "4 steps", true, false],
      ["idle", "stopped", "0 steps", true, false],
    ]);
    expect(lanes.map(({ pips }) => pips)).toStrictEqual([
      [CLICK, SCROLL],
      [CLICK, SCROLL, DOUBLE_CLICK, WASTED],
      [],
    ]);

    // Listed by the simulated time of the steps each took, Vera's none last, and none numbered:
    // a stopped run is no result.
    const views = viewsOf(snapshot.events);
    expect(finishOrder(runs, views)).toStrictEqual([
      { run: ada, place: 1, state: "idle", simulatedMs: 7302 },
      { run: kai, place: 2, state: "idle", simulatedMs: 13_776 },
      { run: vera, place: 3, state: "idle", simulatedMs: undefined },
    ]);
    expect(throughPlaces(runs, views)).toStrictEqual(new Map());
    expect(finishLines(render(snapshot))).toStrictEqual([
      "– Ada Stopped 0:07.3",
      "– Kai Stopped 0:13.8",
      "– Vera Stopped —",
    ]);
  });
});

describe("stillWaiting and underWay: the runs a stop drops, and those it stops after their current step (#6)", () => {
  const milo: StartedRun = { id: "run_milo-race-1", profileId: "prof_milo", seed: SEED };
  const zoya: StartedRun = { id: "run_zoya-race-1", profileId: "prof_zoya", seed: SEED };
  const five = [ada, kai, vera, milo, zoya];
  /** The runs io listed as waiting for a slot when the screen asked, in its queue's order. */
  const waiting = [vera.id, milo.id, zoya.id];
  /**
   * The race since the screen asked: Ada is at her step 1 and Kai has crashed. Vera took a slot, her
   * `runStarted` came, and a stop dropped Zoya. Milo has brought nothing: his stream is open and
   * empty.
   */
  const snapshot: RaceSnapshot = {
    events: new Map([
      [ada.id, rewritten(runEventFixtures.slice(0, 6), ada, 0)],
      [kai.id, rewritten(crashes, kai, 0)],
      [vera.id, rewritten(runEventFixtures.slice(0, 1), vera, 0)],
      [zoya.id, [droppedBy(zoya)]],
    ]),
    streams: new Map<RunId, StreamStatus>([
      [ada.id, "open"],
      [kai.id, "ended"],
      [vera.id, "open"],
      [milo.id, "open"],
      [zoya.id, "ended"],
    ]),
  };

  /** `snapshot` with `run`'s stream broken for good. */
  function brokenFor(run: StartedRun): RaceSnapshot {
    return { ...snapshot, streams: new Map(snapshot.streams).set(run.id, "failed") };
  }

  test("stillWaiting: the runs io listed as waiting, less each whose stream has brought any event since", () => {
    expect(stillWaiting(waiting, snapshot)).toStrictEqual([milo.id]);
    // Before any stream has opened, every run io listed is still waiting, in its order.
    expect(stillWaiting(waiting, EMPTY_SNAPSHOT)).toStrictEqual(waiting);
    expect(stillWaiting([], snapshot)).toStrictEqual([]);
    // A stream that broke before it brought anything keeps its run: nothing says it left the queue.
    expect(stillWaiting(waiting, brokenFor(milo))).toStrictEqual([milo.id]);
  });

  test("underWay: the runs neither still waiting, nor ended, nor lost", () => {
    // Ada runs, and so does Vera, who took a slot after io listed her. Kai crashed and Zoya was
    // dropped, so both ended, and Milo still waits.
    expect(underWay(five, waiting, snapshot)).toStrictEqual([ada, vera]);
    // Ada's stream breaks for good: the arena can no longer tell whether she runs, so she is lost.
    expect(underWay(five, waiting, brokenFor(ada))).toStrictEqual([vera]);
    // Before any stream has opened, every run io did not list as waiting counts as under way.
    expect(underWay(five, waiting, EMPTY_SNAPSHOT)).toStrictEqual([ada, kai]);
    // Once every run of `RACE` has ended, none is.
    const ended: RaceSnapshot = {
      events: new Map(RACE.map(({ run, events }) => [run.id, events])),
      streams: new Map<RunId, StreamStatus>(RACE.map(({ run }) => [run.id, "ended"])),
    };
    expect(underWay(runs, [], ended)).toStrictEqual([]);
  });
});
