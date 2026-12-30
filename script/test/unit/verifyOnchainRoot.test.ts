import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifyRootStatus,
  needsAction,
  resolveDelegatorPublication,
  resolveVoterPublication,
} from "../../helpers/verifyOnchainRoot";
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
    expect(() => resolveDelegatorPublication(OLD_ROOT, next, reports)).toThrow(/No proofs match active delegators root/);
    data.claims[account].tokens[token].proof = [OLD_ROOT];
    writeFileSync(source, JSON.stringify(data));
    expect(() => resolveDelegatorPublication(data.merkleRoot, next, reports)).toThrow(/Invalid proofs/);
  });
});

describe("voter publication", () => {
  const period = 1798675200;
  const next = period + 604800;
  const account = "0x0000000000000000000000000000000000000001";
  const token = "0x0000000000000000000000000000000000000002";
  const now = 1_000_000;
  let reports: string;

  beforeEach(() => { reports = mkdtempSync(path.join(tmpdir(), "voter-publish-")); });
  afterEach(() => rmSync(reports, { recursive: true, force: true }));

  const name = (chainId: number) => (chainId === 1 ? "vlcvx_merkle.json" : `vlcvx_merkle_${chainId}.json`);

  function save(week: number | "latest", chainId: number, amount: string) {
    const file = path.join(reports, String(week), "vlCVX", name(chainId));
    const data = generateMerkleTree({ [account]: { [token]: amount } });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
    return { file, root: data.merkleRoot };
  }

  const active = (root: string) => ({ onchain: root, pendingRoot: ZERO_ROOT, pendingValidAt: 0n, now });
  const pending = (root: string, next: string, validAt: number) =>
    ({ onchain: root, pendingRoot: next, pendingValidAt: BigInt(validAt), now });

  it("keeps a chain's active list published until its new root is accepted", () => {
    const old = save(period, 8453, "100");
    save("latest", 8453, "100");
    const fresh = save(next, 8453, "150");

    const unaccepted = resolveVoterPublication(8453, pending(old.root, fresh.root, now - 1), next, reports);
    expect(unaccepted.source).toBeUndefined();
    expect(unaccepted.status).toBe("READY");

    const accepted = resolveVoterPublication(8453, active(fresh.root), next, reports);
    expect(accepted.source).toBe(fresh.file);
    expect(accepted.status).toBe("OK");
  });

  it("publishes each chain on its own root, whatever the other chains hold", () => {
    const base = { old: save(period, 8453, "10"), fresh: save(next, 8453, "20") };
    const mainnet = { old: save(period, 1, "100"), fresh: save(next, 1, "200") };
    save("latest", 8453, "10");
    save("latest", 1, "100");

    expect(resolveVoterPublication(1, active(mainnet.fresh.root), next, reports).source).toBe(mainnet.fresh.file);
    expect(resolveVoterPublication(8453, active(base.old.root), next, reports).source).toBeUndefined();

    save("latest", 1, "200");
    expect(resolveVoterPublication(1, active(mainnet.fresh.root), next, reports).source).toBeUndefined();
    expect(resolveVoterPublication(8453, active(base.fresh.root), next, reports).source).toBe(base.fresh.file);
  });

  it("publishes a list accepted after its own period ended", () => {
    save("latest", 8453, "100");
    const late = save(period, 8453, "150");
    save(next, 8453, "175");
    expect(resolveVoterPublication(8453, active(late.root), next, reports).source).toBe(late.file);
  });

  it("refuses an active root that no stored list proves", () => {
    save(next, 8453, "150");
    expect(() => resolveVoterPublication(8453, active(OLD_ROOT), next, reports)).toThrow(/No proofs match active voters root/);
  });

  it("asks for action on a late root, not on one that is still on schedule", () => {
    expect(needsAction(8453, "READY", false)).toBe(true);
    expect(needsAction(1, "BLOCK", false)).toBe(true);
    expect(needsAction(8453, "WAITING", true)).toBe(true);
    // Side chains go first: Ethereum still has time while its own root is not submitted.
    expect(needsAction(8453, "WAITING", false)).toBe(false);
    expect(needsAction(1, "WAITING", false)).toBe(false);
    expect(needsAction(8453, "PENDING", true)).toBe(false);
    expect(needsAction(8453, "OK", true)).toBe(false);
  });
});

describe("classifyRootStatus", () => {
  it("reports a matching pending root that nobody accepted after its timelock", () => {
    const result = classifyRootStatus({
      source: SOURCE_ROOT,
      onchain: OLD_ROOT,
      pendingRoot: SOURCE_ROOT,
      pendingValidAt: 1_000n,
      now: 1_001,
    });

    expect(result.status).toBe("READY");
    expect(result.reason).toContain("acceptRoot() has not been called");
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
