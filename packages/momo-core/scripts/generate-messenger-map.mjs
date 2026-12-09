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
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_REPO_ROOT,
  compareMessengerMaps,
  generateMessengerMap,
  scanForSuspiciousPatterns,
} from "./lib/messengerMapExtractor.mjs";

const CORE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = resolve(CORE_ROOT, "src/features/messengerMap/generated/messengerMap.json");

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : null;
}

const isCheck = process.argv.includes("--check");
const isStdout = process.argv.includes("--stdout");
const permissionMatrixPath = argValue("--permission-matrix");
const outPath = argValue("--out") ? resolve(process.cwd(), argValue("--out")) : DEFAULT_OUT;

const result = generateMessengerMap({
  repoRoot: DEFAULT_REPO_ROOT,
  permissionMatrixPath,
});

if (!result.validation.ok) {
  console.error("Messenger map validation FAILED:");
  for (const issue of result.validation.issues) {
    console.error(`  [${issue.code}] ${issue.path ?? "(document)"} -> ${issue.actual}`);
  }
  process.exit(1);
}

if (result.suspiciousPatterns.length > 0) {
  console.error("Messenger map suspicious pattern scan FAILED:");
  for (const hit of result.suspiciousPatterns) {
    console.error(`  [${hit.kind}] ${hit.match}`);
  }
  process.exit(1);
}

if (isStdout) {
  process.stdout.write(result.json);
} else if (isCheck) {
  if (!existsSync(outPath)) {
    console.error(`Committed messenger map missing: ${outPath}`);
    process.exitCode = 1;
  } else {
    const committedRaw = readFileSync(outPath, "utf8");
    const committedDoc = JSON.parse(committedRaw);
    const committedSuspicious = scanForSuspiciousPatterns(committedDoc);
    const diff = compareMessengerMaps(result.document, committedDoc);
    const exactBytes = committedRaw === result.json;

    if (committedSuspicious.length > 0) {
      console.error("Committed messenger map suspicious pattern scan FAILED:");
      for (const hit of committedSuspicious) {
        console.error(`  [${hit.kind}] ${hit.match}`);
      }
      process.exitCode = 1;
    } else if (!diff.ok || !exactBytes) {
      console.error("Messenger map DRIFT detected; run `npm run generate:messenger-map --workspace @momo/core`");
      console.error(JSON.stringify({ exactBytes, diff }, null, 2));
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
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, result.json, "utf8");
  console.log(
    JSON.stringify(
      {
        wrote: outPath,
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
