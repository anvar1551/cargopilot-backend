import {createHash} from 'node:crypto';
import {z} from 'zod';
export const securityActionSchema=z.object({operationId:z.uuid(),kind:z.enum(['totp.add','passkey.add','passkey.replace','factor.remove','codes.regenerate','business.delegate']),
 expectedVersion:z.number().int().positive(),targetId:z.string().max(2048).optional(),factorType:z.enum(['totp','passkey']).optional()}).strict()
 .refine(v=>v.kind==='business.delegate'?!!v.targetId&&/^[a-f0-9]{64}$/.test(v.targetId)&&!v.factorType:['factor.remove','passkey.replace'].includes(v.kind)?!!v.targetId&&!!v.factorType:!v.targetId&&!v.factorType,'Exact action target required');
export type SecurityAction=z.infer<typeof securityActionSchema>;
export const actionFingerprint=(a:SecurityAction)=>createHash('sha256').update(JSON.stringify(['security.manage.v1',a.operationId,a.kind,a.expectedVersion,a.targetId??null,a.factorType??null])).digest('hex');
