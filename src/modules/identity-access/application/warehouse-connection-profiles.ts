import {z} from "zod";
export const CONNECTION_DELEGATION_REVISION="warehouse-connection-delegation.v1";
export const CONNECTION_PROFILES=Object.freeze({
 "warehouse-connection-viewer.v1":Object.freeze(["warehouseConnection.read"]),
 "warehouse-connection-editor.v1":Object.freeze(["warehouseConnection.read","warehouseConnection.edit"]),
 "warehouse-connection-publisher.v1":Object.freeze(["warehouseConnection.read","warehouseConnection.publish"]),
});
export const connectionProfileSchema=z.enum(["warehouse-connection-viewer.v1","warehouse-connection-editor.v1","warehouse-connection-publisher.v1"]);
export const isConnectionProfile=(v:string):v is keyof typeof CONNECTION_PROFILES=>Object.prototype.hasOwnProperty.call(CONNECTION_PROFILES,v);
export const CONNECTION_PERMISSION_KEYS=Object.freeze(["warehouseConnection.read","warehouseConnection.edit","warehouseConnection.publish"]);
