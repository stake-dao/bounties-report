import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchLastProposalsIds,
  getLastClosedProposals,
  getProposal,
} from "../../utils/snapshot";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("graphql-request", async (importOriginal) => ({
  ...await importOriginal<typeof import("graphql-request")>(),
  default: request,
}));

const BOT = "0x0657C6bEe67Bb96fae96733D083DAADE0cb5a179";
const ATTACKER = "0x000000000000000000000000000000000000dEaD";
const SPACE = {
  id: "sdfxn.eth",
  admins: [] as string[],
  members: [BOT],
};

function proposal(id: string, author: string, created: number) {
  return {
    id,
    title: "Gauge vote FXN - test",
    author,
    created,
    start: created,
    end: created + 604800,
    state: "closed",
    space: SPACE,
  };
}

const legitimate = proposal("legitimate", BOT, 100);
const malicious = proposal("malicious", ATTACKER, 200);

describe("Snapshot proposal author trust", () => {
  beforeEach(() => request.mockReset());

  it("selects the trusted proposal instead of a newer non-member proposal", async () => {
    request.mockResolvedValueOnce({ proposals: [malicious, legitimate] });

    const ids = await fetchLastProposalsIds([SPACE.id], 1000, "*Gauge vote.*$");

    expect(ids[SPACE.id]).toBe("legitimate");
  });

  it("removes non-member proposals from the closed-proposal history", async () => {
    const older = proposal("older", BOT, 50);
    request.mockResolvedValueOnce({ proposals: [malicious, legitimate, older] });

    const proposals = await getLastClosedProposals(SPACE.id, 2);

    expect(proposals.map((p) => p.id)).toEqual(["legitimate", "older"]);
  });

  it("rejects a direct proposal load whose author is not an admin or member", async () => {
    request.mockResolvedValueOnce({ proposal: malicious });

    await expect(getProposal("malicious")).rejects.toThrow(
      "Untrusted proposal author",
    );
  });
});
