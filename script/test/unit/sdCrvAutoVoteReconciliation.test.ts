import { describe, expect, it } from "vitest";
import { reconcileSdCrvAutoVote as reconcile, type SdCrvAutoVoteCandidate } from "../../utils/sdCrvAutoVoteReconciliation";

const address = (id: number) => "0x" + id.toString(16).padStart(40, "0");
const wallet = (id: number, vp: number, direct = false, gauge = 1): SdCrvAutoVoteCandidate =>
  ({ voter: address(id), vp, direct, totalWeight: 1, weightedChoices: [[gauge, 1]] });

describe("reconciling signed sdCRV gauge weights with individual payouts", () => {
  const normal = wallet(1, 7);
  const direct2 = wallet(2, 2, true);
  const direct3 = wallet(3, 3, true);
  const expected = [{ voter: normal.voter, choice: { 1: 7 }, vp: 7 }];

  it("allows the bot to have counted neither, one, or both direct ballots without ever paying them", () => {
    for (const signed of [7, 9, 10, 12]) {
      for (const rows of [[normal, direct2, direct3], [direct3, normal, direct2], [direct2, direct3, normal]]) {
        expect(reconcile({ 1: signed }, rows)).toEqual(expected);
      }
    }
    expect(reconcile({ 1: 2 }, [direct2])).toEqual([]);
  });

  it("accepts multiple explanations only if they pay the same people", () => {
    expect(reconcile({ 1: 10 }, [normal, direct3, wallet(4, 3, true)])).toEqual(expected);
    expect(() => reconcile({ 1: 7 }, [normal, wallet(2, 7)])).toThrow(/Ambiguous/);
    expect(() => reconcile({ 1: 7 }, [normal, wallet(2, 7, true)])).toThrow(/Ambiguous/);
    // Inside the rounding margin we still cannot invent a new paid recipient.
    expect(() => reconcile({ 1: 1000 }, [wallet(1, 1000), wallet(2, 2e-13)])).toThrow(/Ambiguous/);
  });

  it("tolerates floating arithmetic on both sides of the signed VP, including a reordering of the sum", () => {
    for (const vp of [999.9999999999998, 1000.0000000000002]) {
      expect(reconcile({ 1: 1000 }, [wallet(1, vp)])[0].vp).toBe(vp);
    }
    const fractions = [wallet(1, 0.1), wallet(2, 0.2), wallet(3, 0.3)];
    for (const order of [fractions, [...fractions].reverse()]) {
      expect(reconcile({ 1: 0.6 }, order)).toHaveLength(3);
    }
    expect(() => reconcile({ 1: 1000 }, [wallet(1, 999.99999)])).toThrow(/Cannot reconstruct/);
  });

  it("never moves positive contributions between gauges, even at extremely small VP", () => {
    expect(() => reconcile({ 1: 10 }, [wallet(1, 10, false, 2)])).toThrow(/Cannot reconstruct/);
    expect(() => reconcile({ 1: 10, 2: 1e-22 }, [wallet(1, 10)])).toThrow(/Cannot reconstruct/);
    const stray = { ...wallet(2, 1e-22), weightedChoices: [[2, 1]] as const };
    expect(reconcile({ 1: 7, 2: 0 }, [normal, stray])).toEqual(expected);
    expect(() => reconcile({ 1: 7 }, [normal, normal])).toThrow(/Duplicate/);
  });

  it("keeps all registered weights in the denominator when some gauges are missing from the proposal", () => {
    const partial = { ...wallet(1, 1000), totalWeight: 10_000, weightedChoices: [[1, 5000]] as const };
    expect(reconcile({ 1: 500 }, [partial])).toEqual([{ voter: partial.voter, choice: { 1: 500 }, vp: 500 }]);
    expect(() => reconcile({ 1: 1000 }, [partial])).toThrow(/Cannot reconstruct/);
  });

  it("agrees with exhaustive integer enumeration on two-gauge ballots", () => {
    // Independent oracle: sum every real subset and classify its paid addresses.
    // Include a split ballot, interchangeable voters and impossible targets.
    const split = { ...wallet(5, 6), totalWeight: 2, weightedChoices: [[1, 1], [2, 1]] as const };
    for (const directMask of [0, 3, 7, 21, 31]) {
      const rows = [wallet(1, 3), wallet(2, 3), wallet(3, 2, false, 2), wallet(4, 2, false, 2), split]
        .map((row, i) => ({ ...row, direct: !!(directMask & (1 << i)) }));
      const outcomes = new Map<string, Set<string>>();
      for (let mask = 1; mask < 1 << rows.length; mask++) {
        const amounts = [0, 0], paid = [];
        for (const [i, row] of rows.entries()) {
          if (!(mask & (1 << i))) continue;
          if (!row.direct) paid.push(row.voter);
          for (const [gauge, weight] of row.weightedChoices) amounts[gauge - 1] += row.vp * weight / row.totalWeight;
        }
        const key = amounts.join(",");
        if (!outcomes.has(key)) outcomes.set(key, new Set());
        outcomes.get(key)!.add(paid.join(","));
      }
      for (let a = 0; a <= 10; a++) for (let b = 0; b <= 7; b++) {
        if (!a && !b) continue;
        const options = outcomes.get([a,b].join(","));
        const run = () => reconcile({ 1: a, 2: b }, [...rows].reverse());
        if (!options) expect(run).toThrow(/Cannot reconstruct/);
        else if (options.size > 1) expect(run).toThrow(/Ambiguous/);
        else expect(options.has(run().map(row => row.voter).sort().join(","))).toBe(true);
      }
    }
  });
});
