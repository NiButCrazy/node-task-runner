import * as path from 'node:path';
import * as vscode from 'vscode';

/** 上下文键：当前是否有正在运行的 npm 任务（含调试模式与正在重启中的任务） */
const CONTEXT_RUNNING = 'nodeTaskRunner.running';

/** 上下文键：工作区是否检测到 npm 相关任务（默认隐藏所有按钮） */
const CONTEXT_HAS_TASKS = 'nodeTaskRunner.hasTasks';

/** 任务可用性刷新防抖时间（等待内置 npm 提供器清理缓存） */
const TASK_REFRESH_DELAY_MS = 200;

/** workspaceState 中保存默认任务的键 */
const SELECTED_TASK_KEY = 'nodeTaskRunner.selectedTask';

/** 等待被终止的任务 / 调试会话真正结束的最长时间 */
const TERMINATE_TIMEOUT_MS = 10000;

/** VS Code 内置 JavaScript 调试终端创建命令 */
const CREATE_DEBUG_TERMINAL_COMMAND = 'extension.js-debug.createDebuggerTerminal';

/** JavaScript 调试终端的名称 */
const DEBUG_TERMINAL_NAME = 'JavaScript Debug Terminal';

interface TaskQuickPickItem extends vscode.QuickPickItem {
    task?: vscode.Task;
    target?: RunningTarget;
}

interface DebugRun {
    task: vscode.Task;
    folder: vscode.WorkspaceFolder;
    cwd: string;
    /** 启动命令返回前已经存在的终端，用于识别本次新打开的调试终端 */
    existingTerminals: Set<vscode.Terminal>;
    terminal?: vscode.Terminal;
    /** 调试终端中当前命令对应的根调试会话（node-terminal） */
    rootSession?: vscode.DebugSession;
    launchPromise?: Promise<void>;
    stopRequested: boolean;
}

type RunningTarget =
    | { kind: 'task'; task: vscode.Task; execution: vscode.TaskExecution }
    | { kind: 'debug'; task: vscode.Task; run: DebugRun };

export function activate(context: vscode.ExtensionContext): void {
    const controller = new NpmTaskController(context);
    context.subscriptions.push(controller);
}

export function deactivate(): void {
    // 清理工作由 subscriptions 中的 controller.dispose 完成
}

