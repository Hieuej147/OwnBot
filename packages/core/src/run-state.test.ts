import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { RUN_STATUSES, type RunStatus } from "@ownbot/contracts";
import {
  INITIAL_RUN_STATUSES,
  IllegalRunTransitionError,
  assertTransition,
  canTransition,
  transitionSources,
} from "./run-state.ts";

/** Enumerate legal transitions independently so the test does not reuse the implementation. */
const LEGAL = new Set([
  "queued->leased",
  "queued->cancelled",
  "leased->running",
  "leased->queued",
  "leased->cancelled",
  "running->waiting_input",
  "running->waiting_takeover",
  "running->completed",
  "running->failed",
  "running->cancelled",
  "running->leased",
  "waiting_input->queued",
  "waiting_input->leased",
  "waiting_input->completed",
  "waiting_input->cancelled",
  "waiting_takeover->queued",
  "waiting_takeover->leased",
  "waiting_takeover->cancelled",
  "failed->queued",
]);

const status = fc.constantFrom(...RUN_STATUSES);
const allPairs = RUN_STATUSES.flatMap((from) => RUN_STATUSES.map((to) => [from, to] as const));

describe("run state machine", () => {
  test("canTransition matches the architecture table on all 8×8 pairs", () => {
    expect(allPairs).toHaveLength(64);
    for (const [from, to] of allPairs) {
      expect(canTransition(from, to), `${from} -> ${to}`).toBe(LEGAL.has(`${from}->${to}`));
    }
  });

  test("property: assertTransition passes exactly the legal pairs", () => {
    fc.assert(
      fc.property(status, status, (from, to) => {
        if (LEGAL.has(`${from}->${to}`)) {
          expect(() => assertTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertTransition(from, to)).toThrow(IllegalRunTransitionError);
        }
      }),
    );
  });

  test("property: an illegal transition error carries from and to", () => {
    fc.assert(
      fc.property(status, status, (from, to) => {
        fc.pre(!LEGAL.has(`${from}->${to}`));
        let caught: unknown;
        try {
          assertTransition(from, to);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(IllegalRunTransitionError);
        const error = caught as IllegalRunTransitionError;
        expect(error.from).toBe(from);
        expect(error.to).toBe(to);
        expect(error.message).toBe(`illegal run transition ${from} -> ${to}`);
      }),
    );
  });

  test("property: a terminal status never leaves, except failed -> queued (retry)", () => {
    const terminal = fc.constantFrom<RunStatus>("completed", "failed", "cancelled");
    fc.assert(
      fc.property(terminal, status, (from, to) => {
        expect(canTransition(from, to)).toBe(from === "failed" && to === "queued");
      }),
    );
  });

  test("property: no status transitions to itself", () => {
    fc.assert(
      fc.property(status, (s) => {
        expect(canTransition(s, s)).toBe(false);
      }),
    );
  });

  test("property: transitionSources(to) is exactly the statuses that may reach to", () => {
    fc.assert(
      fc.property(status, (to) => {
        const expected = RUN_STATUSES.filter((from) => LEGAL.has(`${from}->${to}`));
        expect([...transitionSources(to)].sort()).toEqual([...expected].sort());
      }),
    );
  });

  test("failed is only reachable from running; completed also closes an interrupted run", () => {
    expect([...transitionSources("completed")].sort()).toEqual(["running", "waiting_input"]);
    expect(transitionSources("failed")).toEqual(["running"]);
    expect([...transitionSources("cancelled")].sort()).toEqual(
      ["leased", "queued", "running", "waiting_input", "waiting_takeover"].sort(),
    );
  });

  test("runs are created queued or running", () => {
    expect([...INITIAL_RUN_STATUSES]).toEqual(["queued", "running"]);
  });
});
