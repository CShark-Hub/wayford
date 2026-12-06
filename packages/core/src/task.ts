/**
 * A `Task` says what the user wants, never how to get it. That distinction is
 * the measurement: a task carrying a route through the interface measures
 * instruction-following, and the run then says nothing about wayfinding
 * (`AGENTS.md`, "A task must not contain the solution").
 *
 * So `goal` is the one field the schema polices, and success is never "the
 * Actor said it worked" — it is one of four conditions code checks: three the
 * runner checks against the page, and one, `infoShown`, against what the
 * persona was shown of it (`docs/PLAN.md` F3 AC2).
 */
import { z } from "zod";
import type { ElementRef } from "./action.js";
import type { Observation } from "./observation.js";
import { HttpUrl, TaskId } from "./primitives.js";

// ---------------------------------------------------------------------------
// Path words
// ---------------------------------------------------------------------------

/**
 * The path words named by the acceptance criterion of
 * `tasks/m0-04-task-finding-schemas.md`. `docs/PLAN.md` F3 AC1 is the
 * requirement behind it, but it names categories — screen names, "click",
 * arrows — and not this list; the seven words are the task file's reading of
 * it. Each one names a piece of interface or a step through it, so a goal
 * containing one is describing the solution.
 *
 * Frozen here rather than in the Extractor (M1, `io`) so that the component
 * stripping these and the schema refusing them cannot drift apart. Screen names
 * are the other half of F3 AC1 and cannot be enumerated: those the Extractor
 * finds per application and records in `strippedPaths`, and `Task` below checks
 * the goal against them. The Extractor also refuses step words ("go to", "then")
 * and, on the target app, the names of the controls on the three routes to its
 * hard goal, at intake only, so a stored task keeps parsing
 * (`io`'s `extractor.ts`).
 */
export const PATH_WORDS = ["button", "click", "menu", "settings", "tab", "->", "→"] as const;

export type PathWord = (typeof PATH_WORDS)[number];

/**
 * Matched on word boundaries with the common suffixes, so "clicking" trips and
 * "table" does not. Arrows are punctuation and are matched literally.
 */
const PATH_WORD_MATCHERS: readonly (readonly [PathWord, RegExp])[] = PATH_WORDS.map((word) => {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = /^[a-z]+$/.test(word) ? `\\b${escaped}(?:s|es|ed|ing)?\\b` : escaped;
  return [word, new RegExp(pattern, "iu")] as const;
});

/** Which path words a sentence carries. Empty means it states an intent. */
export function pathWordsIn(sentence: string): PathWord[] {
  return PATH_WORD_MATCHERS.filter(([, matcher]) => matcher.test(sentence)).map(([word]) => word);
}

/**
 * A screen name as it appears in a sentence. The boundary is only asserted on
 * the ends that are word characters, so "Account" does not match "accounting"
 * and "/deliveries" still matches at the start of a phrase.
 *
 * Exported: K2 builds its vocabulary matcher from this pattern's source
 * (`packages/filter/src/vocabulary.ts`), so both match a term the same way.
 */
export function wholeTerm(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lead = /^\w/u.test(term) ? "\\b" : "";
  const tail = /\w$/u.test(term) ? "\\b" : "";
  return new RegExp(`${lead}${escaped}${tail}`, "iu");
}

/** Which of the stripped screen names a sentence still carries, as whole terms. */
export function strippedPathsIn(sentence: string, strippedPaths: readonly string[]): string[] {
  return strippedPaths.filter((path) => wholeTerm(path).test(sentence));
}

/**
 * The user-facing sentence, in the user's terms. Rejecting path words here
 * rather than only in the Extractor means a task that measures the wrong thing
 * cannot be stored, typed into the builder or posted to the API.
 */
export const Goal = z
  .string()
  .trim()
  .min(1)
  .superRefine((sentence, ctx) => {
    const found = pathWordsIn(sentence);
    if (found.length === 0) return;
    ctx.addIssue({
      code: "custom",
      message: `a goal states an intent, not a route through the interface; remove ${found.join(", ")}`,
    });
  });
export type Goal = z.infer<typeof Goal>;

