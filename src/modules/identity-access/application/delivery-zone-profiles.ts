import {z} from "zod";
export const DELIVERY_ZONE_DELEGATION_REVISION="delivery-zone-delegation.v1";
export const DELIVERY_ZONE_PROFILES=Object.freeze({
  "delivery-zone-viewer.v1":Object.freeze(["deliveryZone.read"]),
  "delivery-zone-editor.v1":Object.freeze(["deliveryZone.read","deliveryZone.edit"]),
  "delivery-zone-publisher.v1":Object.freeze(["deliveryZone.read","deliveryZone.publish"]),
});
export const deliveryZoneProfileSchema=z.enum(["delivery-zone-viewer.v1","delivery-zone-editor.v1","delivery-zone-publisher.v1"]);
export function isDeliveryZoneProfile(value:string):value is keyof typeof DELIVERY_ZONE_PROFILES {return Object.prototype.hasOwnProperty.call(DELIVERY_ZONE_PROFILES,value);}
export const DELIVERY_ZONE_PERMISSION_KEYS=Object.freeze(["deliveryZone.read","deliveryZone.edit","deliveryZone.publish"]);
