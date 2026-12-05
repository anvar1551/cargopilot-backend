import type {Keyring} from './keys';
export type Config={url:string;run:string;origin:string;rp:string;sink:string;csrfKey:Buffer;keys:Keyring;
 allowMaintenanceSessions?:boolean;
 requireMailReady?:()=>void;
 deliverVerification?:(mail:{id:string;to:string;code:string})=>Promise<void>;
 deliverNotification?:(mail:{id:string;to:string;event:string;referenceId:string;at:string})=>Promise<void>};
