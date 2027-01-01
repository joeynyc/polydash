export const SEMVER_RE: RegExp;

export interface BumpVersionOptions {
  rootDir?: string;
  dryRun?: boolean;
}

export interface BumpVersionFileReport {
  file: string;
  changed: boolean;
}

export interface BumpVersionResult {
  currentVersion: string;
  nextVersion: string;
  dryRun: boolean;
  files: BumpVersionFileReport[];
}

export interface ParsedBumpCliArgs {
  spec: string | null;
  dryRun: boolean;
  help: boolean;
}

export function isValidSemver(value: unknown): value is string;
export function computeNextVersion(current: string, spec: string): string;
export function readCurrentVersion(rootDir?: string): string;
export function bumpVersionFiles(
  spec: string,
  options?: BumpVersionOptions,
): BumpVersionResult;
export function parseCliArgs(argv: string[]): ParsedBumpCliArgs;
