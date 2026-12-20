import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';

function violations(file: string, text: string): string[] {
  if (file === 'design/SecretInput.tsx' || !text.includes('secureTextEntry')) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node) {
    if (
      (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === 'secureTextEntry'
    ) {
      hits.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

it('직접 지정과 펼칠 속성을 잡고 공용 부품과 일반 입력은 허용한다', () => {
  const sample = '<><TextInput secureTextEntry /><Field secureTextEntry={flag} /></>;\nconst props = {secureTextEntry: true};';
  expect(violations('screen.tsx', sample)).toEqual(['screen.tsx:1', 'screen.tsx:1', 'screen.tsx:2']);
  expect(violations('design/SecretInput.tsx', sample)).toEqual([]);
  expect(violations('screen.tsx', '<SecretInput testID="secureTextEntry" />')).toEqual([]);
});

it('앱에서 secureTextEntry는 SecretInput만 정한다', () => {
  const root = path.resolve(__dirname, '../src');
  const files = fs.readdirSync(root, {recursive: true, encoding: 'utf8'})
    .filter(file => /\.[jt]sx?$/.test(file));
  expect(files).toContain('screens/ConnectScreen.tsx');
  expect(files.flatMap(file => violations(file, fs.readFileSync(path.join(root, file), 'utf8')))).toEqual([]);
});