class NpmTaskController implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];

    /** 当前正在运行的 npm 任务执行实例 */
    private readonly tracked = new Set<vscode.TaskExecution>();

    /** 当前由本插件启动的 JavaScript 调试终端运行记录 */
    private debugRun: DebugRun | undefined;

    /** 正在执行「终止 + 重新启动」流程的任务执行实例或调试运行 */
    private readonly restarting = new Set<vscode.TaskExecution | DebugRun>();

    /** 等待指定任务执行实例结束的回调 */
    private readonly endWaiters = new Map<vscode.TaskExecution, Set<() => void>>();

    /** 等待指定调试会话结束的回调 */
    private readonly debugEndWaiters = new Map<vscode.DebugSession, Set<() => void>>();

    /** 是否检测到 npm 相关任务，默认 false（按钮默认隐藏） */
    private hasTasks = false;

    /** 是否已销毁，用于忽略异步刷新结果 */
    private disposed = false;

    /** 任务可用性刷新防抖定时器 */
    private refreshTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly context: vscode.ExtensionContext) {
        // 插件激活时可能已经有 npm 任务在运行（例如被外部或之前启动的），先同步一次状态
        for (const execution of vscode.tasks.taskExecutions) {
            if (isNpmTask(execution.task)) {
                this.tracked.add(execution);
            }
        }

        const packageJsonWatcher = vscode.workspace.createFileSystemWatcher('**/package.json');

        this.disposables.push(
            packageJsonWatcher,
            packageJsonWatcher.onDidCreate(() => this.scheduleRefreshHasTasks()),
            packageJsonWatcher.onDidChange(() => this.scheduleRefreshHasTasks()),
            packageJsonWatcher.onDidDelete(() => this.scheduleRefreshHasTasks()),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefreshHasTasks()),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (
                    event.affectsConfiguration('npm.autoDetect') ||
                    event.affectsConfiguration('npm.exclude')
                ) {
                    this.scheduleRefreshHasTasks();
                }
            }),
            vscode.tasks.onDidStartTask(event => this.handleTaskStart(event.execution)),
            vscode.tasks.onDidEndTask(event => this.handleTaskEnd(event.execution)),
            vscode.debug.onDidStartDebugSession(session => this.handleDebugSessionStart(session)),
            vscode.debug.onDidTerminateDebugSession(session => this.handleDebugSessionEnd(session)),
            vscode.window.onDidOpenTerminal(terminal => this.handleTerminalOpen(terminal)),
            vscode.window.onDidCloseTerminal(terminal => this.handleTerminalClose(terminal)),
            vscode.commands.registerCommand('nodeTaskRunner.start', () => this.start()),
            vscode.commands.registerCommand('nodeTaskRunner.debug', () => this.debug()),
            vscode.commands.registerCommand('nodeTaskRunner.stop', () => this.stop()),
            vscode.commands.registerCommand('nodeTaskRunner.restart', () => this.restart()),
            vscode.commands.registerCommand('nodeTaskRunner.configure', () => this.configure())
        );

        // 初始上下文显式为 false：只有真正检测到 npm 任务后才显示按钮
        this.updateContext();
        void this.refreshHasTasks();
    }

    dispose(): void {
        this.disposed = true;
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables.length = 0;
    }

    // ---------------------------------------------------------------------
    // 任务与调试终端状态跟踪
    // ---------------------------------------------------------------------

    private handleTaskStart(execution: vscode.TaskExecution): void {
        if (!isNpmTask(execution.task)) {
            return;
        }
        this.tracked.add(execution);
        this.updateContext();
    }

    private handleTaskEnd(execution: vscode.TaskExecution): void {
        this.tracked.delete(execution);
        resolveWaiters(this.endWaiters, execution);
        this.updateContext();
    }

    private handleDebugSessionStart(session: vscode.DebugSession): void {
        const run = this.debugRun;
        if (!run || run.rootSession) {
            return;
        }
        if (!isRootDebugTerminalSession(session)) {
            return;
        }
        const sessionCwd = getSessionCwd(session);
        if (sessionCwd && !isSamePath(sessionCwd, run.folder.uri.fsPath)) {
            return;
        }
        run.rootSession = session;
        this.updateContext();
    }

    private handleDebugSessionEnd(session: vscode.DebugSession): void {
        resolveWaiters(this.debugEndWaiters, session);
        const run = this.debugRun;
        if (run && run.rootSession === session) {
            // 调试终端中的命令已结束（或进程被终止），但终端本身可能会保留以便复用
            this.clearDebugRun(run);
        }
    }

    private handleTerminalOpen(terminal: vscode.Terminal): void {
        const run = this.debugRun;
        if (!run || run.terminal || run.existingTerminals.has(terminal) || !isJavascriptDebugTerminal(terminal)) {
            return;
        }
        const terminalCwd = getTerminalCwd(terminal);
        if (terminalCwd && !isSamePath(terminalCwd, run.cwd)) {
            return;
        }
        run.terminal = terminal;
    }

    private handleTerminalClose(terminal: vscode.Terminal): void {
        const run = this.debugRun;
        if (run && run.terminal === terminal) {
            this.clearDebugRun(run);
        }
    }

    private clearDebugRun(run: DebugRun): void {
        if (this.debugRun === run) {
            this.debugRun = undefined;
            this.updateContext();
        }
    }

    private hasRunningTargets(): boolean {
        return this.tracked.size > 0 || this.debugRun !== undefined || this.restarting.size > 0;
    }

    /** 使用 VS Code 当前真实的执行列表校准任务记录，避免状态残留 */
    private reconcileTracked(): void {
        this.tracked.clear();
        for (const execution of vscode.tasks.taskExecutions) {
            if (isNpmTask(execution.task)) {
                this.tracked.add(execution);
            }
        }
        this.updateContext();
    }

    private updateContext(): void {
        void vscode.commands.executeCommand('setContext', CONTEXT_RUNNING, this.hasRunningTargets());
        void vscode.commands.executeCommand('setContext', CONTEXT_HAS_TASKS, this.hasTasks);
    }

    private setHasTasks(hasTasks: boolean): void {
        if (this.hasTasks !== hasTasks) {
            this.hasTasks = hasTasks;
            this.updateContext();
        }
    }

    private scheduleRefreshHasTasks(): void {
        if (this.disposed) {
            return;
        }
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            void this.refreshHasTasks();
        }, TASK_REFRESH_DELAY_MS);
    }

    private async refreshHasTasks(): Promise<void> {
        let hasTasks = false;
        try {
            const tasks = await vscode.tasks.fetchTasks({ type: 'npm' });
            hasTasks = tasks.some(task => isNpmTask(task));
        } catch {
            hasTasks = false;
        }
        if (this.disposed) {
            return;
        }
        this.setHasTasks(hasTasks);
    }

    private getRunningExecutions(): vscode.TaskExecution[] {
        return vscode.tasks.taskExecutions
            .filter(execution => isNpmTask(execution.task))
            .sort((a, b) => compareTasks(a.task, b.task));
    }

    private getRunningTargets(): RunningTarget[] {
        const taskTargets: RunningTarget[] = this.getRunningExecutions().map(execution => ({
            kind: 'task',
            task: execution.task,
            execution
        }));
        const debugTargets: RunningTarget[] = this.debugRun
            ? [{ kind: 'debug', task: this.debugRun.task, run: this.debugRun }]
            : [];
        return [...taskTargets, ...debugTargets];
    }

    // ---------------------------------------------------------------------
    // 命令实现
    // ---------------------------------------------------------------------

    /** 配置：选择默认启动（以及调试）的 npm 任务 */
    private async configure(): Promise<void> {
        const tasks = await this.getNpmTasks();
        if (tasks.length === 0) {
            showNoTasksWarning();
            return;
        }

        const selectedKey = this.context.workspaceState.get<string>(SELECTED_TASK_KEY);
        const task = await this.pickTask(tasks, vscode.l10n.t('Select the default npm task to start'), selectedKey);
        if (!task) {
            return;
        }

        await this.saveSelectedTask(task);
        void vscode.window.showInformationMessage(vscode.l10n.t('Default npm task selected: {0}', getTaskLabel(task)));
    }

    /** 启动：只启动配置所选择的 npm 任务（未配置时先引导选择） */
    private async start(): Promise<void> {
        const tasks = await this.getNpmTasks();
        if (tasks.length === 0) {
            showNoTasksWarning();
            return;
        }

        const task = await this.resolveConfiguredTask(tasks);
        if (!task) {
            return;
        }

        await this.executeTask(task);
    }

    /** 调试：在 VS Code 内置的 JavaScript 调试终端中运行配置任务的正常命令 */
    private async debug(): Promise<void> {
        if (this.hasRunningTargets()) {
            void vscode.window.showInformationMessage(vscode.l10n.t('An npm task is already running. Stop it before starting debug.'));
            return;
        }

        const tasks = await this.getNpmTasks();
        if (tasks.length === 0) {
            showNoTasksWarning();
            return;
        }

        const task = await this.resolveConfiguredTask(tasks);
        if (!task) {
            return;
        }

        await this.startDebugTerminal(task);
    }

    /** 终止：终止正在运行的 npm 任务或调试终端中的任务 */
    private async stop(): Promise<void> {
        if (this.restarting.size > 0) {
            void vscode.window.showInformationMessage(vscode.l10n.t('npm tasks are restarting. Please wait…'));
            return;
        }

        const target = await this.pickRunningTarget(vscode.l10n.t('Select the npm task to stop'), 'debug-stop');
        if (!target) {
            return;
        }

        if (target.kind === 'task') {
            try {
                target.execution.terminate();
            } catch (error) {
                void vscode.window.showErrorMessage(vscode.l10n.t('Failed to stop npm task "{0}": {1}', getTaskLabel(target.task), getErrorMessage(error)));
            }
            return;
        }

        this.stopDebugRun(target.run);
    }

    /** 重启：先终止正在运行的任务，结束后以相同模式重新启动 */
    private async restart(): Promise<void> {
        if (this.restarting.size > 0) {
            void vscode.window.showInformationMessage(vscode.l10n.t('npm tasks are restarting. Please wait…'));
            return;
        }

        const target = await this.pickRunningTarget(vscode.l10n.t('Select the npm task to restart'), 'debug-restart');
        if (!target) {
            return;
        }

        if (target.kind === 'task') {
            await this.restartExecution(target.execution);
            return;
        }

        await this.restartDebugRun(target.run);
    }

    // ---------------------------------------------------------------------
    // 默认任务
    // ---------------------------------------------------------------------

    private async resolveConfiguredTask(tasks: vscode.Task[]): Promise<vscode.Task | undefined> {
        const selectedKey = this.context.workspaceState.get<string>(SELECTED_TASK_KEY);
        if (selectedKey) {
            const configured = tasks.find(task => getTaskKey(task) === selectedKey);
            if (configured) {
                return configured;
            }
            void vscode.window.showWarningMessage(vscode.l10n.t('The previously selected npm task no longer exists. Please select a default task again.'));
        }

        const task = await this.pickTask(tasks, vscode.l10n.t('Select the default npm task to start'), selectedKey);
        if (!task) {
            return undefined;
        }
        await this.saveSelectedTask(task);
        return task;
    }

    private async saveSelectedTask(task: vscode.Task): Promise<void> {
        await this.context.workspaceState.update(SELECTED_TASK_KEY, getTaskKey(task));
    }

    // ---------------------------------------------------------------------
    // 普通任务启动 / 重启
    // ---------------------------------------------------------------------

    private async executeTask(task: vscode.Task): Promise<void> {
        try {
            await vscode.tasks.executeTask(task);
        } catch (error) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Failed to start npm task "{0}": {1}', getTaskLabel(task), getErrorMessage(error)));
        }
    }

    private async restartExecution(execution: vscode.TaskExecution): Promise<void> {
        const task = execution.task;
        this.restarting.add(execution);
        this.updateContext();

        try {
            // 在终止之前就注册等待，避免任务极快结束时错过 onDidEndTask 事件
            const ended = waitForEnd(this.endWaiters, execution, TERMINATE_TIMEOUT_MS);

            let terminateError: unknown;
            try {
                execution.terminate();
            } catch (error) {
                terminateError = error;
            }

            const didEnd = await ended;
            if (!didEnd) {
                this.reconcileTracked();
                const message = terminateError
                    ? vscode.l10n.t('Timed out stopping npm task "{0}" ({1}). Restart cancelled.', getTaskLabel(task), getErrorMessage(terminateError))
                    : vscode.l10n.t('Timed out stopping npm task "{0}". Restart cancelled.', getTaskLabel(task));
                void vscode.window.showWarningMessage(message);
                return;
            }

            await vscode.tasks.executeTask(task);
        } catch (error) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Failed to restart npm task "{0}": {1}', getTaskLabel(task), getErrorMessage(error)));
        } finally {
            this.restarting.delete(execution);
            this.updateContext();
        }
    }

    // ---------------------------------------------------------------------
    // JavaScript 调试终端启动 / 终止 / 重启
    // ---------------------------------------------------------------------

    private async startDebugTerminal(task: vscode.Task): Promise<void> {
        if (this.debugRun) {
            return;
        }

        const folder = getWorkspaceFolder(task);
        if (!folder) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Unable to determine the workspace folder for npm task "{0}".', getTaskLabel(task)));
            return;
        }

        const command = getTaskCommand(task);
        if (!command) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Unable to read the run command for npm task "{0}".', getTaskLabel(task)));
            return;
        }

        const definitionPath = getDefinitionPath(task);
        const cwd = definitionPath ? path.join(folder.uri.fsPath, definitionPath) : folder.uri.fsPath;

        const run: DebugRun = {
            task,
            folder,
            cwd,
            existingTerminals: new Set(vscode.window.terminals),
            stopRequested: false
        };
        this.debugRun = run;
        this.updateContext();

        run.launchPromise = (async () => {
            try {
                await vscode.commands.executeCommand(CREATE_DEBUG_TERMINAL_COMMAND, command, folder, { cwd });
            } catch (error) {
                this.clearDebugRun(run);
                void vscode.window.showErrorMessage(vscode.l10n.t('Failed to start debug task "{0}": {1}', getTaskLabel(task), getErrorMessage(error)));
                return;
            }

            if (this.debugRun !== run) {
                return;
            }

            // 如果复用了已经打开的调试终端，不会触发 onDidOpenTerminal，这里补登记
            if (!run.terminal) {
                run.terminal = findExistingDebugTerminal(cwd);
            }

            if (run.stopRequested && run.terminal) {
                run.terminal.dispose();
            }
        })();

        await run.launchPromise;
    }

    private stopDebugRun(run: DebugRun): void {
        run.stopRequested = true;
        const terminal = run.terminal;
        const rootSession = run.rootSession;
        this.clearDebugRun(run);

        if (terminal) {
            terminal.dispose();
        } else if (rootSession) {
            void vscode.debug.stopDebugging(rootSession);
        }
    }

    private async restartDebugRun(run: DebugRun): Promise<void> {
        this.restarting.add(run);
        this.updateContext();

        try {
            if (run.launchPromise) {
                await run.launchPromise;
            }

            const rootSession = run.rootSession;
            const ended = rootSession ? waitForEnd(this.debugEndWaiters, rootSession, TERMINATE_TIMEOUT_MS) : undefined;

            this.stopDebugRun(run);

            if (ended) {
                const didEnd = await ended;
                if (!didEnd) {
                    void vscode.window.showWarningMessage(vscode.l10n.t('Timed out stopping debug task "{0}". Restart cancelled.', getTaskLabel(run.task)));
                    return;
                }
            }

            await this.startDebugTerminal(run.task);
        } catch (error) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Failed to restart debug task "{0}": {1}', getTaskLabel(run.task), getErrorMessage(error)));
        } finally {
            this.restarting.delete(run);
            this.updateContext();
        }
    }

    // ---------------------------------------------------------------------
    // 任务发现与选择
    // ---------------------------------------------------------------------

    /** 直接复用 VS Code 内置的 npm 任务提供器，不自行解析 package.json */
    private async getNpmTasks(): Promise<vscode.Task[]> {
        const tasks = await vscode.tasks.fetchTasks({ type: 'npm' });
        const seen = new Set<string>();
        const npmTasks: vscode.Task[] = [];

        for (const task of tasks) {
            if (!isNpmTask(task)) {
                continue;
            }
            const key = `${getScopeLabel(task)}\u0000${task.name}\u0000${getScript(task) ?? ''}\u0000${getDefinitionPath(task) ?? ''}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            npmTasks.push(task);
        }

        this.setHasTasks(npmTasks.length > 0);
        return npmTasks.sort((a, b) => compareTasks(a, b));
    }

    private async pickTask(tasks: vscode.Task[], placeHolder: string, selectedKey: string | undefined): Promise<vscode.Task | undefined> {
        if (tasks.length === 1) {
            return tasks[0];
        }

        const items: TaskQuickPickItem[] = tasks.map(task => {
            const isCurrent = selectedKey !== undefined && getTaskKey(task) === selectedKey;
            const scope = getScopeLabel(task);
            const descriptionParts: string[] = [];
            if (scope) {
                descriptionParts.push(scope);
            }
            if (isCurrent) {
                descriptionParts.push(vscode.l10n.t('Current configuration'));
            }
            return {
                label: getTaskLabel(task),
                description: descriptionParts.length > 0 ? descriptionParts.join(' · ') : undefined,
                detail: getTaskDetail(task),
                iconPath: new vscode.ThemeIcon(isCurrent ? 'check' : 'play'),
                task
            };
        });

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder,
            matchOnDescription: true,
            matchOnDetail: true
        });
        return picked?.task;
    }

    private async pickRunningTarget(placeHolder: string, icon: string): Promise<RunningTarget | undefined> {
        this.reconcileTracked();
        const targets = this.getRunningTargets();

        if (targets.length === 0) {
            void vscode.window.showInformationMessage(vscode.l10n.t('There are no npm tasks currently running.'));
            return undefined;
        }

        if (targets.length === 1) {
            return targets[0];
        }

        const items: TaskQuickPickItem[] = targets.map(target => {
            const scope = getScopeLabel(target.task);
            const descriptionParts: string[] = [];
            if (scope) {
                descriptionParts.push(scope);
            }
            if (target.kind === 'debug') {
                descriptionParts.push(vscode.l10n.t('Debug mode'));
            }
            return {
                label: target.kind === 'debug' ? vscode.l10n.t('{0} (Debug)', getTaskLabel(target.task)) : getTaskLabel(target.task),
                description: descriptionParts.length > 0 ? descriptionParts.join(' · ') : undefined,
                detail: getTaskDetail(target.task),
                iconPath: new vscode.ThemeIcon(target.kind === 'debug' ? 'debug-alt' : icon),
                target
            };
        });

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder,
            matchOnDescription: true,
            matchOnDetail: true
        });
        return picked?.target;
    }
}

// -------------------------------------------------------------------------
// 工具函数
// -------------------------------------------------------------------------

function showNoTasksWarning(): void {
    void vscode.window.showWarningMessage(vscode.l10n.t("No npm tasks found. Make sure the current workspace's package.json defines scripts."));
}

function isNpmTask(task: vscode.Task): boolean {
    return task.definition?.type === 'npm';
}

function getTaskLabel(task: vscode.Task): string {
    return task.source ? `${task.source}: ${task.name}` : task.name;
}

function getScopeLabel(task: vscode.Task): string {
    if (task.scope && typeof task.scope === 'object' && 'name' in task.scope) {
        return (task.scope as vscode.WorkspaceFolder).name;
    }
    return '';
}

function getWorkspaceFolder(task: vscode.Task): vscode.WorkspaceFolder | undefined {
    if (task.scope && typeof task.scope === 'object' && 'uri' in task.scope) {
        return task.scope as vscode.WorkspaceFolder;
    }
    return vscode.workspace.workspaceFolders?.[0];
}

function getScript(task: vscode.Task): string | undefined {
    const definition = task.definition as { script?: unknown } | undefined;
    return typeof definition?.script === 'string' ? definition.script : undefined;
}

function getDefinitionPath(task: vscode.Task): string | undefined {
    const definition = task.definition as { path?: unknown } | undefined;
    return typeof definition?.path === 'string' && definition.path.length > 0 ? definition.path : undefined;
}

/** 与 VS Code 原版任务列表保持一致：优先展示内置 npm 提供器提供的脚本内容（task.detail） */
function getTaskDetail(task: vscode.Task): string | undefined {
    if (typeof task.detail === 'string' && task.detail.length > 0) {
        return task.detail;
    }
    return getTaskCommand(task);
}

function getTaskCommand(task: vscode.Task): string | undefined {
    // 直接复用 VS Code 内置任务提供器构造的 ShellExecution，
    // 这样 pnpm / yarn / node / vp 等运行器以及 --silent 等参数都与普通任务完全一致
    const execution = task.execution as unknown as {
        commandLine?: unknown;
        command?: unknown;
        args?: unknown;
    } | undefined;
    if (!execution) {
        return undefined;
    }

    if (typeof execution.commandLine === 'string' && execution.commandLine.length > 0) {
        return execution.commandLine;
    }

    const command = getShellValue(execution.command);
    if (!command) {
        return undefined;
    }

    const args = Array.isArray(execution.args)
        ? execution.args.map(getShellValue).filter((value): value is string => value !== undefined)
        : [];

    return [command, ...args].join(' ');
}

function getShellValue(value: unknown): string | undefined {
    if (typeof value === 'string') {
        return value;
    }
    if (value && typeof value === 'object') {
        const raw = (value as { value?: unknown }).value;
        if (typeof raw === 'string') {
            return raw;
        }
    }
    return undefined;
}

function getTaskKey(task: vscode.Task): string {
    return JSON.stringify([
        getWorkspaceFolder(task)?.uri.toString() ?? '',
        task.name,
        getScript(task) ?? '',
        getDefinitionPath(task) ?? ''
    ]);
}

function compareTasks(a: vscode.Task, b: vscode.Task): number {
    // 把内置的 install 任务排在用户脚本之后，启动时默认选中第一个脚本
    const aIsInstall = getScript(a) === 'install' ? 1 : 0;
    const bIsInstall = getScript(b) === 'install' ? 1 : 0;
    return getScopeLabel(a).localeCompare(getScopeLabel(b)) || aIsInstall - bIsInstall || getTaskLabel(a).localeCompare(getTaskLabel(b));
}

function isRootDebugTerminalSession(session: vscode.DebugSession): boolean {
    return !session.parentSession && session.type === 'node-terminal';
}

function getSessionCwd(session: vscode.DebugSession): string | undefined {
    const configuration = session.configuration as { cwd?: unknown } | undefined;
    return typeof configuration?.cwd === 'string' ? configuration.cwd : undefined;
}

function isJavascriptDebugTerminal(terminal: vscode.Terminal): boolean {
    if (terminal.name === DEBUG_TERMINAL_NAME) {
        return true;
    }
    const options = terminal.creationOptions as { name?: unknown } | undefined;
    return options?.name === DEBUG_TERMINAL_NAME;
}

function getTerminalCwd(terminal: vscode.Terminal): string | undefined {
    const options = terminal.creationOptions as { cwd?: unknown } | undefined;
    return typeof options?.cwd === 'string' ? options.cwd : undefined;
}

function findExistingDebugTerminal(cwd: string): vscode.Terminal | undefined {
    const matches = vscode.window.terminals.filter(terminal => {
        if (!isJavascriptDebugTerminal(terminal)) {
            return false;
        }
        const terminalCwd = getTerminalCwd(terminal);
        return terminalCwd !== undefined && isSamePath(terminalCwd, cwd);
    });
    return matches[matches.length - 1];
}

function normalizeFsPath(fsPath: string): string {
    const resolved = path.resolve(fsPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(a: string, b: string): boolean {
    return normalizeFsPath(a) === normalizeFsPath(b);
}

function waitForEnd<K>(waitersMap: Map<K, Set<() => void>>, key: K, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;

        const finish = (ended: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);

            const waiters = waitersMap.get(key);
            if (waiters) {
                waiters.delete(onEnd);
                if (waiters.size === 0) {
                    waitersMap.delete(key);
                }
            }
            resolve(ended);
        };

        const onEnd = (): void => finish(true);
        timer = setTimeout(() => finish(false), timeoutMs);

        let waiters = waitersMap.get(key);
        if (!waiters) {
            waiters = new Set();
            waitersMap.set(key, waiters);
        }
        waiters.add(onEnd);
    });
}

function resolveWaiters<K>(waitersMap: Map<K, Set<() => void>>, key: K): void {
    const waiters = waitersMap.get(key);
    if (!waiters) {
        return;
    }
    waitersMap.delete(key);
    for (const notify of waiters) {
        notify();
    }
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}