import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The guard cannot be undone once applied, so each check runs in its own
 * Node process instead of changing Object.prototype for the test runner.
 */
function run(body: string): string {
  const guard = path.resolve(__dirname, '../lib/security/freeze.ts');
  const script = `
    'use strict';
    const { freezeGlobalPrototypes } = require(${JSON.stringify(guard)});
    freezeGlobalPrototypes();
    freezeGlobalPrototypes();
    ${body}
  `;
  return execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
  }).trim();
}

const attempt = (code: string) =>
  `try { ${code}; console.log('allowed'); } catch (e) { console.log(e.constructor.name); }`;

describe('prototype-pollution guard', () => {
  it('lets a library set constructor on its own prototype', () => {
    expect(
      run(`
        function Child() {}
        Child.prototype = Object.create({});
        Child.prototype.constructor = Child;
        console.log(new Child().constructor === Child, ({}).constructor === Object);
      `),
    ).toBe('true true');
  });

  it('blocks rebinding Object.prototype.constructor', () => {
    expect(run(attempt('Object.prototype.constructor = 1'))).toBe('TypeError');
    expect(run(attempt("Object.defineProperty(Object.prototype, 'constructor', { value: 1 })"))).toBe(
      'TypeError',
    );
  });

  it('blocks __proto__ assignment from a parsed JSON body', () => {
    expect(
      run(attempt(`const t = {}; const s = JSON.parse('{"__proto__":{"isAdmin":true}}');
        for (const k in s) t[k] = s[k]`)),
    ).toBe('TypeError');
  });
});
