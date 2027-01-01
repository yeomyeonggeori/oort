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

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { registerCoreTsHooks } from "./loadCoreTs.mjs";

registerCoreTsHooks();

const { buildMessengerMap } = await import("../../src/features/messengerMap/builder.ts");
const { HELP_TOPICS } = await import("../../src/features/messengerMap/help/helpTopics.ts");
const { RELEASE_NOTES } = await import("../../src/features/releaseNotes/notes/index.ts");
const {
  canonicalJsonStringify,
  compareMessengerMaps,
  redactMessengerMapDiff,
  redactPatternHit,
  redactTextValue,
  redactValidationIssue,
  scanForSuspiciousPatterns,
  validateMessengerMap,
} = await import("../../src/features/messengerMap/verify.ts");

export const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/**
 * How many versions' news the map carries (ADR-0230 증보 2026-12-30). A server shows at most the two newest that are not
 * newer than itself; the rest is room for a server told it is an older version than the image was built with.
 */
export const NEWS_VERSIONS_IN_MAP = 4;

function releaseNoteFile(version) {
  return `packages/momo-core/src/features/releaseNotes/notes/v${version.replaceAll(".", "_")}.ts`;
}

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
  teamAiKoCatalog: "packages/momo-core/src/i18n/catalogs/ko-KR/teamAi.json",
  settingsKoCatalog: "packages/momo-core/src/i18n/catalogs/ko-KR/settings.json",
  aiHubKoCatalog: "packages/momo-core/src/i18n/catalogs/ko-KR/aiHub.json",
  helpTopics: "packages/momo-core/src/features/messengerMap/help/helpTopics.ts",
  // One file per version whose news the map carries.
  ...Object.fromEntries(
    RELEASE_NOTES.slice(0, NEWS_VERSIONS_IN_MAP).map((note) => [`releaseNote ${note.version}`, releaseNoteFile(note.version)])
  ),
});

export const ALLOWED_REGISTRY_FILE_SET = new Set(Object.values(REGISTRY_FILES));

// ---- File reading (closed to explicit repo paths + test overrides) ----------

function makeReader(repoRoot, fileOverrides) {
  const cache = new Map();
  return (relPath) => {
    if (cache.has(relPath)) return cache.get(relPath);
    const text =
      fileOverrides && Object.prototype.hasOwnProperty.call(fileOverrides, relPath)
        ? fileOverrides[relPath]
        : readFileSync(resolve(repoRoot, relPath), "utf8");
    cache.set(relPath, text);
    return text;
  };
}

// ---- TypeScript AST helpers -------------------------------------------------

const TS_AST_CACHE = new Map();
const MAX_TS_AST_CACHE = 128;

function parseTs(relPath, source) {
  const key = `${relPath}\0${source}`;
  const cached = TS_AST_CACHE.get(key);
  if (cached) return cached;
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  if (TS_AST_CACHE.size >= MAX_TS_AST_CACHE) {
    TS_AST_CACHE.delete(TS_AST_CACHE.keys().next().value);
  }
  TS_AST_CACHE.set(key, sf);
  return sf;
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
  return { value: evalTs(node, env), node };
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

// ---- Rust parser helpers (strict mode, comments & raw strings aware) --------

function tryParseRustRawString(text, i) {
  if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1])) return null;
  let j = i;
  if ((text[j] === "b" || text[j] === "c") && text[j + 1] === "r") {
    j += 2;
  } else if (text[j] === "r") {
    j += 1;
  } else {
    return null;
  }
  let hashes = 0;
  while (j < text.length && text[j] === "#") {
    hashes += 1;
    j += 1;
  }
  if (text[j] !== '"') return null;
  j += 1;
  const contentStart = j;
  const closing = `"${"#".repeat(hashes)}`;
  const endIdx = text.indexOf(closing, j);
  if (endIdx < 0) return null;
  return {
    value: text.slice(contentStart, endIdx),
    end: endIdx + closing.length,
  };
}

