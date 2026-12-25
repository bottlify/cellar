/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The API gate: nothing the last release declares is missing here. Every name of the two entries,
 * and every member of what it takes and answers, some steps deep, is read from the types of this
 * tree and of the commit `bench/reference.json` names. One gone, one a caller must pass where it
 * need not have, or a parameter more that a call requires, fails it: that is a major version's.
 *
 *   node scripts/api-gate.mjs [--against COMMIT]
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = fileURLToPath(new URL('..', import.meta.url));
/** How many members and answers deep a name is read. */
const DEPTH = 5;
const at = process.argv.indexOf('--against');
const against = at > 0 ? process.argv[at + 1]
    : JSON.parse(readFileSync(join(here, 'bench/reference.json'), 'utf8')).commit;

/** The types of the tree at `from`, written to `to`. @param {string} from @param {string} to */
const typesOf = (from, to)=>{
    execFileSync(process.execPath, [join(here, 'node_modules/typescript/bin/tsc'), '-p',
        join(from, 'jsconfig.types.json'), '--outDir', to], { stdio: 'inherit' });
    return to;
};

/**
 * What the entries of `types` declare, by the way to it: `opt` or `req` of a member, the
 * parameters a call requires.
 *
 * @param {string} types @returns {Map<string, string | number>}
 */
const declared = types=>{
    /** @type {Map<string, string | number>} */
    const found = new Map();
    const files = ['index', 'advanced'].map(name=>join(types, `${name}.d.ts`));
    const program = ts.createProgram(files, { target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true, skipLibCheck: true, noEmit: true, types: [] });
    const checker = program.getTypeChecker();
    /** @param {ts.Type} given @param {string} way @param {readonly ts.Type[]} above */
    const walk = (given, way, above)=>{
        const type = checker.getNonNullableType(given);
        if (above.length > DEPTH || above.includes(type))
        {
            return;
        }
        if (type.isUnion())
        {
            type.types.forEach(one=>walk(one, way, above));
            return;
        }
        const within = [...above, type];
        for (const call of type.getCallSignatures())
        {
            const required = call.getParameters().filter(({ valueDeclaration: one })=>one
                && ts.isParameter(one) && !checker.isOptionalParameter(one)).length;
            const way2 = `${way}()`;
            found.set(way2, Math.min(required, Number(found.get(way2) ?? Infinity)));
            const answer = call.getReturnType();
            walk(checker.getAwaitedType(answer) ?? answer, way2, within);
        }
        for (const member of checker.getPropertiesOfType(type))
        {
            const where = member.valueDeclaration ?? member.declarations?.[0];
            // An engine's own member, an array's or a view's, is no part of the API, nor is one
            // marked `@internal`.
            if (where?.getSourceFile().fileName.startsWith(types) && !/^__/.test(member.name)
                && !member.getJsDocTags(checker).some(tag=>tag.name === 'internal'))
            {
                const way2 = `${way}.${member.name}`;
                const optional = (member.flags & ts.SymbolFlags.Optional) !== 0;
                found.set(way2, optional || found.get(way2) === 'opt' ? 'opt' : 'req');
                walk(checker.getTypeOfSymbolAtLocation(member, where), way2, within);
            }
        }
    };
    for (const file of files)
    {
        const source = /** @type {ts.SourceFile} */ (program.getSourceFile(file));
        const entry = /** @type {ts.Symbol} */ (checker.getSymbolAtLocation(source));
        for (const name of checker.getExportsOfModule(entry))
        {
            const symbol = name.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(name)
                : name;
            const where = symbol.valueDeclaration ?? symbol.declarations?.[0];
            found.set(name.name, 'name');
            if (where && symbol.flags & ts.SymbolFlags.Value)
            {
                const type = checker.getTypeOfSymbolAtLocation(symbol, where);
                walk(type, name.name, []);
                type.getConstructSignatures().forEach(made=>walk(made.getReturnType(),
                    `new ${name.name}`, []));
            }
            else if (where)
            {
                walk(checker.getDeclaredTypeOfSymbol(symbol), name.name, []);
            }
        }
    }
    return found;
};

const work = mkdtempSync(join(tmpdir(), 'cellar-api-'));
try
{
    const old = join(work, 'old');
    mkdirSync(old);
    execFileSync('tar', ['-x', '-C', old], { input: execFileSync('git', ['-C', here, 'archive',
        against, 'src', 'package.json', 'jsconfig.json', 'jsconfig.types.json'],
    { maxBuffer: 256 << 20 }) });
    symlinkSync(join(here, 'node_modules'), join(old, 'node_modules'));
    const before = declared(typesOf(old, join(work, 'before')));
    const now = declared(typesOf(here, join(work, 'now')));
    /** @type {string[]} */
    const wrong = [];
    for (const [way, was] of before)
    {
        const is = now.get(way);
        // Of what is gone the way to it is said, not all that lay under it.
        const above = way.replace(/(\.[^.()]+|\(\))$/, '');
        if (is === undefined)
        {
            (above === way || now.has(above)) && wrong.push(`${way}: gone`);
        }
        else if (typeof was === 'number' && Number(is) > was)
        {
            wrong.push(`${way}: requires ${is} parameters, ${was} before`);
        }
        else if (was === 'opt' && is === 'req' && /Options|Calls|Handlers|Source/.test(way))
        {
            wrong.push(`${way}: must be given, could be left out before`);
        }
    }
    wrong.forEach(line=>console.error(`  ${line}`));
    const names = [...now].filter(([way, is])=>is === 'name' && !before.has(way));
    console.log(`api gate: ${wrong.length} of the ${before.size} names and members of ${against}`
        + ` are not as they were; ${names.length} names more: ${names.map(([n])=>n).join(', ')}`);
    process.exitCode = wrong.length > 0 || before.size < 1000 ? 1 : 0;
}
finally
{
    rmSync(work, { recursive: true, force: true });
}
