import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyRootStatus, resolveDelegatorPublication } from "../../helpers/verifyOnchainRoot";
import { generateMerkleTree } from "../../shared/merkle/generateMerkleTree";

const ZERO_ROOT = "0x0000000000000000000000000000000000000000000000000000000000000000";
const SOURCE_ROOT = "0x1111111111111111111111111111111111111111111111111111111111111111";
const OLD_ROOT = "0x2222222222222222222222222222222222222222222222222222222222222222";

describe("delegator publication", () => {
  const period = 1798675200; // Thursday before Tuesday 5 January 2027
  const next = period + 604800;
  const account = "0x0000000000000000000000000000000000000001";
  const token = "0x0000000000000000000000000000000000000002";
  let reports: string;

  beforeEach(() => { reports = mkdtempSync(path.join(tmpdir(), "delegator-publish-")); });
  afterEach(() => rmSync(reports, { recursive: true, force: true }));

  function save(week: number, amount: string) {
    const source = path.join(reports, String(week), "vlCVX/merkle_data_delegators.json");
    const data = generateMerkleTree({ [account]: { [token]: amount } });
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, JSON.stringify(data));
    return { source, data };
  }

  it("keeps Tuesday's proofs and APR period across Thursday, even with a newer candidate", () => {
    const { source, data } = save(period, "125");
    const expected = { source, period, skip: false };
    expect(resolveDelegatorPublication(data.merkleRoot, period, reports)).toEqual(expected);
    expect(resolveDelegatorPublication(data.merkleRoot, next, reports)).toEqual(expected);
    const newer = save(next, "200");
    const latest = path.join(reports, "latest/vlCVX/vlcvx_merkle_delegators.json");
    mkdirSync(path.dirname(latest), { recursive: true });
    copyFileSync(newer.source, latest);
    expect(resolveDelegatorPublication(data.merkleRoot, next, reports)).toEqual(expected);
    copyFileSync(source, latest);
    expect(resolveDelegatorPublication(data.merkleRoot, next, reports).skip).toBe(true);
  });

  it("fails instead of reporting success on missing or unclaimable proofs", () => {
    const { source, data } = save(period, "125");
    expect(() => resolveDelegatorPublication(OLD_ROOT, next, reports)).toThrow(/No delegator proofs/);
    data.claims[account].tokens[token].proof = [OLD_ROOT];
    writeFileSync(source, JSON.stringify(data));
    expect(() => resolveDelegatorPublication(data.merkleRoot, next, reports)).toThrow(/Invalid delegator proofs/);
  });
});

describe("classifyRootStatus", () => {
  it("allows publish when matching pending root timelock has expired", () => {
    const result = classifyRootStatus({
      source: SOURCE_ROOT,
      onchain: OLD_ROOT,
      pendingRoot: SOURCE_ROOT,
      pendingValidAt: 1_000n,
      now: 1_001,
    });

    expect(result.status).toBe("READY");
    expect(result.reason).toContain("acceptRoot() callable");
  });

  it("skips publish while matching pending root is still timelocked", () => {
    const result = classifyRootStatus({
      source: SOURCE_ROOT,
      onchain: OLD_ROOT,
      pendingRoot: SOURCE_ROOT,
      pendingValidAt: 1_001n,
      now: 1_000,
    });

    expect(result.status).toBe("PENDING");
  });

  it("allows publish when on-chain root already matches source", () => {
    const result = classifyRootStatus({
      source: SOURCE_ROOT,
      onchain: SOURCE_ROOT,
      pendingRoot: ZERO_ROOT,
      pendingValidAt: 0n,
      now: 1_000,
    });

    expect(result.status).toBe("OK");
  });

  it("waits (noop) when no pending root has been submitted yet", () => {
    const result = classifyRootStatus({
      source: SOURCE_ROOT,
      onchain: OLD_ROOT,
      pendingRoot: ZERO_ROOT,
      pendingValidAt: 0n,
      now: 1_000,
    });

    expect(result.status).toBe("WAITING");
    expect(result.reason).toContain("set-root has not been called");
  });

  it("blocks publish when pending root is present but does not match source", () => {
    const result = classifyRootStatus({
      source: SOURCE_ROOT,
      onchain: OLD_ROOT,
      pendingRoot: OLD_ROOT,
      pendingValidAt: 0n,
      now: 1_000,
    });

    expect(result.status).toBe("BLOCK");
  });
});
