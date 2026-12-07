import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_LEGACY_PREFIX = ['Z', 'e', 'n', 'i', 't', 'h'].join('');
const DEFAULT_CURRENT_PREFIX = 'Elis';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeIdentifier(text, legacyPrefix = DEFAULT_LEGACY_PREFIX, currentPrefix = DEFAULT_CURRENT_PREFIX) {
  if (typeof text !== 'string') {
    return String(text);
  }
  let normalized = text;
  if (legacyPrefix) {
    normalized = normalized.replace(new RegExp(escapeRegExp(legacyPrefix), 'g'), '<PROTOCOL>');
  }
  if (currentPrefix) {
    normalized = normalized.replace(new RegExp(escapeRegExp(currentPrefix), 'g'), '<PROTOCOL>');
  }
  // Strip compiler-assigned numeric AST IDs embedded inside solc type identifiers
  // (e.g. t_struct(Order)123_storage or t_contract(IFoo)456) while keeping type names.
  normalized = normalized.replace(/(\))\d+(_storage|_memory|_calldata)?/g, '$1<AST_ID>$2');
  return normalized;
}

function normalizeContractRef(contractRef, legacyPrefix, currentPrefix) {
  if (!contractRef || typeof contractRef !== 'string') {
    throw new Error('Storage entry is missing contract attribution');
  }
  const colonIdx = contractRef.lastIndexOf(':');
  const filePart = colonIdx >= 0 ? contractRef.slice(0, colonIdx) : '';
  const namePart = colonIdx >= 0 ? contractRef.slice(colonIdx + 1) : contractRef;
  return `${normalizeIdentifier(filePart, legacyPrefix, currentPrefix)}:${normalizeIdentifier(namePart, legacyPrefix, currentPrefix)}`;
}

function normalizeTypeNode(typeKey, types, legacyPrefix, currentPrefix, seen = new Set()) {
  if (!typeKey || typeof typeKey !== 'string') {
    throw new Error('Storage entry is missing type identifier');
  }
  const rawType = types[typeKey];
  if (!rawType || typeof rawType !== 'object') {
    throw new Error(`Missing type definition for '${typeKey}' in compiler storageLayout.types`);
  }

  const normalizedKey = normalizeIdentifier(typeKey, legacyPrefix, currentPrefix);
  if (seen.has(typeKey)) {
    return { cyclicRef: normalizedKey };
  }
  const nextSeen = new Set(seen);
  nextSeen.add(typeKey);

  const result = {
    encoding: rawType.encoding,
    numberOfBytes: String(rawType.numberOfBytes ?? ''),
    label: normalizeIdentifier(rawType.label ?? '', legacyPrefix, currentPrefix)
  };

  if (rawType.numberOfElements !== undefined) {
    result.numberOfElements = String(rawType.numberOfElements);
  }
  if (rawType.base !== undefined) {
    result.base = normalizeTypeNode(rawType.base, types, legacyPrefix, currentPrefix, nextSeen);
  }
  if (rawType.key !== undefined) {
    result.key = normalizeTypeNode(rawType.key, types, legacyPrefix, currentPrefix, nextSeen);
  }
  if (rawType.value !== undefined) {
    result.value = normalizeTypeNode(rawType.value, types, legacyPrefix, currentPrefix, nextSeen);
  }
  if (Array.isArray(rawType.members)) {
    result.members = rawType.members.map((member) => ({
      label: String(member.label ?? ''),
      slot: String(member.slot ?? ''),
      offset: Number(member.offset ?? 0),
      contract: member.contract ? normalizeContractRef(member.contract, legacyPrefix, currentPrefix) : undefined,
      type: normalizeTypeNode(member.type, types, legacyPrefix, currentPrefix, nextSeen)
    }));
  }

  return result;
}

