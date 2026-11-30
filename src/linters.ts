// Linter definitions, built-ins and argument substitution. No `vscode` import.
import * as path from 'node:path';
import type { ParserConfig } from './parsers.js';

export interface LinterDefinition {
  command: string;
  args?: string[];
  stdin?: boolean;
  stream?: 'stdout' | 'stderr' | 'both';
  ignoreExitCode?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  source?: string;
  parser: ParserConfig;
}

/**
 * Built-in definitions. Users opt in per language through `cliLint.lintersByLanguage`,
 * and a same-named entry in `cliLint.linters` is shallow-merged over these.
 */
export const BUILTIN_LINTERS: Record<string, LinterDefinition> = {
  shellcheck: {
    command: 'shellcheck',
    args: ['--format=json1', '--external-sources', '-'],
    stdin: true,
    ignoreExitCode: true,
    parser: {
      type: 'json',
      root: 'comments',
      fields: { severity: 'level' },
    },
  },
  ruff: {
    command: 'ruff',
    args: [
      'check',
      '--force-exclude',
      '--quiet',
      '--no-fix',
      '--output-format=json',
      '--stdin-filename',
      '${file}',
      '-',
    ],
    stdin: true,
    ignoreExitCode: true,
    parser: {
      type: 'json',
      fields: {
        line: 'location.row',
        column: 'location.column',
        endLine: 'end_location.row',
        endColumn: 'end_location.column',
        file: 'filename',
        severity: '',
      },
      defaultSeverity: 'warning',
    },
  },
  hadolint: {
    command: 'hadolint',
    args: ['--format=json', '-'],
    stdin: true,
    ignoreExitCode: true,
    parser: {
      type: 'json',
      fields: { severity: 'level', file: '' },
    },
  },
  yamllint: {
    command: 'yamllint',
    args: ['--format=parsable', '-'],
    stdin: true,
    ignoreExitCode: true,
    parser: {
      type: 'regex',
      pattern:
        '^[^:\\n]+:(?<line>\\d+):(?<column>\\d+): \\[(?<severity>\\w+)\\] (?<message>.*?)(?: \\((?<code>[\\w-]+)\\))?$',
    },
  },
};

export function resolveLinter(
  name: string,
  userLinters: Record<string, Partial<LinterDefinition>>,
): LinterDefinition | string {
  const merged = { ...BUILTIN_LINTERS[name], ...userLinters[name] } as Partial<LinterDefinition>;
  if (Object.keys(merged).length === 0) return `No linter named "${name}" is defined.`;
  if (typeof merged.command !== 'string' || !merged.command) return `Linter "${name}" has no "command".`;
  if (!merged.parser || (merged.parser.type !== 'regex' && merged.parser.type !== 'json')) {
    return `Linter "${name}" needs a "parser" with type "regex" or "json".`;
  }
  if (merged.parser.type === 'regex' && typeof merged.parser.pattern !== 'string') {
    return `Linter "${name}" uses a regex parser but has no "pattern".`;
  }
  return merged as LinterDefinition;
}

const SEVERITY_VALUES = new Set(['error', 'warning', 'info', 'hint']);

/**
 * Problems in a resolved definition that would make every run fail or silently produce
 * nothing. Doesn't check that the command exists; that needs the filesystem.
 */
export function validateLinter(def: LinterDefinition): string[] {
  const problems: string[] = [];
  const { parser } = def;

  if (def.args !== undefined && (!Array.isArray(def.args) || def.args.some((a) => typeof a !== 'string'))) {
    problems.push('"args" must be an array of strings.');
  }
  if (def.stream !== undefined && !['stdout', 'stderr', 'both'].includes(def.stream)) {
    problems.push(`"stream" must be "stdout", "stderr" or "both", not "${def.stream}".`);
  }
  if (def.timeoutMs !== undefined && !(typeof def.timeoutMs === 'number' && def.timeoutMs > 0)) {
    problems.push('"timeoutMs" must be a positive number.');
  }

  if (parser.type === 'regex') {
    try {
      const re = new RegExp(parser.pattern, parser.flags ?? 'gm');
      if (!/\(\?<message>/.test(re.source)) {
        problems.push('The regex has no (?<message>...) group, so it will never produce a diagnostic.');
      }
    } catch (err) {
      problems.push(`Invalid regex: ${(err as Error).message}`);
    }
  } else if (parser.fields !== undefined) {
    for (const [field, value] of Object.entries(parser.fields)) {
      if (typeof value !== 'string') problems.push(`parser.fields.${field} must be a string path.`);
    }
  }

  for (const [key, value] of Object.entries(parser.severityMap ?? {})) {
    if (!SEVERITY_VALUES.has(value)) {
      problems.push(`parser.severityMap["${key}"] is "${value}"; use error, warning, info or hint.`);
    }
  }
  if (parser.defaultSeverity !== undefined && !SEVERITY_VALUES.has(parser.defaultSeverity)) {
    problems.push(`parser.defaultSeverity is "${parser.defaultSeverity}"; use error, warning, info or hint.`);
  }
  return problems;
}

const STDIN_FILE_NAMES = new Set(['-', 'stdin', '<stdin>', '/dev/stdin']);
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

/**
 * Whether a diagnostic's reported file refers to the document being linted. Linters that
 * process several files (or follow imports) may report on other files; those are dropped.
 */
export function belongsToFile(reported: string | undefined, documentPath: string | undefined, cwd: string | undefined): boolean {
  if (!reported || STDIN_FILE_NAMES.has(reported) || !documentPath) return true;
  const norm = (p: string) => (CASE_INSENSITIVE_FS ? p.toLowerCase() : p);
  return norm(path.resolve(cwd ?? path.dirname(documentPath), reported)) === norm(path.resolve(documentPath));
}

export interface SubstitutionContext {
  /** Absolute path of the document, or undefined for untitled buffers. */
  file?: string;
  workspaceFolder?: string;
  env: NodeJS.ProcessEnv;
}

export function variablesFor(ctx: SubstitutionContext): Record<string, string> {
  const vars: Record<string, string> = {};
  if (ctx.workspaceFolder) vars.workspaceFolder = ctx.workspaceFolder;
  if (ctx.file) {
    const ext = path.extname(ctx.file);
    vars.file = ctx.file;
    vars.fileBasename = path.basename(ctx.file);
    vars.fileBasenameNoExtension = path.basename(ctx.file, ext);
    vars.fileDirname = path.dirname(ctx.file);
    vars.fileExtname = ext;
    vars.relativeFile = ctx.workspaceFolder ? path.relative(ctx.workspaceFolder, ctx.file) : ctx.file;
  }
  return vars;
}

/**
 * Replace `${name}` and `${env:NAME}`. Returns undefined if a referenced variable is
 * unavailable (e.g. `${file}` for an untitled buffer), so the caller can skip the linter.
 */
export function substitute(
  value: string,
  vars: Record<string, string>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  let missing = false;
  const result = value.replace(/\$\{(env:)?([\w]+)\}/g, (whole, isEnv: string | undefined, name: string) => {
    if (isEnv) return env[name] ?? '';
    if (name in vars) return vars[name];
    missing = true;
    return whole;
  });
  return missing ? undefined : result;
}
