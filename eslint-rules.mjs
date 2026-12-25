// Copyright © 2026 Bottlify Project
// Licensed under the Mozilla Public License, version 2.0
// See LICENSE for details

/**
 * House-style rules ESLint has no built-in equivalent for.
 *
 * Adapted from the owner's own lint configuration used across their other
 * projects. Two things from that configuration are deliberately not here:
 * identifier and class naming (this codebase mirrors Win32, whose names are
 * PascalCase and cannot be renamed), and the rule forbidding braces around
 * single-statement bodies — braces always stay, since a body that grows a
 * second line without them is the shape that produced Apple's `goto fail`.
 */

/** Opening brace placement: next line for a multi-line head, same line otherwise. */
const bracketPlacement = context=>{
    const src = context.sourceCode;
    const isBlock = node=>!!node && node.type === 'BlockStatement';
    const sameLine = (a, b)=>a.loc.start.line === b.loc.start.line;

    const checkBlock = (newline, props = ['body'])=>node=>props.forEach(prop=>{
        const block = node[prop];
        if (!isBlock(block))
        {
            return;
        }
        const prev = src.getTokenBefore(block);
        const open = src.getFirstToken(block);
        const close = src.getLastToken(block);

        if (!newline && !sameLine(prev, open))
        {
            context.report(node,
                'Opening curly brace does not appear on the same line as controlling statement.');
        }
        if (!newline)
        {
            return;
        }
        if (sameLine(prev, open))
        {
            context.report(node,
                'Opening curly brace appears on the same line as controlling statement.');
        }
        if (!block.body.length)
        {
            return;
        }
        if (sameLine(open, block.body[0]))
        {
            context.report(block.body[0],
                'Statement inside of curly braces should be on next line.');
        }
        if (sameLine(close, block.body[block.body.length - 1]))
        {
            context.report(block.body[block.body.length - 1],
                'Closing curly brace appears on the same line as the subsequent block.');
        }
    });

    const getClosingParen = body=>{
        let token = src.getFirstToken(body);
        while (token && token.value !== ')')
        {
            token = src.getTokenBefore(token);
        }
        return token;
    };

    /** True when the head of the statement (its condition or signature) spans lines. */
    const isHeadMultiline = (body, node)=>{
        if (node.type === 'ArrowFunctionExpression' && node.params.length === 1)
        {
            return false;
        }
        const closing = getClosingParen(body);
        return !!closing && closing.loc.end.line - node.loc.start.line > 0;
    };

    /** Braces are required as soon as the body spans more than one line. */
    const requireBracesWhenMultiline = (body, node)=>{
        if (isBlock(body))
        {
            return;
        }
        if (body.loc.end.line > body.loc.start.line || isHeadMultiline(body, node))
        {
            context.report(body,
                'Should always have braces in if, while, for statements when '
                + 'condition/then/else/loop part is more than one line.');
        }
    };

    const checkIf = node=>{
        checkBlock(true, ['consequent', 'alternate'])(node);
        requireBracesWhenMultiline(node.consequent, node);
        if (!node.alternate)
        {
            return;
        }
        const tokens = src.getTokensBefore(node.alternate, 2);
        if (sameLine(tokens[0], tokens[1]))
        {
            context.report(node.alternate,
                'Closing curly brace appears on the same line as the subsequent block.');
        }
    };

    const checkLoop = node=>{
        checkBlock(true, ['consequent', 'alternate'])(node);
        requireBracesWhenMultiline(node.body, node);
    };

    const checkFunction = node=>{
        const call = (()=>{
            let parent = node.parent;
            while (parent)
            {
                if (parent.type === 'CallExpression')
                {
                    return parent;
                }
                parent = parent.parent;
            }
            return null;
        })();
        // A callback passed inline sits on its caller's line; its brace follows
        // the argument list, not the statement that opened the call.
        if (call && call.loc.start.line !== node.loc.start.line)
        {
            if (!node.params.length)
            {
                return;
            }
            if (node.params[node.params.length - 1].loc.end.line === node.loc.start.line)
            {
                return;
            }
        }
        checkBlock(isHeadMultiline(node.body, node))(node);
    };

    return {
        FunctionDeclaration: checkFunction,
        FunctionExpression: checkFunction,
        ArrowFunctionExpression: checkFunction,
        IfStatement: checkIf,
        WhileStatement: checkLoop,
        ForStatement: checkLoop,
        ForInStatement: checkBlock(true),
        ForOfStatement: checkBlock(true),
        DoWhileStatement: checkBlock(),
        CatchClause: checkBlock(),
    };
};

