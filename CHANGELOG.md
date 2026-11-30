# Changelog

## Unreleased

- Timeouts and cancelled runs now kill the linter's whole process tree, with SIGKILL after 2 s
  if it ignores SIGTERM.
- `cliLint.exclude` and `cliLint.maxFileSize` settings to skip files.
- **CLI Lint: Check Configuration** command.
- `cliLint.debug` setting: log each run's command, cwd, exit code, timing, raw output and
  parsed diagnostics to the output channel.
- `command` supports variables, e.g. `${workspaceFolder}/node_modules/.bin/eslint`.
- Untitled buffers use the first workspace folder as their working directory.

## 0.1.0

- First release.
- Built-in linters: `shellcheck`, `ruff`, `hadolint`, `yamllint`.
- `regex` and `json` output parsers.
- Lint on open, save, or change (debounced; `stdin` linters only).
