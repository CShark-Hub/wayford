import { describe, expect, test } from "vitest";
import { observationFixture, taskFixture, taskFixtures } from "./fixtures/index.js";
import { FullObservation, type Observation, toActorObservation } from "./observation.js";
import {
  Goal,
  holdsValue,
  infoShownIn,
  matchableUrlPattern,
  PATH_WORDS,
  pathWordsIn,
  SuccessCondition,
  strippedPathsIn,
  Task,
  wholeTerm,
} from "./task.js";

function rawFixture(id: string): Record<string, unknown> {
  return JSON.parse(JSON.stringify(taskFixture(id)));
}

describe("path words", () => {
  test("the list is the one the acceptance criterion of tasks/m0-04 names", () => {
    // docs/PLAN.md F3 AC1 is the requirement, but it names categories, not
    // these seven words. The task file is the authority for the list itself.
    expect([...PATH_WORDS].sort()).toEqual(
      ["->", "→", "button", "click", "menu", "settings", "tab"].sort(),
    );
  });

  test("a route through the interface is caught, whatever it is called", () => {
    expect(pathWordsIn("click Settings then pick the second tab")).toEqual([
      "click",
      "settings",
      "tab",
    ]);
    expect(pathWordsIn("Account -> Address")).toEqual(["->"]);
    expect(pathWordsIn("Account → Address")).toEqual(["→"]);
  });

  test("inflections are caught, words that merely start the same are not", () => {
    expect(pathWordsIn("clicking the buttons")).toEqual(["button", "click"]);
    expect(pathWordsIn("open the menus")).toEqual(["menu"]);
    expect(pathWordsIn("a table of established rates")).toEqual([]);
    expect(pathWordsIn("settling in")).toEqual([]);
  });

  test("an intent is left alone", () => {
    expect(pathWordsIn("you want to know where your next parcel is going")).toEqual([]);
  });
});

describe("stripped paths", () => {
  test("only whole terms count, and they come back in the caller's spelling", () => {
    expect(strippedPathsIn("see your Archive", ["Archive", "Settings"])).toEqual(["Archive"]);
    expect(strippedPathsIn("see your archive", ["Archive"])).toEqual(["Archive"]);
    expect(strippedPathsIn("help with accounting", ["Account"])).toEqual([]);
  });
});

describe("wholeTerm", () => {
  test("a term matches whole and in any case, with a boundary only on an end that is a word character", () => {
    expect(wholeTerm("ledger").test("The LEDGER.")).toBe(true);
    expect(wholeTerm("ledger").test("ledgers")).toBe(false);
    expect(wholeTerm("C++").test("C++Builder")).toBe(true);
  });

  test("regex specials in a term are literal", () => {
    expect(wholeTerm("C..").test("Cxx")).toBe(false);
    expect(wholeTerm("(a.k.a.)").test("see (a.k.a.) here")).toBe(true);
  });
});

describe("Goal", () => {
  test("a goal that names a route is rejected, and says which word did it", () => {
    const result = Goal.safeParse("click Deliveries and open the order archive");
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("click");
  });

  test("a goal that states an intent passes", () => {
    expect(Goal.safeParse("you want to see what you ordered three months ago").success).toBe(true);
  });

  test("an empty goal is rejected", () => {
    expect(Goal.safeParse("").success).toBe(false);
  });
});