/** The body of an `if` belongs on its own line. */
const onelineIfs = context=>({
    IfStatement: node=>{
        if (node.loc.start.line === node.loc.end.line)
        {
            context.report(node, 'Body of an IF statement has to be on the next line');
        }
    },
});

/** Caught errors are named `e`, or `_e` when nested inside another catch. */
const errorNames = context=>{
    const ancestors = (node, acc = [])=>{
        acc.push(node);
        return node.parent ? ancestors(node.parent, acc) : acc;
    };
    return {
        Identifier: node=>{
            if (node.parent.type !== 'CatchClause' || node.name === 'e')
            {
                return;
            }
            const nested = ancestors(node.parent.parent).some(a=>a.type === 'CatchClause');
            if (nested)
            {
                if (node.name !== '_e')
                {
                    context.report(node, 'Nested error variable should be named "_e".');
                }
                return;
            }
            context.report(node, 'Error variable should be named "e".');
        },
    };
};

/** No spaces around `=>`. */
const arrowSpaces = context=>{
    const src = context.sourceCode;
    return {
        ArrowFunctionExpression: node=>{
            // The arrow itself, not a parenthesis around the body (a JSDoc cast
            // puts one there, with the comment before it).
            const arrow = src.getTokenBefore(node.body,
                { filter: token=>token.type === 'Punctuator' && token.value === '=>' });
            const before = src.getTokenBefore(arrow);
            const after = src.getTokenAfter(arrow, { includeComments: true });
            if (arrow.range[0] - before.range[1] > 0)
            {
                context.report({
                    node: before,
                    message: 'Unexpected space before =>',
                    fix: fixer=>fixer.removeRange([before.range[1], arrow.range[0]]),
                });
            }
            if (arrow.loc.end.line === after.loc.start.line && after.range[0] - arrow.range[1] > 0)
            {
                context.report({
                    node: after,
                    message: 'Unexpected space after =>',
                    fix: fixer=>fixer.removeRange([arrow.range[1], after.range[0]]),
                });
            }
        },
    };
};

/** Non-ASCII is fine in strings and comments, not in code. */
const nonAscii = context=>({
    Program: ()=>{
        const src = context.sourceCode;
        const text = src.getText();
        for (let i = 0; i < text.length; i++)
        {
            if (text.charCodeAt(i) < 127)
            {
                continue;
            }
            const node = src.getNodeByRangeIndex(i) || src.getTokenByRangeStart(i);
            if (!node || node.type === 'Literal' || node.type === 'TemplateElement')
            {
                continue;
            }
            const comment = src.getAllComments().some(c=>i >= c.range[0] && i < c.range[1]);
            if (comment)
            {
                continue;
            }
            context.report(node,
                `Non-ascii char outside string literal is not allowed, check character ${i}`);
        }
    },
});

/** `a = b`, never `a=b`. */
const spacesAroundAssignment = context=>{
    const src = context.sourceCode;
    return {
        AssignmentExpression: node=>{
            const parent = node.parent;
            // `for (let i=0; i<n; i+=2)` is idiomatic and stays exempt.
            if (parent.type === 'ForStatement' && (parent.init === node || parent.update === node))
            {
                return;
            }
            if (parent.type === 'SequenceExpression' && parent.parent?.type === 'ForStatement'
                && parent.parent.update === parent)
            {
                return;
            }
            const op = src.getFirstTokenBetween(node.left, node.right);
            if (op.value !== '=')
            {
                return;
            }
            const before = src.getTokenBefore(op);
            const after = src.getTokenAfter(op);
            if (src.isSpaceBetween(before, op) && src.isSpaceBetween(op, after))
            {
                return;
            }
            context.report({ node, message: `Assignment needs a space around the '${op.value}'` });
        },
    };
};

/**
 * Byte positions and lengths are numbers, not 32-bit words: a memory, an arena,
 * pages or frames can pass 2 GiB, where a signed shift or an alignment mask turns
 * a position negative (`(2**31 + 10) & ~7` is -2147483640). Refused: the signed
 * `>>` anywhere (`>>>` for the bits of a word or a count meant to wrap, `/` for a
 * position), and `& ~M` where M is an alignment mask - a literal one below a power
 * of two from 3 up, or `(x - 1)` (`alignUp` and `alignDown` from `src/bytes.js`).
 * Not caught, so said here: `| 0` and `<<` on a position; a count meant to wrap
 * at 2^32 (a ring's, a journal's, a stamp) uses them on purpose, and a rule cannot
 * tell one from the other by its shape.
 */
