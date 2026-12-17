/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The names the dictionary's gate interns: of both widths and of lengths that
 * differ, so an entry read with another's end or units is not one of them.
 *
 * @param {number} n
 */
export const nameOf = n=>(n % 3 === 0 ? `name-${n}-${'x'.repeat(n % 17)}`
    : n % 3 === 1 ? `имя-${n}` : `été-${n}-${'😀'.repeat(n % 5)}`);