describe("SuccessCondition", () => {
  test("the four conditions of F3 AC2 parse", () => {
    expect(SuccessCondition.safeParse({ type: "urlMatches", pattern: "**/x" }).success).toBe(true);
    expect(SuccessCondition.safeParse({ type: "selectorPresent", selector: "#x" }).success).toBe(
      true,
    );
    expect(
      SuccessCondition.safeParse({ type: "requestObserved", method: "GET", urlPattern: "**/x" })
        .success,
    ).toBe(true);
    expect(SuccessCondition.safeParse({ type: "infoShown", expected: "$249" }).success).toBe(true);
  });

  test("an infoShown condition parses, trimmed; a blank or letterless expected value is refused", () => {
    expect(
      SuccessCondition.parse({ type: "infoShown", expected: "  Friday between 10:00 and 14:00\n" }),
    ).toEqual({ type: "infoShown", expected: "Friday between 10:00 and 14:00" });
    // A digit is enough: a value may be a number.
    expect(SuccessCondition.safeParse({ type: "infoShown", expected: "249" }).success).toBe(true);

    for (const blank of ["", "   ", "\u00a0\n"]) {
      expect(
        SuccessCondition.safeParse({ type: "infoShown", expected: blank }).success,
        JSON.stringify(blank),
      ).toBe(false);
    }
    // Punctuation, a symbol or a mark alone would be held by nearly any page.
    for (const letterless of ["$", "+", "--", "...", "$.,", "▒", "\u0301"]) {
      const result = SuccessCondition.safeParse({ type: "infoShown", expected: letterless });
      expect(
        result.error?.issues.map((issue) => issue.message),
        letterless,
      ).toEqual(["an expected value holds a letter or a digit"]);
    }
  });

  test("the union is closed, so a run cannot be graded by free text", () => {
    expect(SuccessCondition.safeParse({ type: "actorSaysSo", note: "looked fine" }).success).toBe(
      false,
    );
    expect(SuccessCondition.safeParse({ type: "urlMatches", pattern: "" }).success).toBe(false);
  });

  test("an unknown method is rejected", () => {
    expect(
      SuccessCondition.safeParse({ type: "requestObserved", method: "FETCH", urlPattern: "**/x" })
        .success,
    ).toBe(false);
  });

  test("no member takes extra keys", () => {
    expect(
      SuccessCondition.safeParse({ type: "urlMatches", pattern: "**/x", selector: "#x" }).success,
    ).toBe(false);
    expect(
      SuccessCondition.safeParse({ type: "selectorPresent", selector: "#x", pattern: "**/x" })
        .success,
    ).toBe(false);
    expect(
      SuccessCondition.safeParse({
        type: "requestObserved",
        method: "GET",
        urlPattern: "**/x",
        status: 200,
      }).success,
    ).toBe(false);
    expect(
      SuccessCondition.safeParse({ type: "infoShown", expected: "$249", selector: "#price" })
        .success,
    ).toBe(false);
  });

  test("no member takes an empty or blank payload", () => {
    for (const blank of ["", "   "]) {
      expect(SuccessCondition.safeParse({ type: "urlMatches", pattern: blank }).success).toBe(
        false,
      );
      expect(SuccessCondition.safeParse({ type: "selectorPresent", selector: blank }).success).toBe(
        false,
      );
      expect(
        SuccessCondition.safeParse({ type: "requestObserved", method: "GET", urlPattern: blank })
          .success,
      ).toBe(false);
      expect(SuccessCondition.safeParse({ type: "infoShown", expected: blank }).success).toBe(
        false,
      );
    }
  });
});

describe("holdsValue", () => {
  test("holdsValue matches a whole value: $249 against $249.00 both ways, 12 Orchard Lane, Lane in planet", () => {
    const cases: [text: string, expected: string, holds: boolean][] = [
      // The spec's cases.
      ["Price: $249.", "$249", true],
      ["$249, with delivery", "$249", true],
      ["$249.00", "$249", false],
      ["$2490", "$249", false],
      ["1,249", "$249", false],
      ["Sam Taylor 12 Orchard Lane, Flat 3", "12 Orchard Lane", true],
      ["112 Orchard Lane", "12 Orchard Lane", false],
      ["planet", "Lane", false],
      // The rest of the twenty the plan checked against the rule; six are the spec's, above.
      ["1,249", "249", false],
      ["US$249", "$249", true],
      ["$249", "$249.00", false],
      ["Sam Taylor 12 Orchard Lane, Flat 3 Millbrook MB4 7QT", "12 Orchard Lane", true],
      [
        "1 parcel in transit, expected Friday between 10:00 and 14:00.",
        "Friday between 10:00 and 14:00",
        true,
      ],
      ["12 Orchard\nLane", "orchard  LANE", true],
      // Each occurrence is tried in turn.
      ["$249.00 or $249", "$249", true],
      // Precomposed: the value does not occur at all.
      ["caf\u00e9", "cafe", false],
      // A blank value is held by nothing, an empty text included.
      ["Price: $249.", "", false],
      ["", "", false],
      ["   ", " \n ", false],
      ["3.12", "12", false],
      ["12.5", "12", false],
      ["v12", "12", false],
      ["a (b) c", "(b)", true],
      // Neither end is a letter or a digit, so nothing is asked of its neighbours.
      // `SuccessCondition` refuses such a value; `holdsValue` alone takes it.
      ["x+y", "+", true],
      // One more for each part of the rule the twenty leave untried. A mark glued to an end of the
      // value: "café" decomposed.
      ["cafe\u0301", "cafe", false],
      // A comma and decimal digits after a value that ends in a digit.
      ["$249,99", "$249", false],
      // Unicode whitespace folds to one space, in the text and in the value.
      ["Sam Taylor 12\u00a0Orchard\u2003Lane", "12 Orchard\u202fLane", true],
      // A regex character in a value is literal.
      ["125", "1.5", false],
    ];
    for (const [text, expected, holds] of cases) {
      expect(
        holdsValue(text, expected),
        `${JSON.stringify(text)} holds ${JSON.stringify(expected)}`,
      ).toBe(holds);
    }
  });
});