function trySkipRustCharLiteral(text, i) {
  if (text[i] !== "'") return -1;
  if (i + 2 < text.length && text[i + 1] === "\\") {
    let j = i + 2;
    while (j < text.length && text[j] !== "'" && text[j] !== "\n") j += 1;
    if (j < text.length && text[j] === "'") return j + 1;
    return -1;
  }
  if (i + 2 < text.length && text[i + 1] !== "'" && text[i + 1] !== "\n" && text[i + 2] === "'") {
    return i + 3;
  }
  return -1;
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

const RUST_STRIP_CACHE = new Map();
const MAX_RUST_STRIP_CACHE = 64;

function stripRustComments(text) {
  const cached = RUST_STRIP_CACHE.get(text);
  if (cached !== undefined) return cached;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const rawStr = tryParseRustRawString(text, i);
    if (rawStr) {
      out += text.slice(i, rawStr.end);
      i = rawStr.end;
      continue;
    }
    if (ch === '"') {
      const parsed = parseRustStringLiteral(text, i);
      if (!parsed) {
        out += text.slice(i);
        break;
      }
      out += text.slice(i, parsed.end);
      i = parsed.end;
      continue;
    }
    const charEnd = trySkipRustCharLiteral(text, i);
    if (charEnd > 0) {
      out += text.slice(i, charEnd);
      i = charEnd;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      let depth = 1;
      out += "  ";
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth += 1;
          out += "  ";
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth -= 1;
          out += "  ";
          i += 2;
        } else {
          out += text[i] === "\n" ? "\n" : " ";
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  if (RUST_STRIP_CACHE.size >= MAX_RUST_STRIP_CACHE) {
    RUST_STRIP_CACHE.delete(RUST_STRIP_CACHE.keys().next().value);
  }
  RUST_STRIP_CACHE.set(text, out);
  return out;
}

function findMatchingDelim(source, openIdx, openChar, closeChar) {
  let depth = 0;
  let i = openIdx;
  while (i < source.length) {
    const ch = source[i];
    const rawStr = tryParseRustRawString(source, i);
    if (rawStr) {
      i = rawStr.end;
      continue;
    }
    if (ch === '"') {
      const parsed = parseRustStringLiteral(source, i);
      if (!parsed) return -1;
      i = parsed.end;
      continue;
    }
    const charEnd = trySkipRustCharLiteral(source, i);
    if (charEnd > 0) {
      i = charEnd;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      let cDepth = 1;
      i += 2;
      while (i < source.length && cDepth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          cDepth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          cDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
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

function splitRustTopLevelItems(inner, contextLabel) {
  const items = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    const rawStr = tryParseRustRawString(inner, i);
    if (rawStr) {
      i = rawStr.end;
      continue;
    }
    if (ch === '"') {
      const parsed = parseRustStringLiteral(inner, i);
      if (!parsed) throw new Error(`Unterminated Rust string literal in ${contextLabel}`);
      i = parsed.end;
      continue;
    }
    const charEnd = trySkipRustCharLiteral(inner, i);
    if (charEnd > 0) {
      i = charEnd;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") {
      depth -= 1;
      if (depth < 0) throw new Error(`Unbalanced closing delimiter "${ch}" in ${contextLabel}`);
    } else if (ch === "," && depth === 0) {
      const chunk = inner.slice(start, i).trim();
      if (chunk.length > 0) items.push(chunk);
      start = i + 1;
    }
    i += 1;
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced delimiters while splitting ${contextLabel}`);
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function collectRustConsts(source) {
  const cleaned = stripRustComments(source);
  const strConsts = new Map();
  const exprConsts = new Map();

  const strRe = /\bpub\s+const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*/g;
  let m;
  while ((m = strRe.exec(cleaned)) !== null) {
    const name = m[1];
    const start = m.index + m[0].length;
    const parsed = parseRustStringLiteral(cleaned, start) ?? tryParseRustRawString(cleaned, start);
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

function parseRustStringArrayConst(source, constName, strConsts, file) {
  const cleaned = stripRustComments(source);
  const re = new RegExp(`\\bpub\\s+const\\s+${constName}\\s*:([^=]+?)=\\s*&?\\[`);
  const match = re.exec(cleaned);
  if (!match) throw new Error(`Missing Rust array ${constName} in ${file}`);
  const lenMatch = /;\s*(\d+)\s*\]/.exec(match[1]);
  const declaredLen = lenMatch ? Number(lenMatch[1]) : null;

  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingDelim(cleaned, openIdx, "[", "]");
  if (closeIdx < 0) throw new Error(`Unclosed Rust array ${constName} in ${file}`);
  const inner = cleaned.slice(openIdx + 1, closeIdx);
  const tokens = splitRustTopLevelItems(inner, `${file} (${constName})`);
  if (declaredLen !== null && tokens.length !== declaredLen) {
    throw new Error(
      `Rust array ${constName} in ${file} declares length ${declaredLen} but found ${tokens.length} elements`
    );
  }
  const items = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx];
    if (token.startsWith('"')) {
      const parsed = parseRustStringLiteral(token, 0);
      if (!parsed || parsed.end !== token.length) {
        throw new Error(`Invalid string literal at ${file} (${constName}[${idx}]): ${token}`);
      }
      items.push(parsed.value);
    } else {
      const rawParsed = tryParseRustRawString(token, 0);
      if (rawParsed && rawParsed.end === token.length) {
        items.push(rawParsed.value);
      } else if (strConsts.has(token)) {
        items.push(strConsts.get(token));
      } else {
        throw new Error(`Cannot resolve Rust array item "${token}" at ${file} (${constName}[${idx}])`);
      }
    }
  }
  return items;
}

function parseRustStructBlocks(source, constName, structName, file) {
  const cleaned = stripRustComments(source);
  const re = new RegExp(`\\bpub\\s+const\\s+${constName}\\s*:([^=]+?)=\\s*&?\\[`);
  const match = re.exec(cleaned);
  if (!match) throw new Error(`Missing Rust struct array ${constName} in ${file}`);
  const lenMatch = /;\s*(\d+)\s*\]/.exec(match[1]);
  const declaredLen = lenMatch ? Number(lenMatch[1]) : null;

  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingDelim(cleaned, openIdx, "[", "]");
  if (closeIdx < 0) throw new Error(`Unclosed Rust struct array ${constName} in ${file}`);

  const inner = cleaned.slice(openIdx + 1, closeIdx);
  const rawItems = splitRustTopLevelItems(inner, `${file} (${constName})`);
  if (declaredLen !== null && rawItems.length !== declaredLen) {
    throw new Error(
      `Rust struct array ${constName} in ${file} declares length ${declaredLen} but found ${rawItems.length} elements`
    );
  }

  const structHeadRe = new RegExp(`^${structName}\\s*\\{`);
  const blocks = [];
  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const item = rawItems[idx];
    const headMatch = structHeadRe.exec(item);
    if (!headMatch || !item.endsWith("}")) {
      const preview = item.replace(/\s+/g, " ").slice(0, 80);
      throw new Error(
        `Unrecognized element #${idx} in ${file} (${constName}): expected ${structName} { ... }, got "${preview}"`
      );
    }
    const braceOpen = headMatch[0].length - 1;
    const braceClose = findMatchingDelim(item, braceOpen, "{", "}");
    if (braceClose !== item.length - 1) {
      const preview = item.replace(/\s+/g, " ").slice(0, 80);
      throw new Error(
        `Malformed element #${idx} in ${file} (${constName}): unexpected tokens after ${structName} { ... }: "${preview}"`
      );
    }
    blocks.push({
      index: idx,
      body: item.slice(braceOpen + 1, braceClose),
    });
  }
  return blocks;
}

function parseRustStructFields(body, contextLabel) {
  const fields = new Map();
  const segments = splitRustTopLevelItems(body, contextLabel);
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(seg);
    if (!fieldMatch) {
      const preview = seg.replace(/\s+/g, " ").slice(0, 80);
      throw new Error(
        `Unrecognized struct field #${idx} in ${contextLabel}: expected "key: value", got "${preview}"`
      );
    }
    const key = fieldMatch[1];
    const rawVal = fieldMatch[2].trim();
    if (fields.has(key)) {
      throw new Error(`Duplicate struct field "${key}" in ${contextLabel}`);
    }
    if (rawVal.startsWith('"')) {
      const parsed = parseRustStringLiteral(rawVal, 0);
      if (!parsed || parsed.end !== rawVal.length) {
        throw new Error(`Invalid string literal for field "${key}" in ${contextLabel}`);
      }
      fields.set(key, { kind: "string", value: parsed.value });
    } else {
      const rawParsed = tryParseRustRawString(rawVal, 0);
      if (rawParsed && rawParsed.end === rawVal.length) {
        fields.set(key, { kind: "string", value: rawParsed.value });
      } else {
        fields.set(key, { kind: "expr", raw: rawVal });
      }
    }
  }
  return fields;
}

function requireRustStringField(fields, key, strConsts, contextLabel) {
  const entry = fields.get(key);
  if (!entry) {
    throw new Error(`Missing required Rust string field "${key}" in ${contextLabel}`);
  }
  if (entry.kind === "string") {
    if (entry.value.length === 0) {
      throw new Error(`Empty Rust string field "${key}" in ${contextLabel}`);
    }
    return entry.value;
  }
  if (strConsts.has(entry.raw)) return strConsts.get(entry.raw);
  throw new Error(`Cannot resolve Rust string field "${key}" (${entry.raw}) in ${contextLabel}`);
}

function requireRustEnumField(fields, key, exprConsts, allowedMap, enumName, contextLabel) {
  const entry = fields.get(key);
  if (!entry || entry.kind !== "expr") {
    throw new Error(`Missing or invalid Rust enum field "${key}" (${enumName}) in ${contextLabel}`);
  }
  const resolvedExpr = exprConsts.get(entry.raw) ?? entry.raw;
  if (!allowedMap.has(resolvedExpr)) {
    throw new Error(
      `Unknown ${enumName} value "${resolvedExpr}" for field "${key}" in ${contextLabel}`
    );
  }
  return { expr: resolvedExpr, value: allowedMap.get(resolvedExpr) };
}

function requireRustBoolField(fields, key, exprConsts, contextLabel) {
  const entry = fields.get(key);
  if (!entry || entry.kind !== "expr") {
    throw new Error(`Missing or invalid Rust bool field "${key}" in ${contextLabel}`);
  }
  const resolvedExpr = exprConsts.get(entry.raw) ?? entry.raw;
  if (resolvedExpr === "true") return true;
  if (resolvedExpr === "false") return false;
  throw new Error(`Invalid Rust bool value "${resolvedExpr}" for field "${key}" in ${contextLabel}`);
}

function parseRustMatchTable(source, implType, fnName, file) {
  const cleaned = stripRustComments(source);
  const implRe = new RegExp(`\\bimpl\\s+${implType}\\s*\\{`);
  const implMatch = implRe.exec(cleaned);
  if (!implMatch) throw new Error(`Missing impl ${implType} in ${file}`);
  const implOpen = implMatch.index + implMatch[0].length - 1;
  const implClose = findMatchingDelim(cleaned, implOpen, "{", "}");
  if (implClose < 0) throw new Error(`Unclosed impl ${implType} in ${file}`);
  const implBody = cleaned.slice(implOpen + 1, implClose);

  const fnRe = new RegExp(`\\bpub\\s+fn\\s+${fnName}\\b[^{]*\\{`);
  const fnMatch = fnRe.exec(implBody);
  if (!fnMatch) throw new Error(`Missing fn ${implType}::${fnName} in ${file}`);
  const fnOpen = fnMatch.index + fnMatch[0].length - 1;
  const fnClose = findMatchingDelim(implBody, fnOpen, "{", "}");
  if (fnClose < 0) throw new Error(`Unclosed fn ${implType}::${fnName} in ${file}`);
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
  if (map.size === 0) {
    throw new Error(`Empty match table in ${implType}::${fnName} (${file})`);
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
  for (let idx = 0; idx < surfacesNode.properties.length; idx += 1) {
    const prop = surfacesNode.properties[idx];
    if (!ts.isPropertyAssignment(prop)) {
      throw new Error(`Unsupported property #${idx} in ${file} (SURFACES)`);
    }
    const key = propNameText(prop.name);
    const val = evalTs(prop.initializer, {});
    if (!key || !val || typeof val !== "object" || typeof val.id !== "string" || !val.id) {
      throw new Error(`Unresolved surface entry #${idx} (${key ?? "unknown"}) in ${file} (SURFACES)`);
    }
    map.set(key, {
      id: val.id,
      label: val.label,
      provided: Boolean(val.provided),
    });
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
  const aiHubCatalog = JSON.parse(read(REGISTRY_FILES.aiHubKoCatalog));
  const resolveAiHubKey = (key, where) => {
    if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(aiHubCatalog, key)) {
      throw new Error(`Unknown aiHub catalog key "${key}" at ${where}`);
    }
    const val = aiHubCatalog[key];
    if (typeof val !== "string" || !val.trim()) {
      throw new Error(`Empty or non-string aiHub catalog value for "${key}" at ${where}`);
    }
    return val;
  };

  const aiHubPath = getConstValue(sf, consts, "AI_HUB_PATH").value;
  const aiHubCopy = getConstValue(sf, consts, "AI_HUB_COPY").value;
  const glossaryRaw = getConstValue(sf, consts, "AI_GLOSSARY").value;
  const glossaryList = glossaryRaw.map((entry) => ({
    ...entry,
    term: entry.term ?? resolveAiHubKey(entry.termKey, `${file} (AI_GLOSSARY:${entry.id}.termKey)`),
    meaning: entry.meaning ?? resolveAiHubKey(entry.meaningKey, `${file} (AI_GLOSSARY:${entry.id}.meaningKey)`),
  }));
  const glossaryMap = new Map(glossaryList.map((entry) => [entry.id, entry]));

  const sectionsNode = unwrap(consts.get("AI_HUB_SECTIONS"));
  if (!sectionsNode || !ts.isArrayLiteralExpression(sectionsNode)) {
    throw new Error(`Cannot read AI_HUB_SECTIONS in ${file}`);
  }
  const sections = sectionsNode.elements.map((elem, idx) => {
    if (ts.isSpreadElement(elem)) {
      throw new Error(`Unsupported spread element #${idx} in ${file} (AI_HUB_SECTIONS)`);
    }
    const obj = evalTs(elem, {});
    if (!obj || typeof obj !== "object" || typeof obj.id !== "string" || !obj.id || typeof obj.path !== "string") {
      throw new Error(`Unresolved element #${idx} in ${file} (AI_HUB_SECTIONS)`);
    }
    return { ...obj };
  });

  const externalBasePath = getConstValue(sf, consts, "AI_EXTERNAL_BASE_PATH").value;
  const externalRowsNode = unwrap(consts.get("AI_EXTERNAL_ROWS"));
  if (!externalRowsNode || !ts.isArrayLiteralExpression(externalRowsNode)) {
    throw new Error(`Cannot read AI_EXTERNAL_ROWS in ${file}`);
  }
  const externalEnv = {
    AI_EXTERNAL_BASE_PATH: externalBasePath,
  };
  const externalRows = externalRowsNode.elements.map((elem, idx) => {
    if (ts.isSpreadElement(elem)) {
      throw new Error(`Unsupported spread element #${idx} in ${file} (AI_EXTERNAL_ROWS)`);
    }
    const obj = evalTs(elem, externalEnv);
    if (!obj || typeof obj !== "object" || typeof obj.id !== "string" || !obj.id) {
      throw new Error(`Unresolved element #${idx} in ${file} (AI_EXTERNAL_ROWS)`);
    }
    const title = obj.title ?? resolveAiHubKey(obj.titleKey, `${file} (AI_EXTERNAL_ROWS:${obj.id}.titleKey)`);
    const summary = obj.summary ?? resolveAiHubKey(obj.summaryKey, `${file} (AI_EXTERNAL_ROWS:${obj.id}.summaryKey)`);
    const legacy =
      obj.legacy !== undefined
        ? obj.legacy
        : obj.legacyKey !== null && obj.legacyKey !== undefined
          ? resolveAiHubKey(obj.legacyKey, `${file} (AI_EXTERNAL_ROWS:${obj.id}.legacyKey)`)
          : null;
    if (typeof title !== "string" || !title || (obj.path !== null && typeof obj.path !== "string")) {
      throw new Error(`Unresolved element #${idx} in ${file} (AI_EXTERNAL_ROWS)`);
    }
    return { ...obj, title, summary, legacy };
  });

  return {
    file,
    catalog: aiHubCatalog,
    aiHubPath,
    aiHubName: aiHubCopy.name,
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
  for (let idx = 0; idx < staticNode.elements.length; idx += 1) {
    const elem = staticNode.elements[idx];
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
                  if (ts.isIdentifier(d.name) && d.name.text === "titleKey" && d.initializer) {
                    const key = evalTs(d.initializer, localEnv);
                    const resolved = typeof key === "string" && Object.prototype.hasOwnProperty.call(aiHub.catalog, key)
                      ? aiHub.catalog[key]
                      : undefined;
                    if (typeof resolved !== "string" || !resolved.trim()) {
                      throw new Error(
                        `Unresolved mapped titleKey "${key}" for section "${section.id}" in ${file} (STATIC_COMMANDS[${idx}])`
                      );
                    }
                    title = resolved;
                  } else if (ts.isIdentifier(d.name) && d.name.text === "title" && d.initializer) {
                    const evaluated = evalTs(d.initializer, localEnv);
                    if (typeof evaluated !== "string" || !evaluated.trim()) {
                      throw new Error(
                        `Unresolved mapped title for section "${section.id}" in ${file} (STATIC_COMMANDS[${idx}])`
                      );
                    }
                    title = evaluated;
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
            source: { file, symbol: `STATIC_COMMANDS:nav.ai.${section.id}` },
          });
        }
        continue;
      }
      throw new Error(`Unsupported spread element #${idx} in ${file} (STATIC_COMMANDS)`);
    }

    const objNode = unwrap(elem);
    if (!ts.isObjectLiteralExpression(objNode)) {
      throw new Error(
        `Unrecognized element #${idx} in ${file} (STATIC_COMMANDS): expected object literal`
      );
    }
    const props = new Map();
    for (const p of objNode.properties) {
      if (ts.isPropertyAssignment(p)) {
        const key = propNameText(p.name);
        if (!key) {
          throw new Error(`Unsupported computed property in ${file} (STATIC_COMMANDS[${idx}])`);
        }
        props.set(key, p.initializer);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        props.set(p.name.text, p.name);
      } else {
        throw new Error(`Unsupported property syntax in ${file} (STATIC_COMMANDS[${idx}])`);
      }
    }

    const id = evalTs(props.get("id"), env);
    const title = evalTs(props.get("title"), env);
    const group = evalTs(props.get("group"), env);
    const kind = evalTs(props.get("kind"), env);
    if (typeof id !== "string" || !id.trim()) {
      throw new Error(`Unresolved command id at ${file} (STATIC_COMMANDS[${idx}])`);
    }
    if (typeof title !== "string" || !title.trim()) {
      throw new Error(`Unresolved command title for "${id}" at ${file} (STATIC_COMMANDS[${idx}])`);
    }
    if (typeof group !== "string" || !group.trim()) {
      throw new Error(`Unresolved command group for "${id}" at ${file} (STATIC_COMMANDS[${idx}])`);
    }
    if (typeof kind !== "string" || !kind.trim()) {
      throw new Error(`Unresolved command kind for "${id}" at ${file} (STATIC_COMMANDS[${idx}])`);
    }
    const shortcutId = props.has("shortcutId") ? evalTs(props.get("shortcutId"), env) : null;
    const keywords = props.has("keywords") ? evalTs(props.get("keywords"), env) : [];
    const agentSuggestable = props.has("agentSuggestable")
      ? evalTs(props.get("agentSuggestable"), env) === true
      : false;
    const slashRaw = props.has("slash") ? evalTs(props.get("slash"), env) : null;
    if (props.has("slash") && (!slashRaw || typeof slashRaw !== "object" || typeof slashRaw.name !== "string")) {
      throw new Error(`Unresolved slash spec for "${id}" at ${file} (STATIC_COMMANDS[${idx}])`);
    }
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
    if (surfaceId !== null && !surfaces.has(surfaceId)) {
      throw new Error(`Unknown surface "${surfaceId}" for "${id}" at ${file} (STATIC_COMMANDS[${idx}])`);
    }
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
      source: { file, symbol: `STATIC_COMMANDS:${id}` },
    });
  }

  return commands;
}

function extractWorkspaceActions(read) {
  const file = REGISTRY_FILES.serverActions;
  const source = read(file);
  const { strConsts, exprConsts } = collectRustConsts(source);
  const roleWireMap = parseRustMatchTable(source, "RequiredRole", "as_wire", file);
  const roleKoreanMap = parseRustMatchTable(source, "RequiredRole", "korean", file);
  const riskWireMap = parseRustMatchTable(source, "Risk", "as_wire", file);
  const secretWireMap = parseRustMatchTable(source, "SecretDelivery", "as_wire", file);
  const teamAiIds = new Set(parseRustStringArrayConst(source, "TEAM_AI_ACTION_IDS", strConsts, file));
  const serverRaisedIds = new Set(
    parseRustStringArrayConst(source, "SERVER_RAISED_ACTION_IDS", strConsts, file)
  );

  const proposersMap = new Map([
    ["Proposers::Any", "any"],
    ["Proposers::TeamAiOnly", "team_ai_only"],
    ["Proposers::ServerOnly", "server_only"],
  ]);

  const actions = [];

  for (const block of parseRustStructBlocks(source, "ACTIONS", "WorkspaceAction", file)) {
    const contextLabel = `${file} (ACTIONS[${block.index}])`;
    const fields = parseRustStructFields(block.body, contextLabel);
    const id = requireRustStringField(fields, "id", strConsts, contextLabel);
    const itemContext = `${file} (ACTIONS[${block.index}] / ${id})`;
    const title = requireRustStringField(fields, "title", strConsts, itemContext);
    const summary = requireRustStringField(fields, "summary", strConsts, itemContext);
    const effect = requireRustStringField(fields, "effect", strConsts, itemContext);

    const riskRes = requireRustEnumField(fields, "risk", exprConsts, riskWireMap, "Risk", itemContext);
    const roleRes = requireRustEnumField(
      fields,
      "required_role",
      exprConsts,
      roleWireMap,
      "RequiredRole",
      itemContext
    );
    if (!roleKoreanMap.has(roleRes.expr)) {
      throw new Error(`Missing RequiredRole::korean label for "${roleRes.expr}" in ${itemContext}`);
    }
    const proposersRes = requireRustEnumField(
      fields,
      "proposers",
      exprConsts,
      proposersMap,
      "Proposers",
      itemContext
    );
    const secretRes = requireRustEnumField(
      fields,
      "secret_delivery",
      exprConsts,
      secretWireMap,
      "SecretDelivery",
      itemContext
    );
    const initiative = requireRustBoolField(fields, "initiative", exprConsts, itemContext);

    actions.push({
      id,
      title,
      summary,
      status: "live",
      risk: riskRes.value,
      requiredRole: roleRes.value,
      requiredRoleLabel: roleKoreanMap.get(roleRes.expr),
      proposers: proposersRes.value,
      secretDelivery: secretRes.value,
      initiative,
      teamAiAllowed: teamAiIds.has(id),
      serverRaised: serverRaisedIds.has(id),
      effect,
      unavailableReason: null,
      source: { file, symbol: `ACTIONS:${id}` },
    });
  }

  for (const block of parseRustStructBlocks(source, "DECLARED_NOT_EXECUTABLE", "DeclaredAction", file)) {
    const contextLabel = `${file} (DECLARED_NOT_EXECUTABLE[${block.index}])`;
    const fields = parseRustStructFields(block.body, contextLabel);
    const id = requireRustStringField(fields, "id", strConsts, contextLabel);
    const itemContext = `${file} (DECLARED_NOT_EXECUTABLE[${block.index}] / ${id})`;
    const title = requireRustStringField(fields, "title", strConsts, itemContext);
    const summary = requireRustStringField(fields, "summary", strConsts, itemContext);
    const unavailableReason = requireRustStringField(fields, "unavailable_reason", strConsts, itemContext);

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
      source: { file, symbol: `DECLARED_NOT_EXECUTABLE:${id}` },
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
  for (let idx = 0; idx < mapNode.properties.length; idx += 1) {
    const prop = mapNode.properties[idx];
    if (!ts.isPropertyAssignment(prop)) {
      throw new Error(`Unsupported property #${idx} in ${file} (CUSTOMIZE_MAP)`);
    }
    const id = propNameText(prop.name);
    if (!id) {
      throw new Error(`Unsupported property name #${idx} in ${file} (CUSTOMIZE_MAP)`);
    }
    const val = evalTs(prop.initializer, localEnv);
    if (!val || typeof val !== "object") {
      throw new Error(`Unresolved customize setting "${id}" in ${file} (CUSTOMIZE_MAP)`);
    }
    if (val.status !== "live" && val.status !== "reserved") {
      throw new Error(`Unknown customize status "${val.status}" for "${id}" in ${file} (CUSTOMIZE_MAP)`);
    }
    if (!val.scope || typeof val.scope.me !== "string" || typeof val.scope.teamDefault !== "string" || typeof val.scope.share !== "string") {
      throw new Error(`Unresolved scope for "${id}" in ${file} (CUSTOMIZE_MAP)`);
    }
    if (typeof val.agent !== "string" || !val.agent) {
      throw new Error(`Unresolved agent policy for "${id}" in ${file} (CUSTOMIZE_MAP)`);
    }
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
      source: { file, symbol: `CUSTOMIZE_MAP.${id}` },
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
      source: { file, symbol: "PHONE_DELAY_OPTIONS" },
    },
  ];
}

function extractAgentPortTools(read) {
  const file = REGISTRY_FILES.agentPortTools;
  const source = read(file);
  const { strConsts } = collectRustConsts(source);
  const blocks = parseRustStructBlocks(source, "TOOL_CATALOG", "ToolDescriptor", file);
  return blocks.map((block) => {
    const contextLabel = `${file} (TOOL_CATALOG[${block.index}])`;
    const fields = parseRustStructFields(block.body, contextLabel);
    const name = requireRustStringField(fields, "name", strConsts, contextLabel);
    const itemContext = `${file} (TOOL_CATALOG[${block.index}] / ${name})`;
    const title = requireRustStringField(fields, "title", strConsts, itemContext);
    const description = requireRustStringField(fields, "description", strConsts, itemContext);
    const requiredScope = requireRustStringField(fields, "required_scope", strConsts, itemContext);
    return {
      name,
      title,
      description,
      requiredScope,
      source: { file, symbol: `TOOL_CATALOG:${name}` },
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
  const teamAiCatalog = JSON.parse(read(REGISTRY_FILES.teamAiKoCatalog));
  const settingsCatalogRaw = read(REGISTRY_FILES.settingsKoCatalog);
  const settingsCatalog = JSON.parse(settingsCatalogRaw);

  const scopeLabelKeys = getConstValue(settingsSf, settingsConsts, "SCOPE_LABEL_KEYS").value;
  const scopeLabels = Object.fromEntries(
    Object.entries(scopeLabelKeys).map(([k, key]) => {
      if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(settingsCatalog, key)) {
        throw new Error(`Unknown SCOPE_LABEL_KEYS["${k}"] "${key}" at ${settingsFile}`);
      }
      return [k, settingsCatalog[key]];
    })
  );
  const groupLabelKeys = getConstValue(settingsSf, settingsConsts, "SETTINGS_GROUP_KEYS").value;
  const groupLabels = Object.fromEntries(
    Object.entries(groupLabelKeys).map(([k, key]) => {
      if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(settingsCatalog, key)) {
        throw new Error(`Unknown SETTINGS_GROUP_KEYS["${k}"] "${key}" at ${settingsFile}`);
      }
      return [k, settingsCatalog[key]];
    })
  );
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
  for (let idx = 0; idx < sectionsNode.elements.length; idx += 1) {
    const elem = sectionsNode.elements[idx];
    if (ts.isSpreadElement(elem)) {
      throw new Error(`Unsupported spread element #${idx} in ${settingsFile} (SETTINGS_SECTIONS)`);
    }
    const val = evalTs(elem, settingsEnv);
    if (!val || typeof val !== "object") {
      throw new Error(`Unrecognized element #${idx} in ${settingsFile} (SETTINGS_SECTIONS)`);
    }
    if (typeof val.id !== "string" || !val.id.trim()) {
      throw new Error(`Unresolved section id at ${settingsFile} (SETTINGS_SECTIONS[${idx}])`);
    }
    const isLink = val.link !== undefined;
    if (isLink && val.link !== "ai-hub" && val.link !== "memory-settings") {
      throw new Error(`Unknown link target "${val.link}" for "${val.id}" at ${settingsFile} (SETTINGS_SECTIONS[${idx}])`);
    }
    if (!isLink) allSettingsSectionIds.push(val.id);

    const sources = [{ file: settingsFile, symbol: `SETTINGS_SECTIONS:${val.id}` }];
    let title = val.label;
    if (title === undefined && val.labelKey !== undefined) {
      if (typeof val.labelKey === "string" && Object.prototype.hasOwnProperty.call(rnCatalog, val.labelKey)) {
        title = rnCatalog[val.labelKey];
        sources.push({
          file: REGISTRY_FILES.releaseNotesKoCatalog,
          symbol: val.labelKey,
        });
      } else if (typeof val.labelKey === "string" && Object.prototype.hasOwnProperty.call(teamAiCatalog, val.labelKey)) {
        title = teamAiCatalog[val.labelKey];
        sources.push({ file: REGISTRY_FILES.teamAiKoCatalog, symbol: val.labelKey });
      } else if (typeof val.labelKey === "string" && Object.prototype.hasOwnProperty.call(settingsCatalog, val.labelKey)) {
        title = settingsCatalog[val.labelKey];
        sources.push({
          file: REGISTRY_FILES.settingsKoCatalog,
          symbol: val.labelKey,
        });
      } else {
        throw new Error(
          `Unknown labelKey "${val.labelKey}" for "${val.id}" at ${settingsFile} (SETTINGS_SECTIONS[${idx}])`
        );
      }
    }
    if (typeof title !== "string" || !title.trim()) {
      throw new Error(`Unresolved label for "${val.id}" at ${settingsFile} (SETTINGS_SECTIONS[${idx}])`);
    }
    const surfaceId = val.surface ?? null;
    if (surfaceId !== null && !surfaces.has(surfaceId)) {
      throw new Error(`Unknown surface "${surfaceId}" for "${val.id}" at ${settingsFile} (SETTINGS_SECTIONS[${idx}])`);
    }
    const surfaceProvided = surfaceId ? (surfaces.get(surfaceId)?.provided ?? null) : null;
    const scope = val.scope ?? null;
    if (scope !== null && !Object.prototype.hasOwnProperty.call(scopeLabels, scope)) {
      throw new Error(`Unknown scope "${scope}" for "${val.id}" at ${settingsFile} (SETTINGS_SECTIONS[${idx}])`);
    }
    const scopeLabel = scope ? scopeLabels[scope] : null;
    const route =
      val.link === "ai-hub"
        ? aiHub.aiHubPath
        : val.link === "memory-settings"
          ? "/memory/settings"
          : `/settings?section=${val.id}`;
    const linkTarget = val.link === "ai-hub" ? "screens/app/ai" : null;
    const groupLabel = val.group ? (groupLabels[val.group] ?? val.group) : null;
    const summary = scopeLabel ?? groupLabel ?? title;

    screens.push({
      path: `screens/settings/${val.id}`,
      id: val.id,
      title,
      summary,
      status: "live",
      origin: "settings_nav",
      parentPath: "screens/app/settings",
      route,
      group: groupLabel,
      scope,
      scopeLabel,
      desktopOnly: val.desktopOnly === true,
      surfaceId,
      surfaceProvided,
      desktopAlways: val.desktopAlways === true,
      isLink,
      linkTarget,
      legacyAliases: aliasesByTarget.get(val.id) ?? [],
      keywords: [val.id, title, groupLabel ?? "", ...(aliasesByTarget.get(val.id) ?? [])].filter(Boolean),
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
      sources: [{ file: aiHub.file, symbol: `AI_HUB_SECTIONS:${section.id}` }],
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
      sources: [{ file: aiHub.file, symbol: `AI_EXTERNAL_ROWS:${row.id}` }],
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

function isPathInsideRoot(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveRealPathWithMissingTail(targetPath) {
  let probe = resolve(targetPath);
  const missingSegments = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    missingSegments.unshift(basename(probe));
    probe = parent;
  }
  const realBase = existsSync(probe) ? realpathSync(probe) : probe;
  return missingSegments.length > 0 ? resolve(realBase, ...missingSegments) : realBase;
}

function resolveSymlinkChainTarget(linkPath) {
  let current = linkPath;
  const visited = new Set();
  for (let hops = 0; hops < 40; hops += 1) {
    if (visited.has(current)) {
      throw new Error(`Circular symlink detected while resolving permission matrix path: ${linkPath}`);
    }
    visited.add(current);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      break;
    }
    if (!stat.isSymbolicLink()) break;
    const rawTarget = readlinkSync(current);
    const parentReal = resolveRealPathWithMissingTail(dirname(current));
    current = resolve(parentReal, rawTarget);
  }
  return resolveRealPathWithMissingTail(current);
}

function loadPermissionMatrix(repoRoot, permissionMatrixPath, permissionMatrixOverride) {
  if (permissionMatrixOverride !== undefined && permissionMatrixOverride !== null) {
    const parsed = JSON.parse(permissionMatrixOverride);
    return normalizePermissionMatrix(permissionMatrixPath ?? "permission-matrix.override.json", parsed);
  }
  if (!permissionMatrixPath) return null;
  const resolvedRoot = resolve(repoRoot);
  const full = resolve(resolvedRoot, permissionMatrixPath);
  if (!isPathInsideRoot(resolvedRoot, full)) {
    throw new Error(`Permission matrix path must stay inside repository root: ${permissionMatrixPath}`);
  }
  const realRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot;
  if (existsSync(full)) {
    const realFull = realpathSync(full);
    if (!isPathInsideRoot(realRoot, realFull)) {
      throw new Error(
        `Permission matrix path must stay inside repository root (symlink escape rejected): ${permissionMatrixPath}`
      );
    }
    const parsed = JSON.parse(readFileSync(realFull, "utf8"));
    return normalizePermissionMatrix(permissionMatrixPath, parsed);
  }
  // Check dangling symlinks and symlinked ancestor directories even when the target does not exist.
  let hasSymlinkEntry = false;
  try {
    hasSymlinkEntry = lstatSync(full).isSymbolicLink();
  } catch {
    hasSymlinkEntry = false;
  }
  const candidateReal = hasSymlinkEntry
    ? resolveSymlinkChainTarget(full)
    : resolveRealPathWithMissingTail(full);
  if (!isPathInsideRoot(realRoot, candidateReal)) {
    throw new Error(
      `Permission matrix path must stay inside repository root (symlink escape rejected): ${permissionMatrixPath}`
    );
  }
  return null;
}

function normalizePermissionMatrix(file, parsed) {
  if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1 || !Array.isArray(parsed.rows)) {
    throw new Error(`Invalid ADR-0229 permission matrix schema in ${file}`);
  }
  return {
    file,
    rows: parsed.rows.map((row) => ({
      id: String(row.id),
      toolName: String(row.toolName),
      roles: Array.isArray(row.roles) ? row.roles.map(String) : [],
      target: String(row.target ?? ""),
      approvalCondition: String(row.approvalCondition ?? ""),
      verified: row.verified === true,
    })),
  };
}

// ---- Independent registry count cross-check (ADR-0230 D2-1) -----------------
// Uses character-level lexical state machines intentionally separate from the
// extractor's struct regexes and TypeScript AST evaluator.

/**
 * Counts top-level elements of a Rust `const <constName>: ... = &?[ ... ]` array
 * via a pure lexical state machine without inspecting struct names or fields.
 */
export function countRustArrayElementsIndependent(source, constName) {
  let i = 0;
  const len = source.length;
  const isIdentChar = (c) => /[A-Za-z0-9_]/.test(c);

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i += 1;
      } else if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") i += 1;
      } else if (ch === "/" && source[i + 1] === "*") {
        let depth = 1;
        i += 2;
        while (i < len && depth > 0) {
          if (source[i] === "/" && source[i + 1] === "*") {
            depth += 1;
            i += 2;
          } else if (source[i] === "*" && source[i + 1] === "/") {
            depth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
      } else {
        break;
      }
    }
  };

  const skipStringOrChar = () => {
    const ch = source[i];
    // Raw string: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      (ch === "r" || ((ch === "b" || ch === "c") && source[i + 1] === "r")) &&
      (i === 0 || !isIdentChar(source[i - 1]))
    ) {
      let j = ch === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`;
        const end = source.indexOf(closing, j + 1);
        if (end < 0) throw new Error(`Unterminated Rust raw string while counting ${constName}`);
        i = end + closing.length;
        return true;
      }
    }
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (source[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          return true;
        }
        i += 1;
      }
      throw new Error(`Unterminated Rust string while counting ${constName}`);
    }
    if (ch === "'") {
      if (i + 2 < len && source[i + 1] === "\\") {
        let j = i + 2;
        while (j < len && source[j] !== "'" && source[j] !== "\n") j += 1;
        if (j < len && source[j] === "'") {
          i = j + 1;
          return true;
        }
      } else if (i + 2 < len && source[i + 1] !== "'" && source[i + 1] !== "\n" && source[i + 2] === "'") {
        i += 3;
        return true;
      }
    }
    return false;
  };

  // Locate `const <constName> : ... = &?[`
  let foundArrayStart = -1;
  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (skipStringOrChar()) continue;
    if (/[A-Za-z_]/.test(source[i])) {
      const start = i;
      while (i < len && isIdentChar(source[i])) i += 1;
      const word = source.slice(start, i);
      if (word === "const") {
        skipWsAndComments();
        const nameStart = i;
        while (i < len && isIdentChar(source[i])) i += 1;
        const ident = source.slice(nameStart, i);
        if (ident === constName) {
          skipWsAndComments();
          if (source[i] === ":") {
            // Advance to top-level `=`
            let typeDepth = 0;
            while (i < len) {
              skipWsAndComments();
              if (skipStringOrChar()) continue;
              const c = source[i];
              if (c === "[" || c === "(" || c === "{") typeDepth += 1;
              else if (c === "]" || c === ")" || c === "}") typeDepth -= 1;
              else if (c === "=" && typeDepth === 0) {
                i += 1;
                break;
              }
              i += 1;
            }
            skipWsAndComments();
            if (source[i] === "&") {
              i += 1;
              skipWsAndComments();
            }
            if (source[i] === "[") {
              foundArrayStart = i;
              break;
            }
          }
        }
      }
    } else {
      i += 1;
    }
  }

  if (foundArrayStart < 0) {
    throw new Error(`Independent Rust counter could not locate array ${constName}`);
  }

  // Count top-level elements inside `[ ... ]`
  i = foundArrayStart + 1;
  let depth = 0;
  let count = 0;
  let hasTokenInElem = false;
  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (skipStringOrChar()) {
      hasTokenInElem = true;
      continue;
    }
    const ch = source[i];
    if (ch === "]" && depth === 0) {
      if (hasTokenInElem) count += 1;
      return count;
    }
    if (ch === "," && depth === 0) {
      if (hasTokenInElem) count += 1;
      hasTokenInElem = false;
      i += 1;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth += 1;
      hasTokenInElem = true;
    } else if (ch === "]" || ch === ")" || ch === "}") {
      depth -= 1;
      hasTokenInElem = true;
    } else {
      hasTokenInElem = true;
    }
    i += 1;
  }

  throw new Error(`Independent Rust counter hit EOF before closing ] for ${constName}`);
}

/**
 * Counts top-level elements of a TypeScript `const <constName> ... = [ ... ]`
 * array via a pure lexical state machine without using the TypeScript AST.
 */
export function countTsArrayElementsIndependent(source, constName) {
  let i = 0;
  const len = source.length;
  const isIdentChar = (c) => /[A-Za-z0-9_$]/.test(c);

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i += 1;
      } else if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") i += 1;
      } else if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
        i += 2;
      } else {
        break;
      }
    }
  };

  const skipJsString = () => {
    const quote = source[i];
    if (quote !== '"' && quote !== "'" && quote !== "`") return false;
    i += 1;
    while (i < len) {
      if (source[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
        i += 2;
        let exprDepth = 1;
        while (i < len && exprDepth > 0) {
          if (skipJsString()) continue;
          if (source[i] === "{") exprDepth += 1;
          else if (source[i] === "}") exprDepth -= 1;
          i += 1;
        }
        continue;
      }
      if (source[i] === quote) {
        i += 1;
        return true;
      }
      i += 1;
    }
    throw new Error(`Unterminated TS string while counting ${constName}`);
  };

  let foundArrayStart = -1;
  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (skipJsString()) continue;
    if (/[A-Za-z_$]/.test(source[i])) {
      const start = i;
      while (i < len && isIdentChar(source[i])) i += 1;
      const word = source.slice(start, i);
      if (word === "const") {
        skipWsAndComments();
        const nameStart = i;
        while (i < len && isIdentChar(source[i])) i += 1;
        const ident = source.slice(nameStart, i);
        if (ident === constName) {
          skipWsAndComments();
          if (source[i] !== ":" && source[i] !== "=") continue;
          let typeDepth = 0;
          while (i < len) {
            skipWsAndComments();
            if (i >= len) break;
            if (skipJsString()) continue;
            const c = source[i];
            if (c === "=" && source[i + 1] === ">") {
              i += 2;
              continue;
            }
            if (c === "=" && source[i + 1] === "=") {
              i += 2;
              continue;
            }
            if (c === "[" || c === "(" || c === "{" || c === "<") typeDepth += 1;
            else if (c === "]" || c === ")" || c === "}" || c === ">") typeDepth -= 1;
            else if (c === ";" && typeDepth === 0) {
              break;
            } else if (c === "=" && typeDepth === 0) {
              i += 1;
              break;
            }
            i += 1;
          }
          skipWsAndComments();
          if (source[i] === "[") {
            foundArrayStart = i;
            break;
          }
        }
      }
    } else {
      i += 1;
    }
  }

  if (foundArrayStart < 0) {
    throw new Error(`Independent TS counter could not locate array ${constName}`);
  }

  i = foundArrayStart + 1;
  let depth = 0;
  let count = 0;
  let hasTokenInElem = false;
  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (skipJsString()) {
      hasTokenInElem = true;
      continue;
    }
    const ch = source[i];
    if (ch === "]" && depth === 0) {
      if (hasTokenInElem) count += 1;
      return count;
    }
    if (ch === "," && depth === 0) {
      if (hasTokenInElem) count += 1;
      hasTokenInElem = false;
      i += 1;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth += 1;
      hasTokenInElem = true;
    } else if (ch === "]" || ch === ")" || ch === "}") {
      depth -= 1;
      hasTokenInElem = true;
    } else {
      hasTokenInElem = true;
    }
    i += 1;
  }

  throw new Error(`Independent TS counter hit EOF before closing ] for ${constName}`);
}

export function verifyIndependentCounts({ read, document, hasPermissionMatrix = false, extracted = null }) {
  const issues = [];

  // 1. Server actions: ACTIONS + DECLARED_NOT_EXECUTABLE
  const actionsSrc = read(REGISTRY_FILES.serverActions);
  const actionsExpected = countRustArrayElementsIndependent(actionsSrc, "ACTIONS");
  const declaredExpected = countRustArrayElementsIndependent(actionsSrc, "DECLARED_NOT_EXECUTABLE");

  const liveActionsActual = document.entries.filter(
    (e) => e.details.origin === "workspace_action" && e.status === "live"
  ).length;
  const declaredActionsActual = document.entries.filter(
    (e) => e.details.origin === "workspace_action" && e.status === "unavailable"
  ).length;

  if (liveActionsActual !== actionsExpected) {
    issues.push(
      `ACTIONS count mismatch: source has ${actionsExpected} top-level elements, map has ${liveActionsActual}`
    );
  }
  if (declaredActionsActual !== declaredExpected) {
    issues.push(
      `DECLARED_NOT_EXECUTABLE count mismatch: source has ${declaredExpected} top-level elements, map has ${declaredActionsActual}`
    );
  }

  // 2. Settings navigation: SETTINGS_SECTIONS
  const settingsNavSrc = read(REGISTRY_FILES.settingsNav);
  const settingsExpected = countTsArrayElementsIndependent(settingsNavSrc, "SETTINGS_SECTIONS");

  const settingsScreens = document.entries.filter((e) => e.details.origin === "settings_nav");
  const settingsLinkCount = settingsScreens.filter(
    (e) => e.details.origin === "settings_nav" && e.details.isLink
  ).length;
  const settingsNonLinkCount = settingsScreens.length - settingsLinkCount;

  const coveredSections = new Set();
  for (const e of document.entries) {
    if (e.details.origin === "customize_map" && e.details.section) {
      coveredSections.add(e.details.section);
    } else if (e.details.origin === "notification_prefs") {
      coveredSections.add(e.details.section);
    }
  }
  const unresolvedSettingsCount = document.unresolvedSources.filter(
    (u) => u.category === "settings" && u.reason === "value_registry_not_in_adr_0230"
  ).length;

  if (settingsScreens.length !== settingsExpected) {
    issues.push(
      `SETTINGS_SECTIONS screen count mismatch: source has ${settingsExpected} elements, map has ${settingsScreens.length}`
    );
  }
  const accountedSettingsTotal = coveredSections.size + unresolvedSettingsCount + settingsLinkCount;
  if (accountedSettingsTotal !== settingsExpected || coveredSections.size + unresolvedSettingsCount !== settingsNonLinkCount) {
    issues.push(
      `SETTINGS_SECTIONS accounting mismatch: source has ${settingsExpected}, accounted=${accountedSettingsTotal} (covered=${coveredSections.size}, unresolved=${unresolvedSettingsCount}, links=${settingsLinkCount})`
    );
  }

  // 3. Agent Port tools (only when permission matrix is active)
  if (hasPermissionMatrix && extracted) {
    const toolsSrc = read(REGISTRY_FILES.agentPortTools);
    const toolsExpected = countRustArrayElementsIndependent(toolsSrc, "TOOL_CATALOG");
    if (extracted.agentPortTools.length !== toolsExpected) {
      issues.push(
        `TOOL_CATALOG count mismatch: source has ${toolsExpected} top-level elements, extracted ${extracted.agentPortTools.length}`
      );
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    counts: {
      actionsExpected,
      liveActionsActual,
      declaredExpected,
      declaredActionsActual,
      settingsExpected,
      settingsScreensActual: settingsScreens.length,
      coveredSettingsCount: coveredSections.size,
      unresolvedSettingsCount,
      settingsLinkCount,
    },
  };
}

// ---- Symbol existence verification in source files (H1 + M3 + #6464) --------

function findRustConstDecl(cleaned, constName) {
  let i = 0;
  const len = cleaned.length;
  const isIdentChar = (c) => /[A-Za-z0-9_]/.test(c);

  while (i < len) {
    const ch = cleaned[i];
    const rawStr = tryParseRustRawString(cleaned, i);
    if (rawStr) {
      i = rawStr.end;
      continue;
    }
    if (ch === '"') {
      const parsed = parseRustStringLiteral(cleaned, i);
      if (!parsed) return null;
      i = parsed.end;
      continue;
    }
    const charEnd = trySkipRustCharLiteral(cleaned, i);
    if (charEnd > 0) {
      i = charEnd;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && isIdentChar(cleaned[i])) i += 1;
      if (cleaned.slice(start, i) === "const") {
        while (i < len && /\s/.test(cleaned[i])) i += 1;
        const nameStart = i;
        while (i < len && isIdentChar(cleaned[i])) i += 1;
        if (cleaned.slice(nameStart, i) === constName) {
          while (i < len && /\s/.test(cleaned[i])) i += 1;
          if (cleaned[i] === ":") {
            return i;
          }
        }
      }
      continue;
    }
    i += 1;
  }
  return null;
}

function extractRustConstArrayInner(cleaned, constName) {
  const colonIdx = findRustConstDecl(cleaned, constName);
  if (colonIdx === null) return null;
  let i = colonIdx + 1;
  let typeDepth = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    const rawStr = tryParseRustRawString(cleaned, i);
    if (rawStr) {
      i = rawStr.end;
      continue;
    }
    if (ch === '"') {
      const parsed = parseRustStringLiteral(cleaned, i);
      if (!parsed) return null;
      i = parsed.end;
      continue;
    }
    const charEnd = trySkipRustCharLiteral(cleaned, i);
    if (charEnd > 0) {
      i = charEnd;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") typeDepth += 1;
    else if (ch === "]" || ch === ")" || ch === "}") typeDepth -= 1;
    else if (ch === "=" && typeDepth === 0) {
      i += 1;
      break;
    } else if (ch === ";" && typeDepth === 0) {
      return null;
    }
    i += 1;
  }
  while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
  if (cleaned[i] === "&") {
    i += 1;
    while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
  }
  if (cleaned[i] !== "[") return null;
  const openIdx = i;
  const closeIdx = findMatchingDelim(cleaned, openIdx, "[", "]");
  if (closeIdx < 0) return null;
  return cleaned.slice(openIdx + 1, closeIdx);
}

function collectRustContainerMemberIds(cleaned, constName, strConsts, file) {
  const inner = extractRustConstArrayInner(cleaned, constName);
  if (inner === null) return null;
  let rawItems;
  try {
    rawItems = splitRustTopLevelItems(inner, `${file} (${constName})`);
  } catch {
    return null;
  }
  const members = new Set();
  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const item = rawItems[idx];
    const braceOpen = item.indexOf("{");
    if (braceOpen < 0) continue;
    const braceClose = findMatchingDelim(item, braceOpen, "{", "}");
    if (braceClose !== item.length - 1) continue;
    let fields;
    try {
      fields = parseRustStructFields(item.slice(braceOpen + 1, braceClose), `${file} (${constName}[${idx}])`);
    } catch {
      continue;
    }
    for (const key of ["id", "name"]) {
      const field = fields.get(key);
      if (!field) continue;
      if (field.kind === "string") {
        members.add(field.value);
      } else if (strConsts.has(field.raw)) {
        members.add(strConsts.get(field.raw));
      }
    }
  }
  return members;
}

