// Pure output parsers: no `vscode` import so they can be unit tested with node:test.

export type Severity = 'error' | 'warning' | 'info' | 'hint';

/** A parsed diagnostic. Positions are 0-based; endColumn is exclusive. */
export interface RawDiagnostic {
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  severity: Severity;
  message: string;
  code?: string;
  file?: string;
}

interface CommonParserConfig {
  severityMap?: Record<string, Severity>;
  defaultSeverity?: Severity;
  lineBase?: number;
  columnBase?: number;
}

export interface RegexParserConfig extends CommonParserConfig {
  type: 'regex';
  pattern: string;
  flags?: string;
}

export type JsonField = 'line' | 'column' | 'endLine' | 'endColumn' | 'severity' | 'message' | 'code' | 'file';

export interface JsonParserConfig extends CommonParserConfig {
  type: 'json';
  jsonLines?: boolean;
  root?: string;
  fields?: Partial<Record<JsonField, string>>;
}

export type ParserConfig = RegexParserConfig | JsonParserConfig;

const DEFAULT_SEVERITY_MAP: Record<string, Severity> = {
  error: 'error',
  fatal: 'error',
  warning: 'warning',
  warn: 'warning',
  info: 'info',
  information: 'info',
  note: 'info',
  hint: 'hint',
  style: 'hint',
};

const DEFAULT_JSON_FIELDS: Record<JsonField, string> = {
  line: 'line',
  column: 'column',
  endLine: 'endLine',
  endColumn: 'endColumn',
  severity: 'severity',
  message: 'message',
  code: 'code',
  file: 'file',
};

type Fields = Partial<Record<JsonField, unknown>>;

export function parse(output: string, config: ParserConfig): RawDiagnostic[] {
  switch (config.type) {
    case 'regex':
      return parseRegex(output, config);
    case 'json':
      return parseJson(output, config);
    default:
      throw new Error(`Unknown parser type: ${(config as { type: unknown }).type}`);
  }
}

function parseRegex(output: string, config: RegexParserConfig): RawDiagnostic[] {
  let flags = config.flags ?? 'gm';
  if (!flags.includes('g')) flags += 'g';
  const re = new RegExp(config.pattern, flags);
  const results: RawDiagnostic[] = [];
  for (const match of output.matchAll(re)) {
    const diag = toDiagnostic(match.groups ?? {}, config);
    if (diag) results.push(diag);
  }
  return results;
}

function parseJson(output: string, config: JsonParserConfig): RawDiagnostic[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  const documents: unknown[] = config.jsonLines
    ? trimmed.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l))
    : [JSON.parse(trimmed)];

  const fieldPaths = { ...DEFAULT_JSON_FIELDS, ...config.fields };
  const results: RawDiagnostic[] = [];
  for (const doc of documents) {
    for (const item of resolveItems(doc, config.root ?? '')) {
      if (item === null || typeof item !== 'object') continue;
      const fields: Fields = {};
      for (const [field, path] of Object.entries(fieldPaths) as [JsonField, string][]) {
        fields[field] = path ? getPath(item, splitPath(path))[0] : undefined;
      }
      const diag = toDiagnostic(fields, config);
      if (diag) results.push(diag);
    }
  }
  return results;
}

/** Resolve `root` to the list of diagnostic items; arrays found at the root are flattened one level. */
function resolveItems(doc: unknown, root: string): unknown[] {
  return getPath(doc, splitPath(root)).flatMap((v) => (Array.isArray(v) ? v : [v]));
}

function splitPath(path: string): string[] {
  return path
    .replace(/\[(\w+|\*)\]/g, '.$1')
    .split('.')
    .filter((s) => s.length > 0);
}

/** Walk a path; `*` fans out over every element of an array or object. */
export function getPath(value: unknown, segments: string[]): unknown[] {
  if (segments.length === 0) return value === undefined ? [] : [value];
  if (value === null || typeof value !== 'object') return [];
  const [head, ...rest] = segments;
  if (head === '*') {
    const children = Array.isArray(value) ? value : Object.values(value);
    return children.flatMap((child) => getPath(child, rest));
  }
  return getPath((value as Record<string, unknown>)[head], rest);
}

function toDiagnostic(fields: Fields, config: CommonParserConfig): RawDiagnostic | undefined {
  const lineBase = config.lineBase ?? 1;
  const columnBase = config.columnBase ?? 1;

  const message = asString(fields.message);
  if (message === undefined) return undefined;

  const rawLine = asNumber(fields.line);
  const line = rawLine === undefined ? 0 : Math.max(0, rawLine - lineBase);
  const column = offset(asNumber(fields.column), columnBase);
  let endLine = offset(asNumber(fields.endLine), lineBase);
  const endColumn = offset(asNumber(fields.endColumn), columnBase);
  if (endColumn !== undefined && endLine === undefined) endLine = line;

  return {
    line,
    column,
    endLine,
    endColumn,
    severity: mapSeverity(fields.severity, config),
    message: message.trim(),
    code: asString(fields.code),
    file: asString(fields.file),
  };
}

function mapSeverity(raw: unknown, config: CommonParserConfig): Severity {
  const fallback = config.defaultSeverity ?? 'warning';
  if (raw === undefined || raw === null || raw === '') return fallback;
  const key = String(raw);
  const map = { ...DEFAULT_SEVERITY_MAP, ...config.severityMap };
  return map[key] ?? map[key.toLowerCase()] ?? fallback;
}

function offset(n: number | undefined, base: number): number | undefined {
  return n === undefined ? undefined : Math.max(0, n - base);
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function asString(v: unknown): string | undefined {
  if (typeof v === 'string') return v === '' ? undefined : v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}