/**
 * `observationFixture` with a title no element names, and two elements K2 renamed appended where
 * every element after e6 is cut, so they are e7 and e8: a visible list item and a degraded link,
 * each holding the target app's jargon term beside other words.
 */
const renamedPage = FullObservation.parse({
  ...observationFixture,
  title: "Deliveries · Quillmere",
  elements: [
    ...observationFixture.elements,
    {
      ref: "e7",
      key: "main//listitem:Fulfilment ledger: 1 parcel in transit",
      role: "listitem",
      name: "Fulfilment ledger: 1 parcel in transit",
      bbox: { x: 120, y: 160, width: 480, height: 24 },
      metrics: { contrast: 15.797, fontPx: 17 },
      state: "visible",
      decisions: [{ stage: "knowledge", rule: "K2", terms: ["Fulfilment ledger"] }],
      renamedName: "[unfamiliar term]: 1 parcel in transit",
    },
    {
      ref: "e8",
      key: "main//link:Fulfilment ledger archive",
      role: "link",
      name: "Fulfilment ledger archive",
      bbox: { x: 640, y: 460, width: 200, height: 36 },
      metrics: { contrast: 2.1, fontPx: 16, targetPx: 36 },
      state: "degraded",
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
        { stage: "knowledge", rule: "K2", terms: ["Fulfilment ledger"] },
      ],
      renamedName: "[unfamiliar term] archive",
    },
  ],
});

describe("infoShownIn", () => {
  test("infoShownIn reads visible names only", () => {
    // Links Home to Settings (e1 to e4) and the "Your deliveries" heading (e5) visible, the Archive
    // link (e6) degraded and masked as "Ar▒▒ive", "Sort by date" and the rest cut. Its title is
    // "Deliveries".
    const page = toActorObservation(observationFixture);
    const renamed = toActorObservation(renamedPage);
    const cases: [observation: Observation, expected: string, ref: string | undefined][] = [
      // A visible heading.
      [page, "Your deliveries", "e5"],
      // The first visible match in observation order: the Deliveries link (e3) comes before the
      // heading (e5), which holds the word too.
      [page, "Deliveries", "e3"],
      // A degraded link, by its name and by its masked name: it was seen but misread.
      [page, "Archive", undefined],
      [page, "Ar▒▒ive", undefined],
      // An invisible button: the projection leaves it out.
      [page, "Sort by date", undefined],
      // The URL, a position and a role are not names.
      [page, observationFixture.url, undefined],
      [page, "24,16", undefined],
      [page, "heading", undefined],
      // The title is never read.
      [renamed, "Quillmere", undefined],
      // A renamed element reads as shown: the words K2 left, not the term it replaced.
      [renamed, "1 parcel in transit", "e7"],
      [renamed, "Fulfilment ledger", undefined],
      // A degraded element K2 renamed reads as visible and unmasked, so its other words count:
      // `docs/RULES.md`'s known leak ("Several rules"). The degraded e6 still does not.
      [renamed, "Archive", "e8"],
    ];
    for (const [observation, expected, ref] of cases) {
      expect(infoShownIn(observation, expected), `${observation.title}: ${expected}`).toBe(ref);
    }
  });

  test("the evidence record is rejected by the type checker", () => {
    // @ts-expect-error a full observation holds elements without a ref, and invisible ones
    infoShownIn(observationFixture, "Your deliveries");
  });
});

