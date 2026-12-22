import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SyntaxKind, type Node } from 'typescript/ast';
import { isCallExpression, isConstructorDeclaration, isExpressionStatement } from 'typescript/ast/is';
import { API } from 'typescript/sync';
import { afterAll, describe, expect, it } from 'vitest';

// Tests run through esbuild, production through tsc. A constructor with parameter properties
// (`constructor(readonly x: T)`) whose super() is not a plain top-level statement compiles, under
// tsc, to `this.x = x` BEFORE super(): a ReferenceError at run time that only the production build
// shows (the production rehearsal found one: every messaging refusal answered 500).
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === 'generated') return []; // Prisma's generated client, not our code
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** The lines of constructors with parameter properties and a super() that isn't a plain top-level statement. */
function nestedSuper(api: API, file: string, code: string): number[] {
  const src = api.createSourceFile(file, code);
  const lines: number[] = [];
  const visit = (n: Node) => {
    if (isConstructorDeclaration(n) && n.body && n.parameters.some((p) => p.modifiers?.length)) {
      const topLevelSuper = n.body.statements.some((s) => isExpressionStatement(s) && isCallExpression(s.expression) && s.expression.expression.kind === SyntaxKind.SuperKeyword);
      const anySuper = n.body.getText().includes('super(');
      if (anySuper && !topLevelSuper) lines.push(src.sourceFile.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    }
    n.forEachChild(visit);
  };
  visit(src.sourceFile);
  src[Symbol.dispose]();
  return lines;
}

describe('build safety', () => {
  const api = new API();
  afterAll(() => api.close());

  it('no derived-class constructor mixes parameter properties with a nested super() call', () => {
    const all = files(join(__dirname, '../../src'));
    expect(all.length).toBeGreaterThan(100);
    expect(all.flatMap((file) => nestedSuper(api, file, readFileSync(file, 'utf8')).map((line) => `${file}:${line}`))).toEqual([]);
  });

  it('the check finds the mistake it is for, and only that', () => {
    const found = (body: string) => nestedSuper(api, '/x.ts', `class A extends B {\n  constructor(readonly x: number) { ${body} }\n}`);
    expect(found('if (x) { super(); } else { super(); }')).toEqual([2]);
    expect(found('super();')).toEqual([]);
  });
});
