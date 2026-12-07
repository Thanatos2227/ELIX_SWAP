export interface NormalizedStorageType {
  encoding: string;
  numberOfBytes: string;
  label: string;
  numberOfElements?: string;
  base?: NormalizedStorageType | { cyclicRef: string };
  key?: NormalizedStorageType | { cyclicRef: string };
  value?: NormalizedStorageType | { cyclicRef: string };
  members?: Array<{
    label: string;
    slot: string;
    offset: number;
    contract?: string;
    type: NormalizedStorageType | { cyclicRef: string };
  }>;
  cyclicRef?: string;
}

export interface NormalizedStorageEntry {
  label: string;
  slot: string;
  offset: number;
  contract: string;
  type: NormalizedStorageType;
}

export interface StorageLayoutPairSpec {
  name: string;
  baselinePath: string;
  currentPath: string;
}

export interface StorageLayoutComparisonResult {
  pass: boolean;
  baselineEntries: number;
  currentEntries: number;
  diffs: string[];
}

export interface StorageLayoutPairReport extends StorageLayoutComparisonResult {
  name: string;
  baselinePath: string;
  currentPath: string;
}

export function normalizeStorageLayout(
  rawLayout: unknown,
  options?: { legacyPrefix?: string; currentPrefix?: string }
): NormalizedStorageEntry[];

export function readStorageLayoutJson(filePath: string): unknown;

export function compareStorageLayouts(
  baselineLayout: unknown,
  currentLayout: unknown,
  options?: { legacyPrefix?: string; currentPrefix?: string }
): StorageLayoutComparisonResult;

export function verifyStorageLayoutPairs(
  pairSpecs: StorageLayoutPairSpec[],
  options?: { legacyPrefix?: string; currentPrefix?: string }
): {
  pass: boolean;
  results: StorageLayoutPairReport[];
};
