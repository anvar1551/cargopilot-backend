/** Definitions only: no registration, role mutation or automatic access grants. */
export const HANDLING_PROFILES=Object.freeze({
 "handling-packer.v1":Object.freeze(["warehouse.container.read","warehouse.container.pack","warehouse.container.close"]),
 "handling-inspector.v1":Object.freeze(["warehouse.container.read","warehouse.container.inspect"]),
 "handling-asset-curator.v1":Object.freeze(["warehouse.container.read","warehouse.container.asset.manage"]),
});
export type HandlingProfile=keyof typeof HANDLING_PROFILES;
export const HANDLING_PERMISSION_KEYS=Object.freeze([...new Set(Object.values(HANDLING_PROFILES).flat())]);
