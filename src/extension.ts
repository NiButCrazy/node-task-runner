import * as vscode from 'vscode';

/** 上下文键：当前工作区是否有正在运行的 npm 任务（含正在重启中的任务） */
const CONTEXT_RUNNING = 'nodeTaskRunner.running';

/** 等待被终止的任务真正结束的最长时间 */
const TERMINATE_TIMEOUT_MS = 5000;

interface TaskQuickPickItem extends vscode.QuickPickItem {
    task?: vscode.Task;
    execution?: vscode.TaskExecution;
}

export function activate(context: vscode.ExtensionContext): void {
    const controller = new NpmTaskController();
    context.subscriptions.push(controller);
}

export function deactivate(): void {
    // 清理工作由 subscriptions 中的 controller.dispose 完成
}

class NpmTaskController implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];

    /** 当前正在运行的 npm 任务执行实例 */
    private readonly tracked = new Set<vscode.TaskExecution>();

    /** 正在执行「终止 + 重新启动」流程的实例 */
    private readonly restarting = new Set<vscode.TaskExecution>();

    /** 等待指定任务结束的回调（key 为被等待的执行实例） */
    private readonly endWaiters = new Map<vscode.TaskExecution, Set<() => void>>();

    constructor() {
        // 插件激活时可能已经有 npm 任务在运行（例如被外部或之前启动的），先同步一次状态
        for (const execution of vscode.tasks.taskExecutions) {
            if (isNpmTask(execution.task)) {
                this.tracked.add(execution);
            }
        }

        this.disposables.push(
            vscode.tasks.onDidStartTask(event => this.handleTaskStart(event.execution)),
            vscode.tasks.onDidEndTask(event => this.handleTaskEnd(event.execution)),
            vscode.commands.registerCommand('nodeTaskRunner.start', () => this.start()),
            vscode.commands.registerCommand('nodeTaskRunner.stop', () => this.stop()),
            vscode.commands.registerCommand('nodeTaskRunner.restart', () => this.restart())
        );

        this.updateContext();
    }

    dispose(): void {
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables.length = 0;
    }

    // ---------------------------------------------------------------------
    // 任务状态跟踪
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

        const waiters = this.endWaiters.get(execution);
        if (waiters) {
            this.endWaiters.delete(execution);
            for (const notify of waiters) {
                notify();
            }
        }

        this.updateContext();
    }

    /** 使用 VS Code 当前真实的执行列表校准本地记录，避免状态残留 */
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
        const running = this.tracked.size > 0 || this.restarting.size > 0;
        void vscode.commands.executeCommand('setContext', CONTEXT_RUNNING, running);
    }

    private getRunningExecutions(): vscode.TaskExecution[] {
        return vscode.tasks.taskExecutions
            .filter(execution => isNpmTask(execution.task))
            .sort((a, b) => compareTasks(a.task, b.task));
    }

    /** 等待某个执行实例结束；超时返回 false */
    private waitForTaskEnd(execution: vscode.TaskExecution, timeoutMs: number): Promise<boolean> {
        return new Promise<boolean>(resolve => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout>;

            const finish = (ended: boolean): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);

                const waiters = this.endWaiters.get(execution);
                if (waiters) {
                    waiters.delete(onEnd);
                    if (waiters.size === 0) {
                        this.endWaiters.delete(execution);
                    }
                }
                resolve(ended);
            };

            const onEnd = (): void => finish(true);
            timer = setTimeout(() => finish(false), timeoutMs);

            let waiters = this.endWaiters.get(execution);
            if (!waiters) {
                waiters = new Set();
                this.endWaiters.set(execution, waiters);
            }
            waiters.add(onEnd);
        });
    }

    // ---------------------------------------------------------------------
    // 命令实现
    // ---------------------------------------------------------------------

    /** 启动：列出内置 npm 任务并运行选中的一项 */
    private async start(): Promise<void> {
        const tasks = await this.getNpmTasks();
        if (tasks.length === 0) {
            void vscode.window.showWarningMessage('未找到 npm 任务，请确认当前工作区的 package.json 中定义了 scripts。');
            return;
        }

        const task = await this.pickTask(tasks);
        if (!task) {
            return;
        }

        try {
            await vscode.tasks.executeTask(task);
        } catch (error) {
            void vscode.window.showErrorMessage(`启动 npm 任务“${getTaskLabel(task)}”失败：${getErrorMessage(error)}`);
        }
    }

    /** 终止：终止正在运行的 npm 任务 */
    private async stop(): Promise<void> {
        if (this.restarting.size > 0) {
            void vscode.window.showInformationMessage('npm 任务正在重启中，请稍候…');
            return;
        }

        const execution = await this.pickRunningExecution('选择要终止的 npm 任务', 'debug-stop');
        if (!execution) {
            return;
        }

        try {
            execution.terminate();
        } catch (error) {
            void vscode.window.showErrorMessage(`终止 npm 任务“${getTaskLabel(execution.task)}”失败：${getErrorMessage(error)}`);
        }
    }

    /** 重启：先终止正在运行的 npm 任务，结束后以同一任务定义重新启动 */
    private async restart(): Promise<void> {
        if (this.restarting.size > 0) {
            void vscode.window.showInformationMessage('npm 任务正在重启中，请稍候…');
            return;
        }

        const execution = await this.pickRunningExecution('选择要重启的 npm 任务', 'debug-restart');
        if (!execution) {
            return;
        }

        await this.restartExecution(execution);
    }

    private async restartExecution(execution: vscode.TaskExecution): Promise<void> {
        const task = execution.task;
        this.restarting.add(execution);
        this.updateContext();

        try {
            // 在终止之前就注册等待，避免任务极快结束时错过 onDidEndTask 事件
            const ended = this.waitForTaskEnd(execution, TERMINATE_TIMEOUT_MS);

            let terminateError: unknown;
            try {
                execution.terminate();
            } catch (error) {
                terminateError = error;
            }

            const didEnd = await ended;
            if (!didEnd) {
                this.reconcileTracked();
                const detail = terminateError ? `（${getErrorMessage(terminateError)}）` : '';
                void vscode.window.showWarningMessage(`终止 npm 任务“${getTaskLabel(task)}”超时${detail}，已取消重启。`);
                return;
            }

            await vscode.tasks.executeTask(task);
        } catch (error) {
            void vscode.window.showErrorMessage(`重启 npm 任务“${getTaskLabel(task)}”失败：${getErrorMessage(error)}`);
        } finally {
            this.restarting.delete(execution);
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
            const key = `${getScopeLabel(task)}\u0000${task.name}\u0000${getScript(task) ?? ''}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            npmTasks.push(task);
        }

        return npmTasks.sort((a, b) => compareTasks(a, b));
    }

    private async pickTask(tasks: vscode.Task[]): Promise<vscode.Task | undefined> {
        if (tasks.length === 1) {
            return tasks[0];
        }

        const items: TaskQuickPickItem[] = tasks.map(task => ({
            label: getTaskLabel(task),
            description: getScopeLabel(task) || undefined,
            detail: getCommandHint(task),
            iconPath: new vscode.ThemeIcon('play'),
            task
        }));

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: '选择要启动的 npm 任务',
            matchOnDescription: true,
            matchOnDetail: true
        });
        return picked?.task;
    }

    private async pickRunningExecution(placeHolder: string, icon: string): Promise<vscode.TaskExecution | undefined> {
        this.reconcileTracked();
        const executions = this.getRunningExecutions();

        if (executions.length === 0) {
            void vscode.window.showInformationMessage('当前没有正在运行的 npm 任务。');
            return undefined;
        }

        if (executions.length === 1) {
            return executions[0];
        }

        const items: TaskQuickPickItem[] = executions.map(execution => {
            const task = execution.task;
            return {
                label: getTaskLabel(task),
                description: getScopeLabel(task) || undefined,
                detail: getCommandHint(task),
                iconPath: new vscode.ThemeIcon(icon),
                execution
            };
        });

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder,
            matchOnDescription: true,
            matchOnDetail: true
        });
        return picked?.execution;
    }
}

// -------------------------------------------------------------------------
// 工具函数
// -------------------------------------------------------------------------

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

function getScript(task: vscode.Task): string | undefined {
    const definition = task.definition as { script?: unknown } | undefined;
    return typeof definition?.script === 'string' ? definition.script : undefined;
}

function getCommandHint(task: vscode.Task): string | undefined {
    const script = getScript(task);
    if (!script) {
        return undefined;
    }
    // VS Code 内置的 npm 任务提供器会额外提供一个 install 任务，它实际执行的是 npm install
    return script === 'install' ? 'npm install' : `npm run ${script}`;
}

function compareTasks(a: vscode.Task, b: vscode.Task): number {
    // 把内置的 install 任务排在用户脚本之后，启动时默认选中第一个脚本
    const aIsInstall = getScript(a) === 'install' ? 1 : 0;
    const bIsInstall = getScript(b) === 'install' ? 1 : 0;
    return getScopeLabel(a).localeCompare(getScopeLabel(b)) || aIsInstall - bIsInstall || getTaskLabel(a).localeCompare(getTaskLabel(b));
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}