describe("matchableUrlPattern", () => {
  test("a pattern starting with a star, http:// or https:// can match a page's whole URL", () => {
    for (const pattern of [
      "**/account/address",
      "*://shop.example.test/**",
      "http://localhost:5174/account/address",
      "https://shop.example.test/**",
    ]) {
      expect(matchableUrlPattern(pattern), pattern).toBe(true);
    }
  });

  test("a relative pattern, a brace first or a scheme in capitals cannot, and the schema still takes each", () => {
    for (const pattern of [
      "/account/address",
      "account/address",
      "{**/account,**/address}",
      "HTTP://localhost:5174/account/address",
      "ftp://shop.example.test/**",
    ]) {
      expect(matchableUrlPattern(pattern), pattern).toBe(false);
      // Not a refinement: a task stored with one keeps parsing, and the loop refuses it instead.
      expect(SuccessCondition.safeParse({ type: "urlMatches", pattern }).success, pattern).toBe(
        true,
      );
    }
  });
});

/** What `Task` says of a goal that holds its own `infoShown` value. */
const HOLDS_ITS_VALUE = "a goal cannot name the information it asks for: the value is its solution";

/** `task_next-parcel` with `goal` and an information goal's condition. */
function infoTask(goal: string): Record<string, unknown> {
  return {
    ...rawFixture("task_next-parcel"),
    goal,
    success: { type: "infoShown", expected: "Friday between 10:00 and 14:00" },
  };
}

/** The path and message of each issue a parse of `input` as a `Task` gives, in order. */
function issuesOf(input: unknown): { path: PropertyKey[]; message: string }[] | undefined {
  return Task.safeParse(input).error?.issues.map(({ path, message }) => ({ path, message }));
}

describe("Task schema", () => {
  test("a start url has to be one Playwright can navigate to", () => {
    const task = rawFixture("task_next-parcel");
    for (const bad of [
      "localhost:5174",
      "file:///tmp/index.html",
      "/account",
      "",
      // One slash too many: `account` is then read as the host, not the path.
      "http:///account",
      "ws://localhost:5174/",
    ]) {
      task.startUrl = bad;
      expect(Task.safeParse(task).success).toBe(false);
    }
    for (const good of [
      "https://example.com/start",
      "http://localhost:5174/",
      "http://127.0.0.1:5174/deliveries",
    ]) {
      task.startUrl = good;
      expect(Task.safeParse(task).success).toBe(true);
    }
  });

  test("a task without a success condition does not validate", () => {
    const task = rawFixture("task_next-parcel");
    delete task.success;
    expect(Task.safeParse(task).success).toBe(false);
  });

  test("a goal that is only whitespace does not validate", () => {
    const task = rawFixture("task_next-parcel");
    task.goal = "   ";
    expect(Task.safeParse(task).success).toBe(false);
  });

  test("a goal cannot name the screens the task says were stripped from it", () => {
    const task = rawFixture("task_next-parcel");
    task.strippedPaths = ["Account", "Address"];

    task.goal = "you want to reach the Address page under Account";
    const result = Task.safeParse(task);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("Account");

    // Whole terms only, so a stripped "Account" does not outlaw "accounting".
    task.goal = "you want to check what the accounting team billed you";
    expect(Task.safeParse(task).success).toBe(true);
  });

  test("the path-word rule applies to the goal and to nothing else", () => {
    const task = rawFixture("task_next-parcel");
    task.sourceStory = "As a customer I want to click Account -> Address so that I can check it.";
    task.strippedPaths = ["Account", "Address", "the Deliveries tab"];
    expect(Task.safeParse(task).success).toBe(true);

    task.goal = "click through to the address";
    expect(Task.safeParse(task).success).toBe(false);
  });

  test("the story and what was stripped are both optional", () => {
    const task = rawFixture("task_next-parcel");
    task.sourceStory = undefined;
    task.strippedPaths = undefined;
    expect(Task.safeParse(task).success).toBe(true);
  });

  test("an extra key does not pass", () => {
    const task = rawFixture("task_next-parcel");
    task.persona = "prof_vera";
    expect(Task.safeParse(task).success).toBe(false);
  });

  test("an id without its prefix is rejected", () => {
    const task = rawFixture("task_next-parcel");
    task.id = "next-parcel";
    expect(Task.safeParse(task).success).toBe(false);
  });

  test("a goal that holds its own value is refused on goal, and the message never quotes it", () => {
    const task = infoTask("you want to know when your parcel will arrive");
    expect(Task.safeParse(task).success).toBe(true);
    // A part of the value is not the value.
    task.goal = "you want to know if your parcel comes on a Friday";
    expect(Task.safeParse(task).success).toBe(true);

    // In another case and spacing: a goal is folded as a page's text is.
    task.goal = "you want to check that your parcel comes friday between 10:00  and 14:00";
    expect(issuesOf(task)).toEqual([{ path: ["goal"], message: HOLDS_ITS_VALUE }]);
    const messages = (Task.safeParse(task).error?.issues ?? []).map((issue) => issue.message);
    for (const part of ["friday", "10:00", "14:00"]) {
      expect(messages.join("\n").toLowerCase()).not.toContain(part);
    }
  });

  test("a goal with a path word and its own value gets both issues", () => {
    const task = infoTask("click to check that your parcel comes Friday between 10:00 and 14:00");
    expect(issuesOf(task)).toEqual([
      {
        path: ["goal"],
        message: "a goal states an intent, not a route through the interface; remove click",
      },
      { path: ["goal"], message: HOLDS_ITS_VALUE },
    ]);

    // So does one that names a screen the task says was stripped from it: the refine checks both.
    task.goal =
      "you want to see in your Account that your parcel comes Friday between 10:00 and 14:00";
    expect(issuesOf(task)).toEqual([
      {
        path: ["goal"],
        message: "a goal cannot name the screens it says were stripped from it; remove Account",
      },
      { path: ["goal"], message: HOLDS_ITS_VALUE },
    ]);
  });
});

