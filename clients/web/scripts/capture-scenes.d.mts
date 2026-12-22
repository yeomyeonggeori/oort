export function parseScenePatterns(raw: string | undefined): string[];
export function sceneMatches(pattern: string, name: string): boolean;

export interface SceneFailure {
  name: string;
  scheme: string;
  error: unknown;
}

export interface SceneRun {
  failures: SceneFailure[];
  known: Set<string>;
  readonly ran: number;
  unusedPatterns(): string[];
  scene(name: string, scheme: string, run: () => unknown): Promise<void>;
  group(name: string, scheme: string, run: () => unknown): Promise<void>;
}

export function createSceneRun(options?: {
  patterns?: string[];
  beforeScene?: (name: string) => unknown;
  afterScene?: (name: string, failed: boolean) => unknown;
  onFailure?: (failure: SceneFailure) => unknown;
  isFatal?: () => boolean;
}): SceneRun;
