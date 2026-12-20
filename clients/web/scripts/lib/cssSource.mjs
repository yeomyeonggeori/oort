import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 웹 스타일 원문 읽기 도우미 (#7581).
 *
 * 두 읽기 대상을 분리한다:
 *   1. 공용 값 정의 (`readSharedTokensCss`): 색·간격·글자·반경 등 공용 토큰 정의 파일만 읽는다.
 *      `appearance/density.css`의 밀도 덮어쓰기나 분리된 구성 요소 조각을 섞지 않는다.
 *   2. 조합 스타일시트 (`readComposedTokensCss` / `readComposedCss`): 진입점(`tokens.css`)에서
 *      로컬 `@import`를 소스 순서대로 펼쳐 읽고, 누락과 순환을 즉시 검출한다.
 *      패키지 `@import` (`@import "tailwindcss";`)는 번들러에 맡기고 그대로 둔다.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const WEB_ROOT = resolve(HERE, "../..");
export const TOKENS_ENTRY_PATH = resolve(WEB_ROOT, "src/design/tokens.css");
export const SHARED_TOKENS_PATH = resolve(WEB_ROOT, "src/design/tokens.css");
const webRequire = createRequire(resolve(WEB_ROOT, "package.json"));
const EXTERNAL_URL_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/;
const PACKAGE_SPECIFIER_RE =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\/.*)?$/;

function safeCanonicalPath(filePath) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function skipWsAndComments(source, index) {
  let i = index;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return n;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function scanQuotedString(source, start) {
  const quote = source[start];
  let value = "";
  let i = start + 1;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === "\\") {
      if (i + 1 < n) {
        value += source[i + 1];
        i += 2;
        continue;
      }
      return null;
    }
    if (ch === quote) {
      return { value, end: i + 1 };
    }
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    value += ch;
    i += 1;
  }
  return null;
}

function isExternalUrlSpecifier(specifier) {
  return EXTERNAL_URL_RE.test(specifier);
}