// ---------------------------------------------------------------------------
// Success
// ---------------------------------------------------------------------------

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export const HttpMethod = z.enum(HTTP_METHODS);
export type HttpMethod = z.infer<typeof HttpMethod>;

/**
 * Closed on purpose. A member taking free text for a model to grade would let a
 * run be graded by asking a model whether it went well, which is the failure
 * mode the Scout and this union exist to rule out. `infoShown` takes text too,
 * but code compares it (`holdsValue`), and the Actor loop decides it on the
 * filtered observation, what the persona was shown, not in the browser (#7).
 */
export const SuccessCondition = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("urlMatches"),
      /** Glob in the Playwright `page.waitForURL` dialect. See `fixtures/tasks.json`. */
      pattern: z.string().trim().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("selectorPresent"),
      /** CSS selector, evaluated on the page the run ended on. */
      selector: z.string().trim().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("requestObserved"),
      method: HttpMethod,
      urlPattern: z.string().trim().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("infoShown"),
      /**
       * The text a visible element must hold, as written: matched by `holdsValue`. It holds a
       * letter or a digit, since punctuation alone is held by nearly any page.
       */
      expected: z
        .string()
        .trim()
        .min(1)
        .regex(/[\p{L}\p{N}]/u, "an expected value holds a letter or a digit"),
    })
    .strict(),
]);
export type SuccessCondition = z.infer<typeof SuccessCondition>;

/**
 * How a pattern that can match a page's URL starts: with a star, which covers any scheme and
 * origin, or with the scheme of a page a run can observe. Case counts: the browser reports a
 * scheme in lower case, and the glob compares as written.
 */
const MATCHABLE_START = /^(?:\*|https?:\/\/)/;

/**
 * Whether a `urlMatches` pattern, or a `requestObserved` one, could ever match: it is compared with
 * a whole absolute URL, so it must start with `*`, `http://` or `https://`. Playwright resolves a
 * relative pattern such as `/account/address` against the context's `baseURL`; a run's contexts
 * set none, so the pattern would stay as written and never match. A glob that opens with a brace
 * is refused too, even when each of its alternatives starts with a star: the stars can always come
 * first, before the braces.
 *
 * One rule for the Actor loop, which refuses such a condition before the first step (agent's
 * `success.ts`), and the Race's start panel, which holds back its check. Not a refinement of
 * `SuccessCondition`, so a task stored with such a pattern keeps parsing.
 */
export function matchableUrlPattern(pattern: string): boolean {
  return MATCHABLE_START.test(pattern);
}

// ---------------------------------------------------------------------------
// Information shown
// ---------------------------------------------------------------------------

/**
 * A text as `holdsValue` compares it: every run of whitespace, Unicode's included, as one space,
 * trimmed, and lower-cased with `toLowerCase`, never a locale's, so a text folds the same on every
 * machine.
 */
