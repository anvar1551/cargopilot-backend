import { createHash } from "crypto";
import { z } from "zod";
import { orderError } from "../shared";
export const uuid = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
export const exactIds = z
  .array(uuid)
  .min(1)
  .max(100)
  .refine(
    (v) => new Set(v).size === v.length,
    "Unique parcel identities required",
  );
export const incidentPermissions = [
  "warehouse.incident.report",
  "warehouse.incident.followUp",
  "warehouse.incident.review",
] as const;
export function requireExactSubset(ids: string[], expected: string[]) {
  if (
    !ids.length ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !expected.includes(id))
  )
    throw orderError("Exact eligible parcel identities required", 409);
}
export function receiptPartition(
  expected: string[],
  accepted: string[],
  present: string[],
  damaged: string[],
) {
  requireExactSubset(accepted, expected);
  requireExactSubset(present, expected);
  if (accepted.some((id) => !present.includes(id)))
    throw orderError(
      "Fresh physical presence required for every accepted parcel",
      409,
    );
  if (present.some((id) => !accepted.includes(id) && !damaged.includes(id)))
    throw orderError(
      "Every present undamaged parcel must be included in this receipt",
      409,
    );
  return {
    accepted,
    missing: expected.filter((id) => !present.includes(id)),
    awaitingReview: present.filter(
      (id) => !accepted.includes(id) && damaged.includes(id),
    ),
  };
}
export function canonicalHash(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, canonical(x)]),
          )
        : v;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
/** Earliest missed deadline is never erased by later follow-up edits. */
export function escalationStages(
  original: Date,
  followUp: Date,
  firstOverdue: Date | null,
  now: Date,
) {
  const due =
    firstOverdue ?? new Date(Math.min(original.getTime(), followUp.getTime()));
  if (now < due) return [];
  const stages = ["due"];
  if (now.getTime() - due.getTime() >= 30 * 60000) stages.push("escalated");
  const days = Math.floor((now.getTime() - due.getTime()) / 86400000);
  if (days >= 1) stages.push(`reminder:${days}`);
  return stages;
}
