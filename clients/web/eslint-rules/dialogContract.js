/**
 * 웹 모달 공용 틀 계약 ESLint 규칙 (#7627).
 *
 * 새 화면이 공용 창 부품(`DialogContent` · `DialogBody` · `ConfirmDialog`)을 우회해
 * 원시 `role="dialog"`/`role="alertdialog"`를 직접 조립하거나, 가운데 모달(`variant="modal"`)에서
 * `DialogBody`를 빼먹어 폭·높이·스크롤·초점 계약이 깨지는 것을 린트 단계에서 차단한다.
 *
 * ── 규칙 셋 ────────────────────────────────────────────────────────────────
 *
 * 1. `momo/no-raw-dialog-role` (`src/features/**\/*.tsx`, 시험 및 허용 목록 제외):
 *    JSX 요소에 원시 `role="dialog"` 또는 `role="alertdialog"`를 직접 적는 것을 막는다.
 *    일반 창은 `@/design/ui/dialog`의 `DialogContent`를, 확인 창은 `@/design/ui/confirm-dialog`의
 *    `ConfirmDialog`를 써야 한다.
 *
 * 2. `momo/dialog-modal-body` (`src/features/**\/*.tsx`, 시험 및 허용 목록 제외):
 *    `DialogContent`가 가운데 모달(`variant` 생략 또는 `variant="modal"`)일 때
 *    하위에 `DialogBody`가 없으면 오류로 막는다. 시트(`variant="sheet"`),
 *    라이트박스(`variant="lightbox"`), 전폭 창(`variant="full"`)은 제외한다.
 *
 * 3. `momo/dialog-contract-primitives` (`src/design/ui/dialog.tsx`):
 *    위 규칙이 이름으로 겨누는 `DialogContent` · `DialogBody`가 정의 파일에 아직 export되어
 *    있는지 확인해 이름 변경 시 규칙이 조용히 눈먼 초록이 되지 않게 한다.
 */

const NON_MODAL_VARIANTS = new Set(["sheet", "lightbox", "full"]);
const RAW_DIALOG_ROLES = new Set(["dialog", "alertdialog"]);
const REQUIRED_PRIMITIVES = ["DialogContent", "DialogBody"];

function jsxTagName(opening) {
  return opening.name?.type === "JSXIdentifier" ? opening.name.name : null;
}

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? null;
  }
  if (node.type === "JSXExpressionContainer") {
    return staticStringValue(node.expression);
  }
  if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" || node.type === "ParenthesizedExpression") {
    return staticStringValue(node.expression);
  }
  return null;
}

function attrOf(opening, name) {
  return opening.attributes.find(
    (attr) =>
      attr.type === "JSXAttribute" &&
      attr.name?.type === "JSXIdentifier" &&
      attr.name.name === name
  );
}

/**
 * JSX 자식 트리 안에 `<DialogBody>`가 있는지 재귀 탐색한다.
 * 같은 파일의 `const body = <DialogBody>...</DialogBody>` 별칭과
 * 로컬 헬퍼 컴포넌트(`<AgentForm />` 등)도 최대 2단계 따라간다.
 */