function foldText(text: string): string {
  return text.replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * The pattern a folded text matches where it holds `expected` whole, or `undefined` for a value
 * that folds to nothing. Built from the folded value with its regex characters escaped, and
 * without the `g` flag, so one pattern tests any number of texts.
 */
function wholeValue(expected: string): RegExp | undefined {
  const value = foldText(expected);
  if (value === "") return undefined;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // No letter, mark or digit glued to an end that is one: "lane" is not held by "planet".
  const lead = /^[\p{L}\p{M}\p{N}]/u.test(value) ? "(?<![\\p{L}\\p{M}\\p{N}])" : "";
  const tail = /[\p{L}\p{M}\p{N}]$/u.test(value) ? "(?![\\p{L}\\p{M}\\p{N}])" : "";
  // No decimal separator joining a number to more digits: "$249" is not held by "$249.00", nor
  // "249" by "1,249".
  const leadNumber = /^\p{N}/u.test(value) ? "(?<!\\p{Nd}[.,])" : "";
  const tailNumber = /\p{N}$/u.test(value) ? "(?![.,]\\p{Nd})" : "";
  return new RegExp(`${lead}${leadNumber}${escaped}${tail}${tailNumber}`, "u");
}

/**
 * Whether `text` holds `expected` as a whole value once both are folded (#7).
 *
 * The fold makes every run of whitespace, Unicode's included, one space, then trims and lower-cases
 * with `toLowerCase`. A value that folds to nothing is held by nothing.
 *
 * Whole means nothing is glued to the value where it occurs: no letter, mark or digit beside an
 * end of it that is one, and no `.` or `,` joining a number at either end to more decimal digits.
 * Each occurrence is tried in turn. So `$249` is held by "Price: $249." and by "$249.00 or $249",
 * but not by "$249.00" or "$2490"; `249` is not held by "1,249", nor `$249.00` by "$249";
 * `12 Orchard Lane` is not held by "112 Orchard Lane", nor `Lane` by "planet".
 *
 * Otherwise the value matches as written, with no fuzzy, semantic or model-graded reading: the
 * issue's "$249.00 does not match $249", in both directions. A substring, or `wholeTerm`, would
 * let `$249` match `$249.00`. One rule for `infoShownIn`, which reads the names a persona was
 * shown, and for `Task`, which refuses a goal that holds its own value.
 */
export function holdsValue(text: string, expected: string): boolean {
  return wholeValue(expected)?.test(foldText(text)) ?? false;
}

/**
 * The first visible element, in observation order, whose name holds `expected` (`holdsValue`):
 * where an `infoShown` condition holds, or `undefined` where it does not.
 *
 * It reads the Actor-facing projection, so only what passed the filter for this persona counts: a
 * full observation does not typecheck, since its elements may be invisible and lack a ref. Of the
 * elements shown it counts the `visible` ones, renamed ones included, and reads their names alone:
 * never the title or the URL, which come from the page unfiltered, never a position, and never an
 * element the projection shows degraded, whatever its mask spared. A degraded element was seen but
 * misread, and whether its mask spares the value hangs on the seed and on the rest of its name.
 * The projection shows a degraded element that K2 renamed as `visible` and unmasked, so that one
 * counts: `docs/RULES.md`'s known leak ("Several rules").
 *
 * The first match wins, so a replay names the same element. One rule for the Actor loop, which
 * checks the page each landed action leaves, and for the fold of a run's events
 * (`runResultFromEvents`), which names the element again from the stored step.
 */
export function infoShownIn(observation: Observation, expected: string): ElementRef | undefined {
  const value = wholeValue(expected);
  if (value === undefined) return undefined;
  return observation.elements.find(
    (element) => element.state === "visible" && value.test(foldText(element.name)),
  )?.ref;
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

export const Task = z
  .object({
    id: TaskId,
    goal: Goal,
    /** Where every run of this task starts, so two personas begin level. */
    startUrl: HttpUrl,
    success: SuccessCondition,
    /**
     * The story the goal was extracted from, kept verbatim. It is full of screen
     * names and that is correct: it is the evidence for what was stripped, so
     * the path-word check deliberately does not run over it.
     */
    sourceStory: z.string().trim().min(1).optional(),
    /** What the Extractor removed, so a reviewer can check it removed the right things. */
    strippedPaths: z.array(z.string().trim().min(1)).optional(),
  })
  .strict()
  .superRefine((task, ctx) => {
    // The generic seven words are only half of F3 AC1. The other half is screen
    // names, which cannot be enumerated in advance — but a task that says it
    // stripped one has just told us what it is, so the goal is checked against
    // the list it carries. Whole terms only: stripping "Account" must not
    // outlaw a goal about accounting.
    const kept = strippedPathsIn(task.goal, task.strippedPaths ?? []);
    if (kept.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["goal"],
        message: `a goal cannot name the screens it says were stripped from it; remove ${kept.join(", ")}`,
      });
    }
    // An information goal's value is its solution, as a route is a URL goal's. Matched by the
    // condition's own rule, so a goal may still name a part of the value. The message never quotes
    // the value: the Extractor's repair round sends it to a model that never sees `success`.
    if (task.success.type === "infoShown" && holdsValue(task.goal, task.success.expected)) {
      ctx.addIssue({
        code: "custom",
        path: ["goal"],
        message: "a goal cannot name the information it asks for: the value is its solution",
      });
    }
  });
export type Task = z.infer<typeof Task>;
