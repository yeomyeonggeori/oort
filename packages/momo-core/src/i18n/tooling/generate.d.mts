import type { MessageFormatElement } from '@formatjs/icu-messageformat-parser';

export const COMPLETE_LOCALES: readonly ['en-US', 'ko-KR'];
export const DRAFT_LOCALES: readonly ['ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'];
export const GENERATED_HEADER: string;

export function isGeneratedFragmentPath(relPath: string, locales?: readonly string[]): boolean;
export function hasGeneratedHeader(text: string, header?: string): boolean;

export function compileCatalogs(root?: string): {
  catalogs: Record<string, Record<string, MessageFormatElement[]>>;
  args: Record<string, Record<string, 'string' | 'number' | 'date'>>;
  features: string[];
  featureCatalogs: Record<string, Record<string, Record<string, MessageFormatElement[]>>>;
  featureArgs: Record<string, Record<string, Record<string, 'string' | 'number' | 'date'>>>;
};
export function generate(options?: {
  catalogRoot?: string;
  outputRoot?: string;
  check?: boolean;
}): Record<string, string>;
