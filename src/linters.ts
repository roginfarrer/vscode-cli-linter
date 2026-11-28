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
