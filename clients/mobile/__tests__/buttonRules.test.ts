import {readdirSync, readFileSync} from 'fs';
import {join, relative} from 'path';
import ts from 'typescript';

/**
 * 폰 단추의 모양과 차례는 부품과 토큰이 정한다 (ADR-0189 증보 9, owner 2026-12-24, #8126). 웹 짝은 clients/web/src/design/buttonRules.test.ts.
 *
 * 손으로 그린 단추는 화면마다 테두리의 세기와 모서리가 달랐고, 눌리지 않는 꼬리표가 테두리를 둘러 단추처럼 읽혔다. src 전체를 훑어 네 가지가
 * 어긋나면 빨개진다: 손으로 그린 단추 · 누르는 것의 옅은 테두리 · 나란히 선 차례 · 꼬리표의 테두리. 눌림 · 잠김 · 큰 글자의 쌓기 차례는
 * buttonFamily · sheetParts 가 그려서 잰다.
 */
const SRC = join(__dirname, '../src');

/** 공용 단추가 아닌 까닭이 있는 자리(파일#style). 까닭이 사라지면 지운다. */
const NOT_A_BUTTON: Readonly<Record<string, string>> = {
  'design/PickedField.tsx#chip': '고른 사람을 빼는 칩(칩 어디를 눌러도 빠진다)',
  'design/ThemeControl.tsx#solid': '배경 단색을 고르는 칸',
  'design/sheetParts.tsx#destructive': '확인 단계 부품 자신(누름을 받는 때를 스스로 잰다)',
  'design/sheetParts.tsx#secondary': '확인 단계 부품 자신',
  'design/sheetParts.tsx#tile': '아이콘 아래 낱말이 서는 빠른 행동 타일 부품',
  'features/attachments/PhotoGridCard.tsx#pill': '사진 카드 머리의 변신하는 알약(확정 치수)',
  'features/attachments/PhotoGridCard.tsx#primary': '사진 카드의 확정 치수(photoCardDesign)',
  'features/attachments/VideoViewerPage.tsx#retry': '영상 위 어두운 유리 — 테마의 면을 쓰지 않는다',
  'features/conversation/ConversationSearchRow.tsx#token': '찾는 칸 안에 선 고른 날짜(누르면 풀린다)',
  'features/conversation/JumpPill.tsx#pill': '목록 위에 떠 있는 이동 알약',
  'features/conversation/LongPressHint.tsx#coach': '눌러 닫는 안내 말풍선',
  'features/conversation/RequestBundleCard.tsx#value': '변경 전후 값과 화살표로 상세를 여닫는 줄',
  'features/decisionStage/DecisionStage.tsx#thumbnail': '시안을 고르는 칸',
  'features/expressions/ExpressionSetApprovalCard.tsx#kindPill': '종류를 고르는 칩',
  'features/expressions/setCardParts.tsx#button': '동작 줄이기에서 표시기를 빼는 카드 단추(모양은 공용과 같다)',
  'features/home/latest/HomePane.tsx#fresh': '목록 위에 떠 있는 이동 알약',
  'features/inbox/ApprovalDecision.tsx#button': '승인 · 거부의 잠긴 모양(왜 못 누르는지 읽혀야 한다)',
  'features/inbox/InboxAsk.tsx#value': '인박스에서 승인 근거를 여닫는 값 줄',
  'features/memory/EvidencePills.tsx#pill': '근거 글로 가는 줄 안의 작은 알약',
  'features/memory/MemoryProposalCard.tsx#evidenceRow': '근거 글 한 줄',
  'features/memory/MemoryReceiptChip.tsx#chip': '참고한 기억을 여는 줄 안의 작은 알약',
  'features/profile/PauseUntilCustom.tsx#chip': '때를 고르는 칩',
  'features/work/WorkConversation.tsx#chip': '답을 고르는 칩',
  'features/work/WorkConversation.tsx#unseen': '목록 위에 떠 있는 이동 알약',
  'screens/TeamBoardScreen.tsx#filter': '고르는 탭',
  'screens/WorkJobsScreen.tsx#filter': '고르는 탭',
};
/** 고르는 칸과 떠 있는 이동 알약은 제 테두리를 쓴다. 나머지 예외는 보조 단추와 같은 세기여야 한다. */
const CHOICES: readonly string[] = [
  'design/ThemeControl.tsx#solid',
  'features/conversation/JumpPill.tsx#pill',
  'features/decisionStage/DecisionStage.tsx#thumbnail',
  'features/expressions/ExpressionSetApprovalCard.tsx#kindPill',
  'features/profile/PauseUntilCustom.tsx#chip',
  'features/work/WorkConversation.tsx#chip',
  'screens/TeamBoardScreen.tsx#filter',
  'screens/WorkJobsScreen.tsx#filter',
];