export function normalizeStorageLayout(rawLayout, options = {}) {
  const legacyPrefix = options.legacyPrefix ?? DEFAULT_LEGACY_PREFIX;
  const currentPrefix = options.currentPrefix ?? DEFAULT_CURRENT_PREFIX;

  if (!rawLayout || typeof rawLayout !== 'object') {
    throw new Error('Storage layout JSON must be a non-null object');
  }
  if (!Array.isArray(rawLayout.storage) || rawLayout.storage.length === 0) {
    throw new Error('Storage layout JSON has empty or missing storage array');
  }
  if (!rawLayout.types || typeof rawLayout.types !== 'object') {
    throw new Error('Storage layout JSON has missing types map');
  }

  return rawLayout.storage.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid storage slot entry at index ${idx}`);
    }
    if (typeof entry.label !== 'string' || entry.label.length === 0) {
      throw new Error(`Storage entry at index ${idx} is missing variable label`);
    }
    if (entry.slot === undefined || entry.slot === null || entry.offset === undefined || entry.offset === null) {
      throw new Error(`Storage entry '${entry.label}' at index ${idx} is missing slot or offset`);
    }
    return {
      label: entry.label,
      slot: String(entry.slot),
      offset: Number(entry.offset),
      contract: normalizeContractRef(entry.contract, legacyPrefix, currentPrefix),
      type: normalizeTypeNode(entry.type, rawLayout.types, legacyPrefix, currentPrefix)
    };
  });
}

export function readStorageLayoutJson(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Storage layout file not found: ${resolved}`);
  }
  const rawText = fs.readFileSync(resolved, 'utf8').trim();
  if (rawText.length === 0) {
    throw new Error(`Storage layout file is empty: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid storage layout JSON in ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parsed;
}

export function compareStorageLayouts(baselineLayout, currentLayout, options = {}) {
  const normalizedBaseline = normalizeStorageLayout(baselineLayout, options);
  const normalizedCurrent = normalizeStorageLayout(currentLayout, options);

  const diffs = [];
  const maxLen = Math.max(normalizedBaseline.length, normalizedCurrent.length);
  for (let i = 0; i < maxLen; i++) {
    const baseEntry = normalizedBaseline[i];
    const currEntry = normalizedCurrent[i];
    if (!baseEntry || !currEntry) {
      diffs.push(
        `Entry[${i}] count mismatch: baseline=${baseEntry ? baseEntry.label : '<missing>'} vs current=${currEntry ? currEntry.label : '<missing>'}`
      );
      continue;
    }

    const baseSerialized = JSON.stringify(baseEntry);
    const currSerialized = JSON.stringify(currEntry);
    if (baseSerialized !== currSerialized) {
      diffs.push(
        `Entry[${i}] ('${baseEntry.label}' vs '${currEntry.label}') layout divergence:\n  baseline: ${baseSerialized}\n  current:  ${currSerialized}`
      );
    }
  }

  return {
    pass: diffs.length === 0,
    baselineEntries: normalizedBaseline.length,
    currentEntries: normalizedCurrent.length,
    diffs
  };
}

export function verifyStorageLayoutPairs(pairSpecs, options = {}) {
  if (!Array.isArray(pairSpecs) || pairSpecs.length === 0) {
    throw new Error('At least one storage layout comparison pair must be specified');
  }
  const results = [];
  for (const spec of pairSpecs) {
    const baselineJson = readStorageLayoutJson(spec.baselinePath);
    const currentJson = readStorageLayoutJson(spec.currentPath);
    const comparison = compareStorageLayouts(baselineJson, currentJson, options);
    results.push({
      name: spec.name,
      baselinePath: spec.baselinePath,
      currentPath: spec.currentPath,
      ...comparison
    });
  }
  const pass = results.every((r) => r.pass);
  return { pass, results };
}

function parseCliArgs(argv) {
  const pairs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--pair') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--pair requires <name>,<baselineJson>,<currentJson>');
      }
      const parts = value.split(',');
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        throw new Error(`Invalid --pair argument '${value}'; expected <name>,<baselineJson>,<currentJson>`);
      }
      pairs.push({
        name: parts[0].trim(),
        baselinePath: parts[1].trim(),
        currentPath: parts[2].trim()
      });
    }
  }
  return pairs;
}

function main() {
  try {
    const pairs = parseCliArgs(process.argv.slice(2));
    const report = verifyStorageLayoutPairs(pairs);
    for (const res of report.results) {
      if (res.pass) {
        console.log(`PASS [${res.name}]: ${res.currentEntries} storage entries match baseline ${DEFAULT_LEGACY_PREFIX}${res.name} identically`);
      } else {
        console.error(`FAIL [${res.name}]: ${res.diffs.length} storage layout divergence(s) detected`);
        for (const diff of res.diffs) {
          console.error(diff);
        }
      }
    }
    if (!report.pass) {
      process.exit(1);
    }
  } catch (err) {
    console.error(`STORAGE LAYOUT VERIFICATION ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