function isInstalledPackageSpecifier(specifier) {
  if (!PACKAGE_SPECIFIER_RE.test(specifier)) return false;
  const pkgRoot = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/", 1)[0];
  if (isBuiltin(pkgRoot) || isBuiltin(specifier)) return false;
  try {
    webRequire.resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

function classifyImportSpecifier(specifier, viaUrl) {
  if (!specifier || isExternalUrlSpecifier(specifier)) {
    return { kind: "external", local: false };
  }
  if (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/")
  ) {
    return { kind: "local", local: true };
  }
  if (viaUrl) {
    return { kind: "local", local: true };
  }
  if (isInstalledPackageSpecifier(specifier)) {
    return { kind: "package", local: false };
  }
  return { kind: "local", local: true };
}

function parseImportTarget(statementBody, fromPath) {
  let i = skipWsAndComments(statementBody, 0);
  if (i >= statementBody.length) {
    throw new Error(`Malformed CSS @import (missing target) in ${fromPath}`);
  }
  const ch = statementBody[i];
  if (ch === '"' || ch === "'") {
    const str = scanQuotedString(statementBody, i);
    if (str === null) {
      throw new Error(`Malformed CSS @import string in ${fromPath}`);
    }
    if (!str.value.trim()) {
      throw new Error(`Empty CSS @import target in ${fromPath}`);
    }
    return { specifier: str.value, afterIndex: str.end, viaUrl: false };
  }
  if (statementBody.slice(i, i + 4).toLowerCase() === "url(") {
    i = skipWsAndComments(statementBody, i + 4);
    if (i >= statementBody.length) {
      throw new Error(`Malformed CSS @import url() in ${fromPath}`);
    }
    const inner = statementBody[i];
    if (inner === '"' || inner === "'") {
      const str = scanQuotedString(statementBody, i);
      if (str === null) {
        throw new Error(`Malformed CSS @import url() string in ${fromPath}`);
      }
      const after = skipWsAndComments(statementBody, str.end);
      if (statementBody[after] !== ")") {
        throw new Error(`Malformed CSS @import url() closing paren in ${fromPath}`);
      }
      if (!str.value.trim()) {
        throw new Error(`Empty CSS @import url() in ${fromPath}`);
      }
      return { specifier: str.value, afterIndex: after + 1, viaUrl: true };
    }
    let end = i;
    while (end < statementBody.length && statementBody[end] !== ")") {
      end += 1;
    }
    if (end >= statementBody.length) {
      throw new Error(`Unterminated CSS @import url() in ${fromPath}`);
    }
    const raw = statementBody.slice(i, end).trim();
    if (!raw) {
      throw new Error(`Empty CSS @import url() in ${fromPath}`);
    }
    return { specifier: raw, afterIndex: end + 1, viaUrl: true };
  }
  throw new Error(`Malformed CSS @import target in ${fromPath}: ${statementBody.trim()}`);
}

/**
 * CSS 원문에서 최상위 `@import` 선언을 파싱한다.
 * 블록 주석(`/* ... *\/`)과 문자열 안의 `@import`는 건너뛰고, Tailwind가 제자리에서 펼치는 분리 조각 외에는 규칙 본문 뒤에 오는 `@import`는 거부한다.
 */
export function parseCssImports(source, fromPath = "<inline>") {
  const imports = [];
  const n = source.length;
  let i = 0;
  let braceDepth = 0;
  let seenRule = false;

  while (i < n) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const str = scanQuotedString(source, i);
      i = str ? str.end : i + 1;
      continue;
    }
    if (ch === "{") {
      if (braceDepth === 0) seenRule = true;
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (braceDepth === 0 && ch === "@") {
      let kwEnd = i + 1;
      while (kwEnd < n && /[A-Za-z-]/.test(source[kwEnd])) {
        kwEnd += 1;
      }
      const keyword = source.slice(i + 1, kwEnd).toLowerCase();
      if (keyword === "import") {
        let j = kwEnd;
        let parenDepth = 0;
        let foundSemi = -1;
        while (j < n) {
          const c = source[j];
          if (c === "/" && source[j + 1] === "*") {
            const end = source.indexOf("*/", j + 2);
            if (end < 0) break;
            j = end + 2;
            continue;
          }
          if (c === '"' || c === "'") {
            const str = scanQuotedString(source, j);
            if (!str) {
              throw new Error(`Unterminated string in CSS @import in ${fromPath}`);
            }
            j = str.end;
            continue;
          }
          if (c === "(") {
            parenDepth += 1;
            j += 1;
            continue;
          }
          if (c === ")") {
            parenDepth = Math.max(0, parenDepth - 1);
            j += 1;
            continue;
          }
          if (parenDepth === 0 && c === ";") {
            foundSemi = j;
            break;
          }
          if (parenDepth === 0 && c === "{") {
            throw new Error(`Malformed CSS @import (unexpected "{") in ${fromPath}`);
          }
          j += 1;
        }
        if (foundSemi < 0) {
          throw new Error(`Unterminated CSS @import (missing ";") in ${fromPath}`);
        }
        const raw = source.slice(i, foundSemi + 1);
        // Tailwind가 브라우저에 넘기기 전에 원래 위치에서 펼친다. 기존 순서를 보존하는 조각만 허용한다.
        const inPlaceFragment = fromPath === TOKENS_ENTRY_PATH && (
          raw === '@import "./styles/bubbles.css";' ||
          raw === '@import "./styles/reaction-pills.css";' ||
          raw === '@import "./styles/onboarding-flow.css";'
        );
        if (seenRule && !inPlaceFragment) {
          throw new Error(
            `CSS @import after rules is ignored by CSS parsers (${fromPath}): ${raw}`
          );
        }
        const body = source.slice(kwEnd, foundSemi);
        const { specifier, afterIndex, viaUrl } = parseImportTarget(body, fromPath);
        const { kind, local } = classifyImportSpecifier(specifier, viaUrl);
        if (local) {
          const restStart = skipWsAndComments(body, afterIndex);
          if (restStart < body.length) {
            throw new Error(
              `Unsupported conditional local CSS @import (${fromPath}): ${raw}`
            );
          }
        }
        imports.push({
          start: i,
          end: foundSemi + 1,
          raw,
          specifier,
          kind,
          local,
        });
        i = foundSemi + 1;
        continue;
      }
      if (keyword === "charset") {
        const semi = source.indexOf(";", kwEnd);
        i = semi < 0 ? n : semi + 1;
        continue;
      }
      if (keyword === "layer") {
        // Statement-form `@layer a, b;` may precede `@import`; block-form `@layer base { ... }` starts rules.
        let j = kwEnd;
        while (j < n) {
          const c = source[j];
          if (c === "/" && source[j + 1] === "*") {
            const end = source.indexOf("*/", j + 2);
            j = end < 0 ? n : end + 2;
            continue;
          }
          if (c === ";") {
            i = j + 1;
            break;
          }
          if (c === "{") {
            seenRule = true;
            braceDepth = 1;
            i = j + 1;
            break;
          }
          j += 1;
        }
        if (j >= n) i = n;
        continue;
      }
      seenRule = true;
      i = kwEnd;
      continue;
    }
    if (braceDepth === 0 && !/\s/.test(ch)) {
      seenRule = true;
    }
    i += 1;
  }

  return imports;
}

/**
 * 진입점 CSS에서 로컬 `@import` 그래프를 깊이 우선 순서대로 펼친다.
 * 누락된 로컬 파일과 순환 참조는 즉시 예외를 던진다.
 */
export function collectLocalCssGraph(entryPath = TOKENS_ENTRY_PATH, options = {}) {
  const entryAbs = resolve(entryPath);
  if (!existsSync(entryAbs) || !statSync(entryAbs).isFile()) {
    throw new Error(`Missing CSS entry file: ${entryAbs}`);
  }
  const entryCanonical = realpathSync(entryAbs);
  const excludeSet = new Set(
    (options.exclude ?? []).map((p) => safeCanonicalPath(p))
  );

  const files = [];
  const recordedFiles = new Set();
  const imports = [];

  function visit(filePath, canonical, canonicalStack, displayStack) {
    const source = readFileSync(filePath, "utf8");
    const parsed = parseCssImports(source, filePath);

    const pieces = [];
    let cursor = 0;

    for (const imp of parsed) {
      if (!imp.local) continue;
      const targetPath = resolve(dirname(filePath), imp.specifier);
      if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
        throw new Error(
          `Missing local CSS import "${imp.specifier}" referenced from ${filePath} (resolved: ${targetPath})`
        );
      }
      const targetCanonical = realpathSync(targetPath);
      const cycleIndex = canonicalStack.indexOf(targetCanonical);
      if (cycleIndex >= 0) {
        const chain = [...displayStack.slice(cycleIndex), targetPath];
        throw new Error(`Circular local CSS import: ${chain.join(" -> ")}`);
      }
      imports.push({
        from: filePath,
        specifier: imp.specifier,
        resolved: targetPath,
      });

      pieces.push(source.slice(cursor, imp.start));
      const childExpanded = visit(
        targetPath,
        targetCanonical,
        [...canonicalStack, targetCanonical],
        [...displayStack, targetPath]
      );
      if (!excludeSet.has(targetCanonical)) {
        pieces.push(
          childExpanded.endsWith("\n") ? childExpanded : `${childExpanded}\n`
        );
      }
      cursor = imp.end;
    }

    pieces.push(source.slice(cursor));

    if (!recordedFiles.has(canonical)) {
      recordedFiles.add(canonical);
      files.push({
        path: filePath,
        canonicalPath: canonical,
        source,
      });
    }

    return pieces.join("");
  }

  const composedCss = visit(
    entryAbs,
    entryCanonical,
    [entryCanonical],
    [entryAbs]
  );

  return {
    entryPath: entryAbs,
    files,
    imports,
    composedCss,
  };
}

