import { Prisma, type PrismaClient } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lockCredentialUser } from '../credential-lock';
import { prepareOnboardingCredential } from '../tenant-onboarding';
import { RecoveryConfig, validateRecoveryConfig } from './config';
import {assertSecurityMailReady} from '../security-mail/readiness';
import { deliverSecurityMail } from './mail';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type DB = PrismaClient | Prisma.TransactionClient;
export const INVALID_RESET = 'This reset link is invalid or expired. Request a new link.';

async function eligible(db: DB, config: RecoveryConfig, userId: string, email: string) {
  if (config.mode === 'local-private') return config.localEmails!.includes(email) && !!await db.companyMembership.findFirst({
    where: { userId, companyId: config.localCompanyId!, status: 'active', tenantMembership: { status: 'active' } }, select: { id: true } });
  if (process.env.CARGOPILOT_IDENTITY_SECURITY_ENABLED === 'true') {
    // Identity verification is authoritative after integration. Never fall back to a
    // historical legacy row: an email change clears this proof, including change-back.
    const rows = await db.$queryRaw<Array<{ eligible: boolean }>>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1 FROM identity_security.user_state s JOIN public."User" u ON u.id=s.user_id
        WHERE s.user_id=${userId}::uuid AND u.email=${email} AND s.email=lower(${email})
          AND s.verified_at IS NOT NULL
      ) AS eligible`);
    return rows[0]?.eligible === true;
  }
  return !!await db.userSecurityEmail.findFirst({ where: { userId, email }, select: { userId: true } });
}

export async function requestPasswordRecovery(db: PrismaClient, config: RecoveryConfig, email: string) {
  validateRecoveryConfig(config);
  if(config.mode==='smtp')assertSecurityMailReady();
  const user = await db.user.findFirst({ where: { email }, select: { id: true } });
  if (!user) return;
  await db.$transaction(async tx => {
    const locked = await lockCredentialUser(tx, user.id);
    const current = await tx.user.findUnique({ where: { id: user.id }, select: { email: true } });
    if (current?.email !== email || !await eligible(tx, config, user.id, email)) return;
    // Admission serializes by user, while request throttling never changes credentials or locks login.
    const pending = await tx.securityMailOutbox.count({ where: { userId: user.id, purpose: 'password-reset', createdAt: { gt: new Date(Date.now()-900000) } } });
    if (pending >= 3) return;
    await tx.securityMailOutbox.create({ data: { id: randomUUID(), userId: user.id, email, purpose: 'password-reset', deliveryMode: config.mode, credentialStamp: digest(locked.password) } });
    await tx.passwordRecoveryAudit.create({ data: { id: randomUUID(), userId: user.id, action: 'RESET_REQUESTED' } });
  });
}

export async function resetPassword(db: PrismaClient, config: RecoveryConfig, token: string, password: string) {
  validateRecoveryConfig(config);
  if(config.mode==='smtp')assertSecurityMailReady();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error(INVALID_RESET);
  const prepared = await prepareOnboardingCredential(password).catch(() => { throw Error('Use at least 12 characters, at most 72 UTF-8 bytes, with no control characters.'); });
  const hint = await db.passwordRecoveryToken.findUnique({ where: { digest: digest(token) }, select: { id: true, userId: true } });
  if (!hint) throw Error(INVALID_RESET);
  await db.$transaction(async tx => {
    const locked = await lockCredentialUser(tx, hint.userId);
    const row = await tx.passwordRecoveryToken.findUnique({ where: { id: hint.id }, include: { mail: { select: { deliveryMode: true } } } });
    const user = await tx.user.findUnique({ where: { id: hint.userId }, select: { email: true } });
    const now = new Date();
    if (!row || row.purpose !== 'password-reset' || row.consumedAt || row.invalidatedAt || row.expiresAt <= now ||
      row.credentialStamp !== digest(locked.password) || row.email !== user?.email || row.mail.deliveryMode !== config.mode ||
      !await eligible(tx, config, hint.userId, row.email)) throw Error(INVALID_RESET);
    const consumed = await tx.passwordRecoveryToken.updateMany({ where: { id: row.id, consumedAt: null, invalidatedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
    if (consumed.count !== 1) throw Error(INVALID_RESET);
    await tx.user.update({ where: { id: hint.userId }, data: { password: prepared.initialCredentialHash } });
    await tx.passwordRecoveryToken.updateMany({ where: { userId: hint.userId, consumedAt: null, invalidatedAt: null }, data: { invalidatedAt: now } });
    await tx.userRefreshSession.updateMany({ where: { userId: hint.userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.securityMailOutbox.updateMany({ where: { userId: hint.userId, purpose: 'password-reset', state: { in: ['pending','sending'] } }, data: { state: 'cancelled', leaseUntil: null } });
    await tx.passwordRecoveryAudit.create({ data: { id: randomUUID(), userId: hint.userId, action: 'PASSWORD_RESET' } });
    await tx.securityMailOutbox.create({ data: { id: randomUUID(), userId: hint.userId, email: row.email, purpose: 'password-changed', deliveryMode: config.mode, credentialStamp: digest(prepared.initialCredentialHash) } });
  });
}

/** Bounded worker. No token is persisted outside its digest and private delivery file/mail. */
export async function processSecurityMail(db: PrismaClient, config: RecoveryConfig, send = deliverSecurityMail) {
  validateRecoveryConfig(config);
  if(config.mode==='smtp')assertSecurityMailReady();
  const now = new Date();
  // A crashed SMTP lease may already have reached SES. Never reclaim it for another send.
  await db.securityMailOutbox.updateMany({where:{deliveryMode:'smtp',state:'sending',leaseUntil:{lt:now}},
    data:{state:'failed',leaseUntil:null,lastErrorCode:'DELIVERY_UNCONFIRMED'}});
  const jobs = await db.securityMailOutbox.findMany({ where: { deliveryMode: config.mode, attempts: { lt: 5 }, availableAt: { lte: now },
    OR: [{ state: 'pending' }, { state: 'sending', leaseUntil: { lt: now } }] }, select: { id: true, userId: true }, take: 10, orderBy: { createdAt: 'asc' } });
  for (const job of jobs) {
    const delivery = await db.$transaction(async tx => {
      const locked = await lockCredentialUser(tx, job.userId);
      const claim = await tx.securityMailOutbox.updateMany({ where: { id: job.id, attempts: { lt: 5 }, OR: [{ state: 'pending' }, { state: 'sending', leaseUntil: { lt: now } }] },
        data: { state: 'sending', leaseUntil: new Date(Date.now()+60000), attempts: { increment: 1 } } });
      if (!claim.count) return null;
      const row = await tx.securityMailOutbox.findUniqueOrThrow({ where: { id: job.id } });
      const user = await tx.user.findUnique({ where: { id: job.userId }, select: { email: true } });
      if (row.email !== user?.email || (row.purpose === 'password-reset' && row.credentialStamp !== digest(locked.password)) || !await eligible(tx,config,job.userId,row.email)) {
        await tx.securityMailOutbox.update({ where: { id: job.id }, data: { state: 'cancelled', leaseUntil: null } }); return null;
      }
      let link: string | undefined;
      if (row.purpose === 'password-reset') {
        const token = randomBytes(32).toString('base64url');
        await tx.passwordRecoveryToken.create({ data: { id: randomUUID(), userId: job.userId, mailId: row.id, email: row.email, purpose: 'password-reset', digest: digest(token), credentialStamp: row.credentialStamp, expiresAt: new Date(Date.now()+900000) } });
        link = new URL('/reset-password', config.appUrl).toString() + '#token=' + token;
      }
      return { id: row.id, email: row.email, purpose: row.purpose, link, attempt: row.attempts };
    });
    if (!delivery) continue;
    try {
      await send(config, delivery);
      await db.securityMailOutbox.updateMany({ where: { id: job.id, state: 'sending', attempts: delivery.attempt }, data: { state: 'sent', sentAt: new Date(), leaseUntil: null, lastErrorCode: null } });
    } catch {
      await db.securityMailOutbox.updateMany({ where: { id: job.id, state: 'sending', attempts: delivery.attempt }, data: {
        state: config.mode==='smtp'||delivery.attempt >= 5 ? 'failed' : 'pending', availableAt: new Date(Date.now()+60000*delivery.attempt), leaseUntil: null, lastErrorCode: 'DELIVERY_UNCONFIRMED' } });
    }
  }
}
