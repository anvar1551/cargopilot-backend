import { lstatSync, openSync, writeFileSync, fsyncSync, closeSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {sendSecuritySmtp} from '../security-mail/smtp';
import { RecoveryConfig, validateRecoveryConfig } from './config';

export function checkPrivateMailbox(directory: string) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || resolve(realpathSync(directory)).toLowerCase() !== resolve(directory).toLowerCase()) throw Error('Private mailbox path invalid');
  if (process.platform === 'win32') {
    // Validate the owner-protected directory before writing any link. Never invoke a shell with its path.
    const script = '$a=Get-Acl -LiteralPath $env:CP_MAIL_ACL_PATH; $me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; if(!$a.AreAccessRulesProtected){exit 2}; foreach($r in $a.Access){$s=$r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; if($r.AccessControlType -eq "Allow" -and $s -notin @($me,"S-1-5-18","S-1-5-32-544")){exit 3}}';
    execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script], { windowsHide: true, stdio: 'pipe',
      env: { ...process.env, CP_MAIL_ACL_PATH: directory, PSModulePath: join(process.env.SystemRoot ?? 'C:\\Windows','System32/WindowsPowerShell/v1.0/Modules') } });
  } else if ((stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw Error('Private mailbox permissions invalid');
}

export async function deliverSecurityMail(config: RecoveryConfig, mail: { id: string; email: string; purpose: string; link?: string }) {
  validateRecoveryConfig(config);
  const text = mail.purpose === 'password-reset'
    ? `A password reset was requested. This link expires in 15 minutes and can be used once. If you did not request it, ignore this message.\n\n${mail.link}`
    : 'Your CargoPilot password was changed. Existing sessions were revoked. If this was not you, contact your support administrator.';
  if (config.mode === 'local-private') {
    checkPrivateMailbox(config.localDirectory!);
    const fd = openSync(join(config.localDirectory!, `${mail.id}.mail.json`), 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify({ to: mail.email, subject: mail.purpose === 'password-reset' ? 'Reset your CargoPilot password' : 'CargoPilot password changed', text }, null, 2)); fsyncSync(fd); }
    finally { closeSync(fd); }
    return;
  }
  await sendSecuritySmtp(config.smtp!,{id:mail.id,to:mail.email,subject:mail.purpose === 'password-reset' ? 'Reset your CargoPilot password' : 'CargoPilot password changed',text});
}
