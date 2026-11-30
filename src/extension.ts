import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  belongsToFile,
  LinterDefinition,
  resolveLinter,
  substitute,
  validateLinter,
  variablesFor,
} from './linters.js';
import { parse, RawDiagnostic, Severity } from './parsers.js';
import { CommandNotFoundError, findExecutable, run, RunResult } from './runner.js';

type Trigger = 'open' | 'save' | 'change' | 'manual';
type UserLinters = Record<string, Partial<LinterDefinition>>;

const SECTION = 'cliLint';
const DEFAULT_TIMEOUT_MS = 10_000;
/** Debug logs include raw linter output up to this many characters per stream. */
const MAX_LOGGED_OUTPUT = 20_000;
const SEVERITIES: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

export interface LinterCheck {
  name: string;
  languages: string[];
  /** Resolved path of the executable, when it was found. */
  executable?: string;
  problems: string[];
  notes: string[];
}

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('CLI Lint', { log: true });
  const manager = new LintManager(log);

  context.subscriptions.push(
    log,
    manager,
    vscode.workspace.onDidOpenTextDocument((doc) => manager.trigger(doc, 'open')),
    vscode.workspace.onDidSaveTextDocument((doc) => manager.trigger(doc, 'save')),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0) manager.trigger(e.document, 'change');
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => manager.clear(doc)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) manager.reload();
    }),
    vscode.commands.registerCommand('cliLint.lint', () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc) return;
      const names = lintersFor(doc);
      if (names.length === 0) {
        void vscode.window.showInformationMessage(
          `CLI Lint: no linters configured for language "${doc.languageId}" in cliLint.lintersByLanguage.`,
        );
        return;
      }
      manager.trigger(doc, 'manual');
    }),
    vscode.commands.registerCommand('cliLint.clear', () => manager.clearAll()),
    vscode.commands.registerCommand('cliLint.showOutput', () => log.show()),
    vscode.commands.registerCommand('cliLint.checkConfiguration', () => manager.checkConfiguration()),
  );

  for (const doc of vscode.workspace.textDocuments) manager.trigger(doc, 'open');
}

export function deactivate(): void {}

function config(scope: vscode.ConfigurationScope | undefined): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION, scope);
}

function lintersFor(doc: vscode.TextDocument): string[] {
  return config(doc.uri).get<Record<string, string[]>>('lintersByLanguage', {})[doc.languageId] ?? [];
}

interface Invocation {
  command: string;
  args: string[];
  cwd: string | undefined;
  env: Record<string, string>;
  file: string | undefined;
}

/**
 * Expand variables in a definition for a document (or just a workspace folder, when checking
 * configuration). Returns the unexpandable value if a variable such as `${file}` isn't available.
 */
function prepareInvocation(
  def: LinterDefinition,
  doc: vscode.TextDocument | undefined,
  workspaceFolder: string | undefined,
): Invocation | { unavailable: string } {
  const file = doc && !doc.isUntitled ? doc.uri.fsPath : undefined;
  const vars = variablesFor({ file, workspaceFolder, env: process.env });
  const sub = (s: string) => substitute(s, vars, process.env);

  const command = sub(def.command);
  if (command === undefined) return { unavailable: def.command };
  const args: string[] = [];
  for (const arg of def.args ?? []) {
    const value = sub(arg);
    if (value === undefined) return { unavailable: arg };
    args.push(value);
  }
  const cwd = (def.cwd && sub(def.cwd)) || workspaceFolder || (file && path.dirname(file)) || undefined;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(def.env ?? {})) env[k] = sub(v) ?? v;
  return { command, args, cwd, env, file };
}

/**
 * The workspace folder a document belongs to. Untitled buffers aren't in any folder, so they
 * use the first one; that gives stdin linters a sensible cwd for finding project config.
 */
function folderFor(doc: vscode.TextDocument | undefined): vscode.WorkspaceFolder | undefined {
  if (!doc) return vscode.workspace.workspaceFolders?.[0];
  return vscode.workspace.getWorkspaceFolder(doc.uri) ?? (doc.isUntitled ? vscode.workspace.workspaceFolders?.[0] : undefined);
}

/** The first `cliLint.exclude` pattern matching the document, if any. */
function excludedBy(doc: vscode.TextDocument, patterns: string[]): string | undefined {
  if (doc.uri.scheme !== 'file') return undefined;
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  return patterns.find(
    (pattern) =>
      vscode.languages.match({ pattern }, doc) > 0 ||
      (folder !== undefined && vscode.languages.match({ pattern: new vscode.RelativePattern(folder, pattern) }, doc) > 0),
  );
}

