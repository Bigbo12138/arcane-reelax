// 守护：drizzle 迁移 SQL 文件与 meta/_journal.json 必须一一对应。
// 曾发生 0025_guild_fishing_contribution.sql 落盘但 journal 漏条目——
// drizzle-kit migrate 静默跳过该迁移却退出码 0（"假成功"），服务器端
// 新列缺失直到部署时才被发现。此脚本断言：
//   (1) journal 条目数 == drizzle/*.sql 文件数；
//   (2) 每个 SQL 文件名都有同 tag 的 journal 条目（且无孤儿条目）；
//   (3) idx 从 0 起连续无重复，when 单调递增（drizzle 按此顺序应用）。
import fs from 'node:fs';
import path from 'node:path';
const root=process.cwd();
const drizzleDir=path.join(root,'server/drizzle');
const sqlFiles=fs.readdirSync(drizzleDir).filter(f=>f.endsWith('.sql')).sort();
const journal=JSON.parse(fs.readFileSync(path.join(drizzleDir,'meta/_journal.json'),'utf8'));
const entries=journal.entries||[];

const expectedTags=new Set(sqlFiles.map(f=>f.replace(/\.sql$/,'')));
const journalTags=entries.map(e=>e.tag);
const missingInJournal=[...expectedTags].filter(t=>!journalTags.includes(t));
const orphanEntries=journalTags.filter(t=>!expectedTags.has(t));

const idxs=entries.map(e=>e.idx);
const idxContiguous=idxs.every((v,i)=>v===i);
const whenMonotonic=entries.every((e,i)=>i===0||e.when>entries[i-1].when);
const duplicateTags=journalTags.filter((t,i)=>journalTags.indexOf(t)!==i);

console.log({migrationsJournalGuard:{sqlFiles:sqlFiles.length,journalEntries:entries.length,missingInJournal,orphanEntries,idxContiguous,whenMonotonic,duplicateTags}});
if(missingInJournal.length||orphanEntries.length||!idxContiguous||!whenMonotonic||duplicateTags.length||entries.length!==sqlFiles.length){
  console.error('drizzle journal <-> SQL files mismatch: every server/drizzle/*.sql needs a matching _journal.json entry (tag = file stem), idx contiguous from 0, when strictly increasing. A missing entry makes drizzle-kit migrate silently skip that migration with exit code 0.');
  process.exit(1);
}
