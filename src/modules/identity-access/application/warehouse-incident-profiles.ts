import { z } from "zod";

export const INCIDENT_DELEGATION_REVISION = "warehouse-incident-delegation.v1";
// New immutable profiles; existing operational v1 profiles are not expanded.
export const INCIDENT_PROFILES = Object.freeze({
  "warehouse-receipt-reporter.v1": Object.freeze(["shipment.view", "shipment.custody.intake", "warehouse.incident.report", "notifications.read"]),
  "warehouse-case-owner.v1": Object.freeze(["warehouse.incident.followUp", "notifications.read"]),
  "warehouse-damage-reviewer.v1": Object.freeze(["warehouse.incident.review", "notifications.read"]),
});
export const incidentProfileSchema = z.enum(["warehouse-receipt-reporter.v1", "warehouse-case-owner.v1", "warehouse-damage-reviewer.v1"]);
export type IncidentProfile = keyof typeof INCIDENT_PROFILES;
export function isIncidentProfile(value: string): value is IncidentProfile {
  return Object.prototype.hasOwnProperty.call(INCIDENT_PROFILES, value);
}
export const INCIDENT_PERMISSION_KEYS = Object.freeze(["warehouse.incident.report", "warehouse.incident.followUp", "warehouse.incident.review"]);