class LintManager implements vscode.Disposable {
  /** One collection per linter, like nvim-lint's per-linter namespaces. */
  private readonly collections = new Map<string, vscode.DiagnosticCollection>();
  /** Running processes keyed by `${uri}\0${linter}`; a new run aborts the previous one. */
  private readonly inFlight = new Map<string, AbortController>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  /** Problems already surfaced as a notification this session, to avoid nagging. */
  private readonly notified = new Set<string>();

  constructor(private readonly log: vscode.LogOutputChannel) {}

  trigger(doc: vscode.TextDocument, trigger: Trigger): void {
    if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') return;
    const cfg = config(doc.uri);
    if (!cfg.get<boolean>('enable', true)) return;
    if (trigger !== 'manual' && !cfg.get<string[]>('runOn', ['open', 'save']).includes(trigger)) return;

    const key = doc.uri.toString();
    clearTimeout(this.debounceTimers.get(key));
    this.debounceTimers.delete(key);

    if (trigger === 'change') {
      const timer = setTimeout(() => {
        this.debounceTimers.delete(key);
        void this.lintDocument(doc, trigger);
      }, cfg.get<number>('debounceMs', 300));
      this.debounceTimers.set(key, timer);
    } else {
      void this.lintDocument(doc, trigger);
    }
  }

  clear(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    clearTimeout(this.debounceTimers.get(key));
    this.debounceTimers.delete(key);
    for (const [flightKey, controller] of this.inFlight) {
      if (flightKey.startsWith(`${key}\0`)) controller.abort();
    }
    for (const collection of this.collections.values()) collection.delete(doc.uri);
  }

  clearAll(): void {
    for (const collection of this.collections.values()) collection.clear();
  }

  /** Settings changed: forget past notifications, drop stale results, and re-lint open documents. */
  reload(): void {
    this.notified.clear();
    for (const controller of this.inFlight.values()) controller.abort();
    this.clearAll();
    for (const doc of vscode.workspace.textDocuments) this.trigger(doc, 'manual');
  }

  dispose(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    for (const controller of this.inFlight.values()) controller.abort();
    for (const collection of this.collections.values()) collection.dispose();
  }

  /** Log at info level when `cliLint.debug` is on (visible by default), otherwise at debug level. */
  private debugLogger(scope: vscode.Uri | undefined, prefix: string): (message: string) => void {
    const enabled = config(scope).get<boolean>('debug', false);
    return (message) => (enabled ? this.log.info(`${prefix}${message}`) : this.log.debug(`${prefix}${message}`));
  }

  private async lintDocument(doc: vscode.TextDocument, trigger: Trigger): Promise<void> {
    if (doc.isClosed) return;
    const cfg = config(doc.uri);
    const debug = this.debugLogger(doc.uri, '');
    const names = lintersFor(doc);

    // Drop results from linters that no longer apply (language or settings changed).
    for (const [name, collection] of this.collections) {
      if (!names.includes(name)) collection.delete(doc.uri);
    }
    if (names.length === 0) {
      if (trigger !== 'change') debug(`${describe(doc)}: no linters for language "${doc.languageId}"`);
      return;
    }

    const pattern = excludedBy(doc, cfg.get<string[]>('exclude', []));
    if (pattern !== undefined) {
      if (trigger !== 'change') debug(`${describe(doc)}: skipped, matches cliLint.exclude "${pattern}"`);
      this.clear(doc);
      return;
    }
    const maxFileSize = cfg.get<number>('maxFileSize', 0);
    const size = doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end);
    if (maxFileSize > 0 && size > maxFileSize) {
      debug(`${describe(doc)}: skipped, ${size} characters is over cliLint.maxFileSize (${maxFileSize})`);
      this.clear(doc);
      return;
    }

