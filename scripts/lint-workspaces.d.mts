export const REPO_ROOT: string;
export const DEFAULT_LINT_TARGETS: string[];
export const EXCLUDED_DIR_NAMES: Set<string>;

export interface LintViolation {
  filePath: string;
  line: number;
  column: number;
  rule: string;
  message: string;
}

export interface LintWorkspaceResult {
  rootDir: string;
  targets: string[];
  filesChecked: number;
  byWorkspace: Record<string, number>;
  violations: LintViolation[];
  pass: boolean;
}

export function lintWorkspace(rootDir?: string, targets?: string[]): LintWorkspaceResult;
