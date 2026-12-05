/**
 * The Race in a real browser (issue #194): the web app on its own Vite dev server, in Chromium at
 * 1280 × 720, with io's `/api` answered by `page.route` per path and a 404 for anything else. Each
 * run's events are served as io streams them, from the first, so a race reopened midway shows its
 * lanes as they stand.
 *
 * - A race started, left for the Cast and reached again by the Race tab is the same race, on its
 *   own URL.
 * - A reload on a race's URL brings it back.
 * - Two races running at once are both in the History, and each opens.
 * - A finished race stays in the History, links to its report, and opens from its runs' records,
 *   with no stream.
 * - A running race offers Stop race (#6), whether every run is under way or one still waits for a
 *   slot. Its confirmation opens on "Keep running", and Esc and "Keep running" close it with nothing
 *   sent, Esc handing focus back to Stop race. Confirmed on a race opened by its URL, it posts one
 *   stop for the URL's race, focus moves to New race, and the trigger reads "Stopping…" until every
 *   run has ended: a dropped run once its end comes down its stream, and a run under way once its
 *   step has, Stopped with the steps it took. A stop io did not confirm says why in an alert, and
 *   Stop race can be pressed again.
 * - A race of more runs than the browser follows live offers Stop race too, and tells io's answer
 *   in a status line.
 */
import { fileURLToPath } from "node:url";
import { RunEvent, type RunId, runResultFromEvents, type StartedRun } from "@wayford/core";
import { runEventFixtures, taskFixture } from "@wayford/core/fixtures";
import { type Browser, chromium, type Locator, type Page, type Route } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import type { Race } from "../api/races.js";
import { demoRace, eventsOf, waitingRace } from "../arena/demo-race.js";
import { stopAnswerLine, stopFaultLine } from "../arena/stop-race.js";

// Starting Vite, its first transform of the app and launching Chromium take longer than vitest's
// 5 s hook default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const WEB_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const hardTask = taskFixture("task_past-order");

let server: ViteDevServer;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  server = await createServer({
    root: WEB_ROOT,
    configFile: `${WEB_ROOT}vite.config.ts`,
    logLevel: "silent",
    // Port 0, so a developer's `pnpm dev` on 5173 does not fail the test.
    server: { port: 0 },
  });
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (url === undefined) throw new Error("the web dev server reported no local URL");
  origin = url.replace(/\/$/, "");
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** `demoRace`'s runs: Ada gets through, Kai is under way, Vera gives up. */
const [ada, kai, vera] = demoRace.runs as [StartedRun, StartedRun, StartedRun];

/** `demoRace` as io keeps it under `id`, with `status`, and no run waiting for a slot. */
function raceOf(id: string, status: Race["status"], runs: StartedRun[] = demoRace.runs): Race {
  return { id, task: hardTask, startedAt: "2026-10-07T09:00:00.000Z", runs, status, waiting: [] };
}

/**
 * `events` as io streams a run: each with its index in the run as `id:`, counted from `from`, its
 * type as `event:` and itself as `data:`. A `retry:` of `retryMs` leads them, an hour unless given,
 * so a stream with no terminal event is not replayed by a reconnect during the test.
 */