function collectTopLevelNamedImports(sf) {
  const imports = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const elem of bindings.elements) {
      imports.set(elem.name.text, {
        importedName: elem.propertyName ? elem.propertyName.text : elem.name.text,
        moduleSpecifier: spec,
      });
    }
  }
  return imports;
}

function resolveImportedRegistryFile(moduleSpecifier) {
  if (moduleSpecifier.startsWith("@momo/core/")) {
    const candidate = `packages/momo-core/src/${moduleSpecifier.slice("@momo/core/".length)}.ts`;
    if (ALLOWED_REGISTRY_FILE_SET.has(candidate)) return candidate;
  }
  return null;
}

function hasAiHubSectionMapSpread(arrNode) {
  for (const elem of arrNode.elements) {
    if (!ts.isSpreadElement(elem)) continue;
    const spreadExpr = unwrap(elem.expression);
    if (
      !spreadExpr ||
      !ts.isCallExpression(spreadExpr) ||
      !ts.isPropertyAccessExpression(spreadExpr.expression) ||
      !ts.isIdentifier(spreadExpr.expression.expression) ||
      spreadExpr.expression.expression.text !== "AI_HUB_SECTIONS" ||
      spreadExpr.expression.name.text !== "map"
    ) {
      continue;
    }
    const mapper = unwrap(spreadExpr.arguments[0]);
    if (!mapper || (!ts.isArrowFunction(mapper) && !ts.isFunctionExpression(mapper))) continue;
    const param = mapper.parameters[0];
    if (!param || !ts.isIdentifier(param.name)) continue;
    const paramName = param.name.text;

    const returnedObjs = [];
    if (ts.isBlock(mapper.body)) {
      for (const stmt of mapper.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression) {
          const obj = unwrap(stmt.expression);
          if (obj && ts.isObjectLiteralExpression(obj)) returnedObjs.push(obj);
        }
      }
    } else {
      const obj = unwrap(mapper.body);
      if (obj && ts.isObjectLiteralExpression(obj)) returnedObjs.push(obj);
    }

    for (const obj of returnedObjs) {
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop) || propNameText(prop.name) !== "id") continue;
        const init = unwrap(prop.initializer);
        if (
          init &&
          ts.isTemplateExpression(init) &&
          init.head.text === "nav.ai." &&
          init.templateSpans.length === 1 &&
          init.templateSpans[0].literal.text === ""
        ) {
          const spanExpr = unwrap(init.templateSpans[0].expression);
          if (
            spanExpr &&
            ts.isPropertyAccessExpression(spanExpr) &&
            ts.isIdentifier(spanExpr.expression) &&
            spanExpr.expression.text === paramName &&
            spanExpr.name.text === "id"
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function verifySourcesExistInFiles(document, read, permissionMatrix = null) {
  const issues = [];
  const fileCache = new Map();
  const rustCache = new Map();
  const tsCache = new Map();
  const jsonCache = new Map();

  const readCached = (relPath) => {
    if (!fileCache.has(relPath)) {
      fileCache.set(relPath, read(relPath));
    }
    return fileCache.get(relPath);
  };

  const getRustInfo = (relPath) => {
    if (!rustCache.has(relPath)) {
      const cleaned = stripRustComments(readCached(relPath));
      const { strConsts } = collectRustConsts(cleaned);
      rustCache.set(relPath, {
        cleaned,
        strConsts,
        containers: new Map(),
      });
    }
    return rustCache.get(relPath);
  };

  const getTsInfo = (relPath) => {
    if (!tsCache.has(relPath)) {
      const sf = parseTs(relPath, readCached(relPath));
      tsCache.set(relPath, {
        sf,
        consts: collectTopLevelConstNodes(sf),
        imports: collectTopLevelNamedImports(sf),
        arrayMembers: new Map(),
      });
    }
    return tsCache.get(relPath);
  };

  const resolveTsString = (exprNode, relPath, seen = new Set()) => {
    const n = unwrap(exprNode);
    if (!n) return null;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      return n.text;
    }
    if (ts.isIdentifier(n)) {
      const key = `${relPath}#${n.text}`;
      if (seen.has(key)) return null;
      const nextSeen = new Set(seen);
      nextSeen.add(key);
      const info = getTsInfo(relPath);
      if (info.consts.has(n.text)) {
        return resolveTsString(info.consts.get(n.text), relPath, nextSeen);
      }
      const imp = info.imports.get(n.text);
      if (imp) {
        const targetFile = resolveImportedRegistryFile(imp.moduleSpecifier);
        if (targetFile) {
          const targetInfo = getTsInfo(targetFile);
          if (targetInfo.consts.has(imp.importedName)) {
            return resolveTsString(targetInfo.consts.get(imp.importedName), targetFile, nextSeen);
          }
        }
      }
    }
    return null;
  };

  const resolveTsObjectId = (objNode, relPath, seen = new Set()) => {
    let resolvedId = null;
    const info = getTsInfo(relPath);
    for (const prop of objNode.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const spreadExpr = unwrap(prop.expression);
        if (spreadExpr && ts.isIdentifier(spreadExpr) && !seen.has(spreadExpr.text)) {
          const target = unwrap(info.consts.get(spreadExpr.text));
          if (target && ts.isObjectLiteralExpression(target)) {
            const nextSeen = new Set(seen);
            nextSeen.add(spreadExpr.text);
            const inheritedId = resolveTsObjectId(target, relPath, nextSeen);
            if (inheritedId !== null) resolvedId = inheritedId;
          }
        }
      } else if (ts.isPropertyAssignment(prop) && propNameText(prop.name) === "id") {
        resolvedId = resolveTsString(prop.initializer, relPath);
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "id") {
        resolvedId = resolveTsString(prop.name, relPath);
      }
    }
    return resolvedId;
  };

  const getTsArrayMembers = (relPath, container) => {
    const info = getTsInfo(relPath);
    if (!info.arrayMembers.has(container)) {
      const containerNode = unwrap(info.consts.get(container));
      if (!containerNode || !ts.isArrayLiteralExpression(containerNode)) {
        info.arrayMembers.set(container, null);
      } else {
        const members = new Set();
        for (const elem of containerNode.elements) {
          if (ts.isSpreadElement(elem)) continue;
          const unwrapped = unwrap(elem);
          if (!unwrapped) continue;
          if (ts.isObjectLiteralExpression(unwrapped)) {
            const id = resolveTsObjectId(unwrapped, relPath);
            if (id !== null) members.add(id);
          } else if (ts.isIdentifier(unwrapped)) {
            const refNode = unwrap(info.consts.get(unwrapped.text));
            if (refNode && ts.isObjectLiteralExpression(refNode)) {
              const id = resolveTsObjectId(refNode, relPath, new Set([unwrapped.text]));
              if (id !== null) members.add(id);
            }
          }
        }
        info.arrayMembers.set(container, { node: containerNode, members });
      }
    }
    return info.arrayMembers.get(container);
  };

  const checkRef = (ownerLabel, ref) => {
    if (!ref.file || !ref.symbol) {
      issues.push(`${ownerLabel}: empty source file or symbol`);
      return;
    }
    if (permissionMatrix && ref.file === permissionMatrix.file) {
      if (ref.symbol === "rows") return;
      const found = permissionMatrix.rows.some((r) => r.id === ref.symbol);
      if (!found) {
        issues.push(`${ownerLabel}: permission matrix row "${ref.symbol}" not found in ${ref.file}`);
      }
      return;
    }

    const sym = ref.symbol;

    if (ref.file.endsWith(".json")) {
      if (!jsonCache.has(ref.file)) {
        jsonCache.set(ref.file, JSON.parse(readCached(ref.file)));
      }
      const parsed = jsonCache.get(ref.file);
      if (!Object.prototype.hasOwnProperty.call(parsed, sym)) {
        issues.push(`${ownerLabel}: JSON key "${sym}" not found in ${ref.file}`);
      }
      return;
    }

    if (ref.file.endsWith(".rs")) {
      const rustInfo = getRustInfo(ref.file);
      const colonIdx = sym.indexOf(":");
      if (colonIdx >= 0) {
        const container = sym.slice(0, colonIdx);
        const member = sym.slice(colonIdx + 1);
        if (!rustInfo.containers.has(container)) {
          rustInfo.containers.set(
            container,
            collectRustContainerMemberIds(rustInfo.cleaned, container, rustInfo.strConsts, ref.file)
          );
        }
        const members = rustInfo.containers.get(container);
        if (!members) {
          issues.push(`${ownerLabel}: container "${container}" not found in ${ref.file}`);
          return;
        }
        if (!members.has(member)) {
          issues.push(`${ownerLabel}: symbol member "${member}" not found in ${container} of ${ref.file}`);
        }
        return;
      }
      if (findRustConstDecl(rustInfo.cleaned, sym) === null) {
        issues.push(`${ownerLabel}: Rust const "${sym}" not found in ${ref.file}`);
      }
      return;
    }

    // TypeScript registry files (AST-scoped, comments excluded)
    const tsInfo = getTsInfo(ref.file);

    if (sym.startsWith("CUSTOMIZE_MAP.")) {
      const member = sym.slice("CUSTOMIZE_MAP.".length);
      const mapNode = unwrap(tsInfo.consts.get("CUSTOMIZE_MAP"));
      if (!mapNode || !ts.isObjectLiteralExpression(mapNode)) {
        issues.push(`${ownerLabel}: container "CUSTOMIZE_MAP" not found in ${ref.file}`);
        return;
      }
      const hasKey = mapNode.properties.some(
        (prop) =>
          (ts.isPropertyAssignment(prop) && propNameText(prop.name) === member) ||
          (ts.isShorthandPropertyAssignment(prop) && prop.name.text === member)
      );
      if (!hasKey) {
        issues.push(`${ownerLabel}: symbol "${sym}" not found in CUSTOMIZE_MAP of ${ref.file}`);
      }
      return;
    }

    const colonIdx = sym.indexOf(":");
    if (colonIdx >= 0) {
      const container = sym.slice(0, colonIdx);
      const member = sym.slice(colonIdx + 1);
      const arrInfo = getTsArrayMembers(ref.file, container);
      if (!arrInfo) {
        issues.push(`${ownerLabel}: container "${container}" not found in ${ref.file}`);
        return;
      }
      if (container === "STATIC_COMMANDS" && member.startsWith("nav.ai.")) {
        const sectionId = member.slice("nav.ai.".length);
        const aiHubArr = getTsArrayMembers(REGISTRY_FILES.aiHubModel, "AI_HUB_SECTIONS");
        const ok =
          hasAiHubSectionMapSpread(arrInfo.node) &&
          aiHubArr !== null &&
          aiHubArr.members.has(sectionId);
        if (!ok) {
          issues.push(`${ownerLabel}: mapped symbol "${sym}" not grounded in ${ref.file} / aiHubModel.ts`);
        }
        return;
      }
      if (!arrInfo.members.has(member)) {
        issues.push(`${ownerLabel}: symbol member "${member}" not found in ${container} of ${ref.file}`);
      }
      return;
    }

    if (!tsInfo.consts.has(sym)) {
      issues.push(`${ownerLabel}: symbol "${sym}" not found as top-level const in ${ref.file}`);
    }
  };

  for (const reg of document.registries) {
    checkRef(`registry:${reg.symbol}`, reg);
  }
  for (const entry of document.entries) {
    for (const src of entry.sources) {
      checkRef(entry.path, src);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

// ---- Help topics & release news (ADR-0230 증보 2026-12-30, #8097) -------------

const CATALOG_DIR = "packages/momo-core/src/i18n/catalogs";

/** The dictionary file a key lives in: the one whose name is the key's first part. */
function makeCatalogReader(read) {
  const parsed = new Map();
  return (locale, key) => {
    const rel = `${CATALOG_DIR}/${locale}/${key.split(".")[0]}.json`;
    if (!parsed.has(rel)) parsed.set(rel, JSON.parse(read(rel)));
    const text = parsed.get(rel)[key];
    if (typeof text !== "string" || text.trim() === "") {
      throw new Error(`${rel} has no text for ${key}`);
    }
    return text;
  };
}

// The topics and the notes are modules of this tree, so what they name is looked for in this tree too, whatever root the
// registries are read from. `fileOverrides` still reaches the dictionaries.
function extractHelpTopics(read) {
  const word = makeCatalogReader(read);
  const fill = (id, locale, text) => {
    if (text === null) return null;
    const out = text.replaceAll(/\{\{([A-Za-z0-9.]+)\}\}/g, (_, key) => word(locale, key));
    // A name with a slot in it (`{name}`) is not a name one can read out.
    if (/[{}<>]/.test(out)) throw new Error(`help topic ${id}: a ${locale} name does not stand by itself`);
    return out;
  };
  const seen = new Set();
  return HELP_TOPICS.map((topic) => {
    if (seen.has(topic.id)) throw new Error(`help topic ${topic.id} is there twice`);
    seen.add(topic.id);
    if (topic.desktop === null && topic.phone === null) {
      throw new Error(`help topic ${topic.id} says no place to do it`);
    }
    if (topic.evidence.length === 0) throw new Error(`help topic ${topic.id} names no code`);
    for (const file of topic.evidence) {
      if (!existsSync(resolve(DEFAULT_REPO_ROOT, file))) {
        throw new Error(`help topic ${topic.id}: ${file} is not there`);
      }
    }
    const say = (locale, lang) => ({
      title: fill(topic.id, locale, topic.title[lang]),
      what: fill(topic.id, locale, topic.what[lang]),
      desktop: fill(topic.id, locale, topic.desktop?.[lang] ?? null),
      phone: fill(topic.id, locale, topic.phone?.[lang] ?? null),
    });
    return {
      id: topic.id,
      ko: say("ko-KR", "ko"),
      en: say("en-US", "en"),
      aliases: [...topic.aliases.ko, ...topic.aliases.en],
      evidence: [...topic.evidence],
      related: [...topic.related],
      requires: [...topic.requires],
      source: { file: REGISTRY_FILES.helpTopics, symbol: `HELP_TOPICS:${topic.id}` },
    };
  });
}

function extractReleaseNews(read) {
  const word = makeCatalogReader(read);
  return RELEASE_NOTES.slice(0, NEWS_VERSIONS_IN_MAP).map((note) => ({
    version: note.version,
    releasedOn: note.releasedOn,
    title: `${word("ko-KR", "releaseNotes.page.title")} ${note.version}`,
    items: note.items.map((item) => {
      const [title, changed, tryIt] = [item.title, item.changed, item.tryIt].map((key) => word("ko-KR", key));
      const requires = [...(item.requires ?? [])];
      // The words say it depends on the server; then the item says on what, or it would be told where it is off.
      if (requires.length === 0 && /서버에서[^.]*켜/.test(`${changed} ${tryIt}`)) {
        throw new Error(`release note ${note.version} ${item.id}: the text names a server setting but the item has no requires`);
      }
      return { title, changed, tryIt, surfaces: [...item.surfaces], requires };
    }),
    source: {
      file: releaseNoteFile(note.version),
      symbol: `RELEASE_NOTE_${note.version.replaceAll(".", "_")}`,
    },
  }));
}

// ---- Public extraction & generation entrypoints -----------------------------

export function extractAllRegistries(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const read = options._read ?? makeReader(repoRoot, options.fileOverrides);

  // Validate permission matrix path before parsing registry files.
  const permissionMatrix = loadPermissionMatrix(
    repoRoot,
    options.permissionMatrixPath ?? null,
    options.permissionMatrixOverride ?? null
  );
  const surfaces = extractServerSurfaces(read);
  const workTab = extractWorkTab(read);
  const aiHub = extractAiHubModel(read);
  const clientCommands = extractClientCommands(read, surfaces, workTab, aiHub);
  const workspaceActions = extractWorkspaceActions(read);
  const customizeSettings = extractCustomizeSettings(read);
  const notificationPrefs = extractNotificationPrefs(read);
  // H1: Do NOT read tools.rs when no ADR-0229 permission matrix is present.
  const agentPortTools = permissionMatrix !== null ? extractAgentPortTools(read) : [];
  const { screens, allSettingsSectionIds } = extractScreens(read, surfaces, aiHub, clientCommands);
  const readWords = makeReader(DEFAULT_REPO_ROOT, options.fileOverrides);
  const helpTopics = extractHelpTopics(readWords);
  const releaseNotes = extractReleaseNews(readWords);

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
    { file: REGISTRY_FILES.settingsKoCatalog, symbol: "settings.memory.openRow" },
    { file: REGISTRY_FILES.helpTopics, symbol: "HELP_TOPICS" },
    ...releaseNotes.map((note) => note.source),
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
    helpTopics,
    releaseNotes,
    settingsSectionIdsWithValueRegistry: [...settingsSectionIdsWithValueRegistry].sort(),
    allSettingsSectionIds,
  };
}

export function generateMessengerMap(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const read = makeReader(repoRoot, options.fileOverrides);
  const extracted = extractAllRegistries({ ...options, _read: read });
  const document = buildMessengerMap(extracted);

  const countCheck = verifyIndependentCounts({
    read,
    document,
    hasPermissionMatrix: extracted.permissionMatrix !== null,
    extracted,
  });
  if (!countCheck.ok) {
    throw new Error(`Independent registry count check failed:\n- ${countCheck.issues.join("\n- ")}`);
  }

  const sourceCheck = verifySourcesExistInFiles(document, read, extracted.permissionMatrix);
  if (!sourceCheck.ok) {
    throw new Error(`Source symbol verification failed:\n- ${sourceCheck.issues.join("\n- ")}`);
  }

  const allowedFiles = new Set(ALLOWED_REGISTRY_FILE_SET);
  if (extracted.permissionMatrix !== null) {
    allowedFiles.add(extracted.permissionMatrix.file);
  }
  const validation = validateMessengerMap(document, {
    expectPermissionMatrix: extracted.permissionMatrix !== null,
    allowedRegistryFiles: allowedFiles,
  });
  const suspiciousPatterns = scanForSuspiciousPatterns(document);
  return {
    document,
    extracted,
    validation,
    suspiciousPatterns,
    counts: countCheck.counts,
    json: `${JSON.stringify(document, null, 2)}\n`,
  };
}

export {
  buildMessengerMap,
  canonicalJsonStringify,
  compareMessengerMaps,
  redactMessengerMapDiff,
  redactPatternHit,
  redactTextValue,
  redactValidationIssue,
  scanForSuspiciousPatterns,
  validateMessengerMap,
};