const noBitAlign = context=>{
    /** @param {any} node */
    const literal = node=>(node.type === 'Literal' && typeof node.value === 'number' ? node.value
        : undefined);
    /** @param {any} mask */
    const alignMask = mask=>{
        const value = literal(mask);
        if (value !== undefined)
        {
            return value >= 3 && Number.isInteger(Math.log2(value + 1));
        }
        return mask.type === 'BinaryExpression' && mask.operator === '-'
            && literal(mask.right) === 1;
    };
    return {
        BinaryExpression: node=>{
            if (node.operator === '>>')
            {
                context.report({ node, message: 'A signed shift turns a position past 2 GiB'
                    + ' negative: `>>>` for a word\'s bits or a wrapping count, `/` for a'
                    + ' position' });
            }
            if (node.operator === '&' && node.right.type === 'UnaryExpression'
                && node.right.operator === '~' && alignMask(node.right.argument))
            {
                context.report({ node, message: 'An alignment mask wraps a position at 2 GiB:'
                    + ' alignUp or alignDown from src/bytes.js' });
            }
        },
    };
};

/**
 * A word of shared memory is an int32: a count kept in one - a clock's hand, a
 * pass, a sequence, a generation - reads negative once it passes 2^31, however
 * long the run takes to get there. Refused, for a value read straight from a word
 * (`Atomics.load`, `add`, `sub`, `exchange`, `compareExchange`, alone or in a sum):
 * `%` on it - a remainder of a negative number is negative, an index before what
 * it indexes - where `(word >>> 0) % n` is meant; and its bare difference compared
 * with 0 (`word - pass >= 0`), where `((word - pass) | 0) >= 0` orders two counts
 * across the wrap; and its difference made unsigned and compared with anything
 * (`((now - was) >>> 0) > window`), which turns a count a step past the other one
 * into a huge distance behind it: stamps' window lowered a mark newer than its own
 * clock so. A value read from a word counts so kept in a `const` first, plainly or
 * through `>>> 0` or `| 0`. A word that cannot reach 2^31, or a difference known
 * never negative, says why in a comment that says `bounded word` on its line or the
 * line before. Not caught, so said here: a value that went through a function or a
 * field first, or a variable assigned more than once.
 */
