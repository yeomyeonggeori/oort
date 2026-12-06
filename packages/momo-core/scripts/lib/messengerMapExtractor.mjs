// =============================================================================
// Messenger Map registry extractor (ADR-0230 D1-D2, #6369).
//
// Reads ONLY the closed set of canonical product registries defined by ADR-0230:
//   - Commands: packages/momo-core/src/features/commands/registry.ts
//               server-rust/crates/momo-agent/src/actions.rs
//   - Settings: packages/momo-core/src/design/customizeMap.ts (+ value sources)
//               packages/momo-core/src/features/settings/notificationPrefs.ts
//   - Tools:    server-rust/crates/momo-mcp/src/tools.rs
//               + optional ADR-0229 D2 permission matrix file (omitted if absent)
//   - Screens:  clients/web/src/features/settings/settingsNav.ts
//               packages/momo-core/src/features/ai/aiHubModel.ts
//               packages/momo-core/src/features/workbench/workTab.ts
//               packages/momo-core/src/features/capabilities/serverSurfaces.ts
//               packages/momo-core/src/features/releaseNotes/model.ts
//               packages/momo-core/src/i18n/catalogs/ko-KR/releaseNotes.json
//
// Never reads workspace databases, user files, environment variables, or
// dynamic member/channel/conversation state.
// =============================================================================

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { registerCoreTsHooks } from "./loadCoreTs.mjs";

registerCoreTsHooks();

const { buildMessengerMap } = await import("../../src/features/messengerMap/builder.ts");
const { canonicalJsonStringify, compareMessengerMaps, validateMessengerMap } = await import(
  "../../src/features/messengerMap/verify.ts"
);

export const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

export const REGISTRY_FILES = Object.freeze({
  commandsRegistry: "packages/momo-core/src/features/commands/registry.ts",
  serverActions: "server-rust/crates/momo-agent/src/actions.rs",
  customizeMap: "packages/momo-core/src/design/customizeMap.ts",
  appearance: "packages/momo-core/src/design/appearance.ts",
  density: "packages/momo-core/src/design/density.ts",
  signalIds: "packages/momo-core/src/design/signalIds.ts",
  glass: "packages/momo-core/src/design/glass.ts",
  wallpaper: "packages/momo-core/src/design/wallpaper.ts",
  fontName: "packages/momo-core/src/design/fontName.ts",
  themes: "packages/momo-core/src/design/themes.ts",
  themeCatalogIndex: "packages/momo-core/src/design/themeCatalogIndex.generated.ts",
  notificationPrefs: "packages/momo-core/src/features/settings/notificationPrefs.ts",
  agentPortTools: "server-rust/crates/momo-mcp/src/tools.rs",
  settingsNav: "clients/web/src/features/settings/settingsNav.ts",
  aiHubModel: "packages/momo-core/src/features/ai/aiHubModel.ts",
  workTab: "packages/momo-core/src/features/workbench/workTab.ts",
  serverSurfaces: "packages/momo-core/src/features/capabilities/serverSurfaces.ts",
  releaseNotesModel: "packages/momo-core/src/features/releaseNotes/model.ts",
  releaseNotesKoCatalog: "packages/momo-core/src/i18n/catalogs/ko-KR/releaseNotes.json",
});

export const ALLOWED_REGISTRY_FILE_SET = new Set(Object.values(REGISTRY_FILES));

// ---- File reading (closed to explicit repo paths + test overrides) ----------

function makeReader(repoRoot, fileOverrides) {
  return (relPath) => {
    if (fileOverrides && Object.prototype.hasOwnProperty.call(fileOverrides, relPath)) {
      return fileOverrides[relPath];
    }
    const full = resolve(repoRoot, relPath);
    return readFileSync(full, "utf8");
  };
}

// ---- TypeScript AST helpers -------------------------------------------------

function parseTs(relPath, source) {
  return ts.createSourceFile(relPath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function propNameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function collectTopLevelConstNodes(sf) {
  const map = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        map.set(decl.name.text, decl.initializer);
      }
    }
  }
  return map;
}

function collectTopLevelFunctions(sf) {
  const map = new Map();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      map.set(stmt.name.text, stmt);
    }
  }
  return map;
}

function evalTs(node, env) {
  const n = unwrap(node);
  if (!n) return undefined;

  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
    return n.text;
  }
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text;
    for (const span of n.templateSpans) {
      const val = evalTs(span.expression, env);
      out += String(val ?? "");
      out += span.literal.text;
    }
    return out;
  }
  if (ts.isNumericLiteral(n)) {
    return Number(n.text);
  }
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken) {
    const inner = evalTs(n.operand, env);
    return typeof inner === "number" ? -inner : undefined;
  }
  if (n.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (n.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (n.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isIdentifier(n)) {
    if (n.text === "undefined") return undefined;
    if (Object.prototype.hasOwnProperty.call(env, n.text)) {
      const val = env[n.text];
      return typeof val === "function" && val.__lazy ? val() : val;
    }
    return undefined;
  }
  if (ts.isPropertyAccessExpression(n)) {
    const obj = evalTs(n.expression, env);
    if (obj && typeof obj === "object") {
      return obj[n.name.text];
    }
    return undefined;
  }
  if (ts.isElementAccessExpression(n)) {
    const obj = evalTs(n.expression, env);
    const key = evalTs(n.argumentExpression, env);
    if (obj && typeof obj === "object" && key !== undefined) {
      return obj[key];
    }
    return undefined;
  }
  if (ts.isArrayLiteralExpression(n)) {
    const out = [];
    for (const elem of n.elements) {
      if (ts.isSpreadElement(elem)) {
        const spreadVal = evalTs(elem.expression, env);
        if (Array.isArray(spreadVal)) out.push(...spreadVal);
      } else {
        out.push(evalTs(elem, env));
      }
    }
    return out;
  }
  if (ts.isObjectLiteralExpression(n)) {
    const out = {};
    for (const prop of n.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const spreadVal = evalTs(prop.expression, env);
        if (spreadVal && typeof spreadVal === "object") {
          Object.assign(out, spreadVal);
        }
      } else if (ts.isPropertyAssignment(prop)) {
        const key = propNameText(prop.name);
        if (key !== null) {
          out[key] = evalTs(prop.initializer, env);
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const key = prop.name.text;
        out[key] = evalTs(prop.name, env);
      }
    }
    return out;
  }
  if (ts.isBinaryExpression(n)) {
    if (n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evalTs(n.left, env);
      const right = evalTs(n.right, env);
      if (typeof left === "string" || typeof right === "string") {
        return `${left ?? ""}${right ?? ""}`;
      }
      if (typeof left === "number" && typeof right === "number") {
        return left + right;
      }
    }
    if (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      const left = evalTs(n.left, env);
      return left !== null && left !== undefined ? left : evalTs(n.right, env);
    }
    if (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      return evalTs(n.left, env) === evalTs(n.right, env);
    }
  }
  if (ts.isConditionalExpression(n)) {
    return evalTs(n.condition, env) ? evalTs(n.whenTrue, env) : evalTs(n.whenFalse, env);
  }
  if (ts.isCallExpression(n)) {
    if (ts.isIdentifier(n.expression)) {
      const fn = env[n.expression.text];
      if (typeof fn === "function" && !fn.__lazy) {
        const args = n.arguments.map((arg) => evalTs(arg, env));
        return fn(...args);
      }
    }
    if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "find") {
      const arr = evalTs(n.expression.expression, env);
      const pred = n.arguments[0];
      if (Array.isArray(arr) && pred && ts.isArrowFunction(pred) && pred.parameters.length === 1) {
        const paramName = ts.isIdentifier(pred.parameters[0].name) ? pred.parameters[0].name.text : null;
        if (paramName) {
          return arr.find((item) => evalTs(pred.body, { ...env, [paramName]: item }));
        }
      }
    }
  }
  return undefined;
}