/** 임의 CSS 진입점의 로컬 `@import`를 순서대로 펼친 원문을 돌려준다. */
export function readComposedCss(entryPath, options = {}) {
  return collectLocalCssGraph(entryPath, options).composedCss;
}

/** `tokens.css` 진입점과 로컬 `@import` 조각을 소스 순서대로 펼친 원문을 돌려준다. */
export function readComposedTokensCss(options = {}) {
  return readComposedCss(TOKENS_ENTRY_PATH, options);
}

/**
 * 공용 토큰 정의 파일만 읽는다(로컬 구성 요소 조각이나 `appearance/density.css`를 펼치지 않는다).
 * 공용 값(색·간격·글자·반경) 정의 검사가 분리 조각과 섞이지 않게 구분한다.
 */
export function readSharedTokensCss(options = {}) {
  const defPath = resolve(options.definitionPath ?? SHARED_TOKENS_PATH);
  if (!existsSync(defPath) || !statSync(defPath).isFile()) {
    throw new Error(`Missing shared CSS token definition file: ${defPath}`);
  }
  return readFileSync(defPath, "utf8");
}

function skipTsWsAndComments(source, index) {
  let i = index;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return n;
      i = end + 2;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i + 2);
      if (end < 0) return n;
      i = end + 1;
      continue;
    }
    break;
  }
  return i;
}

function scanTemplateLiteral(source, start) {
  let i = start + 1;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      return i + 1;
    }
    if (ch === "$" && source[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = source[i];
        if (c === "/" && source[i + 1] === "*") {
          const end = source.indexOf("*/", i + 2);
          i = end < 0 ? n : end + 2;
          continue;
        }
        if (c === "/" && source[i + 1] === "/") {
          const end = source.indexOf("\n", i + 2);
          i = end < 0 ? n : end + 1;
          continue;
        }
        if (c === '"' || c === "'") {
          const str = scanQuotedString(source, i);
          i = str ? str.end : i + 1;
          continue;
        }
        if (c === "`") {
          i = scanTemplateLiteral(source, i);
          continue;
        }
        if (c === "{") depth += 1;
        else if (c === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return n;
}

/** TS/TSX 파일에서 주석·문자열을 제외하고 사이드이펙트 `.css` import 경로를 선언 순서대로 추출한다. */
export function extractTsCssImports(source) {
  const out = [];
  const n = source.length;
  let i = 0;
  let prevNonWs = "";

  while (i < n) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const str = scanQuotedString(source, i);
      i = str ? str.end : i + 1;
      prevNonWs = ch;
      continue;
    }
    if (ch === "`") {
      i = scanTemplateLiteral(source, i);
      prevNonWs = ch;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_$]/.test(source[end])) {
        end += 1;
      }
      const ident = source.slice(i, end);
      if (ident === "import" && prevNonWs !== ".") {
        const nextIdx = skipTsWsAndComments(source, end);
        const nextCh = source[nextIdx];
        if (nextCh === '"' || nextCh === "'") {
          const str = scanQuotedString(source, nextIdx);
          if (str) {
            if (/\.css(?:[?#].*)?$/i.test(str.value)) {
              out.push(str.value);
            }
            i = str.end;
            prevNonWs = nextCh;
            continue;
          }
        }
      }
      prevNonWs = source[end - 1];
      i = end;
      continue;
    }
    prevNonWs = ch;
    i += 1;
  }

  return out;
}