    const userLinters = cfg.get<UserLinters>('linters', {});
    await Promise.all(names.map((name) => this.runLinter(doc, name, userLinters, trigger)));
  }

  private async runLinter(
    doc: vscode.TextDocument,
    name: string,
    userLinters: UserLinters,
    trigger: Trigger,
  ): Promise<void> {
    const debug = this.debugLogger(doc.uri, `[${name}] `);
    const def = resolveLinter(name, userLinters);
    if (typeof def === 'string') {
      this.report(`config:${name}`, def);
      return;
    }
    // File-based linters read from disk, so they can't see unsaved or untitled content.
    if (!def.stdin && (doc.isUntitled || trigger === 'change')) {
      if (trigger !== 'change') debug(`${describe(doc)}: skipped, untitled buffers need "stdin": true`);
      return;
    }

    const invocation = prepareInvocation(def, doc, folderFor(doc)?.uri.fsPath);
    if ('unavailable' in invocation) {
      debug(`${describe(doc)}: skipped, "${invocation.unavailable}" uses a variable that isn't available`);
      return;
    }
    const { command, args, cwd, env, file } = invocation;

    const key = `${doc.uri.toString()}\0${name}`;
    this.inFlight.get(key)?.abort();
    const controller = new AbortController();
    this.inFlight.set(key, controller);

    const input = def.stdin ? doc.getText() : undefined;
    const timeoutMs = def.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    debug(`${describe(doc)} (${trigger}, version ${doc.version})`);
    debug(
      `$ ${[command, ...args].map(quote).join(' ')}` +
        `\n    cwd: ${cwd ?? '(none)'}` +
        `\n    stdin: ${input === undefined ? 'no' : `${input.length} characters`}` +
        (Object.keys(env).length ? `\n    env: ${JSON.stringify(env)}` : ''),
    );

    let result: RunResult;
    try {
      result = await run({ command, args, cwd, env, input, timeoutMs, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) {
        debug('cancelled: superseded by a newer run, or the document closed');
        return;
      }
      if (err instanceof CommandNotFoundError) {
        this.report(`missing:${name}`, `Linter "${name}": command "${command}" was not found on PATH.`);
      } else {
        this.report(`spawn:${name}`, `Linter "${name}" failed to start: ${(err as Error).message}`);
      }
      return;
    } finally {
      if (this.inFlight.get(key) === controller) this.inFlight.delete(key);
    }
    if (controller.signal.aborted || doc.isClosed) return;

    debug(
      `exit ${result.exitCode ?? result.signal} after ${result.durationMs} ms` +
        `\n${formatStream('stdout', result.stdout)}\n${formatStream('stderr', result.stderr)}`,
    );

    if (result.timedOut) {
      this.report(`timeout:${name}`, `Linter "${name}" timed out after ${timeoutMs} ms and was stopped.`);
      return;
    }

    const stream = def.stream ?? 'stdout';
    const output =
      stream === 'stdout' ? result.stdout : stream === 'stderr' ? result.stderr : `${result.stdout}\n${result.stderr}`;

    let raw: RawDiagnostic[];
    try {
      raw = parse(output, def.parser);
    } catch (err) {
      this.report(`parse:${name}`, `Linter "${name}": could not parse output: ${(err as Error).message}`, output);
      return;
    }
    if (result.exitCode !== 0 && raw.length === 0 && !def.ignoreExitCode) {
      this.report(`exit:${name}`, `Linter "${name}" exited with code ${result.exitCode}.`, result.stderr);
    }

    const kept = raw.filter((d) => belongsToFile(d.file, file, cwd));
    const source = def.source ?? name;
    const diagnostics = kept.map((d) => toVscodeDiagnostic(d, doc, source));
    this.collection(name).set(doc.uri, diagnostics);

    const dropped = raw.length - kept.length;
    debug(
      `${diagnostics.length} diagnostic(s)` +
        (dropped ? ` (${dropped} dropped: reported for other files)` : '') +
        diagnostics.map((d) => `\n    ${formatDiagnostic(d)}`).join(''),
    );
  }

  /** "CLI Lint: Check Configuration": validate every configured linter and report in the output pane. */
  async checkConfiguration(): Promise<LinterCheck[]> {
    const doc = vscode.window.activeTextEditor?.document;
    const folder = folderFor(doc);
    const scope = doc && !doc.isUntitled ? doc.uri : folder?.uri;
    const cfg = config(scope);
    const byLanguage = cfg.get<Record<string, string[]>>('lintersByLanguage', {});
    const userLinters = cfg.get<UserLinters>('linters', {});
    const workspaceFolder = folder?.uri.fsPath;

    const names = new Set([...Object.values(byLanguage).flat(), ...Object.keys(userLinters)]);
    const results: LinterCheck[] = [];
    for (const name of [...names].sort()) {
      const languages = Object.keys(byLanguage).filter((lang) => byLanguage[lang].includes(name));
      const check: LinterCheck = { name, languages, problems: [], notes: [] };
      results.push(check);
      if (languages.length === 0) check.notes.push('Not used by any language in cliLint.lintersByLanguage.');

      const def = resolveLinter(name, userLinters);
      if (typeof def === 'string') {
        check.problems.push(def);
        continue;
      }
      check.problems.push(...validateLinter(def));

      // Args don't affect whether the command exists, and may need `${file}`.
      const invocation = prepareInvocation({ ...def, args: [] }, doc, workspaceFolder);
      if ('unavailable' in invocation) {
        check.notes.push(`Couldn't check the command: "${invocation.unavailable}" needs an open file.`);
        continue;
      }
      check.executable = await findExecutable(invocation.command, invocation.cwd, {
        ...process.env,
        ...invocation.env,
      });
      if (!check.executable) {
        check.problems.push(`Command "${invocation.command}" was not found (cwd: ${invocation.cwd ?? 'none'}).`);
      }
    }

    const failing = results.filter((r) => r.problems.length > 0);
    const lines = [`Configuration check (${folder ? `workspace folder "${folder.name}"` : 'user settings'}):`];
    if (results.length === 0) lines.push('  No linters configured. Add some to cliLint.lintersByLanguage.');
    for (const r of results) {
      lines.push(`  ${r.problems.length ? '✘' : '✔'} ${r.name}${r.languages.length ? ` (${r.languages.join(', ')})` : ''}`);
      if (r.executable) lines.push(`      command: ${r.executable}`);
      for (const p of r.problems) lines.push(`      problem: ${p}`);
      for (const n of r.notes) lines.push(`      note: ${n}`);
    }
    this.log.info(lines.join('\n'));
    this.log.show(true);

    const summary =
      results.length === 0
        ? 'CLI Lint: no linters are configured.'
        : failing.length === 0
          ? `CLI Lint: all ${results.length} linter(s) look good.`
          : `CLI Lint: ${failing.length} of ${results.length} linter(s) have problems: ${failing.map((r) => r.name).join(', ')}.`;
    void (failing.length ? vscode.window.showWarningMessage(summary) : vscode.window.showInformationMessage(summary));
    return results;
  }

  private collection(name: string): vscode.DiagnosticCollection {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = vscode.languages.createDiagnosticCollection(`${SECTION}.${name}`);
      this.collections.set(name, collection);
    }
    return collection;
  }

  /** Always log; show a notification only the first time a given problem occurs. */
  private report(key: string, message: string, detail?: string): void {
    this.log.error(detail?.trim() ? `${message}\n${detail.trim()}` : message);
    if (this.notified.has(key)) return;
    this.notified.add(key);
    void vscode.window.showWarningMessage(`CLI Lint: ${message}`, 'Show Output').then((choice) => {
      if (choice) this.log.show();
    });
  }
}

