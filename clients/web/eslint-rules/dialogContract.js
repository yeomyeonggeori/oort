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

import path from "node:path";

const NON_MODAL_VARIANTS = new Set(["sheet", "lightbox", "full"]);
const RAW_DIALOG_ROLES = new Set(["dialog", "alertdialog"]);
const REQUIRED_PRIMITIVES = ["DialogContent", "DialogBody"];
const DIALOG_PRIMITIVE_NAMES = new Set(REQUIRED_PRIMITIVES);

function isDialogModuleSource(source, filename) {
  if (typeof source !== "string") return false;
  if (/^@\/design\/ui\/dialog(?:\.[jt]sx?)?$/.test(source)) return true;
  if (source.startsWith(".") && filename) {
    const resolved = path.resolve(path.dirname(filename), source).replace(/\\/g, "/");
    return /(?:^|\/)src\/design\/ui\/dialog(?:\.[jt]sx?)?$/.test(resolved);
  }
  return false;
}

function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression")
  ) {
    current = current.expression;
  }
  return current;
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
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return staticStringValue(node.expression);
  }
  return null;
}

function staticMemberPropertyName(memberExpr) {
  if (!memberExpr || memberExpr.type !== "MemberExpression") return null;
  if (!memberExpr.computed && memberExpr.property?.type === "Identifier") {
    return memberExpr.property.name;
  }
  if (memberExpr.computed) {
    return staticStringValue(memberExpr.property);
  }
  return null;
}

function findObjectPatternPropertyKey(pattern, targetId) {
  for (const prop of pattern.properties ?? []) {
    if (prop.type !== "Property") continue;
    const matchesTarget =
      prop.value === targetId ||
      (prop.value?.type === "AssignmentPattern" && prop.value.left === targetId);
    if (!matchesTarget) continue;
    if (!prop.computed && prop.key?.type === "Identifier") return prop.key.name;
    return staticStringValue(prop.key);
  }
  return null;
}

function buildRefToVarMap(sourceCode) {
  const refToVar = new Map();
  for (const scope of sourceCode.scopeManager?.scopes ?? []) {
    for (const ref of scope.references) {
      if (ref.resolved) {
        refToVar.set(ref.identifier, ref.resolved);
      }
    }
  }
  return refToVar;
}

function resolveExprToDialogNamespace(expr, env, seenVars) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped || unwrapped.type !== "Identifier") return false;
  const variable = env.refToVar.get(unwrapped);
  return resolveVariableToDialogNamespace(variable, env, seenVars);
}

function resolveVariableToDialogNamespace(variable, env, seenVars) {
  if (!variable || seenVars.has(variable)) return false;
  seenVars.add(variable);
  for (const def of variable.defs ?? []) {
    if (def.type === "ImportBinding") {
      const importDecl = def.parent;
      if (
        importDecl?.type === "ImportDeclaration" &&
        importDecl.importKind !== "type" &&
        def.node?.type === "ImportNamespaceSpecifier" &&
        isDialogModuleSource(importDecl.source?.value, env.filename)
      ) {
        return true;
      }
    } else if (
      def.type === "Variable" &&
      def.node?.type === "VariableDeclarator" &&
      def.node.id === def.name &&
      def.node.init
    ) {
      if (resolveExprToDialogNamespace(def.node.init, env, seenVars)) {
        return true;
      }
    }
  }
  return false;
}

function resolveExprToDialogPrimitive(expr, env, seenVars) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped) return null;
  if (unwrapped.type === "Identifier") {
    const variable = env.refToVar.get(unwrapped);
    if (variable) return resolveVariableToDialogPrimitive(variable, env, seenVars);
    return null;
  }
  if (unwrapped.type === "MemberExpression") {
    const propName = staticMemberPropertyName(unwrapped);
    if (
      propName &&
      DIALOG_PRIMITIVE_NAMES.has(propName) &&
      resolveExprToDialogNamespace(unwrapped.object, env, new Set(seenVars))
    ) {
      return propName;
    }
  }
  return null;
}

function resolveVariableToDialogPrimitive(variable, env, seenVars) {
  if (!variable || seenVars.has(variable)) return null;
  seenVars.add(variable);
  for (const def of variable.defs ?? []) {
    if (def.type === "ImportBinding") {
      const importDecl = def.parent;
      if (
        importDecl?.type !== "ImportDeclaration" ||
        importDecl.importKind === "type" ||
        !isDialogModuleSource(importDecl.source?.value, env.filename)
      ) {
        continue;
      }
      if (def.node?.type === "ImportSpecifier" && def.node.importKind !== "type") {
        const imported =
          def.node.imported?.type === "Identifier"
            ? def.node.imported.name
            : typeof def.node.imported?.value === "string"
              ? def.node.imported.value
              : null;
        if (imported && DIALOG_PRIMITIVE_NAMES.has(imported)) {
          return imported;
        }
      }
    } else if (def.type === "Variable" && def.node?.type === "VariableDeclarator" && def.node.init) {
      if (def.node.id === def.name) {
        const found = resolveExprToDialogPrimitive(def.node.init, env, seenVars);
        if (found) return found;
      } else if (def.node.id?.type === "ObjectPattern") {
        const keyName = findObjectPatternPropertyKey(def.node.id, def.name);
        if (
          keyName &&
          DIALOG_PRIMITIVE_NAMES.has(keyName) &&
          resolveExprToDialogNamespace(def.node.init, env, new Set(seenVars))
        ) {
          return keyName;
        }
      }
    }
  }
  return null;
}

