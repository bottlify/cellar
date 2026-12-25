// The notes of a GitHub release are the CHANGELOG's section of that version,
// so the release page and the changelog cannot say two things. A version the
// changelog has no section for is an error: a release without notes is not made.
//
//   node scripts/release-notes.mjs 1.1.0    the section's body, on stdout
//   node scripts/release-notes.mjs --list   every version the changelog has
import { readFileSync } from 'node:fs';

// The versions up to 2.0.0 have a file of their own, which the package does not carry.
const text = ['../CHANGELOG.md', '../CHANGELOG-2.0.md'].map(name=>readFileSync(new URL(name,
    import.meta.url), 'utf8')).join('\n');
const heads = [...text.matchAll(/^## (\d+\.\d+\.\d+)\b.*$/gm)];
const arg = process.argv[2];
if (arg === '--list')
{
    for (const head of heads) console.log(head[1]);
    process.exit(0);
}
const at = heads.findIndex(head=>head[1] === arg);
if (at < 0)
{
    console.error(`CHANGELOG.md has no section "## ${arg}"`);
    process.exit(1);
}
const start = /** @type {number} */ (heads[at].index) + heads[at][0].length;
const next = text.slice(start).search(/^## /m);
const end = next < 0 ? text.length : start + next;
console.log(text.slice(start, end).trim());
