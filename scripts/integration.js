// Launches an isolated VS Code instance (throwaway profile and extensions dir) that loads
// this extension and runs out/integration/index.js inside the extension host.
//
// Which VS Code runs, in order of preference:
//   VSCODE_EXECUTABLE   path to a VS Code binary (not the `code` CLI wrapper)
//   the installed macOS app, when not in CI and VSCODE_VERSION is unset
//   a download of VSCODE_VERSION (default "stable"), cached in .vscode-test/
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const executable = await findExecutable();

async function findExecutable() {
  if (process.env.VSCODE_EXECUTABLE) return process.env.VSCODE_EXECUTABLE;
  const macApp = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  if (!process.env.CI && !process.env.VSCODE_VERSION && process.platform === 'darwin' && fs.existsSync(macApp)) {
    return macApp;
  }
  const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
  return downloadAndUnzipVSCode({
    version: process.env.VSCODE_VERSION ?? 'stable',
    cachePath: path.join(root, '.vscode-test'),
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-lint-it-'));
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(workspace, 'notes.md'), '# Notes\nTODO write\n');
fs.mkdirSync(path.join(workspace, 'excluded'));
fs.writeFileSync(path.join(workspace, 'excluded', 'notes.md'), 'TODO ignored\n');

const result = spawnSync(
  executable,
  [
    workspace,
    `--extensionDevelopmentPath=${root}`,
    `--extensionTestsPath=${path.join(root, 'out', 'integration', 'index.js')}`,
    `--user-data-dir=${path.join(tmp, 'user-data')}`,
    `--extensions-dir=${path.join(tmp, 'extensions')}`,
    '--disable-extensions',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-gpu',
    // Ubuntu 24.04 blocks the unprivileged user namespaces Chromium's sandbox needs.
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
  ],
  { stdio: 'inherit' },
);

// Set CLI_LINT_KEEP_PROFILE=1 to inspect the profile afterwards, e.g. the CLI Lint output
// channel's log under user-data/logs/.
if (process.env.CLI_LINT_KEEP_PROFILE) console.log(`Profile kept at ${tmp}`);
else fs.rmSync(tmp, { recursive: true, force: true });
process.exit(result.status ?? 1);
