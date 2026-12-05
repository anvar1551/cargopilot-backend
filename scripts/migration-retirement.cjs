'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function retiredMigrations(root=path.join(__dirname,'..')){
 const manifest=JSON.parse(fs.readFileSync(path.join(root,'docs/retired-migrations/manifest.json'),'utf8'));
 if(manifest.version!==1||!Array.isArray(manifest.migrations))throw Error('Invalid migration retirement manifest');
 return manifest.migrations.map(entry=>{
  if(!/^\d{14}_[a-z0-9_]+$/.test(entry.name)||!/^[a-f0-9]{64}$/.test(entry.sha256))throw Error('Invalid retired migration identity');
  const file=path.join(root,'docs/retired-migrations',entry.name,'migration.sql');
  if(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==entry.sha256)throw Error('Retired migration archive checksum changed');
  return {...entry,file};
 });
}
function assertRetiredMigrationsExcluded(root=path.join(__dirname,'..')){
 for(const entry of retiredMigrations(root)){
  if(fs.existsSync(path.join(root,'prisma/migrations',entry.name)))throw Error('Retired migration restored to active deployment path; deployment refused');
 }
}
module.exports={retiredMigrations,assertRetiredMigrationsExcluded};
