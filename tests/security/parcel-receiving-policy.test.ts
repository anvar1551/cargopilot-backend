import {
  canonicalHash,
  escalationStages,
  receiptPartition,
  requireExactSubset,
} from "../../src/modules/orders-core/receiving/policy";
it("partitions exact accepted, missing and present damaged identities independently", () => {
  expect(
    receiptPartition(["a", "b", "c", "d"], ["a", "b"], ["a", "b", "c"], ["c"]),
  ).toEqual({ accepted: ["a", "b"], missing: ["d"], awaitingReview: ["c"] });
  expect(() => receiptPartition(["a", "b"], ["a"], ["b"], [])).toThrow();
  expect(() => receiptPartition(["a", "b"], ["a"], ["a", "b"], [])).toThrow();
  expect(() => requireExactSubset(["a", "a"], ["a"])).toThrow();
  expect(() => requireExactSubset(["foreign"], ["a"])).toThrow();
});
it("recovers overdue stages after restart and retains earliest overdue history despite new follow-up", () => {
  const due = new Date("2026-10-21T10:00:00Z");
  expect(
    escalationStages(due, due, null, new Date("2026-10-21T09:59:00Z")),
  ).toEqual([]);
  expect(
    escalationStages(due, due, null, new Date("2026-10-21T10:00:00Z")),
  ).toEqual(["due"]);
  expect(
    escalationStages(
      due,
      new Date("2026-10-28T10:00:00Z"),
      due,
      new Date("2026-10-23T10:31:00Z"),
    ),
  ).toEqual(["due", "escalated", "reminder:2"]);
});
it("operation fingerprints bind exact parcel identities, content and expected versions", () => {
  expect(canonicalHash({ b: 2, a: 1 })).toBe(canonicalHash({ a: 1, b: 2 }));
  expect(canonicalHash({ version: 1, ids: ["a"] })).not.toBe(
    canonicalHash({ version: 1, ids: ["b"] }),
  );
  expect(canonicalHash({ version: 1 })).not.toBe(canonicalHash({ version: 2 }));
});
