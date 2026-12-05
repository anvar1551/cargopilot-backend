#!/usr/bin/env python3
"""credential_process adapter: secrets go only to the SDK stdout pipe, never logs."""
import datetime,hashlib,json,os,subprocess,sys
from pathlib import Path
os.umask(0o077)
def provide(config_file):
 p=Path(config_file);s=p.lstat()
 if p.is_symlink() or s.st_uid!=os.getuid() or s.st_mode&0o077:raise ValueError()
 c=json.loads(p.read_text());helper=Path(c['helper'])
 if hashlib.sha256(helper.read_bytes()).hexdigest()!=c['helperSha256']:raise ValueError()
 result=subprocess.run([str(helper),*c['arguments']],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
 if result.returncode:raise ValueError()
 v=json.loads(result.stdout);now=datetime.datetime.now(datetime.timezone.utc);expiry=datetime.datetime.fromisoformat(v['Expiration'].replace('Z','+00:00'))
 if v.get('Version')!=1 or not all(v.get(k) for k in ['AccessKeyId','SecretAccessKey','SessionToken']) or not 0<(expiry-now).total_seconds()<=905:raise ValueError()
 # Only issuance times are retained. Never copy the credential response to disk.
 fd=os.open(c['auditFile'],os.O_WRONLY|os.O_CREAT|os.O_APPEND|os.O_NOFOLLOW,0o600)
 try:
  st=os.fstat(fd)
  if st.st_uid!=os.getuid() or st.st_mode&0o077:raise ValueError()
  os.write(fd,(json.dumps({'acquiredUtc':now.isoformat(),'expiresUtc':expiry.isoformat(),'sessionSeconds':900})+'\n').encode());os.fsync(fd)
 finally:os.close(fd)
 sys.stdout.buffer.write(result.stdout);sys.stdout.buffer.flush()
if __name__=='__main__':
 try:provide(sys.argv[1])
 except Exception:sys.stderr.write('Development credential acquisition unavailable.\n');sys.exit(1)
