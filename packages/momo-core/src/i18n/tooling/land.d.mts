export const CATALOG_DIR: string;
export const GENERATED_DIR: string;
export const GENERATE_TOOL_PATH: string;
export const DIRECT_COPY_TOOL_PATH: string;
export const LAND_TOOL_PATH: string;
export const TOOL_GUARD_PATHS: readonly string[];

export interface PorcelainEntry {
  x: string;
  y: string;
  code: string;
  path: string;
}

export interface BaseLandingContract {
  readonly directCopyToolPath: string;
  readonly ledgerPath: string;
  readonly toolGuardPaths: readonly string[];
  readonly generatedFiles: readonly string[];
  readonly landingOutputPaths: readonly string[];
}

export interface PreflightResult {
  ok: boolean;
  root: string;
  baseCommit: string;
  oursCommit: string;
  baseContract: BaseLandingContract | null;
  toolChanges: string[];
  catalogConflicts: string[];
  unstagedCatalogs: string[];
  outputSymlinks: string[];
  problems: string[];
}

export interface LandStepResult {
  name: string;
  script: string;
  args: string[];
  status: number;
  stdout: string;
  stderr: string;
  error: string | undefined;
}

export interface LandI18nResult {
  ok: boolean;
  stage: string;
  preflight: PreflightResult;
  steps: LandStepResult[];
  stagedPaths: string[];
  problems: string[];
}

export function parsePorcelain(porcelain: string): PorcelainEntry[];
export function hasConflictMarkers(text: string): boolean;

export function inspectPreflight(options: {
  root?: string;
  base: string;
  ours: string;
  env?: Record<string, string>;
}): PreflightResult;

export function landI18n(options: {
  root?: string;
  base: string;
  ours: string;
  check?: boolean;
  stage?: boolean;
  allowManyRaises?: boolean;
  env?: Record<string, string>;
}): LandI18nResult;
