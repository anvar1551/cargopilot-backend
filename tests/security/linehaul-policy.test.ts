import {
  configuredTripLimits,
  validateRoute,
  validateDepartureTime,
  stopBlockers,
  completionBlockers,
  TripParcel,
} from "../../src/modules/linehaul-core/policy";
const cargo = (v: Partial<TripParcel> = {}): TripParcel => ({
  id: "entry",
  parcelId: "parcel",
  orderId: "order",
  loadSequence: 1,
  unloadSequence: 3,
  unloadWarehouseId: "destination",
  holderMembershipId: "driver",
  warehouseId: null,
  pendingOfferId: null,
  dispatchHeld: false,
  loadConfirmed: true,
  ...v,
});
it("separates accepted unloading cargo holds from truck responsibility and case resolution", () => {
  const accepted = cargo({
    unloadSequence: 2,
    unloadWarehouseId: "hub",
    holderMembershipId: null,
    warehouseId: "hub",
    unloadConfirmed: true,
    dispatchHeld: true,
  });
  expect(stopBlockers([accepted], 2, "driver", "hub", false)).toEqual([]);
  expect(completionBlockers([accepted], 3, "driver", true, false)).toEqual([]);
  expect(accepted.dispatchHeld).toBe(true);
  expect(
    stopBlockers([cargo({ dispatchHeld: true })], 2, "driver", "hub", false),
  ).toEqual([
    {
      parcelId: "parcel",
      reason: "Cargo remaining with the driver has an active hold",
    },
  ]);
});
it("keeps missing cargo, pending handovers, wrong holders and execution discrepancies blocking", () => {
  for (const p of [
    cargo({ pendingOfferId: "pending", unloadSequence: 2 }),
    cargo({ holderMembershipId: "other" }),
    cargo({ holderMembershipId: null, warehouseId: "origin" }),
  ])
    expect(stopBlockers([p], 2, "driver", "hub", false)).not.toHaveLength(0);
  expect(
    completionBlockers(
      [
        cargo({
          warehouseId: "destination",
          unloadConfirmed: true,
          holderMembershipId: null,
          dispatchHeld: true,
        }),
      ],
      3,
      "driver",
      true,
      false,
    ),
  ).toEqual([]);
  expect(completionBlockers([], 3, "driver", false, false)).not.toHaveLength(0);
  expect(completionBlockers([], 3, "driver", true, true)).not.toHaveLength(0);
});
it("separates future collections from current stop work and requires current collections explicitly", () => {
  expect(
    stopBlockers(
      [
        cargo({
          loadSequence: 3,
          unloadSequence: 4,
          holderMembershipId: null,
          warehouseId: "future",
        }),
      ],
      2,
      "driver",
      "hub",
      false,
    ),
  ).toEqual([]);
  expect(
    stopBlockers(
      [
        cargo({
          loadSequence: 2,
          holderMembershipId: null,
          warehouseId: "hub",
        }),
      ],
      2,
      "driver",
      "hub",
      false,
    ),
  ).not.toHaveLength(0);
});
it("snapshots validated tested limits rather than invalidating published trips after configuration changes", () => {
  const snapshot = configuredTripLimits({} as NodeJS.ProcessEnv);
  expect(snapshot).toEqual({ stops: 20, orders: 25, parcels: 250 });
  expect(
    configuredTripLimits({
      CARGOPILOT_LINEHAUL_MAX_PARCELS: "10",
    } as NodeJS.ProcessEnv).parcels,
  ).toBe(10);
  validateRoute(
    ["a", "b"],
    Array.from({ length: 11 }, (_, i) => ({
      parcelId: String(i),
      orderId: "order",
      loadSequence: 1,
      unloadSequence: 2,
    })),
    snapshot,
  );
  for (const value of ["0", "251", "NaN", "1.5"])
    expect(() =>
      configuredTripLimits({
        CARGOPILOT_LINEHAUL_MAX_PARCELS: value,
      } as NodeJS.ProcessEnv),
    ).toThrow();
});
it("rejects backward, duplicate, invalid and over-limit manifest entries", () => {
  const e = { parcelId: "p", orderId: "o", loadSequence: 1, unloadSequence: 2 },
    limits = configuredTripLimits({} as NodeJS.ProcessEnv);
  validateRoute(["a", "b"], [e], limits);
  for (const entries of [
    [e, e],
    [{ ...e, loadSequence: 2 }],
    [{ ...e, unloadSequence: 3 }],
    [{ ...e, loadSequence: 0 }],
  ])
    expect(() => validateRoute(["a", "b"], entries, limits)).toThrow();
  expect(() => validateRoute(Array(21).fill("a"), [e], limits)).toThrow();
  expect(() =>
    validateRoute(
      ["a", "b"],
      Array.from({ length: 251 }, (_, i) => ({ ...e, parcelId: String(i) })),
      limits,
    ),
  ).toThrow();
});
it("requires a real named timezone and explicit offset rather than server-local time interpretation", () => {
  validateDepartureTime("2026-10-22T18:00:00+05:00", "Asia/Tashkent");
  expect(() =>
    validateDepartureTime("2026-10-22T18:00", "Asia/Tashkent"),
  ).toThrow();
  expect(() =>
    validateDepartureTime("2026-10-22T18:00Z", "Invented/Zone"),
  ).toThrow();
});

it("never infers a trip unload receipt from warehouse location alone", () => {
  expect(
    completionBlockers(
      [cargo({ warehouseId: "destination", holderMembershipId: null })],
      3,
      "driver",
      true,
      false,
    ),
  ).not.toHaveLength(0);
});