function getConstValue(sf, constMap, name, baseEnv = {}) {
  const node = constMap.get(name);
  if (!node) {
    throw new Error(`Missing constant ${name} in ${sf.fileName}`);
  }
  const env = { ...baseEnv };
  for (const [k, expr] of constMap) {
    if (!Object.prototype.hasOwnProperty.call(env, k)) {
      const lazy = () => evalTs(expr, env);
      lazy.__lazy = true;
      env[k] = lazy;
    }
  }
  return { value: evalTs(node, env), node, line: lineOf(sf, node) };
}

function evalSimpleFunctionFromAst(fnNode, argValue, env) {
  if (!fnNode || !fnNode.body || !ts.isBlock(fnNode.body)) return undefined;
  const param = fnNode.parameters[0];
  const paramName = param && ts.isIdentifier(param.name) ? param.name.text : null;
  if (!paramName) return undefined;
  for (const stmt of fnNode.body.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression) {
      return evalTs(stmt.expression, { ...env, [paramName]: argValue });
    }
  }
  return undefined;
}

// ---- Rust parser helpers ----------------------------------------------------

function lineAtOffset(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Parses a Rust string literal starting at `startIdx` (pointing at the opening `"`).
 * Handles escaped quotes, `\n`, `\t`, `\\`, and Rust line-continuation `\` + newline + whitespace.
 */
function parseRustStringLiteral(source, startIdx) {
  if (source[startIdx] !== '"') return null;
  let i = startIdx + 1;
  let out = "";
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "\n" || (next === "\r" && source[i + 2] === "\n")) {
        i += next === "\r" ? 3 : 2;
        while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
        continue;
      }
      if (next === '"') {
        out += '"';
        i += 2;
        continue;
      }
      if (next === "\\") {
        out += "\\";
        i += 2;
        continue;
      }
      if (next === "n") {
        out += "\n";
        i += 2;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i += 2;
        continue;
      }
      if (next === "r") {
        out += "\r";
        i += 2;
        continue;
      }
      out += next ?? "";
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value: out, end: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return null;
}

function stripRustLineComments(text) {
  let out = "";
  let inStr = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findMatchingDelim(source, openIdx, openChar, closeChar) {
  let depth = 0;
  let inStr = false;
  let i = openIdx;
  while (i < source.length) {
    const ch = source[i];
    if (inStr) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function collectRustConsts(source) {
  const cleaned = stripRustLineComments(source);
  const strConsts = new Map();
  const exprConsts = new Map();

  const strRe = /\bpub\s+const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*/g;
  let m;
  while ((m = strRe.exec(cleaned)) !== null) {
    const name = m[1];
    const start = m.index + m[0].length;
    const parsed = parseRustStringLiteral(cleaned, start);
    if (parsed) {
      strConsts.set(name, parsed.value);
    }
  }

  const exprRe = /\bpub\s+const\s+([A-Z0-9_]+)\s*:\s*([A-Za-z0-9_:]+)\s*=\s*([^;]+);/g;
  while ((m = exprRe.exec(cleaned)) !== null) {
    exprConsts.set(m[1], m[3].trim());
  }

  return { strConsts, exprConsts };
}

function parseRustStringArrayConst(source, constName, strConsts) {
  const cleaned = stripRustLineComments(source);
  const re = new RegExp(`\\bpub\\s+const\\s+${constName}\\s*:\\s*&?\\[[^\\]]+\\]\\s*=\\s*&?\\[`);
  const match = re.exec(cleaned);
  if (!match) throw new Error(`Missing Rust array ${constName}`);
  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingDelim(cleaned, openIdx, "[", "]");
  if (closeIdx < 0) throw new Error(`Unclosed Rust array ${constName}`);
  const inner = cleaned.slice(openIdx + 1, closeIdx);
  const items = [];
  for (const raw of inner.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    if (token.startsWith('"')) {
      const parsed = parseRustStringLiteral(token, 0);
      if (parsed) items.push(parsed.value);
    } else if (strConsts.has(token)) {
      items.push(strConsts.get(token));
    } else {
      throw new Error(`Cannot resolve Rust array item ${token} in ${constName}`);
    }
  }
  return items;
}

function parseRustStructBlocks(source, constName, structName) {
  const cleaned = stripRustLineComments(source);
  const re = new RegExp(`\\bpub\\s+const\\s+${constName}\\s*:[^=]+?=\\s*&?\\[`);
  const match = re.exec(cleaned);
  if (!match) throw new Error(`Missing Rust struct array ${constName}`);
  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingDelim(cleaned, openIdx, "[", "]");
  if (closeIdx < 0) throw new Error(`Unclosed Rust struct array ${constName}`);

  const blocks = [];
  const structRe = new RegExp(`\\b${structName}\\s*\\{`, "g");
  structRe.lastIndex = openIdx + 1;
  let sm;
  while ((sm = structRe.exec(cleaned)) !== null && sm.index < closeIdx) {
    const braceOpen = sm.index + sm[0].length - 1;
    const braceClose = findMatchingDelim(cleaned, braceOpen, "{", "}");
    if (braceClose < 0 || braceClose > closeIdx) break;
    blocks.push({
      line: lineAtOffset(source, sm.index),
      body: cleaned.slice(braceOpen + 1, braceClose),
    });
    structRe.lastIndex = braceClose + 1;
  }
  return blocks;
}

function parseRustStructFields(body) {
  const fields = new Map();
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i += 1;
    if (i >= body.length) break;
    const keyStart = i;
    while (i < body.length && /[A-Za-z0-9_]/.test(body[i])) i += 1;
    const key = body.slice(keyStart, i);
    while (i < body.length && /\s/.test(body[i])) i += 1;
    if (!key || body[i] !== ":") break;
    i += 1;
    while (i < body.length && /\s/.test(body[i])) i += 1;

    const valStart = i;
    if (body[i] === '"') {
      const parsed = parseRustStringLiteral(body, i);
      if (!parsed) throw new Error(`Unterminated string for field ${key}`);
      fields.set(key, { kind: "string", value: parsed.value });
      i = parsed.end;
      while (i < body.length && body[i] !== ",") i += 1;
    } else {
      let depth = 0;
      let inStr = false;
      while (i < body.length) {
        const ch = body[i];
        if (inStr) {
          if (ch === "\\" && i + 1 < body.length) {
            i += 2;
            continue;
          }
          if (ch === '"') inStr = false;
          i += 1;
          continue;
        }
        if (ch === '"') {
          inStr = true;
          i += 1;
          continue;
        }
        if (ch === "{" || ch === "(" || ch === "[") depth += 1;
        else if (ch === "}" || ch === ")" || ch === "]") depth -= 1;
        else if (ch === "," && depth === 0) break;
        i += 1;
      }
      fields.set(key, { kind: "expr", raw: body.slice(valStart, i).trim() });
    }
  }
  return fields;
}

function resolveRustStringField(fields, key, strConsts) {
  const entry = fields.get(key);
  if (!entry) return null;
  if (entry.kind === "string") return entry.value;
  if (strConsts.has(entry.raw)) return strConsts.get(entry.raw);
  throw new Error(`Cannot resolve Rust string field ${key}: ${entry.raw}`);
}

function resolveRustExprField(fields, key, exprConsts) {
  const entry = fields.get(key);
  if (!entry) return null;
  if (entry.kind === "string") return entry.value;
  return exprConsts.get(entry.raw) ?? entry.raw;
}

function parseRustMatchTable(source, implType, fnName) {
  const cleaned = stripRustLineComments(source);
  const implRe = new RegExp(`\\bimpl\\s+${implType}\\s*\\{`);
  const implMatch = implRe.exec(cleaned);
  if (!implMatch) throw new Error(`Missing impl ${implType}`);
  const implOpen = implMatch.index + implMatch[0].length - 1;
  const implClose = findMatchingDelim(cleaned, implOpen, "{", "}");
  const implBody = cleaned.slice(implOpen + 1, implClose);

  const fnRe = new RegExp(`\\bpub\\s+fn\\s+${fnName}\\b[^{]*\\{`);
  const fnMatch = fnRe.exec(implBody);
  if (!fnMatch) throw new Error(`Missing fn ${implType}::${fnName}`);
  const fnOpen = fnMatch.index + fnMatch[0].length - 1;
  const fnClose = findMatchingDelim(implBody, fnOpen, "{", "}");
  const fnBody = implBody.slice(fnOpen + 1, fnClose);

  const map = new Map();
  const armRe = /([A-Za-z0-9_:\s|]+)=>\s*"([^"]+)"/g;
  let m;
  while ((m = armRe.exec(fnBody)) !== null) {
    const lhs = m[1].trim();
    const rhs = m[2];
    for (const variant of lhs.split("|")) {
      const clean = variant.trim();
      if (clean) map.set(clean, rhs);
    }
  }
  return map;
}

// ---- Individual registry extractors -----------------------------------------

function extractServerSurfaces(read) {
  const file = REGISTRY_FILES.serverSurfaces;
  const sf = parseTs(file, read(file));
  const consts = collectTopLevelConstNodes(sf);
  const surfacesNode = unwrap(consts.get("SURFACES"));
  if (!surfacesNode || !ts.isObjectLiteralExpression(surfacesNode)) {
    throw new Error(`Cannot read SURFACES in ${file}`);
  }
  const map = new Map();
  for (const prop of surfacesNode.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = propNameText(prop.name);
    const val = evalTs(prop.initializer, {});
    if (key && val && typeof val === "object") {
      map.set(key, {
        id: val.id,
        label: val.label,
        provided: Boolean(val.provided),
        line: lineOf(sf, prop),
      });
    }
  }
  return map;
}

function extractWorkTab(read) {
  const file = REGISTRY_FILES.workTab;
  const sf = parseTs(file, read(file));
  const consts = collectTopLevelConstNodes(sf);
  return {
    workNav: getConstValue(sf, consts, "WORK_NAV").value,
    workPath: getConstValue(sf, consts, "WORK_PATH").value,
    workConsoleViewPath: getConstValue(sf, consts, "WORK_CONSOLE_VIEW_PATH").value,
  };
}

function extractAiHubModel(read) {
  const file = REGISTRY_FILES.aiHubModel;
  const sf = parseTs(file, read(file));
  const consts = collectTopLevelConstNodes(sf);

  const aiHubPath = getConstValue(sf, consts, "AI_HUB_PATH").value;
  const aiHubCopy = getConstValue(sf, consts, "AI_HUB_COPY").value;
  const glossaryList = getConstValue(sf, consts, "AI_GLOSSARY").value;
  const glossaryMap = new Map(glossaryList.map((entry) => [entry.id, entry]));

  const sectionsNode = unwrap(consts.get("AI_HUB_SECTIONS"));
  if (!sectionsNode || !ts.isArrayLiteralExpression(sectionsNode)) {
    throw new Error(`Cannot read AI_HUB_SECTIONS in ${file}`);
  }
  const sections = sectionsNode.elements.map((elem) => {
    const obj = evalTs(elem, {});
    return {
      ...obj,
      line: lineOf(sf, elem),
    };
  });

  const externalSubsections = getConstValue(sf, consts, "AI_EXTERNAL_SUBSECTIONS").value;
  const externalBasePath = getConstValue(sf, consts, "AI_EXTERNAL_BASE_PATH").value;
  const externalRowsNode = unwrap(consts.get("AI_EXTERNAL_ROWS"));
  if (!externalRowsNode || !ts.isArrayLiteralExpression(externalRowsNode)) {
    throw new Error(`Cannot read AI_EXTERNAL_ROWS in ${file}`);
  }
  const externalEnv = {
    AI_EXTERNAL_SUBSECTIONS: externalSubsections,
    AI_EXTERNAL_BASE_PATH: externalBasePath,
  };
  const externalRows = externalRowsNode.elements.map((elem) => {
    const obj = evalTs(elem, externalEnv);
    return {
      ...obj,
      line: lineOf(sf, elem),
    };
  });

  return {
    file,
    aiHubPath,
    aiHubName: aiHubCopy.name,
    aiHubCopyLine: getConstValue(sf, consts, "AI_HUB_COPY").line,
    glossaryMap,
    sections,
    externalRows,
  };
}

function extractCommandTargetRoute(runExpr, env) {
  const expr = unwrap(runExpr);
  if (!expr) return null;
  if (ts.isIdentifier(expr) && expr.text === "runAiConnect") {
    return env.AI_CONNECT_HUB_PATH ?? null;
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "navigateTo") {
    const route = evalTs(expr.arguments[0], env);
    return typeof route === "string" ? route : null;
  }
  if (ts.isArrowFunction(expr)) {
    const body = unwrap(expr.body);
    if (
      ts.isCallExpression(body) &&
      ts.isCallExpression(body.expression) &&
      ts.isIdentifier(body.expression.expression) &&
      body.expression.expression.text === "navigateTo"
    ) {
      const route = evalTs(body.expression.arguments[0], env);
      return typeof route === "string" ? route : null;
    }
  }
  return null;
}

function extractAvailableMeta(availExpr) {
  const expr = unwrap(availExpr);
  if (!expr) return { paletteHidden: false, surfaceId: null };
  if (ts.isArrowFunction(expr)) {
    const body = unwrap(expr.body);
    if (body && body.kind === ts.SyntaxKind.FalseKeyword) {
      return { paletteHidden: true, surfaceId: null };
    }
    if (
      body &&
      ts.isCallExpression(body) &&
      ts.isPropertyAccessExpression(body.expression) &&
      body.expression.name.text === "isSurfaceProvided" &&
      body.arguments.length === 1
    ) {
      const arg = unwrap(body.arguments[0]);
      if (arg && ts.isStringLiteral(arg)) {
        return { paletteHidden: false, surfaceId: arg.text };
      }
    }
  }
  return { paletteHidden: false, surfaceId: null };
}

function extractClientCommands(read, surfaces, workTab, aiHub) {
  const file = REGISTRY_FILES.commandsRegistry;
  const sf = parseTs(file, read(file));
  const consts = collectTopLevelConstNodes(sf);
  const fns = collectTopLevelFunctions(sf);

  const env = {
    WORK_NAV: workTab.workNav,
    WORK_PATH: workTab.workPath,
    WORK_CONSOLE_VIEW_PATH: workTab.workConsoleViewPath,
    AI_HUB_PATH: aiHub.aiHubPath,
    AI_HUB_SECTIONS: aiHub.sections,
    AI_EXTERNAL_ROWS: aiHub.externalRows,
    TOGGLE_SIDEBAR_COMMAND_ID: getConstValue(sf, consts, "TOGGLE_SIDEBAR_COMMAND_ID").value,
    HUDDLE_TOGGLE_COMMAND_ID: getConstValue(sf, consts, "HUDDLE_TOGGLE_COMMAND_ID").value,
    AI_CONNECT_HUB_PATH: getConstValue(sf, consts, "AI_CONNECT_HUB_PATH").value,
    serverSurface: (id) => surfaces.get(id),
    glossaryEntry: (id) => aiHub.glossaryMap.get(id),
    sidebarTitle: (collapsed) => evalSimpleFunctionFromAst(fns.get("sidebarTitle"), collapsed, {}),
    huddleTitle: (action) => evalSimpleFunctionFromAst(fns.get("huddleTitle"), action, {}),
  };

  const staticNode = unwrap(consts.get("STATIC_COMMANDS"));
  if (!staticNode || !ts.isArrayLiteralExpression(staticNode)) {
    throw new Error(`Cannot read STATIC_COMMANDS in ${file}`);
  }

  const commands = [];
  for (const elem of staticNode.elements) {
    if (ts.isSpreadElement(elem)) {
      const spreadExpr = unwrap(elem.expression);
      if (
        ts.isCallExpression(spreadExpr) &&
        ts.isPropertyAccessExpression(spreadExpr.expression) &&
        ts.isIdentifier(spreadExpr.expression.expression) &&
        spreadExpr.expression.expression.text === "AI_HUB_SECTIONS" &&
        spreadExpr.expression.name.text === "map"
      ) {
        const mapper = spreadExpr.arguments[0];
        const spreadLine = lineOf(sf, elem);
        for (const section of aiHub.sections) {
          let title = aiHub.glossaryMap.get(section.glossaryId)?.term ?? section.id;
          // Evaluate mapper title expression directly from AST if present
          if (mapper && ts.isArrowFunction(mapper) && ts.isBlock(mapper.body)) {
            const paramName = ts.isIdentifier(mapper.parameters[0]?.name)
              ? mapper.parameters[0].name.text
              : "section";
            const localEnv = { ...env, [paramName]: section };
            for (const stmt of mapper.body.statements) {
              if (ts.isVariableStatement(stmt)) {
                for (const d of stmt.declarationList.declarations) {
                  if (ts.isIdentifier(d.name) && d.name.text === "title" && d.initializer) {
                    const evaluated = evalTs(d.initializer, localEnv);
                    if (typeof evaluated === "string") title = evaluated;
                  }
                }
              }
            }
          }
          commands.push({
            id: `nav.ai.${section.id}`,
            title,
            group: "navigate",
            kind: "navigate",
            targetRoute: section.path,
            shortcutId: null,
            keywords: ["ai", ...section.keywords],
            slash: null,
            agentSuggestable: false,
            surfaceId: null,
            surfaceProvided: null,
            slashOnPhone: null,
            paletteHidden: false,
            source: { file, line: spreadLine, symbol: `STATIC_COMMANDS:nav.ai.${section.id}` },
          });
        }
        continue;
      }
      throw new Error(`Unsupported spread in STATIC_COMMANDS at ${file}:${lineOf(sf, elem)}`);
    }

    const objNode = unwrap(elem);
    if (!ts.isObjectLiteralExpression(objNode)) continue;
    const props = new Map();
    for (const p of objNode.properties) {
      if (ts.isPropertyAssignment(p)) {
        const key = propNameText(p.name);
        if (key) props.set(key, p.initializer);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        props.set(p.name.text, p.name);
      }
    }

    const id = evalTs(props.get("id"), env);
    const title = evalTs(props.get("title"), env);
    const group = evalTs(props.get("group"), env);
    const kind = evalTs(props.get("kind"), env);
    const shortcutId = props.has("shortcutId") ? evalTs(props.get("shortcutId"), env) : null;
    const keywords = props.has("keywords") ? evalTs(props.get("keywords"), env) : [];
    const agentSuggestable = props.has("agentSuggestable")
      ? evalTs(props.get("agentSuggestable"), env) === true
      : false;
    const slashRaw = props.has("slash") ? evalTs(props.get("slash"), env) : null;
    const slash = slashRaw
      ? {
          name: slashRaw.name,
          aliases: [...slashRaw.aliases],
          hint: slashRaw.hint,
          fallbackHint: slashRaw.fallbackHint,
          args: slashRaw.args.map((a) => ({
            value: a.value,
            aliases: [...a.aliases],
            hint: a.hint,
          })),
        }
      : null;

    const slashSurface = props.has("slashSurface") ? evalTs(props.get("slashSurface"), env) : null;
    const slashOnPhone = props.has("slashOnPhone") ? evalTs(props.get("slashOnPhone"), env) : null;
    const availMeta = extractAvailableMeta(props.get("available"));
    const surfaceId = slashSurface ?? availMeta.surfaceId;
    const surfaceProvided = surfaceId ? (surfaces.get(surfaceId)?.provided ?? null) : null;
    const targetRoute = extractCommandTargetRoute(props.get("run"), env);

    commands.push({
      id,
      title,
      group,
      kind,
      targetRoute,
      shortcutId: shortcutId ?? null,
      keywords: Array.isArray(keywords) ? keywords : [],
      slash,
      agentSuggestable,
      surfaceId,
      surfaceProvided,
      slashOnPhone: typeof slashOnPhone === "boolean" ? slashOnPhone : null,
      paletteHidden: availMeta.paletteHidden,
      source: { file, line: lineOf(sf, objNode), symbol: `STATIC_COMMANDS:${id}` },
    });
  }

  return commands;
}

function extractWorkspaceActions(read) {
  const file = REGISTRY_FILES.serverActions;
  const source = read(file);
  const { strConsts, exprConsts } = collectRustConsts(source);
  const roleWireMap = parseRustMatchTable(source, "RequiredRole", "as_wire");
  const roleKoreanMap = parseRustMatchTable(source, "RequiredRole", "korean");
  const riskWireMap = parseRustMatchTable(source, "Risk", "as_wire");
  const teamAiIds = new Set(parseRustStringArrayConst(source, "TEAM_AI_ACTION_IDS", strConsts));
  const serverRaisedIds = new Set(parseRustStringArrayConst(source, "SERVER_RAISED_ACTION_IDS", strConsts));

  const proposersMap = {
    "Proposers::Any": "any",
    "Proposers::TeamAiOnly": "team_ai_only",
    "Proposers::ServerOnly": "server_only",
  };
  const secretDeliveryMap = {
    "SecretDelivery::None": "none",
    "SecretDelivery::OptIn": "opt_in",
    "SecretDelivery::Always": "always",
  };

  const actions = [];

  for (const block of parseRustStructBlocks(source, "ACTIONS", "WorkspaceAction")) {
    const fields = parseRustStructFields(block.body);
    const id = resolveRustStringField(fields, "id", strConsts);
    const title = resolveRustStringField(fields, "title", strConsts);
    const summary = resolveRustStringField(fields, "summary", strConsts);
    const effect = resolveRustStringField(fields, "effect", strConsts);
    const riskExpr = resolveRustExprField(fields, "risk", exprConsts);
    const roleExpr = resolveRustExprField(fields, "required_role", exprConsts);
    const proposersExpr = resolveRustExprField(fields, "proposers", exprConsts);
    const secretExpr = resolveRustExprField(fields, "secret_delivery", exprConsts);
    const initiativeExpr = resolveRustExprField(fields, "initiative", exprConsts);

    const risk = riskWireMap.get(riskExpr) ?? riskExpr;
    const requiredRole = roleWireMap.get(roleExpr) ?? roleExpr;
    const requiredRoleLabel = roleKoreanMap.get(roleExpr) ?? null;

    actions.push({
      id,
      title,
      summary,
      status: "live",
      risk,
      requiredRole,
      requiredRoleLabel,
      proposers: proposersMap[proposersExpr] ?? proposersExpr,
      secretDelivery: secretDeliveryMap[secretExpr] ?? secretExpr,
      initiative: initiativeExpr === "true",
      teamAiAllowed: teamAiIds.has(id),
      serverRaised: serverRaisedIds.has(id),
      effect,
      unavailableReason: null,
      source: { file, line: block.line, symbol: `ACTIONS:${id}` },
    });
  }

  for (const block of parseRustStructBlocks(source, "DECLARED_NOT_EXECUTABLE", "DeclaredAction")) {
    const fields = parseRustStructFields(block.body);
    const id = resolveRustStringField(fields, "id", strConsts);
    const title = resolveRustStringField(fields, "title", strConsts);
    const summary = resolveRustStringField(fields, "summary", strConsts);
    const unavailableReason = resolveRustStringField(fields, "unavailable_reason", strConsts);

    actions.push({
      id,
      title,
      summary,
      status: "unavailable",
      risk: "approval",
      requiredRole: null,
      requiredRoleLabel: null,
      proposers: null,
      secretDelivery: null,
      initiative: false,
      teamAiAllowed: teamAiIds.has(id),
      serverRaised: serverRaisedIds.has(id),
      effect: null,
      unavailableReason,
      source: { file, line: block.line, symbol: `DECLARED_NOT_EXECUTABLE:${id}` },
    });
  }

  return actions;
}

function extractCustomizeSettings(read) {
  const appearanceSf = parseTs(REGISTRY_FILES.appearance, read(REGISTRY_FILES.appearance));
  const appearanceConsts = collectTopLevelConstNodes(appearanceSf);
  const densitySf = parseTs(REGISTRY_FILES.density, read(REGISTRY_FILES.density));
  const densityConsts = collectTopLevelConstNodes(densitySf);
  const signalSf = parseTs(REGISTRY_FILES.signalIds, read(REGISTRY_FILES.signalIds));
  const signalConsts = collectTopLevelConstNodes(signalSf);
  const glassSf = parseTs(REGISTRY_FILES.glass, read(REGISTRY_FILES.glass));
  const glassConsts = collectTopLevelConstNodes(glassSf);
  const wallpaperSf = parseTs(REGISTRY_FILES.wallpaper, read(REGISTRY_FILES.wallpaper));
  const wallpaperConsts = collectTopLevelConstNodes(wallpaperSf);
  const fontNameSf = parseTs(REGISTRY_FILES.fontName, read(REGISTRY_FILES.fontName));
  const fontNameConsts = collectTopLevelConstNodes(fontNameSf);
  const themesSf = parseTs(REGISTRY_FILES.themes, read(REGISTRY_FILES.themes));
  const themesConsts = collectTopLevelConstNodes(themesSf);
  const themeCatSf = parseTs(REGISTRY_FILES.themeCatalogIndex, read(REGISTRY_FILES.themeCatalogIndex));
  const themeCatConsts = collectTopLevelConstNodes(themeCatSf);

  const firstPartyThemeIds = getConstValue(themesSf, themesConsts, "THEME_IDS").value;
  const catalogIndexRaw = getConstValue(themeCatSf, themeCatConsts, "THEME_CATALOG_INDEX").value;
  const catalogThemeIds = catalogIndexRaw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `catalog:${token.split(":")[0]}`);

  const file = REGISTRY_FILES.customizeMap;
  const sf = parseTs(file, read(file));
  const consts = collectTopLevelConstNodes(sf);

  const importedEnv = {
    FONT_SIZE_IDS: getConstValue(appearanceSf, appearanceConsts, "FONT_SIZE_IDS").value,
    THREAD_LAYOUT_IDS: getConstValue(appearanceSf, appearanceConsts, "THREAD_LAYOUT_IDS").value,
    DENSITY_DISPLAY_ORDER: getConstValue(densitySf, densityConsts, "DENSITY_DISPLAY_ORDER").value,
    SIGNAL_PRESET_IDS: getConstValue(signalSf, signalConsts, "SIGNAL_PRESET_IDS").value,
    GLASS_OPACITY_MAX: getConstValue(glassSf, glassConsts, "GLASS_OPACITY_MAX").value,
    GLASS_STEP: getConstValue(glassSf, glassConsts, "GLASS_STEP").value,
    SOLID_IDS: getConstValue(wallpaperSf, wallpaperConsts, "SOLID_IDS").value,
    PRESET_IDS: getConstValue(wallpaperSf, wallpaperConsts, "PRESET_IDS").value,
    FONT_NAME_PATTERN: getConstValue(fontNameSf, fontNameConsts, "FONT_NAME_PATTERN").value,
    FONT_NAME_MAX: getConstValue(fontNameSf, fontNameConsts, "FONT_NAME_MAX").value,
  };

  const localEnv = { ...importedEnv };
  for (const [k, expr] of consts) {
    if (k === "CUSTOMIZE_MAP" || k === "APPEARANCE_LAYOUT") continue;
    const lazy = () => evalTs(expr, localEnv);
    lazy.__lazy = true;
    localEnv[k] = lazy;
  }

  const layout = getConstValue(sf, consts, "APPEARANCE_LAYOUT", localEnv).value;
  const placeByItem = new Map();
  for (const card of layout) {
    for (const row of card.rows) {
      if ("item" in row) {
        const existing = placeByItem.get(row.item) ?? { card: card.card, anchors: [] };
        existing.anchors.push(row.anchor);
        placeByItem.set(row.item, existing);
      }
    }
  }

  const mapNode = unwrap(consts.get("CUSTOMIZE_MAP"));
  if (!mapNode || !ts.isObjectLiteralExpression(mapNode)) {
    throw new Error(`Cannot read CUSTOMIZE_MAP in ${file}`);
  }

  function toShapeDetails(raw) {
    if (!raw) return null;
    switch (raw.kind) {
      case "choice":
        return { kind: "choice", options: [...raw.options] };
      case "toggle":
        return { kind: "toggle", options: [true, false] };
      case "percent":
        return { kind: "percent", min: raw.min, max: raw.max, step: raw.step, unit: "percent" };
      case "themeRef":
        return {
          kind: "themeRef",
          firstPartyIds: [...firstPartyThemeIds],
          catalogIds: [...catalogThemeIds],
          excludesUserThemes: true,
        };
      case "wallpaper":
        return {
          kind: "wallpaper",
          solids: [...raw.solids],
          presets: [...raw.presets],
          deviceOnly: [...raw.deviceOnly],
          excludesDeviceMedia: true,
        };
      case "fontName":
        return {
          kind: "fontName",
          pattern: raw.pattern,
          max: raw.max,
          excludesInstalledFonts: true,
        };
      case "keyCombo":
        return { kind: "keyCombo", codePattern: raw.codePattern };
      case "hexColor":
        return { kind: "hexColor", pattern: "^#[0-9a-fA-F]{6}$" };
      case "userTheme":
        return {
          kind: "userTheme",
          allowedKeys: ["id", "name", "base", "signal", "overrides"],
          excludesUserValues: true,
        };
      default:
        throw new Error(`Unknown CustomizeShape kind: ${raw.kind}`);
    }
  }

  const settings = [];
  for (const prop of mapNode.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const id = propNameText(prop.name);
    if (!id) continue;
    const val = evalTs(prop.initializer, localEnv);
    const place = placeByItem.get(id) ?? null;
    settings.push({
      id,
      status: val.status,
      section: val.settings ?? null,
      card: place?.card ?? null,
      anchors: place?.anchors ?? [],
      shape: toShapeDetails(val.shape),
      scope: {
        me: val.scope.me,
        teamDefault: val.scope.teamDefault,
        share: val.scope.share,
      },
      agent: val.agent,
      reservedIssue: val.status === "reserved" ? (val.issue ?? null) : null,
      source: { file, line: lineOf(sf, prop), symbol: `CUSTOMIZE_MAP.${id}` },
    });
  }

  return settings;
}

function extractNotificationPrefs(read) {
  const file = REGISTRY_FILES.notificationPrefs;
  const sf = parseTs(file, read(file));
  const consts = collectTopLevelConstNodes(sf);
  const optionsRes = getConstValue(sf, consts, "PHONE_DELAY_OPTIONS");
  const defaultRes = getConstValue(sf, consts, "DEFAULT_PHONE_DELAY_SECS");
  return [
    {
      id: "phoneDelaySecs",
      field: "phoneDelaySecs",
      options: [...optionsRes.value],
      defaultValue: defaultRes.value,
      unit: "seconds",
      source: { file, line: optionsRes.line, symbol: "PHONE_DELAY_OPTIONS" },
    },
  ];
}

function extractAgentPortTools(read) {
  const file = REGISTRY_FILES.agentPortTools;
  const source = read(file);
  const { strConsts } = collectRustConsts(source);
  const blocks = parseRustStructBlocks(source, "TOOL_CATALOG", "ToolDescriptor");
  return blocks.map((block) => {
    const fields = parseRustStructFields(block.body);
    const name = resolveRustStringField(fields, "name", strConsts);
    const title = resolveRustStringField(fields, "title", strConsts);
    const description = resolveRustStringField(fields, "description", strConsts);
    const requiredScope = resolveRustStringField(fields, "required_scope", strConsts);
    return {
      name,
      title,
      description,
      requiredScope,
      source: { file, line: block.line, symbol: `TOOL_CATALOG:${name}` },
    };
  });
}

function extractScreens(read, surfaces, aiHub, clientCommands) {
  const screens = [];

  // 1. Settings navigation sections (clients/web/src/features/settings/settingsNav.ts)
  const settingsFile = REGISTRY_FILES.settingsNav;
  const settingsSf = parseTs(settingsFile, read(settingsFile));
  const settingsConsts = collectTopLevelConstNodes(settingsSf);

  const rnModelSf = parseTs(REGISTRY_FILES.releaseNotesModel, read(REGISTRY_FILES.releaseNotesModel));
  const rnModelConsts = collectTopLevelConstNodes(rnModelSf);
  const rnPageId = getConstValue(rnModelSf, rnModelConsts, "RELEASE_NOTES_SETTINGS_PAGE").value;
  const rnCatalogRaw = read(REGISTRY_FILES.releaseNotesKoCatalog);
  const rnCatalog = JSON.parse(rnCatalogRaw);
  const findJsonKeyLine = (raw, key) => {
    const idx = raw.indexOf(`${JSON.stringify(key)}:`);
    return idx >= 0 ? lineAtOffset(raw, idx) : 1;
  };

  const scopeLabels = getConstValue(settingsSf, settingsConsts, "SCOPE_LABELS").value;
  const legacyAliasMap = getConstValue(settingsSf, settingsConsts, "LEGACY_SECTION_ALIAS").value;
  const aliasesByTarget = new Map();
  for (const [alias, target] of Object.entries(legacyAliasMap)) {
    const list = aliasesByTarget.get(target) ?? [];
    list.push(alias);
    aliasesByTarget.set(target, list);
  }

  const settingsEnv = {
    RELEASE_NOTES_SETTINGS_PAGE: rnPageId,
  };
  for (const [k, expr] of settingsConsts) {
    if (k === "SETTINGS_SECTIONS") continue;
    const lazy = () => evalTs(expr, settingsEnv);
    lazy.__lazy = true;
    settingsEnv[k] = lazy;
  }

  const sectionsNode = unwrap(settingsConsts.get("SETTINGS_SECTIONS"));
  if (!sectionsNode || !ts.isArrayLiteralExpression(sectionsNode)) {
    throw new Error(`Cannot read SETTINGS_SECTIONS in ${settingsFile}`);
  }

  const allSettingsSectionIds = [];
  for (const elem of sectionsNode.elements) {
    const val = evalTs(elem, settingsEnv);
    if (!val || !val.id) continue;
    const isLink = val.link !== undefined;
    if (!isLink) allSettingsSectionIds.push(val.id);

    const sources = [{ file: settingsFile, line: lineOf(settingsSf, elem), symbol: `SETTINGS_SECTIONS:${val.id}` }];
    let title = val.label;
    if (title === undefined && val.labelKey) {
      title = rnCatalog[val.labelKey];
      sources.push({
        file: REGISTRY_FILES.releaseNotesKoCatalog,
        line: findJsonKeyLine(rnCatalogRaw, val.labelKey),
        symbol: val.labelKey,
      });
    }
    const surfaceId = val.surface ?? null;
    const surfaceProvided = surfaceId ? (surfaces.get(surfaceId)?.provided ?? null) : null;
    const scope = val.scope ?? null;
    const scopeLabel = scope ? (scopeLabels[scope] ?? null) : null;
    const route = isLink ? aiHub.aiHubPath : `/settings?section=${val.id}`;
    const linkTarget = val.link === "ai-hub" ? "screens/app/ai" : null;
    const summary = scopeLabel ?? val.group ?? title;

    screens.push({
      path: `screens/settings/${val.id}`,
      id: val.id,
      title,
      summary,
      status: "live",
      origin: "settings_nav",
      parentPath: "screens/app/settings",
      route,
      group: val.group ?? null,
      scope,
      scopeLabel,
      desktopOnly: val.desktopOnly === true,
      surfaceId,
      surfaceProvided,
      desktopAlways: val.desktopAlways === true,
      isLink,
      linkTarget,
      legacyAliases: aliasesByTarget.get(val.id) ?? [],
      keywords: [val.id, title, val.group ?? "", ...(aliasesByTarget.get(val.id) ?? [])].filter(Boolean),
      sources,
    });
  }

  // 2. AI Hub sections & external sub-screens (packages/momo-core/src/features/ai/aiHubModel.ts)
  for (const section of aiHub.sections) {
    const glossary = aiHub.glossaryMap.get(section.glossaryId);
    const title = glossary?.term ?? section.id;
    const summary = glossary?.meaning ?? title;
    screens.push({
      path: `screens/ai/${section.id}`,
      id: section.id,
      title,
      summary,
      status: "live",
      origin: "ai_hub",
      parentPath: "screens/app/ai",
      route: section.path,
      group: aiHub.aiHubName,
      scope: null,
      scopeLabel: null,
      desktopOnly: false,
      surfaceId: null,
      surfaceProvided: null,
      desktopAlways: false,
      isLink: false,
      linkTarget: null,
      legacyAliases: [],
      keywords: [...section.keywords],
      sources: [{ file: aiHub.file, line: section.line, symbol: `AI_HUB_SECTIONS:${section.id}` }],
    });
  }

  for (const row of aiHub.externalRows) {
    if (!row.path) continue;
    screens.push({
      path: `screens/ai/external/${row.id}`,
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: "live",
      origin: "ai_external",
      parentPath: "screens/ai/external",
      route: row.path,
      group: aiHub.aiHubName,
      scope: null,
      scopeLabel: null,
      desktopOnly: false,
      surfaceId: null,
      surfaceProvided: null,
      desktopAlways: false,
      isLink: false,
      linkTarget: null,
      legacyAliases: row.fromSettings ? [row.fromSettings] : [],
      keywords: [row.id, row.title, ...(row.legacy ? [row.legacy] : [])],
      sources: [{ file: aiHub.file, line: row.line, symbol: `AI_EXTERNAL_ROWS:${row.id}` }],
    });
  }

  // 3. Top-level app screens derived from fixed navigation commands (`nav.*`)
  for (const cmd of clientCommands) {
    if (!cmd.id.startsWith("nav.")) continue;
    if (cmd.id.startsWith("nav.ai.") || cmd.id === "nav.settings.agents") continue;
    const screenId = cmd.id.slice("nav.".length);
    const parentPath = screenId === "workConsole" ? "screens/app/work" : null;
    const isUnavailable = cmd.surfaceProvided === false && cmd.surfaceId !== null;
    screens.push({
      path: `screens/app/${screenId}`,
      id: screenId,
      title: cmd.title,
      summary: cmd.targetRoute ?? cmd.title,
      status: isUnavailable ? "unavailable" : "live",
      origin: "app_nav",
      parentPath,
      route: cmd.targetRoute,
      group: null,
      scope: null,
      scopeLabel: null,
      desktopOnly: false,
      surfaceId: cmd.surfaceId,
      surfaceProvided: cmd.surfaceProvided,
      desktopAlways: false,
      isLink: false,
      linkTarget: null,
      legacyAliases: [],
      keywords: [...cmd.keywords],
      sources: [cmd.source],
    });
  }

  return { screens, allSettingsSectionIds };
}

function loadPermissionMatrix(repoRoot, permissionMatrixPath, permissionMatrixOverride) {
  if (permissionMatrixOverride !== undefined && permissionMatrixOverride !== null) {
    const parsed = JSON.parse(permissionMatrixOverride);
    return normalizePermissionMatrix(permissionMatrixPath ?? "permission-matrix.override.json", parsed);
  }
  if (!permissionMatrixPath) return null;
  const full = resolve(repoRoot, permissionMatrixPath);
  if (!existsSync(full)) return null;
  const parsed = JSON.parse(readFileSync(full, "utf8"));
  return normalizePermissionMatrix(permissionMatrixPath, parsed);
}

function normalizePermissionMatrix(file, parsed) {
  if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1 || !Array.isArray(parsed.rows)) {
    throw new Error(`Invalid ADR-0229 permission matrix schema in ${file}`);
  }
  return {
    file,
    rows: parsed.rows.map((row, idx) => ({
      id: String(row.id),
      toolName: String(row.toolName),
      roles: Array.isArray(row.roles) ? row.roles.map(String) : [],
      target: String(row.target ?? ""),
      approvalCondition: String(row.approvalCondition ?? ""),
      verified: row.verified === true,
      line: Number.isInteger(row.line) && row.line > 0 ? row.line : idx + 1,
    })),
  };
}

// ---- Public extraction & generation entrypoints -----------------------------

export function extractAllRegistries(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const read = makeReader(repoRoot, options.fileOverrides);

  const surfaces = extractServerSurfaces(read);
  const workTab = extractWorkTab(read);
  const aiHub = extractAiHubModel(read);
  const clientCommands = extractClientCommands(read, surfaces, workTab, aiHub);
  const workspaceActions = extractWorkspaceActions(read);
  const customizeSettings = extractCustomizeSettings(read);
  const notificationPrefs = extractNotificationPrefs(read);
  const agentPortTools = extractAgentPortTools(read);
  const permissionMatrix = loadPermissionMatrix(
    repoRoot,
    options.permissionMatrixPath ?? null,
    options.permissionMatrixOverride ?? null
  );
  const { screens, allSettingsSectionIds } = extractScreens(read, surfaces, aiHub, clientCommands);

  const settingsSectionIdsWithValueRegistry = new Set();
  for (const item of customizeSettings) {
    if (item.section) settingsSectionIdsWithValueRegistry.add(item.section);
  }
  for (const pref of notificationPrefs) {
    settingsSectionIdsWithValueRegistry.add("notifications");
    void pref;
  }

  const registries = [
    { file: REGISTRY_FILES.commandsRegistry, symbol: "STATIC_COMMANDS" },
    { file: REGISTRY_FILES.serverActions, symbol: "ACTIONS" },
    { file: REGISTRY_FILES.serverActions, symbol: "DECLARED_NOT_EXECUTABLE" },
    { file: REGISTRY_FILES.customizeMap, symbol: "CUSTOMIZE_MAP" },
    { file: REGISTRY_FILES.customizeMap, symbol: "APPEARANCE_LAYOUT" },
    { file: REGISTRY_FILES.notificationPrefs, symbol: "PHONE_DELAY_OPTIONS" },
    { file: REGISTRY_FILES.settingsNav, symbol: "SETTINGS_SECTIONS" },
    { file: REGISTRY_FILES.aiHubModel, symbol: "AI_HUB_SECTIONS" },
    { file: REGISTRY_FILES.aiHubModel, symbol: "AI_EXTERNAL_ROWS" },
    { file: REGISTRY_FILES.workTab, symbol: "WORK_NAV" },
    { file: REGISTRY_FILES.serverSurfaces, symbol: "SURFACES" },
    { file: REGISTRY_FILES.releaseNotesKoCatalog, symbol: "releaseNotes.page.title" },
  ];
  if (permissionMatrix !== null) {
    registries.push(
      { file: REGISTRY_FILES.agentPortTools, symbol: "TOOL_CATALOG" },
      { file: permissionMatrix.file, symbol: "rows" }
    );
  }

  return {
    registries,
    clientCommands,
    workspaceActions,
    customizeSettings,
    notificationPrefs,
    agentPortTools,
    permissionMatrix,
    screens,
    settingsSectionIdsWithValueRegistry: [...settingsSectionIdsWithValueRegistry].sort(),
    allSettingsSectionIds,
  };
}

export function generateMessengerMap(options = {}) {
  const extracted = extractAllRegistries(options);
  const document = buildMessengerMap(extracted);
  const allowedFiles = new Set(ALLOWED_REGISTRY_FILE_SET);
  if (extracted.permissionMatrix !== null) {
    allowedFiles.add(extracted.permissionMatrix.file);
  }
  const validation = validateMessengerMap(document, {
    expectPermissionMatrix: extracted.permissionMatrix !== null,
    allowedRegistryFiles: allowedFiles,
  });
  return {
    document,
    extracted,
    validation,
    json: `${JSON.stringify(document, null, 2)}\n`,
  };
}

export { buildMessengerMap, canonicalJsonStringify, compareMessengerMaps, validateMessengerMap };
