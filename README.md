# Node Task Runner

<p align="center">
  <img src="https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/logo.png" alt="Node Task Runner" width="160" />
</p>

<p align="center">
  <a href="https://github.com/NiButCrazy/node-task-runner/blob/master/README.md">English</a> | <a href="https://github.com/NiButCrazy/node-task-runner/blob/master/README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=NiButCrazy.node-task-runner">
    <img src="https://img.shields.io/badge/version-1.0.0-blue.svg" alt="Version" />
  </a>
</p>

Provides npm task action buttons at the top-right corner of the VS Code editor title bar: **Start**, **Debug**, **Configure**, plus **Stop** and **Restart** while a task is running. Buttons switch automatically based on task state, and all icons use VS Code built-in Codicons.

## Screenshots

1. **Idle state** — Start, Debug, and Configure buttons in the editor title bar.

   ![Idle state](https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/snap/p1.png)

2. **Configure default task** — task picker showing the current selection and script command.

   ![Configure default task](https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/snap/p2.png)

3. **Running state** — Stop and Restart buttons while the task is running in the terminal.

   ![Running state](https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/snap/p3.png)

## Features

- **State-aware buttons** (top-right of the editor title bar)
  - Hidden by default; buttons only appear when npm-related tasks are detected in the workspace, so non-npm projects or workspaces without tasks stay clean.
  - When idle: **Start** (`$(play)`), **Debug** (`$(debug-alt)`), **Configure** (`$(gear)`).
  - When a task is running (normal or debug mode): switches to **Stop** (`$(debug-stop)`), **Restart** (`$(debug-restart)`), **Configure** (`$(gear)`).
  - Watches `package.json`, workspace folders, and `npm.autoDetect` / `npm.exclude` configuration changes to refresh button visibility dynamically.
  - Task state also stays in sync when npm tasks are started or finished from other entry points such as the command palette (`Tasks: Run Task`).
- **Configure**: Selects the default npm task to start. The selection is stored per workspace in `workspaceState`. The picker marks the current selection with a check icon and shows the script command content (`task.detail`) just like VS Code's built-in task list.
- **Start**: Runs only the configured default npm task. If nothing is configured (or the configured task no longer exists), it prompts you to choose one first. Tasks come directly from VS Code's built-in `vscode.tasks.fetchTasks({ type: 'npm' })` provider; the extension does not read or parse `package.json`.
- **Debug**: Reuses the exact command already built by VS Code's built-in npm task provider in `task.execution` (for example `pnpm run <script>`, `yarn run <script>`, `node --run <script>`, or `pnpm install` — identical to normal start) and runs it in VS Code's built-in **JavaScript Debug Terminal** (`extension.js-debug.createDebuggerTerminal`). No custom Node debug configuration is needed, and no package manager is hardcoded. Debug runs can also be stopped and restarted with the same buttons.
- **Stop**: Calls `terminate()` on a normal task execution; in debug mode, closes the corresponding JavaScript Debug Terminal to end the process.
- **Restart**: Waits for the old instance to finish before starting again in the same mode (normal or debug). If termination times out (10 seconds for normal tasks), restart is cancelled with a warning to avoid issues such as occupied ports.
- **Multiple tasks / multi-root workspaces**: When several tasks or debug runs are active, Stop and Restart let you pick the target and show its workspace folder, mode, and command in the picker.
- The built-in `npm: install` task is placed after user scripts so user scripts appear first by default.

## Usage

1. Open a workspace containing `package.json` in VS Code.
2. **Start**, **Debug**, and **Configure** buttons appear at the top-right of the editor.
3. Click **Configure** to select the default task (or click **Start** directly and choose when prompted).
4. Click **Start** to run the default task normally, or **Debug** to run it in the JavaScript Debug Terminal.
5. While the task is running, the top-right buttons switch to **Stop**, **Restart**, and **Configure**.

You can also run these commands from the command palette:

- `Node Task Runner: Start Task`
- `Node Task Runner: Debug Task`
- `Node Task Runner: Stop Task`
- `Node Task Runner: Restart Task`
- `Node Task Runner: Configure Default Task`

## Development

```bash
npm install
npm run compile      # Compile to out/
npm test             # Run logic unit tests (with a mocked vscode API)
npm run test:integration  # Run integration tests in real VS Code (requires local VS Code)
npm run package      # Package a .vsix
```

`test:integration` uses `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe` by default. Set the `VSCODE_EXECUTABLE_PATH` environment variable to use another path.

## Implementation Notes

- Entry point: `src/extension.ts`
- Icon: `assets/icon.png` is the 128×128 VSIX extension icon, generated from `assets/logo.png`; `assets/logo.png` is used in the README
- Menu contributions: `contributes.menus["editor/title"]` in `package.json`, controlled by the context keys `nodeTaskRunner.running` and `nodeTaskRunner.hasTasks`.
- Localization: English by default with Simplified Chinese bundled; command/description strings use `package.nls.json` and `package.nls.zh-cn.json`, and runtime messages use `vscode.l10n` with `l10n/bundle.l10n*.json`.
- Task state comes from `vscode.tasks.onDidStartTask` / `onDidEndTask` and `vscode.debug.onDidStartDebugSession` / `onDidTerminateDebugSession` (the root `node-terminal` session without a parent inside the debug terminal), together with `vscode.window.onDidOpenTerminal` / `onDidCloseTerminal` to track the debug terminal. Before running commands, state is reconciled against `vscode.tasks.taskExecutions`.