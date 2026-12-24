import { describe, expect, it } from "vitest";
import { buildJobResult, capture, exportIdentity } from "../../helpers/distributionIdentity";

const epoch = 1793836800;
const revision = "b".repeat(40);
const root = `0x${"1a".repeat(32)}`;
const token = "0x0000000000000000000000000000000000000001";
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("distribution identity", () => {
  it("binds the verified bytes across commit/rebase instead of trusting latest main", () => {
    const original = bytes({ merkleRoot: root, claims: { a: "one" } });
    const snapshot = capture("vlcvx-delegators", epoch, () => original);
    expect(exportIdentity(snapshot, revision, () => original)).toEqual({ ...snapshot, revision });
    const changed = bytes({ merkleRoot: root, claims: { a: "two" } });
    expect(() => exportIdentity(snapshot, revision, () => changed)).toThrow(/changed after verification/);
    expect(() => exportIdentity(snapshot, "main", () => original)).toThrow(/immutable/);
  });

  it("binds both sdToken liabilities and claims, requiring post-freeze verification for submit", () => {
    let distribution = { period: epoch, tokens: [{ address: token, root }], verified: false, postFreeze: false };
    let claims = bytes([{ old: "claims" }]);
    const read = (path: string) => path.endsWith("merkle.json") ? claims : bytes(distribution);
    expect(capture("sdtokens-check", epoch, read).roots).toEqual({ [token]: root });
    expect(() => capture("sdtokens-submit", epoch, read)).toThrow(/post-freeze/);
    distribution = { ...distribution, verified: true, postFreeze: true };
    const snapshot = capture("sdtokens-submit", epoch, read);
    claims = bytes([{ new: "claims" }]);
    expect(() => exportIdentity(snapshot, revision, read)).toThrow(/changed after verification/);
    expect(() => capture("sdtokens-check", epoch + 604800, read)).toThrow(/epoch mismatch/);
  });

  it("produces the submit job result for a sdtokens-submit identity with commitHash and period", () => {
    const distribution = { period: epoch, tokens: [{ address: token, root }], verified: true, postFreeze: true };
    const read = (path: string) => path.endsWith("merkle.json") ? bytes([{ claims: "frozen" }]) : bytes(distribution);
    const snapshot = capture("sdtokens-submit", epoch, read);
    const identity = exportIdentity(snapshot, revision, read);
    expect(buildJobResult(identity, revision)).toEqual({
      status: "executed",
      commitHash: revision,
      period: epoch,
      outputs: { identity: JSON.stringify(identity) },
    });
    expect(buildJobResult(identity, revision).commitHash).toMatch(/^[\da-f]{40}$/);
    expect(Number.isInteger(buildJobResult(identity, revision).period)).toBe(true);
    expect(() => buildJobResult(identity, "c".repeat(40))).toThrow(/immutable/);
    const changed = (path: string) => path.endsWith("merkle.json") ? bytes([{ claims: "changed" }]) : bytes(distribution);
    expect(() => exportIdentity(snapshot, revision, changed)).toThrow(/changed after verification/);
    const changedList = (path: string) => path.endsWith("merkle.json") ? bytes([{ claims: "frozen" }]) : bytes({ ...distribution, tokens: [{ address: token, root: `0x${"33".repeat(32)}` }] });
    expect(() => exportIdentity(snapshot, revision, changedList)).toThrow(/changed after verification/);
  });

  it("never turns a check draft into a submit job result", () => {
    const distribution = { period: epoch, tokens: [{ address: token, root }], verified: false, postFreeze: false };
    const read = (path: string) => path.endsWith("merkle.json") ? bytes([]) : bytes(distribution);
    const draft = capture("sdtokens-check", epoch, read);
    expect(() => buildJobResult(exportIdentity(draft, revision, read), revision)).toThrow(/post-freeze identity/);
  });
});
