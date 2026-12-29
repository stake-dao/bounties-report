import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyRootStatus, verifySdFxsRoot } from "../../helpers/verifyOnchainRoot";
import { getClient } from "../../utils/getClients";
import octoberTree from "../../../bounties-reports/1791417600/sdTkns/sdtkns_merkle_252.json";

vi.mock("../../utils/getClients", () => ({ getClient: vi.fn() }));

const ZERO_ROOT = "0x0000000000000000000000000000000000000000000000000000000000000000";
const SOURCE_ROOT = "0x1111111111111111111111111111111111111111111111111111111111111111";
const OLD_ROOT = "0x2222222222222222222222222222222222222222222222222222222222222222";

describe("sdFXS publication gate", () => {
  let directory: string;
  let sourcePath: string;
  const client = {
    getChainId: vi.fn(),
    getBlockNumber: vi.fn(),
    readContract: vi.fn(),
  };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "sdfxs-publish-"));
    sourcePath = path.join(directory, "sdtkns_merkle_252.json");
    writeFileSync(sourcePath, JSON.stringify(octoberTree));
    client.getChainId.mockResolvedValue(252);
    client.getBlockNumber.mockResolvedValue(44_996_738n);
    client.readContract.mockResolvedValue(octoberTree.merkleRoot);
    vi.mocked(getClient).mockResolvedValue(client as any);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    vi.resetAllMocks();
  });

  it("allows the tree whose root is active on Fraxtal", async () => {
    await expect(verifySdFxsRoot(sourcePath)).resolves.toBeUndefined();
  });

  it.each([0n, 9_999_999_999n])("rejects an unaccepted pending root (validAt=%s)", async (validAt) => {
    client.readContract.mockImplementation(async ({ functionName }) =>
      functionName === "root" ? OLD_ROOT : [octoberTree.merkleRoot, ZERO_ROOT, validAt],
    );
    await expect(verifySdFxsRoot(sourcePath)).rejects.toThrow("not the active root");
  });

  it.each([ZERO_ROOT, "0x12", undefined, 123])("rejects invalid source root %s", async (merkleRoot) => {
    writeFileSync(sourcePath, JSON.stringify({ merkleRoot }));
    await expect(verifySdFxsRoot(sourcePath)).rejects.toThrow("Invalid sdFXS merkleRoot");
  });

  it("rejects a missing tree, wrong chain and failed RPC read", async () => {
    await expect(verifySdFxsRoot(path.join(directory, "missing.json"))).rejects.toThrow();
    client.getChainId.mockResolvedValue(1);
    await expect(verifySdFxsRoot(sourcePath)).rejects.toThrow("requires Fraxtal");
    client.getChainId.mockResolvedValue(252);
    client.readContract.mockRejectedValue(new Error("RPC unavailable"));
    await expect(verifySdFxsRoot(sourcePath)).rejects.toThrow("RPC unavailable");
  });

  it.each(["amount", "proof"])("rejects corrupt historical %s even with the active declared root", async (field) => {
    const tree = structuredClone(octoberTree);
    const token = Object.values(Object.values(tree.claims)[0].tokens)[0];
    if (field === "amount") token.amount = (BigInt(token.amount) + 1n).toString();
    else token.proof = [ZERO_ROOT];
    writeFileSync(sourcePath, JSON.stringify(tree));
    await expect(verifySdFxsRoot(sourcePath)).rejects.toThrow("Invalid sdFXS tree");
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