describe("fixtures", () => {
  test("there are three of them and each one validates", () => {
    expect(taskFixtures).toHaveLength(3);
    for (const fixture of taskFixtures) {
      expect(Task.safeParse(fixture).success).toBe(true);
    }
    expect(taskFixtures.map((t) => t.id)).toEqual([
      "task_next-parcel",
      "task_past-order",
      "task_parcel-arrival",
    ]);
  });

  test("no fixture goal contains a path word", () => {
    // Checked literally, not through pathWordsIn: the acceptance criterion is
    // about the words being absent from the text, so running it through the
    // matcher under test would hide every false negative the matcher has.
    for (const fixture of taskFixtures) {
      const goal = fixture.goal.toLowerCase();
      for (const word of PATH_WORDS) expect(goal).not.toContain(word);
    }
  });

  test("each goal reads as a person's intent", () => {
    expect(taskFixture("task_next-parcel").goal).toBe(
      "you want to know where your next parcel is going",
    );
    expect(taskFixture("task_past-order").goal).toBe(
      "you want to see what you ordered three months ago",
    );
    expect(taskFixture("task_parcel-arrival").goal).toBe(
      "you want to know when your parcel will arrive",
    );
  });

  test("the URL goals match the url contract of tasks/m0-04-task-finding-schemas.md", () => {
    expect(taskFixture("task_next-parcel").success).toEqual({
      type: "urlMatches",
      pattern: "**/account/address",
    });
    expect(taskFixture("task_past-order").success).toEqual({
      type: "urlMatches",
      pattern: "**/deliveries/archive",
    });
  });

  test("the information goal asks for the parcel's arrival, and its goal does not hold the value", () => {
    const task = taskFixture("task_parcel-arrival");
    expect(task.success).toEqual({ type: "infoShown", expected: "Friday between 10:00 and 14:00" });
    if (task.success.type !== "infoShown") throw new Error("the information goal is infoShown");
    // The value is the task's solution, as a route is a URL goal's.
    expect(holdsValue(task.goal, task.success.expected)).toBe(false);
    // Two URL goals, then the information goal, appended last so the URL goals keep their places.
    expect(taskFixtures.map((t) => t.success.type)).toEqual([
      "urlMatches",
      "urlMatches",
      "infoShown",
    ]);
  });

  test("each extracted one keeps the story it was extracted from, and it is the messy one", () => {
    const extracted = taskFixtures.filter((fixture) => fixture.sourceStory !== undefined);
    expect(extracted.map((t) => t.id)).toEqual(["task_next-parcel", "task_past-order"]);
    for (const fixture of extracted) {
      expect(pathWordsIn(fixture.sourceStory as string).length).toBeGreaterThan(0);
      expect(fixture.strippedPaths?.length).toBeGreaterThan(0);
    }
    // An information goal is declared by hand: no Extractor wrote it, so it says nothing was
    // stripped from a story.
    const declared = taskFixture("task_parcel-arrival");
    expect(declared).not.toHaveProperty("sourceStory");
    expect(declared).not.toHaveProperty("strippedPaths");
  });

  test("no fixture carries vocabulary from one industry", () => {
    const words = ["energy", "energia", "tariff", "taryfa", "meter", "licznik", "kwh"];
    const source = JSON.stringify(taskFixtures).toLowerCase();
    for (const word of words) expect(source).not.toContain(word);
  });
});
