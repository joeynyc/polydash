export interface StageSshLogger {
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface StageSshOptions {
  sourceDir?: string;
  targetDir?: string;
  nvsyncCandidates?: string[];
  nodesConfigPath?: string;
  env?: Record<string, string | undefined>;
  validateWithSsh?: boolean;
  sshBinary?: string;
  chownToRoot?: boolean;
  logger?: StageSshLogger;
}

export interface StageSshResult {
  skipped: boolean;
  reason: string | null;
  targetDir: string | null;
  sentinelPath: string | null;
  stagedFiles: string[];
  normalizedConfigs: string[];
  validatedAliases: string[];
  warnings: string[];
}

export interface ParsedStageSshCliArgs {
  help: boolean;
  options: StageSshOptions;
  error: string | null;
}

export const STAGE_SENTINEL_FILENAME: string;
export function isTruthyFlag(value: unknown): boolean;
export function isSameOrNestedPath(parentPath: string, childPath: string): boolean;
export function parseCliArgs(argv: string[]): ParsedStageSshCliArgs;
export function tokenizeSshArgs(input: string): string[];
export function stageSsh(options?: StageSshOptions): StageSshResult;
