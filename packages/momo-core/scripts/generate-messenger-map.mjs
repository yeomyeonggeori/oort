#!/usr/bin/env node
// =============================================================================
// Build-time Messenger Map generator and drift checker (ADR-0230, #6369).
//
// Usage:
//   node scripts/generate-messenger-map.mjs                 # write committed JSON
//   node scripts/generate-messenger-map.mjs --check         # compare with committed JSON
//   node scripts/generate-messenger-map.mjs --permission-matrix <path> [--check]
// =============================================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_REGISTRY_FILE_SET,
  DEFAULT_REPO_ROOT,
  compareMessengerMaps,
  generateMessengerMap,
  redactMessengerMapDiff,
  redactPatternHit,
  redactTextValue,
  redactValidationIssue,
  scanForSuspiciousPatterns,
  validateMessengerMap,
} from "./lib/messengerMapExtractor.mjs";

const CORE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = resolve(CORE_ROOT, "src/features/messengerMap/generated/messengerMap.json");

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : null;
}

function formatRedactedValue(value) {
  const { prefix, length } = redactTextValue(value);
  return `${prefix}… (${length}자)`;
}

function formatSafePathForLog(root, targetPath) {
  const rel = relative(root, targetPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.replaceAll("\\", "/");
  }
  return formatRedactedValue(targetPath);
}

// Repo-relative file names inside an extractor error. Only names the extractor
// itself reads (registry files, or an existing file under the repo root) are
// echoed, so arbitrary message text and outside paths never reach the log.
function safeRepoRelativeFiles(root, message) {
  const found = [];
  const re = /(?:^|[\s"'`(\[{<=:,;])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.()[\]-]+)+\.(?:rs|ts|tsx|mjs|json))(?=$|[^A-Za-z0-9_@.()[\]/-])/g;
  let m;
  while ((m = re.exec(message)) !== null) {
    const rel = m[1];
    if (found.includes(rel) || rel.split("/").includes("..")) continue;
    const abs = resolve(root, rel);
    const inside = !relative(root, abs).startsWith("..");
    if (!inside) continue;
    if (!ALLOWED_REGISTRY_FILE_SET.has(rel) && !existsSync(abs)) continue;
    if (scanForSuspiciousPatterns({ file: rel }).length > 0) continue;
    found.push(rel);
    if (found.length >= 3) break;
  }
  return found;
}

function classifyGenerationError(message) {
  if (message.startsWith("Source symbol verification failed")) {
    return { code: "source_symbol_verification_failed", path: "(extractor)" };
  }
  if (message.startsWith("Independent registry count check failed")) {
    return { code: "registry_count_mismatch", path: "(extractor)" };
  }
  if (message.includes("Permission matrix path must stay inside repository root")) {
    return { code: "permission_matrix_path_rejected", path: "(permissionMatrix)" };
  }
  return { code: "generation_error", path: "(extractor)" };
}

function reportValidationIssues(header, issues) {
  console.error(header);
  for (const issue of issues) {
    const redacted = redactValidationIssue(issue);
    console.error(`  [${redacted.code}] ${redacted.path}: ${redacted.prefix}… (${redacted.length}자)`);
  }
}

function reportSuspiciousPatterns(header, hits) {
  console.error(header);
  for (const hit of hits) {
    const redacted = redactPatternHit(hit);
    console.error(`  [${redacted.kind}] ${redacted.path}: ${redacted.prefix}… (${redacted.length}자)`);
  }
}

const isCheck = process.argv.includes("--check");
const isStdout = process.argv.includes("--stdout");
const permissionMatrixPath = argValue("--permission-matrix");
const repoRoot = argValue("--repo-root") ? resolve(process.cwd(), argValue("--repo-root")) : DEFAULT_REPO_ROOT;
const outPath = argValue("--out") ? resolve(process.cwd(), argValue("--out")) : DEFAULT_OUT;

let result;
try {
  result = generateMessengerMap({
    repoRoot,
    permissionMatrixPath,
  });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  const { code, path } = classifyGenerationError(message);
  console.error("Messenger map generation FAILED:");
  const files = code === "permission_matrix_path_rejected" ? [] : safeRepoRelativeFiles(repoRoot, message);
  const where = files.length > 0 ? ` (파일: ${files.join(", ")})` : "";
  console.error(`  [${code}] ${path}: ${formatRedactedValue(message)}${where}`);
  process.exit(1);
}

if (!result.validation.ok) {
  reportValidationIssues("Messenger map validation FAILED:", result.validation.issues);
  process.exit(1);
}

if (result.suspiciousPatterns.length > 0) {
  reportSuspiciousPatterns("Messenger map suspicious pattern scan FAILED:", result.suspiciousPatterns);
  process.exit(1);
}

if (isStdout) {
  process.stdout.write(result.json);
} else if (isCheck) {
  if (!existsSync(outPath)) {
    console.error(`Committed messenger map missing: ${formatSafePathForLog(repoRoot, outPath)}`);
    process.exitCode = 1;
  } else {
    const committedRaw = readFileSync(outPath, "utf8");
    let committedDoc;
    try {
      committedDoc = JSON.parse(committedRaw);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Committed messenger map validation FAILED:");
      console.error(`  [invalid_json] (document): ${formatRedactedValue(message)}`);
      process.exit(1);
    }

    const allowedFiles = new Set(ALLOWED_REGISTRY_FILE_SET);
    if (result.extracted.permissionMatrix !== null) {
      allowedFiles.add(result.extracted.permissionMatrix.file);
    }

    const committedSuspicious = scanForSuspiciousPatterns(committedDoc);
    if (committedSuspicious.length > 0) {
      reportSuspiciousPatterns(
        "Committed messenger map suspicious pattern scan FAILED:",
        committedSuspicious
      );
      process.exitCode = 1;
    } else {
      let committedValidation;
      let diff;
      try {
        committedValidation = validateMessengerMap(committedDoc, {
          expectPermissionMatrix: result.extracted.permissionMatrix !== null,
          allowedRegistryFiles: allowedFiles,
        });
        diff = compareMessengerMaps(result.document, committedDoc);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("Committed messenger map validation FAILED:");
        console.error(`  [invalid_document] (document): ${formatRedactedValue(message)}`);
        process.exit(1);
      }

      const exactBytes = committedRaw === result.json;
      if (!committedValidation.ok || !diff.ok || !exactBytes) {
        if (!committedValidation.ok) {
          reportValidationIssues(
            "Committed messenger map validation FAILED:",
            committedValidation.issues
          );
        }
        if (!diff.ok || !exactBytes) {
          console.error("Messenger map DRIFT detected; run `npm run generate:messenger-map --workspace @momo/core`");
          console.error(JSON.stringify({ exactBytes, diff: redactMessengerMapDiff(diff) }, null, 2));
        }
        process.exitCode = 1;
      } else {
        console.log(
          JSON.stringify(
            {
              status: "ok",
              revision: result.document.revision,
              categories: result.document.categories,
              entries: result.document.entries.length,
              unresolvedSources: result.document.unresolvedSources.length,
              suspiciousPatterns: 0,
            },
            null,
            2
          )
        );
      }
    }
  }
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, result.json, "utf8");
  console.log(
    JSON.stringify(
      {
        wrote: formatSafePathForLog(repoRoot, outPath),
        revision: result.document.revision,
        categories: result.document.categories,
        toc: result.document.toc.categories,
        entries: result.document.entries.length,
        unresolvedSources: result.document.unresolvedSources.length,
      },
      null,
      2
    )
  );
}
