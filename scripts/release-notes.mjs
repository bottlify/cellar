// The notes of a GitHub release are the CHANGELOG's section of that version,
// so the release page and the changelog cannot say two things. A version the
// changelog has no section for is an error: a release without notes is not made.
//
//   node scripts/release-notes.mjs 1.1.0    the section's body, on stdout
//   node scripts/release-notes.mjs --list   every version the changelog has
import { readFileSync } from 'node:fs';

const text = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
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
const end = at + 1 < heads.length ? heads[at + 1].index : text.length;
console.log(text.slice(start, end).trim());
