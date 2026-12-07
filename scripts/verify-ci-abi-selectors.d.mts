export interface AbiEntryExpectation {
  kind: 'function' | 'error';
  canonicalSignature: string;
  expectedSelector: string;
}

export interface CompiledAbiArtifactCheck {
  artifactRelPath: string;
  description: string;
  requiredEntries: AbiEntryExpectation[];
  forbiddenSelectors?: string[];
}

export const DEFAULT_COMPILED_ABI_CHECKS: CompiledAbiArtifactCheck[];

export function loadCompiledArtifactAbi(
  outDir: string,
  artifactRelPath: string
): { fullPath: string; abi: unknown[] };

export function verifyArtifactAbiExpectation(
  outDir: string,
  check: CompiledAbiArtifactCheck
): {
  artifactRelPath: string;
  description: string;
  verifiedCount: number;
  verifiedEntries: Array<{
    kind: 'function' | 'error';
    canonicalSignature: string;
    selector: string;
  }>;
};

export function verifyCompiledAbiSuite(
  outDir: string,
  checks?: CompiledAbiArtifactCheck[]
): {
  pass: boolean;
  artifactsChecked: number;
  entriesVerified: number;
  results: Array<ReturnType<typeof verifyArtifactAbiExpectation>>;
};
