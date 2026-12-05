jest.mock("../../src/config/prismaClient", () => ({
  __esModule: true,
  default: {},
}));
import {
  performanceInput,
  performanceInterval,
  encodePerformanceCursor,
  decodePerformanceCursor,
  exactReportCount,
} from "../../src/modules/reporting-core/performance";
describe("Performance request and calendar contract", () => {
  it("bounds dates, strict inputs, search and pagination", () => {
    expect(
      performanceInput.safeParse({ from: "2026-02-30", to: "2026-03-01" })
        .success,
    ).toBe(false);
    expect(performanceInput.safeParse({ limit: 101 }).success).toBe(false);
    expect(performanceInput.safeParse({ unexpected: true }).success).toBe(
      false,
    );
    expect(() =>
      performanceInterval("2026-01-01", "2026-04-01", "UTC"),
    ).toThrow();
    expect(() =>
      performanceInterval("2026-03-02", "2026-03-01", "UTC"),
    ).toThrow();
    expect(performanceInterval("2026-01-01", "2026-03-31", "UTC").days).toBe(
      90,
    );
  });
  it("uses actual 23/25 hour local days", () => {
    for (const [day, hours] of [
      ["2026-03-29", 23],
      ["2026-10-25", 25],
    ] as const) {
      const i = performanceInterval(day, day, "Europe/Berlin");
      expect((+i.end - +i.start) / 3600000).toBe(hours);
    }
  });
  it("rejects altered or changed-context cursors and unsafe counts", () => {
    const previous = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "disposable-unit-only";
    try {
      const id = "11111111-1111-4111-8111-111111111111",
        c = encodePerformanceCursor("exact-basis", id);
      expect(decodePerformanceCursor(c, "exact-basis")).toBe(id);
      expect(() => decodePerformanceCursor(c, "other-scope")).toThrow();
      expect(() => decodePerformanceCursor(c + "x", "exact-basis")).toThrow();
      expect(() => exactReportCount(9007199254740992n)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previous;
    }
  });
});
