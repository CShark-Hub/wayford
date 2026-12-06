import {
  type CompleteRunStep,
  constraintCount,
  Profile,
  RunResult,
  type ShownRunStep,
} from "@wayford/core";
import { infoRunResultFixture } from "@wayford/core/fixtures";
import { expect, test } from "vitest";
import { pathOf, SCOUT_PROFILE } from "./scout.js";

test("Scout's profile is full vision: no threshold, no cap, every pattern known, no dice", () => {
  const profile = Profile.parse(SCOUT_PROFILE);

  // Thresholds, caps and unknown patterns: every switch the filter has.
  expect(constraintCount(profile)).toBe(0);
  // B1, B2 and B4, the three dice a profile can switch on, which `constraintCount` does not count.
  expect(profile.behaviour.doubleClick).toBeUndefined();
  expect(profile.behaviour.scrollWhenStuck).toBeUndefined();
  expect(profile.behaviour.misclick).toBeUndefined();
});

test("pathOf skips a shown step, and takes reachedUrl from its urlBefore", () => {
  // The info run: the click on Deliveries from home, then the step that showed the arrival on the
  // page that click left. That step ran nothing, so the path is the click alone.
  expect(pathOf(infoRunResultFixture)).toStrictEqual({
    steps: [
      {
        url: "http://localhost:5174/",
        action: "click",
        key: "banner/navigation:Main//link:Deliveries",
      },
    ],
    reachedUrl: "http://localhost:5174/deliveries",
  });

  // The page reached is the one the value was shown on, not where the click said it landed: on a
  // page that moved on after the click landed, the two differ.
  const [click, shown] = infoRunResultFixture.steps as [CompleteRunStep, ShownRunStep];
  const movedOn = RunResult.parse({
    ...infoRunResultFixture,
    steps: [{ ...click, urlAfter: "http://localhost:5174/track" }, shown],
  });
  expect(pathOf(movedOn).reachedUrl).toBe(shown.urlBefore);
});
