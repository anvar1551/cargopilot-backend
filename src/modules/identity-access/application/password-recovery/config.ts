import { isAbsolute, resolve, relative } from 'node:path';
import {validatedReplyTo} from '../security-mail/smtp';

export type RecoveryConfig = { mode: 'smtp' | 'local-private'; appUrl: string; localDirectory?: string;
  localEmails?: readonly string[]; localCompanyId?: string; smtp?: { host: string; port: number; user: string; pass: string; from: string; replyTo?:string } };
export const SYNTHETIC_RECOVERY_EMAILS = Object.freeze(['maker','checker','planner','vehicle','driver-a','driver-b','warehouse','owner','fallback','reviewer']
  .map(name => `syn-linehaul-${name}-20261022@example.invalid`));

// Exact additional local recovery requested for the original Destination test identity.
export const NATIVE_DESTINATION_RECOVERY_EMAIL = '6af2af6f-58c8-4baf-8dad-e40c25ea8a0f@example.invalid';
export const APPROVED_LOCAL_RECOVERY_EMAILS = Object.freeze([...SYNTHETIC_RECOVERY_EMAILS,NATIVE_DESTINATION_RECOVERY_EMAIL]);

export function validateRecoveryConfig(config: RecoveryConfig, environment = process.env.NODE_ENV): RecoveryConfig {
  const url = new URL(config.appUrl);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Invalid security application origin');
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (config.mode === 'local-private') {
    if (!['development','test'].includes(environment ?? '') || !local || url.protocol !== 'http:') throw Error('Private test mail is unavailable in this environment');
    if (!config.localDirectory || !isAbsolute(config.localDirectory) || !config.localCompanyId || !config.localEmails?.length) throw Error('Private test mail configuration incomplete');
    const rel = relative(resolve(process.cwd(), '..'), resolve(config.localDirectory));
    if (!rel.startsWith('..') && !isAbsolute(rel)) throw Error('Private test mail must be outside source and web roots');
    if (environment !== 'test' && (config.localCompanyId !== '01a12c13-2abf-7381-bca9-4491d25b19b3' ||
      config.localEmails.some(email => !APPROVED_LOCAL_RECOVERY_EMAILS.includes(email)))) throw Error('Private test recipient scope invalid');
  } else if (config.mode === 'smtp') {
    validatedReplyTo(config.smtp?.replyTo);
    if (url.protocol !== 'https:' || !config.smtp?.host || !config.smtp.from || !config.smtp.user || !config.smtp.pass || ![465,587].includes(config.smtp.port)) throw Error('Verified SMTP recovery configuration incomplete');
  } else throw Error('Invalid recovery delivery mode');
  return config;
}

export function loadRecoveryConfig(): RecoveryConfig | null {
  const mode = process.env.CARGOPILOT_SECURITY_MAIL_MODE;
  if (!mode) return null;
  if (mode === 'local-private' && process.env.NODE_ENV !== 'test') {
    const db = new URL(process.env.DATABASE_URL ?? '');
    if (db.hostname !== '127.0.0.1' || db.port !== '62137' || db.pathname !== '/cp_native_4d411059d251') throw Error('Private mail requires the approved isolated database');
  }
  return validateRecoveryConfig({ mode: mode as RecoveryConfig['mode'], appUrl: process.env.CARGOPILOT_SECURITY_APP_URL ?? '',
    localDirectory: process.env.CARGOPILOT_SECURITY_MAIL_DIRECTORY, localEmails: APPROVED_LOCAL_RECOVERY_EMAILS,
    localCompanyId: '01a12c13-2abf-7381-bca9-4491d25b19b3',
    smtp: { host: process.env.SECURITY_SMTP_HOST ?? '', port: Number(process.env.SECURITY_SMTP_PORT),
      user: process.env.SECURITY_SMTP_USER ?? '', pass: process.env.SECURITY_SMTP_PASSWORD ?? '', from: process.env.SECURITY_SMTP_FROM ?? '', replyTo:process.env.SECURITY_SMTP_REPLY_TO } });
}
