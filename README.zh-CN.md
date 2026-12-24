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

在 VS Code 编辑器右上角提供 npm 任务操作按钮：**启动**、**调试**、**配置**，以及运行中的**终止**、**重启**。按钮会根据任务状态自动切换，图标全部使用 VS Code 内置的 Codicon。

## 截图

1. **未运行状态**：编辑器右上角显示「启动」「调试」「配置」按钮。

   ![未运行状态](https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/snap/p1.png)

2. **配置默认任务**：任务选择器标记当前配置，并展示脚本命令内容。

   ![配置默认任务](https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/snap/p2.png)

3. **运行中状态**：任务运行时右上角切换为「终止」「重启」「配置」按钮。

   ![运行中状态](https://raw.githubusercontent.com/NiButCrazy/node-task-runner/master/assets/snap/p3.png)

## 功能

- **状态响应式按钮**（位于编辑器标题栏右上角）
  - 默认隐藏；只有检测到工作区存在 npm 相关任务时才显示按钮，非 npm 项目或无任务时不显示。
  - 没有任务运行时：显示「启动」（`$(play)`）、「调试」（`$(debug-alt)`）、「配置」（`$(gear)`）。
  - 有任务运行（普通或调试模式）时：自动切换为「终止」（`$(debug-stop)`）、「重启」（`$(debug-restart)`）、「配置」（`$(gear)`）。
  - 监听 `package.json`、工作区文件夹及 `npm.autoDetect` / `npm.exclude` 配置变化，动态刷新按钮显隐。
  - 通过命令面板（`Tasks: Run Task`）等其它入口启动或结束 npm 任务时，按钮状态同样会同步更新。
- **配置**：选择默认启动的 npm 任务，选择结果按工作区保存在 `workspaceState` 中。配置按钮的列表中会用勾选图标标记当前配置，并在下方展示与 VS Code 原版任务列表一致的脚本命令内容（`task.detail`）。
- **启动**：只启动配置所选择的 npm 任务；如果尚未配置（或配置的任务已不存在），会先弹出选择器引导配置，再启动目标任务。直接调用 VS Code 内置的 `vscode.tasks.fetchTasks({ type: 'npm' })` 获取 npm 任务，不读取或解析 `package.json`。
- **调试**：直接复用 VS Code 内置 npm 任务已构造好的 `task.execution` 命令（如 `pnpm run <script>`、`yarn run <script>`、`node --run <script>`、`pnpm install` 等，与普通启动完全一致），在 VS Code 内置的 **JavaScript 调试终端**（`extension.js-debug.createDebuggerTerminal`）中运行，无需自定义 Node 调试配置，也不会硬编码包管理器。调试运行期间同样可以通过「终止」和「重启」控制。
- **终止**：普通任务调用任务执行实例的 `terminate()`；调试模式关闭对应的 JavaScript 调试终端以结束进程。
- **重启**：等待旧实例真正结束后，再以相同模式（普通 / 调试）重新启动；如果终止超时（普通任务默认 10 秒）会取消重启并给出提示，避免端口占用等问题。
- **多任务 / 多根工作区**：同时存在多个运行中的任务或调试会话时，终止与重启会先让你选择目标，并在选择器中显示所属工作区目录、运行模式及对应命令。
- 内置的 `npm: install` 任务会排在用户脚本之后，默认列表中优先展示用户脚本。

## 使用

1. 用 VS Code 打开包含 `package.json` 的工作区。
2. 编辑器右上角会出现「启动」「调试」「配置」按钮。
3. 点击「配置」选择默认任务（也可以直接点击「启动」，按提示选择一次即可）。
4. 点击「启动」直接运行默认任务；点击「调试」在 JavaScript 调试终端中运行默认任务。
5. 任务运行期间，右上角变为「终止」「重启」「配置」按钮。

也可以通过命令面板执行：

- `Node Task Runner: 启动任务`
- `Node Task Runner: 调试任务`
- `Node Task Runner: 终止任务`
- `Node Task Runner: 重启任务`
- `Node Task Runner: 配置默认任务`

## 开发

```bash
npm install
npm run compile      # 编译到 out/
npm test             # 运行逻辑单元测试（模拟 vscode API）
npm run test:integration  # 在真实 VS Code 中运行集成测试（需要本机已安装 VS Code）
npm run package      # 打包生成 .vsix
```

`test:integration` 默认使用 `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`，可通过环境变量 `VSCODE_EXECUTABLE_PATH` 指定其它路径。

## 实现说明

- 入口：`src/extension.ts`
- 图标：`assets/icon.png` 为 128×128 的 VSIX 扩展图标（由 `assets/logo.png` 缩放生成），`assets/logo.png` 用于 README 展示
- 菜单贡献：`package.json` 的 `contributes.menus["editor/title"]`，通过上下文键 `nodeTaskRunner.running` 与 `nodeTaskRunner.hasTasks` 控制按钮显隐。
- 多语言：默认英文，内置简体中文；命令/描述使用 `package.nls.json` 与 `package.nls.zh-cn.json`，运行时提示使用 `vscode.l10n` 与 `l10n/bundle.l10n*.json`。
- 任务状态来自 `vscode.tasks.onDidStartTask` / `onDidEndTask` 与 `vscode.debug.onDidStartDebugSession` / `onDidTerminateDebugSession`（调试终端内为 `type: 'node-terminal'` 且无父会话的根会话），并结合 `vscode.window.onDidOpenTerminal` / `onDidCloseTerminal` 跟踪调试终端；命令执行前会用 `vscode.tasks.taskExecutions` 校准。