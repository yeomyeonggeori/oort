export const WEB_ROOT: string;
export const TOKENS_ENTRY_PATH: string;
export const SHARED_TOKENS_PATH: string;

export type CssImportKind = "local" | "package" | "external";

export interface ParsedCssImport {
  start: number;
  end: number;
  raw: string;
  specifier: string;
  kind: CssImportKind;
  local: boolean;
}

export interface CssGraphFile {
  path: string;
  canonicalPath: string;
  source: string;
}

export interface CssGraphEdge {
  from: string;
  specifier: string;
  resolved: string;
}

export interface LocalCssGraph {
  entryPath: string;
  files: CssGraphFile[];
  imports: CssGraphEdge[];
  composedCss: string;
}

export interface ComposedCssOptions {
  exclude?: readonly string[];
}

export interface SharedTokensCssOptions {
  definitionPath?: string;
}

export function parseCssImports(source: string, fromPath?: string): ParsedCssImport[];
export function collectLocalCssGraph(
  entryPath?: string,
  options?: ComposedCssOptions
): LocalCssGraph;
export function readComposedCss(
  entryPath: string,
  options?: ComposedCssOptions
): string;
export function readComposedTokensCss(options?: ComposedCssOptions): string;
export function readSharedTokensCss(options?: SharedTokensCssOptions): string;
export function extractTsCssImports(source: string): string[];