function describe(doc: vscode.TextDocument): string {
  return doc.isUntitled ? doc.uri.toString() : vscode.workspace.asRelativePath(doc.uri);
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function formatStream(name: string, text: string): string {
  if (!text.trim()) return `    ${name}: (empty)`;
  const shown = text.length > MAX_LOGGED_OUTPUT ? `${text.slice(0, MAX_LOGGED_OUTPUT)}\n… (${text.length - MAX_LOGGED_OUTPUT} more characters)` : text;
  return `    ${name}:\n${shown.replace(/\s+$/, '').replace(/^/gm, '      ')}`;
}

function formatDiagnostic(d: vscode.Diagnostic): string {
  const { start } = d.range;
  const severity = vscode.DiagnosticSeverity[d.severity].toLowerCase();
  const code = d.code !== undefined ? ` ${typeof d.code === 'object' ? d.code.value : d.code}` : '';
  return `${start.line + 1}:${start.character + 1} ${severity}${code} ${d.message}`;
}

function toVscodeDiagnostic(d: RawDiagnostic, doc: vscode.TextDocument, source: string): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(toRange(d, doc), d.message, SEVERITIES[d.severity]);
  diagnostic.source = source;
  if (d.code !== undefined) diagnostic.code = d.code;
  return diagnostic;
}

function toRange(d: RawDiagnostic, doc: vscode.TextDocument): vscode.Range {
  const line = doc.lineAt(Math.min(d.line, doc.lineCount - 1));

  // No column: underline the line's content.
  if (d.column === undefined) {
    return new vscode.Range(line.lineNumber, line.firstNonWhitespaceCharacterIndex, line.lineNumber, line.range.end.character);
  }

  const start = doc.validatePosition(new vscode.Position(line.lineNumber, d.column));
  if (d.endLine !== undefined) {
    const end =
      d.endColumn !== undefined
        ? new vscode.Position(d.endLine, d.endColumn)
        : doc.lineAt(Math.min(d.endLine, doc.lineCount - 1)).range.end;
    const range = doc.validateRange(new vscode.Range(start, end));
    if (!range.isEmpty) return range;
  }

  // Only a start position: underline the word there, or a single character.
  return (
    doc.getWordRangeAtPosition(start) ??
    doc.validateRange(new vscode.Range(start, start.translate(0, 1)))
  );
}