const wordWrap = context=>{
    const src = context.sourceCode;
    const ATOMICS = new Set(['load', 'add', 'sub', 'exchange', 'compareExchange']);
    /**
     * The one definition of `node`'s variable where it is a `const` given a value.
     *
     * @param {any} node
     */
    const constInit = node=>{
        const variable = src.getScope(node).references.find(/** @param {any} r */ r=>
            r.identifier === node)?.resolved;
        const def = variable?.defs.length === 1 ? variable.defs[0] : null;
        return def?.type === 'Variable' && def.parent.kind === 'const' ? def.node.init : null;
    };
    /** @param {any} node @returns {boolean} */
    const fromWord = node=>{
        if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
            && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Atomics'
            && ATOMICS.has(node.callee.property.name))
        {
            return true;
        }
        return node.type === 'BinaryExpression' && (node.operator === '+' || node.operator === '-')
            && (fromWord(node.left) || fromWord(node.right));
    };
    /**
     * A value read from a word: as `fromWord`, or a `const` given one, plainly or made
     * unsigned or signed (`>>> 0`, `| 0`).
     *
     * @param {any} node @returns {boolean}
     */
    const keptFromWord = node=>{
        if (fromWord(node))
        {
            return true;
        }
        if (node.type === 'BinaryExpression' && ['>>>', '|'].includes(node.operator)
            && zero(node.right))
        {
            return keptFromWord(node.left);
        }
        if (node.type !== 'Identifier')
        {
            return false;
        }
        const init = constInit(node);
        return init !== null && init.type !== 'Identifier' && keptFromWord(init);
    };
    /**
     * A difference of two values one of which is read from a word, made unsigned.
     *
     * @param {any} node
     */
    const unsignedDifference = node=>node.type === 'BinaryExpression' && node.operator === '>>>'
        && zero(node.right) && node.left.type === 'BinaryExpression' && node.left.operator === '-'
        && (keptFromWord(node.left.left) || keptFromWord(node.left.right));
    /** @param {any} node */
    const bounded = node=>src.getAllComments().some(comment=>/bounded word/.test(comment.value)
        && comment.loc.end.line >= node.loc.start.line - 1
        && comment.loc.start.line <= node.loc.end.line);
    /** @param {any} node */
    const zero = node=>node.type === 'Literal' && node.value === 0;
    /** @param {any} node */
    const minusOne = node=>node.type === 'UnaryExpression' && node.operator === '-'
        && node.argument.type === 'Literal' && node.argument.value === 1;
    /**
     * A count read: a doorbell's count (`seen()`), or a constant of one - any word,
     * negative past 2^31, so no value of it can stand for something else. A word read
     * by `Atomics` is not taken for one: many words hold a sign on purpose (an owner, -1
     * for none), and only their declaration says which.
     *
     * @param {any} node
     */
    const countRead = node=>{
        if (node.type === 'CallExpression' && node.arguments.length === 0
            && node.callee.type === 'MemberExpression' && node.callee.property.name === 'seen')
        {
            return true;
        }
        if (node.type !== 'Identifier')
        {
            return false;
        }
        const init = constInit(node);
        return init !== null && init.type !== 'Identifier' && countRead(init);
    };
    const SENTINEL = 'A count read is any word - negative past 2^31 - so -1 or a sign cannot'
        + ' also say something of it: a flag of its own, or say `bounded word` and why';
    return {
        ConditionalExpression: node=>{
            if ([[node.consequent, node.alternate], [node.alternate, node.consequent]].some(
                ([one, other])=>minusOne(one) && countRead(other)) && !bounded(node))
            {
                context.report({ node, message: SENTINEL });
            }
        },
        BinaryExpression: node=>{
            if ([[node.left, node.right], [node.right, node.left]].some(([count, other])=>
                ((['===', '!=='].includes(node.operator) && minusOne(other))
                || (['<', '>='].includes(node.operator) && zero(other) && count === node.left)
                || (['>', '<='].includes(node.operator) && zero(other) && count === node.right))
                && countRead(count)) && !bounded(node))
            {
                context.report({ node, message: SENTINEL });
            }
            if (node.operator === '%' && fromWord(node.left) && !bounded(node))
            {
                context.report({ node, message: 'A word read as an int32 is negative past'
                    + ' 2^31, and so is its remainder: `(word >>> 0) % n`, or say `bounded word`'
                    + ' and why' });
            }
            if (['<', '<=', '>', '>='].includes(node.operator)
                && [[node.left, node.right], [node.right, node.left]].some(([difference, other])=>
                    zero(other) && difference.type === 'BinaryExpression'
                    && difference.operator === '-'
                    && (fromWord(difference.left) || fromWord(difference.right)))
                && !bounded(node))
            {
                context.report({ node, message: 'Two counts of a word compared by a bare'
                    + ' difference misorder across 2^31: `((a - b) | 0)`, or say `bounded word`'
                    + ' and why' });
            }
            if (['<', '<=', '>', '>='].includes(node.operator)
                && (unsignedDifference(node.left) || unsignedDifference(node.right))
                && !bounded(node))
            {
                context.report({ node, message: 'An unsigned difference of two counts of a word'
                    + ' reads one a step past the other as far behind it: `((a - b) | 0)`, or'
                    + ' say `bounded word` and why it is never negative' });
            }
        },
    };
};

/**
 * A function made inside a loop makes a closure each turn, and one that captures a
 * binding of the loop's body makes V8 keep that binding in a context made each turn
 * on entry to the body - the branch that makes the closure taken or not: a reach of
 * a page reached paid 20 ns a call (36 to 57) for a closure in a branch it never took.
 * Refused in the library's source, a function - declared, an expression or an
 * arrow - inside a loop's body, test or update (the loop's own function, not one
 * nested in it): the work goes into a function made once that takes its values as
 * arguments (`chargeReached` in src/memory.js, `placeTaken` in src/frames.js). A
 * loop that is measured cold - a wait, a repair, figures - says why in a comment
 * that says `cold loop` on the closure's line or the line before.
 */
