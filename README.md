# Node Task Runner

在 VS Code 编辑器右上角提供 npm 任务操作按钮：**启动**、**终止**、**重启**。按钮会根据 npm 任务的运行状态自动切换，图标全部使用 VS Code 内置的 Codicon。

## 功能

- **状态响应式按钮**（位于编辑器标题栏右上角）
  - 没有 npm 任务运行时：只显示「启动」按钮（`$(play)`）。
  - 有 npm 任务运行时：自动切换为「终止」（`$(debug-stop)`）和「重启」（`$(debug-restart)`）按钮。
  - 通过命令面板（`Tasks: Run Task`）等其它入口启动或结束 npm 任务时，按钮状态同样会同步更新。
- **启动**：直接调用 VS Code 内置的 `vscode.tasks.fetchTasks({ type: 'npm' })` 获取 npm 任务，不读取或解析 `package.json`。有多个任务时弹出快速选择器（条目使用内置的 `$(play)` 图标）。
- **终止**：调用当前任务执行实例的 `terminate()` 结束任务。
- **重启**：等待旧实例真正结束后，再以同一任务定义重新执行；如果终止超时（默认 5 秒）会取消重启并给出提示，避免端口占用等问题。
- **多任务 / 多根工作区**：同时运行多个 npm 任务时，终止与重启会先让你选择目标任务，并在选择器中显示所属工作区目录与对应命令。
- 内置的 `npm: install` 任务会排在用户脚本之后，启动时默认高亮第一个用户脚本。

## 使用

1. 用 VS Code 打开包含 `package.json` 的工作区。
2. 编辑器右上角会出现播放图标（启动）。
3. 点击启动，选择要运行的 npm 任务即可。
4. 任务运行期间，右上角变为终止和重启按钮。

也可以通过命令面板执行：

- `Node Task Runner: 启动 npm 任务`
- `Node Task Runner: 终止 npm 任务`
- `Node Task Runner: 重启 npm 任务`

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
- 菜单贡献：`package.json` 的 `contributes.menus["editor/title"]`，通过上下文键 `nodeTaskRunner.running` 控制按钮显隐。
- 任务状态来自 `vscode.tasks.onDidStartTask` / `onDidEndTask`，并在命令执行前用 `vscode.tasks.taskExecutions` 校准。