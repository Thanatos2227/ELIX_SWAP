export const REPO_ROOT: string;

export interface ScopeDiagnosticSummary {
  total: number;
  unused: number;
  typeErrors: number;
}

export interface ScriptsTestsTypeCheckResult {
  configPath: string;
  filesChecked: number;
  totalDiagnostics: number;
  byScope: {
    apps: ScopeDiagnosticSummary;
    packages: ScopeDiagnosticSummary;
    scripts: ScopeDiagnosticSummary;
    tests: ScopeDiagnosticSummary;
    other: ScopeDiagnosticSummary;
  };
  samples: string[];
  pass: boolean;
}

export interface WorkspaceTypeCheckResult {
  command: string;
  workspacesConfig: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  pass: boolean;
}

export function runScriptsAndTestsTypeCheck(
  rootDir?: string,
  options?: {
    configFile?: string;
    files?: string[];
    filterToRootFiles?: boolean;
  }
): ScriptsTestsTypeCheckResult;

export function runWorkspaceTypeChecks(rootDir?: string): WorkspaceTypeCheckResult;

export function runFullTypeCheck(
  rootDir?: string,
  options?: {
    skipWorkspaces?: boolean;
    configFile?: string;
    files?: string[];
  }
): {
  workspaceResult: WorkspaceTypeCheckResult;
  scriptsTestsResult: ScriptsTestsTypeCheckResult;
  pass: boolean;
};