function eventStream(
  events: readonly RunEvent[],
  { from = 0, retryMs = 3_600_000 }: { from?: number; retryMs?: number } = {},
): string {
  const messages = events.map(
    (event, index) =>
      `id: ${from + index}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  );
  return `retry: ${retryMs}\n\n${messages.join("")}`;
}

/**
 * How soon the browser asks again for a stream `opened` brought, once it ends: soon, so the
 * request is already waiting on `rest` when a test releases it.
 */
const RESUME_MS = 100;

/**
 * io's answer to one request: JSON under a status, 200 unless given, or an event stream, at once
 * or once `held` brings its events, as io holds a waiting run's stream open with nothing on it.
 *
 * A stream `opened` is a run's under way, which io holds open between its events. `page.route`
 * answers a request whole, so the first request's answer brings `opened` and ends, as a connection
 * that drops does, and the browser asks again `RESUME_MS` later. That request, and any after it, is
 * answered once `rest` brings the events after `opened`, numbered on from them, as io resumes a
 * stream after the last event the browser got. The lane reads the same through the break: only a
 * stream that fails for good is lost.
 */
type Answer =
  | { status?: number; json: unknown }
  | { stream: readonly RunEvent[] }
  | { held: Promise<readonly RunEvent[]> }
  | { opened: readonly RunEvent[]; rest: Promise<readonly RunEvent[]> };

/**
 * A 1280 × 720 page whose `/api` calls `answers` answers, by method and path, such as
 * `GET /api/races`, and a 404 for anything else. Every path asked is kept in `asked`.
 */
async function servedPage(answers: Record<string, Answer>) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  onTestFinished(() => page.close());
  const asked: string[] = [];
  // The paths whose `opened` answer was sent: a request for one again is the browser's reconnect.
  // Told by count, since the reconnect's headers, as a route sees them, hold no `Last-Event-ID`.
  const resumed = new Set<string>();
  // By path prefix, as the dev server's proxy matches it: a glob like `**/api/**` would catch the
  // app's own modules under `src/api/` too.
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route: Route) => {
      const request = route.request();
      const key = `${request.method()} ${new URL(request.url()).pathname}`;
      asked.push(key);
      const answer = answers[key];
      if (answer === undefined) return route.fulfill({ status: 404, json: { error: "not here" } });
      if ("stream" in answer) {
        return route.fulfill({
          contentType: "text/event-stream",
          body: eventStream(answer.stream),
        });
      }
      if ("held" in answer) {
        return answer.held.then((events) =>
          route.fulfill({ contentType: "text/event-stream", body: eventStream(events) }),
        );
      }
      if ("opened" in answer) {
        if (!resumed.has(key)) {
          resumed.add(key);
          return route.fulfill({
            contentType: "text/event-stream",
            body: eventStream(answer.opened, { retryMs: RESUME_MS }),
          });
        }
        return answer.rest.then((events) =>
          route.fulfill({
            contentType: "text/event-stream",
            body: eventStream(events, { from: answer.opened.length }),
          }),
        );
      }
      return route.fulfill({ status: answer.status ?? 200, json: answer.json });
    },
  );
  return { page, asked };
}

/**
 * A stream io holds open, and `release`, after which it brings `events`. With no `opened`, it holds
 * it with nothing on it, as it holds a run's while the run waits for a slot. With `opened`, it has
 * brought those first, as it holds a run's under way between its events.
 */
function heldStream(
  events: readonly RunEvent[],
  opened?: readonly RunEvent[],
): { answer: Answer; release: () => void } {
  let release: () => void = () => {};
  const rest = new Promise<readonly RunEvent[]>((resolve) => {
    release = () => resolve(events);
  });
  return { answer: opened === undefined ? { held: rest } : { opened, rest }, release };
}

/**
 * Run `run` as a stop finds it under way (#6), held as `heldStream` holds it: its stream has
 * brought the fixture's first `cut` events, the last a step's `stepObserved`. `release` makes it
 * bring the rest of that step, up to the fixture's event `end`, then a `runFinished` `cancelled` on
 * the step, half a second on, as io ends a run a stop found under way, with the steps it took.
 */
function stoppedUnderWay(run: StartedRun, cut: number, end: number) {
  const taken = runEventFixtures.slice(0, end);
  const [start] = taken;
  const last = taken.at(-1);
  if (start === undefined || last === undefined) throw new Error("a run under way has events");
  const at = Date.parse(last.timestamp) + 500;
  const stopped = RunEvent.parse({
    // The fixture run's end, its cost and recording with it: a stopped run keeps its recording.
    ...runEventFixtures.at(-1),
    stepIndex: last.stepIndex,
    timestamp: new Date(at).toISOString(),
    outcome: "cancelled",
    durationMs: at - Date.parse(start.timestamp),
  });
  return heldStream(
    eventsOf(run, [...taken.slice(cut), stopped]),
    eventsOf(run, taken.slice(0, cut)),
  );
}

/** Two frames: whatever a commit just drawn, or an answer just landed, set off has run. */
async function settled(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

/** Each run of `race`, `demoRace` or `waitingRace`, streaming its events. */
function streamsOf(race: {
  runs: readonly StartedRun[];
  events: ReadonlyMap<RunId, readonly RunEvent[]>;
}): Record<string, Answer> {
  return Object.fromEntries(
    race.runs.map((run) => [
      `GET /api/runs/${run.id}/events`,
      { stream: race.events.get(run.id) ?? [] },
    ]),
  );
}

/** The race lane of the persona called `name`. */
function laneOf(page: Page, name: string) {
  return page.getByRole("article", { name, exact: true });
}

/**
 * A race of `demoRace`'s runs as its streams leave it: Ada 1st, Kai under way, and Vera's lane
 * reading `veraReads`: Gave up in `demoRace`, Waiting in `waitingRace`, where her run still waits
 * for a slot.
 */
async function lanesDrawn(page: Page, veraReads: "Gave up" | "Waiting") {
  await laneOf(page, "Ada").getByText("1st", { exact: true }).waitFor();
  await laneOf(page, "Kai").getByText("5 steps so far", { exact: true }).waitFor();
  await laneOf(page, "Vera").getByText(veraReads, { exact: true }).waitFor();
}

/** The story nav's link to `name`. */
function navLink(page: Page, name: string) {
  return page.getByRole("navigation", { name: "Story" }).getByRole("link", { name, exact: true });
}

/** `waitingRace` as io keeps it under `id`: running, with Vera's run still waiting for a slot. */
function waitingRaceOf(id: string): Race {
  return { ...raceOf(id, "running", waitingRace.runs), waiting: waitingRace.waiting };
}

/**
 * `demoRace`'s runs as a stop finds every one under way (#6), each in a step of its own, by
 * persona: Ada has observed step 1, Kai step 2 and Vera step 3, so their lanes read 2, 3 and 4
 * steps so far. Each stream is held there until its `release`, as `stoppedUnderWay` holds it, and
 * Vera's step then ends wasted. `answers` serve the streams, and the race, running, under `id`.
 */
function underWayRace(id: string) {
  const streams = {
    Ada: stoppedUnderWay(ada, 6, 9),
    Kai: stoppedUnderWay(kai, 10, 13),
    Vera: stoppedUnderWay(vera, 14, 15),
  };
  const answers: Record<string, Answer> = {
    [`GET /api/races/${id}`]: { json: raceOf(id, "running") },
    [`GET /api/runs/${ada.id}/events`]: streams.Ada.answer,
    [`GET /api/runs/${kai.id}/events`]: streams.Kai.answer,
    [`GET /api/runs/${vera.id}/events`]: streams.Vera.answer,
  };
  return { answers, streams };
}

/** `underWayRace`'s lanes as its streams leave them until a stop: each run in its step. */
async function lanesUnderWay(page: Page) {
  await laneOf(page, "Ada").getByText("2 steps so far", { exact: true }).waitFor();
  await laneOf(page, "Kai").getByText("3 steps so far", { exact: true }).waitFor();
  await laneOf(page, "Vera").getByText("4 steps so far", { exact: true }).waitFor();
}

/** The response to the page's request `key`, by method and path, such as `POST /api/races`. */
function responseTo(page: Page, key: string) {
  return page.waitForResponse((response) => {
    const request = response.request();
    return `${request.method()} ${new URL(request.url()).pathname}` === key;
  });
}

/** Stop race's confirmation, open. */
function stopDialog(page: Page) {
  return page.getByRole("alertdialog", { name: "Stop this race?", exact: true });
}

/** Whether `button`, a button `getByRole` found, holds the page's focus. */
function focused(button: Locator): Promise<boolean> {
  return button.evaluate((element) => element === document.activeElement);
}

test("a race left for the Cast is the same race when the Race tab is clicked again", async () => {
  const { page } = await servedPage({
    // io's list as it stands once the race has started: the History holds it from then on.
    "GET /api/races": { json: [raceOf("race_demo", "running")] },
    "POST /api/tasks": { status: 201, json: { task: hardTask, rewritten: false } },
    "POST /api/runs": { status: 202, json: { raceId: "race_demo", runs: demoRace.runs } },
    "GET /api/races/race_demo": { json: raceOf("race_demo", "running") },
    ...streamsOf(demoRace),
  });
  await page.goto(`${origin}/race`);
  await page.getByRole("button", { name: "Check the goal", exact: true }).click();
  for (const persona of ["Ada", "Kai", "Vera"]) {
    await page.getByRole("button", { name: persona, exact: true }).click();
  }
  await page.getByRole("button", { name: "Start the race", exact: true }).click();
  await page.waitForURL(`${origin}/race/race_demo`);
  await lanesDrawn(page, "Gave up");

  // New race opens the panel with the last race's choices, and the History, while the race runs.
  await page.getByRole("button", { name: "New race", exact: true }).click();
  await page.waitForURL(`${origin}/race`);
  expect(
    await page.getByRole("button", { name: "Vera", exact: true }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(await navLink(page, "Race").getAttribute("href")).toBe("/race");
  await page.getByRole("region", { name: "running · 1" }).getByRole("link").click();
  await page.waitForURL(`${origin}/race/race_demo`);
  await lanesDrawn(page, "Gave up");

  await navLink(page, "Cast").click();
  await page.waitForURL(`${origin}/cast`);
  expect(await page.locator("#race-goal").count()).toBe(0);
  // The Race tab leads back to the race, not to the panel.
  expect(await navLink(page, "Race").getAttribute("href")).toBe("/race/race_demo");
  await navLink(page, "Race").click();
  await page.waitForURL(`${origin}/race/race_demo`);
  await lanesDrawn(page, "Gave up");
  expect(await navLink(page, "Race").getAttribute("aria-current")).toBe("page");
});

test("a race that finished while the screen was left opens from its records on the way back", async () => {
  const ended = new Map([...demoRace.events, [kai.id, eventsOf(kai, runEventFixtures)]]);
  const answers: Record<string, Answer> = {
    "GET /api/races/race_demo": { json: raceOf("race_demo", "running") },
    ...streamsOf(demoRace),
  };
  const { page } = await servedPage(answers);
  await page.goto(`${origin}/race/race_demo`);
  await lanesDrawn(page, "Gave up");
  await navLink(page, "Cast").click();
  await page.waitForURL(`${origin}/cast`);

  // Meanwhile every run ends, and io restarts: it streams none of them any more.
  answers["GET /api/races/race_demo"] = { json: raceOf("race_demo", "finished") };
  for (const run of demoRace.runs) {
    delete answers[`GET /api/runs/${run.id}/events`];
    answers[`GET /api/runs/${run.id}`] = { json: runResultFromEvents(ended.get(run.id) ?? []) };
  }

  await navLink(page, "Race").click();
  await page.waitForURL(`${origin}/race/race_demo`);
  await laneOf(page, "Kai").getByText("Gave up", { exact: true }).waitFor();
  await laneOf(page, "Ada").getByText("1st", { exact: true }).waitFor();
  await page.locator('[data-source="stored"]').waitFor();
  // Kai's stream never ended, so his Gave up comes from his record, and no lane is lost.
  expect(await page.getByText("Stream lost", { exact: true }).count()).toBe(0);
});

test("a reload on a race's URL brings the race back", async () => {
  const { page } = await servedPage({
    "GET /api/races/race_demo": { json: raceOf("race_demo", "running") },
    ...streamsOf(demoRace),
  });
  await page.goto(`${origin}/race/race_demo`);
  await lanesDrawn(page, "Gave up");
  await page.reload();
  await lanesDrawn(page, "Gave up");
});

test("two races running at once are both in the History, and each opens", async () => {
  const first = raceOf("race_first", "running");
  // Vera alone, on her own run, started after the first race.
  const veraAgain: StartedRun = { ...vera, id: "run_vera-again" };
  const second = {
    ...raceOf("race_second", "running", [veraAgain]),
    startedAt: "2026-10-07T09:05:00.000Z",
  };
  const { page } = await servedPage({
    "GET /api/races": { json: [second, first] },
    "GET /api/races/race_first": { json: first },
    "GET /api/races/race_second": { json: second },
    ...streamsOf(demoRace),
    [`GET /api/runs/${veraAgain.id}/events`]: {
      stream: eventsOf(veraAgain, runEventFixtures.slice(0, 8)),
    },
  });
  await page.goto(`${origin}/race`);
  const running = page.getByRole("region", { name: "running · 2" });
  await running.waitFor();
  const links = running.getByRole("link");
  expect(await links.count()).toBe(2);

  await links.nth(1).click();
  await page.waitForURL(`${origin}/race/race_first`);
  await lanesDrawn(page, "Gave up");

  await page.getByRole("button", { name: "New race", exact: true }).click();
  await page.waitForURL(`${origin}/race`);
  await page.getByRole("region", { name: "running · 2" }).getByRole("link").first().click();
  await page.waitForURL(`${origin}/race/race_second`);
  await laneOf(page, "Vera").getByText("2 steps so far", { exact: true }).waitFor();
  expect(await page.getByRole("article").count()).toBe(1);
});

test("a finished race stays in the History, links to its report, and opens from its runs' records", async () => {
  const ended = new Map([...demoRace.events, [kai.id, eventsOf(kai, runEventFixtures)]]);
  const records = Object.fromEntries(
    demoRace.runs.map((run) => [
      `GET /api/runs/${run.id}`,
      { json: runResultFromEvents(ended.get(run.id) ?? []) },
    ]),
  );
  const done = raceOf("race_done", "finished");
  const { page, asked } = await servedPage({
    "GET /api/races": { json: [done] },
    "GET /api/races/race_done": { json: done },
    ...records,
  });
  await page.goto(`${origin}/race`);
  const finished = page.getByRole("region", { name: "finished · 1" });
  await finished.waitFor();
  expect(
    await finished.getByRole("link", { name: "Report", exact: true }).getAttribute("href"),
  ).toBe("/report/task_past-order");

  await finished.getByRole("link").first().click();
  await page.waitForURL(`${origin}/race/race_done`);
  await laneOf(page, "Ada").getByText("1st", { exact: true }).waitFor();
  await laneOf(page, "Kai").getByText("Gave up", { exact: true }).waitFor();
  await laneOf(page, "Vera").getByText("Gave up", { exact: true }).waitFor();
  // Drawn from records: the race header says stored, and no run was streamed.
  expect(await page.locator('[data-source="stored"]').count()).toBe(1);
  expect(asked.filter((key) => key.endsWith("/events"))).toStrictEqual([]);
  expect(asked).toContain(`GET /api/runs/${ada.id}`);
});

test("the dialog opens on Keep running; Esc and Keep running close it and send nothing", async () => {
  // Every run under way and none waiting: the stop is offered all the same.
  const { page, asked } = await servedPage(underWayRace("race_running").answers);
  await page.goto(`${origin}/race/race_running`);
  await lanesUnderWay(page);
  // Found only while the dialog is closed: while it is open, the page behind it is hidden, and the
  // dialog's own "Stop race" is the one a role finds.
  const trigger = page.getByRole("button", { name: "Stop race", exact: true });
  const dialog = stopDialog(page);
  const keep = dialog.getByRole("button", { name: "Keep running", exact: true });
  /** Every POST the page has sent, a stop among them were one sent. */
  const posts = () => asked.filter((key) => key.startsWith("POST "));

  await trigger.click();
  await dialog.waitFor();
  await expect.poll(() => focused(keep)).toBe(true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  // Nothing was stopped, so the trigger still reads Stop race, and focus is back on it.
  await expect.poll(() => focused(trigger)).toBe(true);
  await settled(page);
  expect(posts()).toStrictEqual([]);

  await trigger.click();
  await keep.click();
  await dialog.waitFor({ state: "hidden" });
  await settled(page);
  expect(posts()).toStrictEqual([]);
});

test("a race opened by its URL stops: the dialog's Stop race posts /api/races/<id>/cancel once, and the trigger reads Stopping… until every lane has ended", async () => {
  const cancel = "POST /api/races/race_waiting/cancel";
  const veraStream = heldStream(waitingRace.dropped);
  // Kai's, held in step 4 as `waitingRace` leaves him, until io ends his run after that step.
  const kaiStream = stoppedUnderWay(kai, 16, 19);
  const { page, asked } = await servedPage({
    "GET /api/races/race_waiting": { json: waitingRaceOf("race_waiting") },
    [cancel]: { status: 202, json: { stopped: 1, dequeued: 1 } },
    ...streamsOf(waitingRace),
    [`GET /api/runs/${kai.id}/events`]: kaiStream.answer,
    // Vera's, open and empty until io drops her waiting run.
    [`GET /api/runs/${vera.id}/events`]: veraStream.answer,
  });
  // A page of its own, opened on the race's URL: nothing is held from before, as after a reload,
  // so the stop can only be keyed on the race id the URL names.
  await page.goto(`${origin}/race/race_waiting`);
  await lanesDrawn(page, "Waiting");
  await page.getByRole("button", { name: "Stop race", exact: true }).click();
  const answered = responseTo(page, cancel);
  await stopDialog(page).getByRole("button", { name: "Stop race", exact: true }).click();
  const posted = (await answered).request();
  expect({
    contentType: await posted.headerValue("content-type"),
    body: posted.postDataJSON(),
  }).toStrictEqual({ contentType: "application/json", body: {} });

  // io has answered, and neither stream has brought anything since: the stop stays pending.
  await settled(page);
  const stopping = page.getByRole("button", { name: "Stopping…", exact: true });
  expect(await stopping.isDisabled()).toBe(true);
  expect(await stopDialog(page).count()).toBe(0);
  // The trigger cannot be pressed while the stop is pending, so focus went to New race.
  const newRace = page.getByRole("button", { name: "New race", exact: true });
  await expect.poll(() => focused(newRace)).toBe(true);

  veraStream.release();
  await laneOf(page, "Vera").getByText("Stopped", { exact: true }).waitFor();
  // Nothing waits any more, but Kai's run is still in its step: the stop stays pending.
  await settled(page);
  expect(await stopping.isDisabled()).toBe(true);

  kaiStream.release();
  await laneOf(page, "Kai").getByText("Stopped", { exact: true }).waitFor();
  // Every run has ended, so the race is over, and nothing is left to stop.
  expect(await page.getByRole("button", { name: /^Stop(ping…| race)$/ }).count()).toBe(0);
  expect(await focused(newRace)).toBe(true);
  // Still the race its streams drew, not one drawn again from its runs' records.
  expect(await page.locator('[data-source="stored"]').count()).toBe(0);
  expect(asked.filter((key) => key.startsWith("POST "))).toStrictEqual([cancel]);
});

test("a race with every run under way stops: Stop race shows, the dialog's Stop race posts once, and the trigger reads Stopping… until every lane reads Stopped", async () => {
  const cancel = "POST /api/races/race_running/cancel";
  const { answers, streams } = underWayRace("race_running");
  const { page, asked } = await servedPage({
    ...answers,
    // io tells each run under way to stop after its current step: none waits to be dropped.
    [cancel]: { status: 202, json: { stopped: 3, dequeued: 0 } },
  });
  await page.goto(`${origin}/race/race_running`);
  await lanesUnderWay(page);
  await page.getByRole("button", { name: "Stop race", exact: true }).click();
  const dialog = stopDialog(page);
  // The streams tell three runs under way and none waiting: the dialog speaks of those alone.
  expect(await dialog.getByText(/under way/).textContent()).toBe(
    "3 runs under way stop after their current step, and keep the steps they took. A stopped run never counts toward results.",
  );
  const answered = responseTo(page, cancel);
  await dialog.getByRole("button", { name: "Stop race", exact: true }).click();
  await answered;

  // io has answered, and no run has ended its step yet: the stop stays pending.
  await settled(page);
  const stopping = page.getByRole("button", { name: "Stopping…", exact: true });
  expect(await stopping.isDisabled()).toBe(true);
  const newRace = page.getByRole("button", { name: "New race", exact: true });
  await expect.poll(() => focused(newRace)).toBe(true);

  // Ada and Kai end their steps, stopped, and Vera's step goes on: the stop is still pending.
  streams.Ada.release();
  streams.Kai.release();
  await laneOf(page, "Ada").getByText("Stopped", { exact: true }).waitFor();
  await laneOf(page, "Kai").getByText("Stopped", { exact: true }).waitFor();
  await settled(page);
  expect(await stopping.isDisabled()).toBe(true);

  streams.Vera.release();
  await laneOf(page, "Vera").getByText("Stopped", { exact: true }).waitFor();
  // Every run has ended, so the race is over, and nothing is left to stop.
  expect(await page.getByRole("button", { name: /^Stop(ping…| race)$/ }).count()).toBe(0);
  expect(await focused(newRace)).toBe(true);
  // Each lane keeps the steps its run took, and links to the run, which io stored with them.
  for (const [name, run, steps] of [
    ["Ada", ada, "2 steps"],
    ["Kai", kai, "3 steps"],
    ["Vera", vera, "4 steps"],
  ] as const) {
    const lane = laneOf(page, name);
    expect(await lane.getByText(steps, { exact: true }).count(), name).toBe(1);
    const runLink = lane.getByRole("link", { name: "See the run", exact: true });
    expect(await runLink.getAttribute("href"), name).toBe(`/runs/${run.id}`);
  }
  // A stopped run is no result: the result line says only how many were stopped.
  expect(await page.getByText("3 stopped", { exact: true }).count()).toBe(1);
  expect(asked.filter((key) => key.startsWith("POST "))).toStrictEqual([cancel]);
});

test("a stop io did not confirm: an alert gives io's reason, and the trigger reads Stop race again and can be pressed", async () => {
  const cancel = "POST /api/races/race_waiting/cancel";
  const { page, asked } = await servedPage({
    "GET /api/races/race_waiting": { json: waitingRaceOf("race_waiting") },
    // io's answer to a failure it did not foresee: nothing was dropped, so Vera still waits.
    [cancel]: { status: 500, json: { error: "internal error" } },
    ...streamsOf(waitingRace),
  });
  await page.goto(`${origin}/race/race_waiting`);
  await lanesDrawn(page, "Waiting");
  const trigger = page.getByRole("button", { name: "Stop race", exact: true });
  await trigger.click();
  await stopDialog(page).getByRole("button", { name: "Stop race", exact: true }).click();

  const alert = page.getByRole("alert");
  await alert.waitFor();
  expect(await alert.textContent()).toBe(stopFaultLine("io answered 500: internal error"));
  // The request failed, so nothing is pending: the trigger is back, and opens the confirmation.
  expect(await trigger.isEnabled()).toBe(true);
  await trigger.click();
  await stopDialog(page).waitFor();
  expect(asked.filter((key) => key.startsWith("POST "))).toStrictEqual([cancel]);
});

test("a race of more runs than the browser follows stops too: io's answer is told in a status line, and Stop race goes", async () => {
  const cancel = "POST /api/races/race_many/cancel";
  /** Six runs, each on its own seed, more than the five a browser follows live. */
  const six: StartedRun[] = ["ada", "kai", "milo", "vera", "zoya", "ada"].map((name, i) => ({
    id: `run_${name}-${i}`,
    profileId: `prof_${name}`,
    seed: i + 1,
  }));
  // The last three still wait for a slot.
  const race: Race = {
    ...raceOf("race_many", "running", six),
    waiting: six.slice(3).map(({ id }) => id),
  };
  // io drops the three waiting, and tells the three under way to stop after their current step.
  const stop = { stopped: 3, dequeued: 3 };
  const { page, asked } = await servedPage({
    "GET /api/races/race_many": { json: race },
    [cancel]: { status: 202, json: stop },
  });
  await page.goto(`${origin}/race/race_many`);
  await page.getByRole("button", { name: "Stop race", exact: true }).click();
  await stopDialog(page).getByRole("button", { name: "Stop race", exact: true }).click();

  const told = page.getByRole("status");
  await told.waitFor();
  expect(await told.textContent()).toBe(stopAnswerLine(stop));
  // io's answer stands where Stop race stood: every run was stopped, so a second stop would stop
  // nothing.
  expect(await page.getByRole("button", { name: /^Stop(ping…| race)$/ }).count()).toBe(0);
  expect(asked.filter((key) => key.startsWith("POST "))).toStrictEqual([cancel]);
  // The trigger went, so focus went to New race.
  await expect
    .poll(() => focused(page.getByRole("button", { name: "New race", exact: true })))
    .toBe(true);
});
