const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const LOG_FILE = process.env.NODE_TASK_RUNNER_TEST_LOG || path.join(os.tmpdir(), 'node-task-runner-it.log');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(message) {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
}

function assert(condition, message) {
    if (!condition) {
        throw new Error(`断言失败：${message}`);
    }
}

async function waitFor(predicate, timeoutMs, description) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            return;
        }
        await delay(100);
    }
    throw new Error(`等待超时：${description}`);
}

function describeSession(session) {
    return JSON.stringify({
        id: session.id,
        name: session.name,
        type: session.type,
        parent: session.parentSession?.id
    });
}

exports.run = async function () {
    fs.writeFileSync(LOG_FILE, '');

    const activeRootSessions = new Set();
    const endedRootSessionIds = new Set();
    const startedTaskIds = new Set();

    const taskStartDisposable = vscode.tasks.onDidStartTask(event => {
        startedTaskIds.add(event.execution.task.name);
        log(`task start ${event.execution.task.name}`);
    });
    const taskEndDisposable = vscode.tasks.onDidEndTask(event => {
        log(`task end   ${event.execution.task.name}`);
    });
    const debugStartDisposable = vscode.debug.onDidStartDebugSession(session => {
        log(`debug start ${describeSession(session)}`);
        if (!session.parentSession && session.type === 'node-terminal') {
            activeRootSessions.add(session);
        }
    });
    const debugEndDisposable = vscode.debug.onDidTerminateDebugSession(session => {
        log(`debug end   ${describeSession(session)}`);
        if (activeRootSessions.delete(session)) {
            endedRootSessionIds.add(session.id);
        }
    });
    const terminalOpenDisposable = vscode.window.onDidOpenTerminal(terminal => {
        log(`terminal open ${terminal.name}`);
    });
    const terminalCloseDisposable = vscode.window.onDidCloseTerminal(terminal => {
        log(`terminal close ${terminal.name}`);
    });

    const jsDebugTerminals = () => vscode.window.terminals.filter(terminal => terminal.name === 'JavaScript Debug Terminal');
    const serveExecutions = () => vscode.tasks.taskExecutions.filter(execution => execution.task.name === 'serve' || execution.task.name.includes('serve'));

    try {
        const folder = vscode.workspace.workspaceFolders[0];
        assert(folder && path.basename(folder.uri.fsPath) === 'fixture', '工作区应打开 test/fixture');

        // 1. 配置默认任务（QuickPick 接受默认第一项：serve）
        log('=== 步骤 1：配置默认任务 ===');
        const configurePromise = vscode.commands.executeCommand('nodeTaskRunner.configure');
        await delay(800);
        await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
        await configurePromise;
        await delay(300);
        log('配置完成');

        // 2. 启动普通任务
        log('=== 步骤 2：启动普通 npm 任务 ===');
        await vscode.commands.executeCommand('nodeTaskRunner.start');
        await waitFor(() => serveExecutions().length === 1, 15000, '普通任务 serve 启动');
        const firstExecution = serveExecutions()[0];
        await delay(1000);
        assert(serveExecutions().length === 1, '启动后应只有一个 serve 任务运行');
        log('普通任务已启动');

        // 3. 重启普通任务
        log('=== 步骤 3：重启普通 npm 任务 ===');
        await vscode.commands.executeCommand('nodeTaskRunner.restart');
        await waitFor(() => {
            const executions = serveExecutions();
            return executions.length === 1 && executions[0] !== firstExecution;
        }, 15000, '普通任务 serve 重启');
        const secondExecution = serveExecutions()[0];
        await delay(1000);
        assert(serveExecutions().some(execution => execution === secondExecution), '重启后新的 serve 任务应保持运行');
        log('普通任务已重启');

        // 4. 终止普通任务
        log('=== 步骤 4：终止普通 npm 任务 ===');
        await vscode.commands.executeCommand('nodeTaskRunner.stop');
        await waitFor(() => serveExecutions().length === 0, 15000, '普通任务 serve 终止');
        await delay(500);
        log('普通任务已终止');

        // 5. 调试模式启动：使用内置 JavaScript 调试终端运行 npm run serve
        log('=== 步骤 5：调试模式启动（JavaScript 调试终端）===');
        await vscode.commands.executeCommand('nodeTaskRunner.debug');
        await waitFor(() => activeRootSessions.size === 1, 20000, '调试终端中的根调试会话启动');
        await waitFor(() => jsDebugTerminals().length === 1, 5000, 'JavaScript 调试终端打开');
        const firstRootSession = [...activeRootSessions][0];
        await delay(1500);
        assert(activeRootSessions.has(firstRootSession), '调试模式下 serve 进程应持续运行');
        const debugTerminal = jsDebugTerminals()[0];
        log(`调试模式已启动 root=${firstRootSession.id} terminal=${debugTerminal.name} cwd=${JSON.stringify(debugTerminal.creationOptions?.cwd ?? '')}`);

        // 6. 调试模式重启
        log('=== 步骤 6：调试模式重启 ===');
        await vscode.commands.executeCommand('nodeTaskRunner.restart');
        await waitFor(() => {
            const roots = [...activeRootSessions];
            return roots.length === 1 && roots[0].id !== firstRootSession.id;
        }, 20000, '调试模式重启后新的根调试会话启动');
        await waitFor(() => jsDebugTerminals().length === 1, 5000, '重启后只有一个 JavaScript 调试终端');
        const secondRootSession = [...activeRootSessions][0];
        await delay(1500);
        assert(activeRootSessions.has(secondRootSession), '重启后调试进程应持续运行');
        assert(endedRootSessionIds.has(firstRootSession.id), '旧调试会话应已终止');
        assert(jsDebugTerminals()[0] !== debugTerminal, '重启后应为新的调试终端');
        log(`调试模式已重启 root=${secondRootSession.id}`);

        // 7. 调试模式终止
        log('=== 步骤 7：调试模式终止 ===');
        await vscode.commands.executeCommand('nodeTaskRunner.stop');
        await waitFor(() => activeRootSessions.size === 0, 15000, '调试模式终止后根调试会话结束');
        await waitFor(() => jsDebugTerminals().length === 0, 5000, '调试模式终止后 JavaScript 调试终端关闭');
        await delay(500);
        log('调试模式已终止');

        log('ALL STEPS PASSED');
    } finally {
        log('integration test finished');
        taskStartDisposable.dispose();
        taskEndDisposable.dispose();
        debugStartDisposable.dispose();
        debugEndDisposable.dispose();
        terminalOpenDisposable.dispose();
        terminalCloseDisposable.dispose();
    }
};