function subtreeContainsDialogBody(nodes, varInits, fnDecls, seenNames, depth = 0) {
  if (!nodes || depth > 24) return false;
  const list = Array.isArray(nodes) ? nodes : [nodes];
  for (const node of list) {
    if (!node || typeof node !== "object") continue;
    switch (node.type) {
      case "JSXElement": {
        const name = jsxTagName(node.openingElement);
        if (name === "DialogBody") return true;
        if (name && !seenNames.has(name) && seenNames.size < 4) {
          const target = fnDecls.get(name) ?? varInits.get(name);
          if (target) {
            seenNames.add(name);
            const found = subtreeContainsDialogBody(target, varInits, fnDecls, seenNames, depth + 1);
            seenNames.delete(name);
            if (found) return true;
          }
        }
        if (subtreeContainsDialogBody(node.children, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      }
      case "JSXFragment":
        if (subtreeContainsDialogBody(node.children, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "JSXExpressionContainer":
        if (subtreeContainsDialogBody(node.expression, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "ConditionalExpression":
        if (
          subtreeContainsDialogBody(node.consequent, varInits, fnDecls, seenNames, depth + 1) ||
          subtreeContainsDialogBody(node.alternate, varInits, fnDecls, seenNames, depth + 1)
        ) {
          return true;
        }
        break;
      case "LogicalExpression":
        if (
          subtreeContainsDialogBody(node.left, varInits, fnDecls, seenNames, depth + 1) ||
          subtreeContainsDialogBody(node.right, varInits, fnDecls, seenNames, depth + 1)
        ) {
          return true;
        }
        break;
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
        if (subtreeContainsDialogBody(node.expression, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "ArrayExpression":
        if (subtreeContainsDialogBody(node.elements, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "CallExpression":
        if (subtreeContainsDialogBody(node.arguments, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration":
        if (subtreeContainsDialogBody(node.body, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "BlockStatement":
        if (subtreeContainsDialogBody(node.body, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "IfStatement":
        if (
          subtreeContainsDialogBody(node.consequent, varInits, fnDecls, seenNames, depth + 1) ||
          subtreeContainsDialogBody(node.alternate, varInits, fnDecls, seenNames, depth + 1)
        ) {
          return true;
        }
        break;
      case "ReturnStatement":
        if (subtreeContainsDialogBody(node.argument, varInits, fnDecls, seenNames, depth + 1)) {
          return true;
        }
        break;
      case "Identifier": {
        if (seenNames.size < 4 && !seenNames.has(node.name) && varInits.has(node.name)) {
          seenNames.add(node.name);
          const found = subtreeContainsDialogBody(
            varInits.get(node.name),
            varInits,
            fnDecls,
            seenNames,
            depth + 1
          );
          seenNames.delete(node.name);
          if (found) return true;
        }
        break;
      }
      default:
        break;
    }
  }
  return false;
}

const noRawDialogRoleRule = {
  meta: {
    type: "problem",
    messages: {
      rawDialogRole:
        '원시 role="{{role}}"를 직접 쓰지 마세요. 일반 창은 @/design/ui/dialog의 DialogContent를, 확인 창은 @/design/ui/confirm-dialog의 ConfirmDialog를 쓰세요 (#7627).',
    },
    schema: [],
  },
  create(context) {
    return {
      JSXAttribute(node) {
        if (node.name?.type !== "JSXIdentifier" || node.name.name !== "role") return;
        const value = staticStringValue(node.value);
        if (value && RAW_DIALOG_ROLES.has(value)) {
          context.report({ node, messageId: "rawDialogRole", data: { role: value } });
        }
      },
      JSXSpreadAttribute(node) {
        if (node.argument?.type !== "ObjectExpression") return;
        for (const prop of node.argument.properties) {
          if (prop.type !== "Property" || prop.computed) continue;
          const keyName =
            prop.key.type === "Identifier"
              ? prop.key.name
              : prop.key.type === "Literal"
                ? String(prop.key.value)
                : null;
          if (keyName !== "role") continue;
          const value = staticStringValue(prop.value);
          if (value && RAW_DIALOG_ROLES.has(value)) {
            context.report({ node: prop, messageId: "rawDialogRole", data: { role: value } });
          }
        }
      },
    };
  },
};

const dialogModalBodyRule = {
  meta: {
    type: "problem",
    messages: {
      missingDialogBody:
        '가운데 모달(variant="modal")의 DialogContent에는 DialogBody를 포함해야 합니다. 시트·라이트박스·전폭 창이라면 variant="sheet" | "lightbox" | "full"을 명시하세요 (#7627).',
    },
    schema: [],
  },
  create(context) {
    const varInits = new Map();
    const fnDecls = new Map();
    const pendingDialogs = [];

    return {
      VariableDeclarator(node) {
        if (node.id?.type === "Identifier" && node.init) {
          varInits.set(node.id.name, node.init);
        }
      },
      FunctionDeclaration(node) {
        if (node.id?.type === "Identifier") {
          fnDecls.set(node.id.name, node);
        }
      },
      JSXElement(node) {
        if (jsxTagName(node.openingElement) !== "DialogContent") return;
        const variantAttr = attrOf(node.openingElement, "variant");
        if (variantAttr) {
          const variantValue = staticStringValue(variantAttr.value);
          if (variantValue && NON_MODAL_VARIANTS.has(variantValue)) return;
        }
        pendingDialogs.push(node);
      },
      "Program:exit"() {
        for (const node of pendingDialogs) {
          if (!subtreeContainsDialogBody(node.children, varInits, fnDecls, new Set())) {
            context.report({
              node: node.openingElement,
              messageId: "missingDialogBody",
            });
          }
        }
      },
    };
  },
};

const dialogContractPrimitivesRule = {
  meta: {
    type: "problem",
    messages: {
      missingPrimitive:
        "모달 계약 린트 규칙이 겨누는 컴포넌트 `{{name}}` 가 이 파일에서 export 되지 않습니다. 이름이 바뀌었다면 eslint-rules/dialogContract.js 도 함께 고치세요 (#7627).",
    },
    schema: [],
  },
  create(context) {
    const exported = new Set();
    return {
      ExportNamedDeclaration(node) {
        if (node.declaration?.type === "FunctionDeclaration" && node.declaration.id) {
          exported.add(node.declaration.id.name);
        }
        if (node.declaration?.type === "VariableDeclaration") {
          for (const decl of node.declaration.declarations) {
            if (decl.id?.type === "Identifier") exported.add(decl.id.name);
          }
        }
        for (const spec of node.specifiers ?? []) {
          if (spec.exported?.type === "Identifier") exported.add(spec.exported.name);
        }
      },
      "Program:exit"(program) {
        for (const name of REQUIRED_PRIMITIVES) {
          if (!exported.has(name)) {
            context.report({ node: program, messageId: "missingPrimitive", data: { name } });
          }
        }
      },
    };
  },
};

export const dialogContractPlugin = {
  rules: {
    "no-raw-dialog-role": noRawDialogRoleRule,
    "dialog-modal-body": dialogModalBodyRule,
    "dialog-contract-primitives": dialogContractPrimitivesRule,
  },
};
