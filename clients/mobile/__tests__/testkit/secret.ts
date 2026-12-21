import {screen} from '@testing-library/react-native';

/** Check rendered text (including split runs) and props such as VoiceOver labels.
 * For redacted output only. A secure input still holds the raw value in its props. */
export function assertSecretMasked(secret: string): void {
  const tree = screen.toJSON();
  if (!secret || !tree) throw new Error('Expected a secret and a mounted screen');
  const text: string[] = [];
  const seen = new Set<object>();
  function visit(node: unknown, rendered: boolean): void {
    if (typeof node === 'string') {
      if (node.includes(secret)) throw new Error('Secret exposed in rendered output');
      if (rendered) text.push(node);
    } else if (node && typeof node === 'object' && !seen.has(node)) {
      seen.add(node);
      if (Array.isArray(node)) {
        node.forEach(child => visit(child, rendered));
      } else if (rendered && 'props' in node && 'children' in node) {
        visit(node.props, false);
        visit(node.children, true);
      } else {
        Object.values(node).forEach(value => visit(value, false));
      }
    }
  }
  visit(tree, true);
  if (text.join('').includes(secret)) throw new Error('Secret exposed in rendered output');
}

/** Check every write, including one immediately overwritten. Never echo clipboard contents. */
export async function withMockClipboard(
  expected: readonly string[],
  action: () => unknown,
): Promise<void> {
  // A module can capture setStringAsync before the test starts. Observe its backing box.
  const box = (jest.requireMock('expo-clipboard') as {__box: {value: string | null}}).__box;
  const previous = Object.getOwnPropertyDescriptor(box, 'value')!;
  const writes: string[] = [];
  Object.defineProperty(box, 'value', {
    configurable: true,
    get: () => writes.at(-1) ?? null,
    set: (text: string) => { writes.push(text); },
  });
  try {
    await action();
    if (writes.length !== expected.length || writes.some((text, i) => text !== expected[i])) {
      throw new Error('Unexpected clipboard writes');
    }
  } finally {
    Object.defineProperty(box, 'value', previous);
  }
}
