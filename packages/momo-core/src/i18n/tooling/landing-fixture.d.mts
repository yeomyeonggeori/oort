import type {LandI18nResult} from './land.mjs';
import type {Ledger} from './direct-copy.mjs';

export interface LandingFixtureContext {
  repo: string;
  env: Record<string, string>;
  u0: string;
  baseCommit: string;
  oursCommit: string;
  baseAnchorLedger: Ledger;
  files: {FILE_A: string; FILE_B: string; FILE_C: string; FILE_D: string};
  reasons: {REASON_BASE: string; REASON_OURS: string};
  git: (...args: string[]) => string;
  gitTry: (...args: string[]) => {status: number | null; stdout: string; stderr: string};
  write: (files: Record<string, string>) => void;
  read: (relPath: string) => string;
  readJson: <T = unknown>(relPath: string) => T;
  readGeneratedSnapshot: () => Record<string, string>;
  featureCatalogFiles: (
    feature: string,
    enEntries: Record<string, string>,
    koEntries: Record<string, string>,
  ) => Record<string, string>;
  serializeLedger: (ledger: Ledger) => string;
  runGenerate: () => void;
  startMerge: (ref?: string) => {statusCode: number; status: string; stdout: string; stderr: string};
  runLand: (options?: {
    base?: string;
    ours?: string;
    check?: boolean;
    stage?: boolean;
    allowManyRaises?: boolean;
  }) => LandI18nResult;
  runLandCli: (args: string[]) => {status: number | null; stdout: string; stderr: string};
}

export function withLandingFixture<T>(fn: (ctx: LandingFixtureContext) => T): T;
