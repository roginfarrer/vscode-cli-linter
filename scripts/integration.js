// Launches an isolated VS Code instance (throwaway profile and extensions dir) that loads
// this extension and runs out/integration/index.js inside the extension host.
// Set VSCODE_EXECUTABLE to use a specific VS Code binary.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const executable =
  process.env.VSCODE_EXECUTABLE ??
  (process.platform === 'darwin' ? '/Applications/Visual Studio Code.app/Contents/MacOS/Code' : undefined);
if (!executable || !fs.existsSync(executable)) {
  console.error('Set VSCODE_EXECUTABLE to the VS Code binary (not the `code` CLI wrapper).');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-lint-it-'));
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(workspace, 'notes.md'), '# Notes\nTODO write\n');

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
  ],
  { stdio: 'inherit' },
);

fs.rmSync(tmp, { recursive: true, force: true });
process.exit(result.status ?? 1);
