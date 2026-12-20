// =============================================================================
// Lightweight Node hook to import @momo/core pure TypeScript modules directly
// without duplicating builder/verifier code in scripts (#6369).
// =============================================================================

import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let registered = false;

export function registerCoreTsHooks() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL &&
        context.parentURL.endsWith(".ts") &&
        !/\.[cm]?[jt]s$/i.test(specifier)
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        const candidate = resolve(parentDir, `${specifier}.ts`);
        if (existsSync(candidate)) {
          return {
            url: pathToFileURL(candidate).href,
            shortCircuit: true,
          };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