const noLoopClosure = context=>{
    const src = context.sourceCode;
    const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement',
        'DoWhileStatement']);
    const FUNCTIONS = new Set(['FunctionExpression', 'ArrowFunctionExpression',
        'FunctionDeclaration']);
    /** Whether `node` runs each turn of a loop of its own function. @param {any} node */
    const inLoop = node=>{
        let child = node;
        for (let parent = node.parent; parent; parent = parent.parent)
        {
            if (FUNCTIONS.has(parent.type))
            {
                return false;
            }
            // A for's init and a for-of's or for-in's iterable run once.
            if (LOOPS.has(parent.type) && child !== parent.init && child !== parent.right)
            {
                return true;
            }
            child = parent;
        }
        return false;
    };
    /** @param {any} node */
    const cold = node=>src.getAllComments().some(comment=>/cold loop/.test(comment.value)
        && comment.loc.end.line >= node.loc.start.line - 1
        && comment.loc.start.line <= node.loc.start.line);
    /** @param {any} node */
    const check = node=>{
        if (inLoop(node) && !cold(node))
        {
            context.report({ node, message: 'A closure inside a loop is made, and the loop\'s'
                + ' bindings it captures kept in a context, each turn: a function made once'
                + ' taking its values as arguments, or say `cold loop` and why' });
        }
    };
    return { FunctionExpression: check, ArrowFunctionExpression: check,
        FunctionDeclaration: check };
};

/**
 * The words of a memory shared by all that lies in it on a thread (`viewsTo` in src/bytes.js) are
 * read of their object, `views.ints`, at each call: a view of them kept - in an object, an outer
 * binding, a closure - holds the buffer it was made of for as long, and each buffer held is
 * counted at the memory's whole length. Allowed: `views.ints[i]`, `views.ints.length` and the
 * like, an argument of a call, and a `const` read only in the function that declares it.
 */
const noKeptView = context=>{
    const src = context.sourceCode;
    const KEPT = 'A view kept holds its buffer, counted at the memory\'s whole length: read'
        + ' `views.ints` in the call that uses it, a `const` of that function at most';
    /** Whether every use of the binding `id` declares is in its own function. @param {any} id */
    const staysIn = id=>{
        const scope = src.getScope(id);
        const variable = id.type === 'Identifier' ? scope.set.get(id.name) : undefined;
        // Of a whole module a const lives as long as the module.
        return variable !== undefined && scope.variableScope.type === 'function'
            && variable.references.every((/** @type {any} */ one)=>
                one.from.variableScope === scope.variableScope
                && (one.init || !['ReturnStatement', 'Property'].includes(
                    one.identifier.parent.type)
                    && !(one.identifier.parent.type === 'AssignmentExpression'
                        && one.identifier.parent.right === one.identifier)));
    };
    return {
        MemberExpression: (/** @type {any} */ node)=>{
            const { parent } = node;
            if (node.computed || !(node.property.name === 'ints'
                || ['signed', 'doubles'].includes(node.property.name)
                && node.object.name === 'views')
                || (parent.type === 'MemberExpression' && parent.object === node
                    // A part of it holds the buffer as it does, its buffer all the more.
                    && (!['subarray', 'buffer'].includes(parent.property.name)
                        || parent.parent.type === 'CallExpression'
                        && parent.parent.arguments.includes(parent)))
                || (parent.type === 'AssignmentExpression' && parent.left === node)
                || parent.type === 'CallExpression' || parent.type === 'BinaryExpression'
                || (parent.type === 'VariableDeclarator' && parent.parent.kind === 'const'
                    && staysIn(parent.id)))
            {
                return;
            }
            context.report({ node, message: KEPT });
        },
        ObjectPattern: (/** @type {any} */ node)=>{
            const one = node.properties.find((/** @type {any} */ of)=>of.key?.name === 'ints');
            if (one !== undefined && !(node.parent.type === 'VariableDeclarator'
                && node.parent.parent.kind === 'const' && staysIn(one.value)))
            {
                context.report({ node: one, message: KEPT });
            }
        },
    };
};

export const houseStyle = {
    meta: { name: 'bottlify-style', version: '1.0.0' },
    rules: {
        'bracket-placement': { create: bracketPlacement },
        'oneline-ifs': { create: onelineIfs },
        'error-names': { create: errorNames },
        'arrow-spaces': { create: arrowSpaces, meta: { fixable: 'code' } },
        'non-ascii': { create: nonAscii },
        'spaces-around-assignment': { create: spacesAroundAssignment },
        'no-bit-align': { create: noBitAlign },
        'word-wrap': { create: wordWrap },
        'no-loop-closure': { create: noLoopClosure },
        'no-kept-view': { create: noKeptView },
    },
};
