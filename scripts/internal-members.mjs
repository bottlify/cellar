/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The package's declarations without what is no part of the API: a member whose
 * doc says `@internal` (the wiring between Cellar's own modules) and a class's
 * protected member. tsc's stripInternal leaves a member of an object type inferred
 * from JSDoc in place, and ends a typedef's property at the tag, so its description
 * carries `{@internal}` instead; the build cuts them here.
 *
 * @module
 */

import ts from 'typescript';

/**
 * A member as tsc writes it wherever it puts it: its text with no comments, imports
 * unqualified, spaces made one.
 *
 * @param {import('typescript').Node} node
 */
const shapeOf = node=>node.getText().replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/import\("[^"]+"\)\./g, '').replace(/\s+/g, ' ').trim();

/**
 * Every type or class member of a declaration file, with whether it is cut.
 *
 * @param {string} text
 * @returns {{ node: import('typescript').Node, internal: boolean, hidden: boolean }[]}
 */
const membersOf = text=>{
    const file = ts.createSourceFile('types.d.ts', text, ts.ScriptTarget.Latest, true);
    /** @type {{ node: import('typescript').Node, internal: boolean, hidden: boolean }[]} */
    const members = [];
    /** @param {import('typescript').Node} node */
    const visit = node=>{
        if (ts.isTypeElement(node) || ts.isClassElement(node))
        {
            const internal = (ts.getLeadingCommentRanges(text, node.pos) ?? [])
                .some(range=>text.slice(range.pos, range.end).includes('@internal'));
            const hidden = ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? [])
                .some(modifier=>modifier.kind === ts.SyntaxKind.ProtectedKeyword);
            members.push({ node, internal, hidden });
            if (internal || hidden)
            {
                return;
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return members;
};

/**
 * The declaration files, each without its internal and protected members. Throws
 * where one is left: a file that still says `@internal`, or an internal member's
 * type inlined into another type (a member typed by a ReturnType alias with no
 * `@type` of its own), which carries no doc and is found by its shape.
 *
 * @param {Map<string, string>} files  the declarations, by name
 * @returns {Map<string, string>}
 */
export function withoutInternal(files){
    /** @type {Set<string>} */
    const cut = new Set();
    /** @type {Map<string, string>} */
    const kept = new Map();
    for (const [name, text] of files)
    {
        const gone = membersOf(text).filter(member=>member.internal || member.hidden);
        for (const { node, internal } of gone)
        {
            if (internal)
            {
                cut.add(shapeOf(node));
            }
        }
        kept.set(name, gone.reduceRight((left, { node })=>left.slice(0, node.pos)
            + left.slice(node.end), text)
            // The typedef's own doc, copied whole, loses those properties' lines too.
            .replace(/^ \* @property [^\n]*\n(?: \* {5}[^\n]*\n)*/gm,
                property=>(property.includes('{@internal}') ? '' : property)));
    }
    for (const [name, text] of kept)
    {
        if (text.includes('@internal'))
        {
            throw new Error(`build: ${name} still says @internal`);
        }
        const left = membersOf(text).find(member=>cut.has(shapeOf(member.node)));
        if (left !== undefined)
        {
            throw new Error(`build: ${name} still declares an internal member:`
                + ` ${shapeOf(left.node)}`);
        }
    }
    return kept;
}
