/**
 * The URL contract from `tasks/m0-06-target-app.md`, extended by `tasks/s1-04-target-app-routes.md`.
 * Paths are fixed; the task fixtures in `@wayford/core` are written against them.
 */

export interface Page {
  path: string;
  /** HTML file, relative to the package root, that Vite serves for `path`. */
  file: string;
}

export const PAGES: readonly Page[] = [
  { path: "/", file: "index.html" },
  { path: "/account", file: "account.html" },
  { path: "/account/address", file: "account/address.html" },
  { path: "/deliveries", file: "deliveries.html" },
  { path: "/deliveries/archive", file: "deliveries/archive.html" },
  { path: "/settings", file: "settings.html" },
  { path: "/settings/data", file: "settings/data.html" },
];

/** What every goal has, whichever condition decides it. */
interface GoalBase {
  /** Documentation only: the goal sentence from the contract, mirrored in core `tasks.json`. */
  sentence: string;
  /** The page that holds the goal: the one a URL goal reaches, or the one that shows the value. */
  path: string;
}

/** A goal met by reaching a page: core's `urlMatches`. */
export interface UrlGoal extends GoalBase {
  id: "easy" | "hard";
  /** Playwright glob for `urlMatches`. */
  pattern: string;
}

/**
 * A goal met when the persona is shown a value: core's `infoShown` (#7). The Actor loop checks it
 * on what the persona was shown of each page an action left, never on the URL.
 */
export interface InfoGoal extends GoalBase {
  id: "arrival";
  /** The text a visible element must hold, for `infoShown`. */
  expected: string;
}

/**
 * A URL goal, with `pattern`, or an information goal, with `expected`. Each kind has its own ids,
 * so the compiler checks a goal against the one kind its id names: a goal that holds both
 * conditions, or the other kind's, does not compile.
 */
export type Goal = UrlGoal | InfoGoal;

/**
 * A copy of the tasks in core `tasks.json`, in its order: the two URL goals, easy first, then the
 * information goal. `goals.test.ts` keeps them equal.
 */
export const GOALS: readonly Goal[] = [
  {
    id: "easy",
    sentence: "you want to know where your next parcel is going",
    pattern: "**/account/address",
    path: "/account/address",
  },
  {
    id: "hard",
    sentence: "you want to see what you ordered three months ago",
    pattern: "**/deliveries/archive",
    path: "/deliveries/archive",
  },
  {
    id: "arrival",
    sentence: "you want to know when your parcel will arrive",
    expected: "Friday between 10:00 and 14:00",
    path: "/deliveries",
  },
];

export interface RouteStep {
  /** The page the step is taken on: a path in PAGES. */
  page: string;
  role: "link" | "button" | "menuitem";
  /** Accessible name, as `getByRole` finds it. */
  name: string;
}

export interface Route {
  id: "A" | "B" | "C";
  /**
   * Home to the archive, in click order at desktop width. On a phone the nav sits behind the
   * Menu toggle, so routes A and C start with it there. The last step links to the archive, and
   * its page is the one the route reaches the archive from: distinct per route, so s2-11 reads a
   * run's route off it.
   */
  steps: readonly RouteStep[];
}

/**
 * The three routes to the hard goal, each testing a different dimension (docs/RULES.md, route
 * table). Each route's last step names the page it reaches the archive from. `pages.test.ts`
 * walks them.
 */
export const ROUTES: readonly Route[] = [
  {
    id: "A",
    steps: [
      { page: "/", role: "link", name: "Deliveries" },
      { page: "/deliveries", role: "link", name: "Order archive" },
    ],
  },
  {
    id: "B",
    steps: [
      { page: "/", role: "link", name: "Your account" },
      { page: "/account", role: "button", name: "More options" },
      { page: "/account", role: "menuitem", name: "Past orders" },
    ],
  },
  {
    id: "C",
    steps: [
      { page: "/", role: "link", name: "Settings" },
      { page: "/settings", role: "link", name: "Your data" },
      { page: "/settings/data", role: "link", name: "Fulfilment ledger" },
    ],
  },
];
