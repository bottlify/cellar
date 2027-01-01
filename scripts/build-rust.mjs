/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the crate in `rust/` into `src/kernel-wasm.js`, and with what only the tests call into
 * `src/kernel-gate.fixture.js`, for a memory of 32-bit addresses and of
 * 64-bit ones. The bytes are kept in the tree, so only who changes `rust/` needs a compiler;
 * `kernel.test.js` says where they are behind.
 *
 *     rustup toolchain install 1.100.1 -c rust-src -t wasm32-unknown-unknown
 *     node scripts/build-rust.mjs
 *
 * No library with atomics comes with the compiler, nor any for 64-bit addresses, so `core` is
 * built from its sources, which the compiler does under its nightly's switch.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** The compiler the committed bytes come from, bottlify's too: another one's are other bytes. */
const RUSTC = '1.100.1';
/** The most a memory of each width has: an import that declares it links against any. */
const TARGETS = /** @type {const} */ ([['32', 'wasm32-unknown-unknown', 2 ** 32],
    ['64', 'wasm64-unknown-unknown', 2 ** 34]]);

/** The SHA-256 of what the modules are built from. */
export const sourceDigest = ()=>{
    const digest = createHash('sha256').update(readFileSync(join(ROOT, 'rust/Cargo.toml')));
    for (const name of readdirSync(join(ROOT, 'rust/src')).sort())
    {
        digest.update(name).update(readFileSync(join(ROOT, 'rust/src', name)));
    }
    return digest.digest('hex');
};

/**
 * A module asks for the memory and nothing else, and keeps nothing in it: no data, and no place
 * for a stack.
 *
 * @param {WebAssembly.Module} module @param {string} target
 */
function refuseState(module, target){
    const asked = WebAssembly.Module.imports(module).map(({ name })=>name).join();
    const kept = WebAssembly.Module.exports(module).filter(({ kind })=>kind !== 'function');
    if (asked !== 'memory' || kept.length > 0)
    {
        throw new Error(`build-rust: ${target} asks for ${asked} and gives ${
            kept.map(({ name })=>name).join()}`);
    }
}

/**
 * The sections of a module by number, their bytes.
 *
 * @param {Uint8Array} bytes
 */
function sectionsOf(bytes){
    /** @type {Map<number, Uint8Array>} */
    const sections = new Map();
    for (let at = 8; at < bytes.length;)
    {
        const id = bytes[at++];
        let length = 0;
        for (let shift = 0, more = true; more; shift += 7)
        {
            length += (bytes[at] & 0x7f) * 2 ** shift;
            more = (bytes[at++] & 0x80) !== 0;
        }
        sections.set(id, bytes.subarray(at, at + length));
        at += length;
    }
    return sections;
}
const [GLOBALS, DATA] = [6, 11];

/** @param {string} directory @param {string} target @param {number} most @param {string} features */
function compile(directory, target, most, features){
    const flags = ['-Ctarget-feature=+atomics,+bulk-memory,+mutable-globals',
        '-Clink-arg=--import-memory', '-Clink-arg=--shared-memory',
        `-Clink-arg=--max-memory=${most}`, '-Clink-arg=-zstack-size=0', '-Clink-arg=--no-entry',
        `--remap-path-prefix=${directory}=cellar`];
    execFileSync('cargo', [`+${RUSTC}`, 'rustc', '--quiet', '--release', '-Zbuild-std=core',
        '--features', features, '--crate-type', 'cdylib', '--target', target, '--',
        '-D', 'warnings'],
    { cwd: directory, stdio: 'inherit', env: { ...process.env, RUSTC_BOOTSTRAP: '1',
        CARGO_TARGET_DIR: join(directory, 'target'), CARGO_PROFILE_RELEASE_OPT_LEVEL: '3',
        CARGO_PROFILE_RELEASE_LTO: 'fat', CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '1',
        CARGO_PROFILE_RELEASE_PANIC: 'abort', CARGO_PROFILE_RELEASE_STRIP: 'symbols',
        CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') } });
    const bytes = readFileSync(join(directory, 'target', target, 'release', 'cellar.wasm'));
    refuseState(new WebAssembly.Module(bytes), target);
    const sections = sectionsOf(bytes);
    if (sections.has(DATA) || sections.has(GLOBALS))
    {
        throw new Error(`build-rust: ${target} keeps something in the memory, where it has no`
            + ` place: ${sections.has(DATA) ? 'statics' : 'a stack'}`);
    }
    return bytes;
}

/** What is built: a file of `src/`, by the features of the crate. */
const FILES = Object.freeze({ 'kernel-wasm.js': 'module',
    'kernel-gate.fixture.js': 'module,gate' });

function build(){
    const directory = mkdtempSync(join(tmpdir(), 'cellar-rust-'));
    try
    {
        cpSync(join(ROOT, 'rust/src'), join(directory, 'src'), { recursive: true });
        cpSync(join(ROOT, 'rust/Cargo.toml'), join(directory, 'Cargo.toml'));
        for (const [file, features] of Object.entries(FILES))
        {
            const made = TARGETS.map(([width, target, most])=>{
                const bytes = compile(directory, target, most, features);
                console.log(`${file}: ${target} ${bytes.length} bytes`);
                return `
/** For a memory of ${width}-bit addresses, base64. */
export const KERNEL_${width} = [
${/** @type {string[]} */ (bytes.toString('base64').match(/.{1,92}/g))
        .map(line=>`    '${line}',`).join('\n')}
].join('');
`;
            });
            writeFileSync(join(ROOT, 'src', file), `/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Generated by scripts/build-rust.mjs from rust/: never edit this file.

/** The SHA-256 of the sources it was built from. */
export const SOURCE_SHA256 = '${sourceDigest()}';
${made.join('')}`);
        }
    }
    finally
    {
        rmSync(directory, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
{
    build();
}
