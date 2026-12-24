import { beforeEach, describe, expect, it, vi } from "vitest";
import { SDCRV_SPACE } from "../../utils/constants";
import { getVoters } from "../../utils/snapshot";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("graphql-request", async (importOriginal) => ({
  ...await importOriginal<typeof import("graphql-request")>(),
  default: request,
}));

describe("sdCRV direct ballots", () => {
  beforeEach(() => { request.mockReset(); });

  it("reads positive and zero-VP ballots together across full, tied pages", async () => {
    // The boundary moves, then stays in one second for a whole page, then moves again.
    const rows = Array.from({ length: 3300 }, (_, i) => ({
      id: String(i), voter: "0x" + i.toString(16).padStart(40, "0"), created: i < 10 ? 30 : i < 2250 ? 20 : 10,
      vp: i % 2 === 0 ? 0 : 1.5,
    }));
    request.mockImplementation(async (_url, _query, { where, skip }) => {
      expect(where).toEqual({ proposal: "p", space: SDCRV_SPACE, created_lte: where.created_lte });
      return { votes: rows.filter(v => where.created_lte === undefined || v.created <= where.created_lte)
        .slice(skip, skip + 1000) };
    });

    expect(await getVoters("p", SDCRV_SPACE)).toEqual(rows);
    expect(request.mock.calls.map(([, , { where, skip }]) => [where.created_lte, skip]))
      .toEqual([[undefined, 0], [20, 990], [20, 1990], [10, 750]]);
  });

  it("rejects a repeated ballot rather than distributing with a partial list", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), voter: String(i), created: 12, vp: 0 }));
    request.mockResolvedValueOnce({ votes: rows }).mockResolvedValueOnce({ votes: [{ ...rows[0], voter: "new" }] });
    await expect(getVoters("p", SDCRV_SPACE)).rejects.toThrow("repeated sdCRV ballot");
  });

  it("rejects two accepted ballots for the same wallet even if their IDs differ", async () => {
    request.mockResolvedValueOnce({ votes: [
      { id: "1", voter: "0xAB", created: 12, vp: 0 }, { id: "2", voter: "0xab", created: 10, vp: 7 },
    ] });
    await expect(getVoters("p", SDCRV_SPACE)).rejects.toThrow("repeated sdCRV ballot");
  });

  it.each([-1, NaN, Infinity, null])("rejects invalid Hub voting power %s", async (vp) => {
    request.mockResolvedValueOnce({ votes: [{ id: "1", voter: "0xab", created: 10, vp }] });
    await expect(getVoters("p", SDCRV_SPACE)).rejects.toThrow("Invalid sdCRV ballot voting power");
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