type Entry = Record<string, string>;
interface Found {
  handmade: string[];
  framed: string[];
  misplaced: string[];
  framedTags: string[];
}

const PRESSABLE = /Pressable$|^Touchable/;
const WORDS = /^(?:Animated\.)?(?:Text|Sentence)$/;
const GLYPH = /^(?:Animated\.)?(?:Image|ActivityIndicator)$|Icon$|Glyph$|Mark$/;
/** 공용 단추의 세기. 2 = 주 · 위험, 1 = 보조, 0 = 조용한. */
const STRENGTH: Readonly<Record<string, number>> = {PrimaryButton: 2, DangerButton: 2, OutlineButton: 1, QuietButton: 0};

const opening = (n: ts.Node) =>
  ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
const attribute = (o: ts.JsxOpeningLikeElement, name: string) =>
  o.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === name)?.initializer;
const unwrap = (n: ts.Node): ts.Node => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) ? unwrap(n.expression) : n);
const entryOf = (o: ts.ObjectLiteralExpression): Entry =>
  Object.fromEntries(o.properties.filter(ts.isPropertyAssignment).map(p => [p.name.getText(), p.initializer.getText()]));

export function inspect(name: string, source: string): Found {
  const found: Found = {handmade: [], framed: [], misplaced: [], framedTags: []};
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // 한 파일에 StyleSheet 가 둘일 수 있다. 같은 이름은 모두 본다.
  const sheet = new Map<string, Entry[]>();
  const held = new Map<string, ts.Node>();
  const collect = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.getText() === 'StyleSheet.create' && n.arguments[0]) {
      const made = unwrap(n.arguments[0]);
      if (ts.isObjectLiteralExpression(made))
        for (const p of made.properties)
          if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer))
            sheet.set(p.name.getText(), [...(sheet.get(p.name.getText()) ?? []), entryOf(p.initializer)]);
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const value = unwrap(n.initializer);
      if (opening(value) || ts.isConditionalExpression(value) || ts.isBinaryExpression(value)) held.set(n.name.text, value);
    }
    ts.forEachChild(n, collect);
  };
  collect(file);

  /** 쉴 때의 style. 조건이 붙은 것(눌림 · 고름)은 빼되, 두 갈래가 모두 style 이면 둘에 다 있는 것은 늘 있는 것이다. */
  const resting = (node: ts.Node | undefined): {key: string; entries: Entry[]}[] => {
    if (!node) return [];
    const n = unwrap(node);
    if (ts.isJsxExpression(n)) return resting(n.expression);
    if (ts.isArrowFunction(n)) return resting(n.body);
    if (ts.isArrayLiteralExpression(n)) return n.elements.flatMap(resting);
    if (ts.isObjectLiteralExpression(n)) return [{key: 'inline', entries: [entryOf(n)]}];
    if (ts.isConditionalExpression(n)) {
      const [yes, no] = [n.whenTrue, n.whenFalse].map(b => Object.assign({}, ...resting(b).flatMap(s => s.entries)) as Entry);
      const both = Object.fromEntries(Object.entries(no!).filter(([k]) => k in yes!)) as Entry;
      if ([yes!, no!].every(e => solid(e) || painted(e))) both.backgroundColor = 'either';
      return [{key: 'either', entries: [both]}];
    }
    if (ts.isPropertyAccessExpression(n)) return [{key: n.name.text, entries: sheet.get(n.name.text) ?? []}];
    return [];
  };
  const children = (nodes: readonly ts.Node[], through = false): ts.JsxOpeningLikeElement[][] =>
    nodes.reduce<ts.JsxOpeningLikeElement[][]>((rows, raw) => {
      let branches: ts.JsxOpeningLikeElement[][] = [[]];
      const n = unwrap(raw);
      const o = opening(n);
      if (o) {
        // 폭을 나누는 View 는 투명하다: 그 안의 단추가 이 줄에 선다.
        branches = through && o.tagName.getText() === 'View' && ts.isJsxElement(n) ? children(n.children, true) : [[o]];
      } else if (ts.isJsxFragment(n)) branches = children(n.children, through);
      else if (ts.isJsxExpression(n) && n.expression) branches = children([n.expression], through);
      else if (ts.isBinaryExpression(n)) branches = children([n.right], through);
      else if (ts.isConditionalExpression(n)) branches = [...children([n.whenTrue], through), ...children([n.whenFalse], through)];
      else if (through && ts.isIdentifier(n) && held.has(n.text)) branches = children([held.get(n.text) as ts.Node], through);
      const next = rows.flatMap(row => branches.map(b => [...row, ...b]));
      return next.length > 64 ? next.slice(0, 64) : next;
    }, [[]]);
  const solid = (e: Entry) => e.borderWidth !== undefined && !/^0$|hairline/.test(e.borderWidth) && e.borderColor !== "'transparent'";
  const painted = (e: Entry) => e.backgroundColor !== undefined && e.backgroundColor !== "'transparent'";

  const visit = (n: ts.Node): void => {
    const o = opening(n);
    if (o) {
      const tag = o.tagName.getText();
      const styles = resting(attribute(o, 'style'));
      const entries = styles.flatMap(s => s.entries);
      const key = name + '#' + (styles[0]?.key ?? 'none');
      const inside = ts.isJsxElement(n) ? [...new Set(children(n.children).flat())].map(c => c.tagName.getText()) : [];
      const wordy = inside.some(t => WORDS.test(t)) && inside.every(t => WORDS.test(t) || GLYPH.test(t));
      if (PRESSABLE.test(tag) && wordy) {
        const body = Object.assign({}, ...entries) as Entry;
        if (body.borderRadius !== undefined && (solid(body) || painted(body))) {
          // 승인 근거를 접는 두 줄은 펼침 상태를 알릴 때만 예외로 인정한다.
          const disclosure = key.endsWith('#value') && key in NOT_A_BUTTON;
          const expands = attribute(o, 'onPress') && /\bexpanded\b/.test(attribute(o, 'accessibilityState')?.getText() ?? '');
          found.handmade.push(disclosure && !expands ? key + ':missing-expanded' : key);
        }
        if (solid(body) && !/controlLook/.test(body.borderColor ?? '')) found.framed.push(key);
      }
      if (tag === 'View' && ts.isJsxElement(n) && entries.some(e => e.flexDirection === "'row'")) {
        const strengths = children(n.children, true).map(row => row.map(c => STRENGTH[c.tagName.getText()]).filter((s): s is number => s !== undefined));
        if (strengths.some(row => row.some((s, i) => i > 0 && s < (row[i - 1] as number)))) found.misplaced.push(key);
      }
      const label = /^(?:Animated\.)?(?:Text|View)$/.test(tag) && !attribute(o, 'onPress');
      const pill = (e: Entry) => solid(e) && e.paddingHorizontal !== undefined && /pill|badge|\.sm$/.test(e.borderRadius ?? '');
      if (label && (tag.endsWith('Text') || wordy) && entries.some(pill)) found.framedTags.push(key);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(e => {
    const path = join(dir, e.name);
    return e.isDirectory() ? sources(path) : /\.tsx$/.test(e.name) ? [path] : [];
  });
}

const all = sources(SRC).map(path => inspect(relative(SRC, path).split('\\').join('/'), readFileSync(path, 'utf8')));
const every = (kind: keyof Found) => [...new Set(all.flatMap(f => f[kind]))].sort();

describe('폰 단추의 모양과 차례 (ADR-0189 증보 9)', () => {
  it('src 를 실제로 훑는다', () => {
    expect(all.length).toBeGreaterThan(200);
  });

  it('단추는 공용 부품이다 — 손으로 그린 자리는 까닭이 적힌 것뿐이고, 사라진 예외는 지운다', () => {
    expect(every('handmade')).toEqual(Object.keys(NOT_A_BUTTON).sort());
  });

  it('누르는 것의 테두리는 보조 단추와 같은 세기다 (고르는 칸은 제 테두리)', () => {
    expect(every('framed')).toEqual([...CHOICES].sort());
  });

  it('나란히 선 단추는 조용한 → 보조 → 주 차례다', () => {
    expect(every('misplaced')).toEqual([]);
  });

  it('눌리지 않는 꼬리표는 테두리를 두르지 않는다', () => {
    expect(every('framedTags')).toEqual([]);
  });

  it('검사 자신이 잡는다', () => {
    const styles =
      "const s = StyleSheet.create({row: {flexDirection: 'row'}, col: {gap: 8}, half: {flex: 1}," +
      ' gray: {borderRadius: radius.pill, backgroundColor: color.surfaceMuted}, on: {backgroundColor: color.surfacePressed}, bare: {borderRadius: radius.sm},' +
      " line: {borderRadius: radius.sm, borderWidth: 1, borderColor: color.border}, hair: {borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border, paddingHorizontal: 8}," +
      ' control: {borderRadius: radius.pill, borderWidth: 1, borderColor: controlLook(color).line},' +
      ' tag: {borderRadius: radius.pill, borderWidth: 1, borderColor: color.border, paddingHorizontal: 8}});';
    const look = (jsx: string) => inspect('x.tsx', styles + 'const X = () => { const go = <PrimaryButton label="a" />; return ' + jsx + '; };');
    const press = (style: string) => look('<Pressable onPress={f} style={({pressed}) => [' + style + ', pressed && s.on]}><Text>a</Text></Pressable>');
    // 손으로 그린 단추와 옅은 테두리. 눌림에만 칠하는 글자 단추는 아니다.
    expect([press('s.gray').handmade, press('s.line').handmade, press('s.bare').handmade, press('s.bare, quiet ? s.gray : s.line').handmade, press('s.bare, chosen ? s.gray : s.half').handmade]).toEqual([['x.tsx#gray'], ['x.tsx#line'], [], ['x.tsx#bare'], []]);
    expect([press('s.line').framed, press('s.control').framed]).toEqual([['x.tsx#line'], []]);
    // 차례: 바로 선 것 · 폭을 나누는 View 안 · 조건 · 변수. 세로로 쌓는 자리와 바른 차례는 지나간다.
    const cancel = '<OutlineButton label="b" />';
    const main = '<PrimaryButton label="a" />';
    const row = (inside: string, style = 's.row') => look('<View style={' + style + '}>' + inside + '</View>').misplaced.length;
    expect([row(main + cancel), row('<View style={s.half}>' + main + '</View><View style={s.half}>' + cancel + '</View>'), row(main + '{open ? ' + cancel + ' : null}'), row('{go}' + cancel), row(cancel + '<QuietButton label="c" />')]).toEqual([1, 1, 1, 1, 1]);
    expect([row(cancel + main), row('<QuietButton label="c" />' + cancel + '{go}'), row('{open ? ' + main + ' : ' + cancel + '}'), row(main + cancel, 's.col')]).toEqual([0, 0, 0, 0]);
    // 꼬리표: 테두리만 두른 것이 걸리고, 머리카락 선과 누르는 것은 지나간다.
    const tag = (style: string) => look('<View style={' + style + '}><Text>a</Text></View>').framedTags.length;
    expect([tag('s.tag'), tag('[s.tag, warn && s.on]'), tag('s.hair'), press('s.tag').framedTags.length]).toEqual([1, 1, 0, 0]);
  });
});
