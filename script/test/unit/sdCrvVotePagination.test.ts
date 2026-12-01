import { beforeEach, describe, expect, it, vi } from "vitest";
import { SDCRV_SPACE } from "../../utils/constants";
import { getSdCrvBallots, getVoters } from "../../utils/snapshot";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("graphql-request", async (importOriginal) => ({
  ...await importOriginal<typeof import("graphql-request")>(),
  default: request,
}));

describe("sdCRV direct ballots", () => {
  beforeEach(() => { request.mockReset(); });

  it.each(["positive", "zero"] as const)("reads every %s ballot across full, tied pages", async (power) => {
    // The boundary moves, then stays in one second for a whole page, then moves again.
    const rows = Array.from({ length: 3300 }, (_, i) => ({
      id: String(i), voter: "0x" + i.toString(16).padStart(40, "0"), created: i < 10 ? 30 : i < 2250 ? 20 : 10,
    }));
    request.mockImplementation(async (_url, _query, { where, skip }) => {
      expect(where).toMatchObject({
        proposal: "p", space: SDCRV_SPACE, ...(power === "zero" ? { vp: 0 } : { vp_gt: 0 }),
      });
      return { votes: rows.filter(v => where.created_lte === undefined || v.created <= where.created_lte)
        .slice(skip, skip + 1000) };
    });

    const result = power === "positive" ? await getVoters("p", SDCRV_SPACE) : await getSdCrvBallots("p", "zero");
    expect(result).toEqual(rows);
    expect(request.mock.calls.map(([, , { where, skip }]) => [where.created_lte, skip]))
      .toEqual([[undefined, 0], [20, 990], [20, 1990], [10, 750]]);
  });

  it("rejects a repeated ballot rather than distributing with a partial list", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), voter: String(i), created: 12 }));
    request.mockResolvedValueOnce({ votes: rows }).mockResolvedValueOnce({ votes: [rows[0]] });
    await expect(getVoters("p", SDCRV_SPACE)).rejects.toThrow("repeated sdCRV ballot");
  });

  it("rejects two accepted ballots for the same wallet even if their IDs differ", async () => {
    request.mockResolvedValueOnce({ votes: [
      { id: "1", voter: "0xAB", created: 12 }, { id: "2", voter: "0xab", created: 10 },
    ] });
    await expect(getVoters("p", SDCRV_SPACE)).rejects.toThrow("repeated sdCRV ballot");
  });

  it("leaves the query used outside sdCRV untouched", async () => {
    request.mockResolvedValueOnce({ votes: [{ created: 12 }] }).mockResolvedValueOnce({ votes: [] });
    expect(await getVoters("p", "sdfxn.eth")).toEqual([{ created: 12 }]);
    expect(request.mock.calls[0][1]).toContain("created_lt: $created");
    expect(request.mock.calls[1][2]).toEqual({
      proposal: "p", orderBy: "created", orderDirection: "desc", created: 12,
    });
  });
});
