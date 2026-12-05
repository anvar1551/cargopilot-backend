import { z } from "zod";

/** Missing is never zero. Validate before either a pin or an address reference is used. */
export const locationCoordinates = {
  latitude: z.number().finite().min(-90).max(90).nullable().optional(),
  longitude: z.number().finite().min(-180).max(180).nullable().optional(),
};
export function completeCoordinatePair(value: { latitude?: number | null; longitude?: number | null }, ctx: z.RefinementCtx) {
  if ((value.latitude == null) !== (value.longitude == null)) ctx.addIssue({ code: "custom", path: [value.latitude == null ? "latitude" : "longitude"], message: "Enter both latitude and longitude, or leave both empty" });
}
export const coordinatePairSchema = z.object(locationCoordinates).superRefine(completeCoordinatePair);
export function creationHistoryNote(payload: { note?: string | null; senderAddressSnapshot?: Record<string, unknown> | null; receiverAddressSnapshot?: Record<string, unknown> | null }) {
  const labels: Record<string, string> = { country: "Country", city: "City", neighborhood: "Neighborhood", street: "Street", addressLine1: "Address line 1", addressLine2: "Address line 2", building: "Building", apartment: "Apartment", floor: "Floor", landmark: "Landmark", postalCode: "Postal code", addressType: "Address type" };
  const sections = ["Order created"];
  if (payload.note?.trim()) sections.push("Operational note:\n" + payload.note.trim());
  for (const [label, value] of [["Pickup", payload.senderAddressSnapshot], ["Delivery", payload.receiverAddressSnapshot]] as const) {
    const fields = Object.entries(labels).flatMap(([key, title]) => typeof value?.[key] === "string" && String(value[key]).trim() ? [`${title}: ${String(value[key]).trim()}`] : []);
    if (fields.length) sections.push(`${label} address details as entered:\n${fields.join("\n")}`);
  }
  return sections.join("\n\n");
}
