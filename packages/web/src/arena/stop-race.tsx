/**
 * Stop race (#6): the button that stops a race, the confirmation it opens, and the lines that tell
 * of a stop on a screen with no lanes. A stop ends every run of the race (`cancelRace` in
 * `api/races.ts`): a run under way stops after its current step, and keeps the steps it took, and a
 * run still waiting for a slot never starts. A stopped run is no result, so it counts nowhere.
 *
 * The confirmation is Radix's `AlertDialog`: the settings dialog's `Dialog` with
 * `role="alertdialog"`, from the same `radix-ui`, drawn with the settings dialog's own overlay and
 * box classes (`components/settings-dialog.tsx`), which hold no animation. It opens on "Keep
 * running", Esc and "Keep running" close it and send nothing, and a click outside does nothing.
 * The trigger is outlined, as New race is: quiet, never the view's ink primary and never fault,
 * since stopping is a person's choice, not the tool failing. Inside, "Stop race" is the dialog's
 * one ink primary.
 *
 * A static render draws no portal, so the confirmation's words are `StopRaceBody`, a view of its
 * props alone, which a test reads; the dialog's focus and keys are the browser test's.
 */
import { AlertDialog } from "radix-ui";
import { type RefObject, useRef } from "react";
import { DIALOG_CONTENT, DIALOG_OVERLAY } from "#components/settings-dialog";
import { Button } from "#components/ui/button";
import type { RaceStop } from "../api/races.js";
import { count } from "../components/outcome-words.js";

/** How many runs a stop ends under way and how many it drops unstarted, when the screen can tell. */
type Counts = {
  /** The runs already under way; undefined on a screen that follows no stream. */
  running?: number | undefined;
  /** The runs still waiting for a slot; undefined on a screen that follows no stream. */
  waiting?: number | undefined;
};

/**
 * The confirmation's words, a view of its props alone: what a stop does to the runs under way and
 * to the runs still waiting for a slot, in that order, then that a stopped run never counts. With
 * counts, as the lanes give them, each sentence names its own, and one whose count is 0 is left
 * out: on the Race screen, most stops find no run waiting. Without, as on a screen that follows no
 * stream, each says it of runs in general.
 */
export function StopRaceBody({ running, waiting }: Counts) {
  const underWay =
    running === undefined
      ? "Runs under way stop after their current step, and keep the steps they took."
      : running === 0
        ? undefined
        : running === 1
          ? "1 run under way stops after its current step, and keeps the steps it took."
          : `${count(running, "run")} under way stop after their current step, and keep the steps they took.`;
  const queued =
    waiting === 0
      ? undefined
      : `${waiting === undefined ? "Runs" : count(waiting, "run")} still waiting for a slot won't start.`;
  return [underWay, queued, "A stopped run never counts toward results."]
    .filter((sentence) => sentence !== undefined)
    .join(" ");
}

/**
 * "Stop race" and the confirmation it opens, with `running` and `waiting` as its counts if the
 * screen has them. "Stop race" in the dialog calls `onConfirm`; "Keep running" and Esc call
 * nothing. While `pending`, the trigger reads "Stopping…" and cannot be pressed.
 *
 * Closed by "Keep running" or Esc, the dialog hands focus back to the trigger, as Radix does.
 * Closed by "Stop race", it hands focus to `returnFocusTo`'s element, when the screen names one:
 * the trigger cannot take focus while the stop is pending, and is gone once the race is over, so
 * focus would fall to the page's body.
 */
export function StopRace({
  running,
  waiting,
  pending,
  onConfirm,
  returnFocusTo,
}: Counts & {
  pending: boolean;
  onConfirm: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  // Set by the dialog's "Stop race", and read once the dialog has closed.
  const confirmed = useRef(false);
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger asChild>
        <Button type="button" variant="outline" disabled={pending}>
          {pending ? "Stopping…" : "Stop race"}
        </Button>
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={DIALOG_OVERLAY} />
        <AlertDialog.Content
          className={DIALOG_CONTENT}
          onCloseAutoFocus={(event) => {
            const target = confirmed.current ? returnFocusTo?.current : undefined;
            confirmed.current = false;
            if (!target) return;
            // Radix would focus the trigger, which cannot take it now.
            event.preventDefault();
            target.focus();
          }}
        >
          <AlertDialog.Title className="title text-ink">Stop this race?</AlertDialog.Title>
          <AlertDialog.Description className="body text-pretty text-ink-2">
            <StopRaceBody running={running} waiting={waiting} />
          </AlertDialog.Description>
          <div className="flex justify-end gap-(--space-2)">
            {/* The dialog opens on it: `AlertDialog` focuses its Cancel. */}
            <AlertDialog.Cancel asChild>
              <Button type="button" variant="outline">
                Keep running
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button
                type="button"
                onClick={() => {
                  confirmed.current = true;
                  onConfirm();
                }}
              >
                Stop race
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/**
 * What a screen with no lanes (`TooManyToFollow`) says of a race whose record names a stop: the
 * `dequeued` runs it dropped never started, when it dropped any, and the runs under way stop after
 * their current step. The record names no run under way, since each keeps its own record, so the
 * line counts none.
 */
export function stopRecordLine(dequeued: number): string {
  return dequeued === 0
    ? "Stopped: the runs under way stop after their current step."
    : `Stopped: ${count(dequeued, "run")} never started, and the runs under way stop after their current step.`;
}

/**
 * What a screen with no lanes says once io answered its stop: how many runs under way stop after
 * their current step, then how many waiting for a slot won't start, each only when io counted any.
 * With neither, that nothing was left to stop. That is true of both answers that stop no run: the
 * 202 on a race whose runs had all ended or were already stopping or closing out, and the 200 on a
 * race that finished meanwhile.
 */
export function stopAnswerLine({ stopped, dequeued }: RaceStop): string {
  const clauses = [
    stopped === 0
      ? undefined
      : stopped === 1
        ? "1 run under way stops after its current step"
        : `${count(stopped, "run")} under way stop after their current step`,
    dequeued === 0 ? undefined : `${count(dequeued, "run")} waiting for a slot won't start`,
  ].filter((clause) => clause !== undefined);
  return clauses.length === 0
    ? "Nothing was left to stop: every run had ended or was already stopping."
    : `Stopped: ${clauses.join(", and ")}.`;
}

/**
 * The fault line for a stop io did not confirm, `message` its reason. It claims nothing about what
 * still runs: io may have dropped the runs and failed only to record the stop.
 */
export function stopFaultLine(message: string): string {
  return `io did not confirm the stop: ${message}. Open the race again to see where it stands.`;
}