function resolveJsxOpeningToDialogPrimitive(opening, env) {
  const nameNode = opening?.name;
  if (!nameNode) return null;
  if (nameNode.type === "JSXIdentifier") {
    const variable = env.refToVar.get(nameNode);
    if (variable) {
      return resolveVariableToDialogPrimitive(variable, env, new Set());
    }
    return DIALOG_PRIMITIVE_NAMES.has(nameNode.name) ? nameNode.name : null;
  }
  if (nameNode.type === "JSXMemberExpression") {
    if (nameNode.property?.type !== "JSXIdentifier") return null;
    const propName = nameNode.property.name;
    if (!DIALOG_PRIMITIVE_NAMES.has(propName)) return null;
    if (nameNode.object?.type === "JSXIdentifier") {
      const objVar = env.refToVar.get(nameNode.object);
      if (objVar && resolveVariableToDialogNamespace(objVar, env, new Set())) {
        return propName;
      }
    }
  }
  return null;
}

function variableBodyTargets(variable) {
  const targets = [];
  for (const def of variable.defs ?? []) {
    if (def.type === "FunctionName" && def.node?.type === "FunctionDeclaration" && def.node.body) {
      targets.push(def.node.body);
    } else if (
      def.type === "Variable" &&
      def.node?.type === "VariableDeclarator" &&
      def.node.id === def.name &&
      def.node.init
    ) {
      targets.push(def.node.init);
    }
  }
  for (const ref of variable.references ?? []) {
    if (ref.isWrite() && ref.writeExpr && !targets.includes(ref.writeExpr)) {
      targets.push(ref.writeExpr);
    }
  }
  return targets;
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
 * JSX 자식 트리 안에 해당 창의 `<DialogBody>`가 있는지 재귀 탐색한다.
 * ESLint 스코프 분석이 연결한 실제 선언을 따라가며, 안쪽(중첩) `DialogContent`에 닿으면
 * 그 아래는 별도 포털 창이므로 내려가지 않는다.
 */
function subtreeContainsDialogBody(nodes, env, seenVars, depth = 0) {
  if (!nodes || depth > 24) return false;
  const list = Array.isArray(nodes) ? nodes : [nodes];
  for (const node of list) {
    if (!node || typeof node !== "object") continue;
    switch (node.type) {
      case "JSXElement": {
        const primitive = resolveJsxOpeningToDialogPrimitive(node.openingElement, env);
        if (primitive === "DialogBody") return true;
        if (primitive === "DialogContent") break;
        if (node.openingElement?.name?.type === "JSXIdentifier") {
          const targetVar = env.refToVar.get(node.openingElement.name);
          if (targetVar && !seenVars.has(targetVar) && seenVars.size < 4) {
            const targets = variableBodyTargets(targetVar);
            if (targets.length > 0) {
              seenVars.add(targetVar);
              const found = subtreeContainsDialogBody(targets, env, seenVars, depth + 1);
              seenVars.delete(targetVar);
              if (found) return true;
            }
          }
        }
        if (subtreeContainsDialogBody(node.children, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      }
      case "JSXFragment":
        if (subtreeContainsDialogBody(node.children, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "JSXExpressionContainer":
        if (subtreeContainsDialogBody(node.expression, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "ConditionalExpression":
        if (
          subtreeContainsDialogBody(node.consequent, env, seenVars, depth + 1) ||
          subtreeContainsDialogBody(node.alternate, env, seenVars, depth + 1)
        ) {
          return true;
        }
        break;
      case "LogicalExpression":
        if (
          subtreeContainsDialogBody(node.left, env, seenVars, depth + 1) ||
          subtreeContainsDialogBody(node.right, env, seenVars, depth + 1)
        ) {
          return true;
        }
        break;
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
        if (subtreeContainsDialogBody(node.expression, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "ArrayExpression":
        if (subtreeContainsDialogBody(node.elements, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "CallExpression":
        if (subtreeContainsDialogBody(node.arguments, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        if (subtreeContainsDialogBody(node.body, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "BlockStatement":
        if (subtreeContainsDialogBody(node.body, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "IfStatement":
        if (
          subtreeContainsDialogBody(node.consequent, env, seenVars, depth + 1) ||
          subtreeContainsDialogBody(node.alternate, env, seenVars, depth + 1)
        ) {
          return true;
        }
        break;
      case "ReturnStatement":
        if (subtreeContainsDialogBody(node.argument, env, seenVars, depth + 1)) {
          return true;
        }
        break;
      case "Identifier": {
        const targetVar = env.refToVar.get(node);
        if (targetVar && !seenVars.has(targetVar) && seenVars.size < 4) {
          const targets = variableBodyTargets(targetVar);
          if (targets.length > 0) {
            seenVars.add(targetVar);
            const found = subtreeContainsDialogBody(targets, env, seenVars, depth + 1);
            seenVars.delete(targetVar);
            if (found) return true;
          }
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
    const env = {
      refToVar: buildRefToVarMap(context.sourceCode),
      filename: context.filename,
    };
    const pendingDialogs = [];

    return {
      JSXElement(node) {
        if (resolveJsxOpeningToDialogPrimitive(node.openingElement, env) !== "DialogContent") {
          return;
        }
        const variantAttr = attrOf(node.openingElement, "variant");
        if (variantAttr) {
          const variantValue = staticStringValue(variantAttr.value);
          if (variantValue && NON_MODAL_VARIANTS.has(variantValue)) return;
        }
        pendingDialogs.push(node);
      },
      "Program:exit"() {
        for (const node of pendingDialogs) {
          if (!subtreeContainsDialogBody(node.children, env, new Set())) {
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
