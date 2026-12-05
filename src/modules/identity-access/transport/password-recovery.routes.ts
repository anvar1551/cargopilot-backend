import { FastifyPluginAsync } from 'fastify';
import prisma from '../../../config/prismaClient';
import { AbuseRateLimiter, createAbuseRateLimiter } from '../../../shared/http/abuseRateLimit';
import { RecoveryConfig, loadRecoveryConfig } from '../application/password-recovery/config';
import { requestPasswordRecovery, resetPassword, processSecurityMail, INVALID_RESET } from '../application/password-recovery/service';
import { randomInt } from 'node:crypto';

export const RECOVERY_REQUEST_RESPONSE = { message: 'If recovery is available for this account, a reset link will be delivered. Check your email.' };
export const passwordRecoveryRoutes: FastifyPluginAsync<{ rateLimiter?: AbuseRateLimiter; recoveryConfig?: RecoveryConfig | null; startMailWorker?: boolean }> = async (app, options) => {
  const config = options.recoveryConfig === undefined ? loadRecoveryConfig() : options.recoveryConfig;
  const limiter = options.rateLimiter ?? createAbuseRateLimiter();
  app.addHook('onSend', async (_req, reply) => { reply.header('Cache-Control','no-store'); reply.header('Referrer-Policy','no-referrer'); });
  const admission = async (ip: string, purpose: string, limit: number) => (await limiter.consume({ identity: ip, purpose, limit, windowMs: 900000 })).allowed;
  app.post('/password-recovery/request', { bodyLimit: 2048, logLevel: 'silent' }, async (req, reply) => {
    const finishAt = Date.now() + 250 + randomInt(25);
    try {
      if (!await admission(req.ip, 'password-recovery-request', 15)) return reply.code(429).send({ error: 'Too many requests. Try again later.' });
      const email = String((req.body as any)?.email ?? '').trim().toLowerCase();
      if (config && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
        await admission(email, 'password-recovery-address', 3)) await requestPasswordRecovery(prisma, config, email);
    } catch { app.log.warn('Password recovery request processing unavailable'); }
    // Never expose existence/verification through a per-address infrastructure failure.
    await new Promise(resolve => setTimeout(resolve, Math.max(0, finishAt-Date.now())));
    return reply.code(202).send(RECOVERY_REQUEST_RESPONSE);
  });
  app.post('/password-recovery/reset', { bodyLimit: 2048, logLevel: 'silent' }, async (req, reply) => {
    try {
      if (!await admission(req.ip,'password-recovery-reset',10)) return reply.code(429).send({ error: 'Too many requests. Try again later.' });
      if (!config) return reply.code(503).send({ error: 'Password recovery is unavailable.' });
      const body = req.body as any;
      if (typeof body?.token !== 'string' || typeof body?.newPassword !== 'string') return reply.code(400).send({ error: INVALID_RESET });
      await resetPassword(prisma, config, body.token, body.newPassword);
      return { message: 'Password changed. Sign in with your new password. Existing sessions have been revoked.' };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === INVALID_RESET || message.startsWith('Use at least 12')) return reply.code(400).send({ error: message });
      return reply.code(503).send({ error: 'No confirmation received. Try signing in, or request a new reset link. Do not automatically resubmit.' });
    }
  });
  if (config && options.startMailWorker !== false) {
    let busy = false;
    const timer = setInterval(() => { if (busy) return; busy = true;
      void processSecurityMail(prisma,config).catch(() => app.log.warn('Security mail processing unavailable')).finally(() => { busy = false; });
    }, 5000);
    timer.unref(); app.addHook('onClose', async () => { clearInterval(timer); });
  }
};
