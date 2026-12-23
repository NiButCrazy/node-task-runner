const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const assert = require('node:assert/strict');

const LOG_FILE = process.env.NODE_TASK_RUNNER_TEST_LOG || path.join(os.tmpdir(), 'node-task-runner-it.log');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(message) {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
}

function runningNpmExecutions() {
    return vscode.tasks.taskExecutions.filter(execution => execution.task.definition?.type === 'npm');
}

async function withTimeout(description, promise, timeoutMs = 10000) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`命令执行超时：${description}`)), timeoutMs);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function waitFor(description, predicate, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            log(`waitFor ok: ${description}`);
            return;
        }
        await delay(100);
    }
    throw new Error(`等待超时：${description}`);
}

exports.run = async function () {
    fs.writeFileSync(LOG_FILE, '');
    log('integration test started');

    vscode.tasks.onDidStartTaskProcess(event => {
        if (event.execution.task.definition?.type === 'npm') {
            log(`onDidStartTaskProcess: ${event.execution.task.name} pid=${event.processId}`);
        }
    });
    vscode.tasks.onDidEndTaskProcess(event => {
        if (event.execution.task.definition?.type === 'npm') {
            log(`onDidEndTaskProcess: ${event.execution.task.name} exitCode=${event.exitCode}`);
        }
    });

    const extension = vscode.extensions.getExtension('NiButCrazy.node-task-runner');
    assert.ok(extension, '应能获取到开发中的扩展');
    await extension.activate();

    const tasks = await vscode.tasks.fetchTasks({ type: 'npm' });
    log('fetchTasks => ' + JSON.stringify(tasks.map(task => ({
        name: task.name,
        source: task.source,
        definition: task.definition
    }))));
    assert.ok(tasks.some(task => task.name === 'serve'), '应能通过内置 npm 任务提供器获取到 serve 任务');

    // start 会弹出 npm 任务选择器；我们的排序把用户脚本放在内置 install 任务之前，直接回车即可选中 serve
    const startPromise = vscode.commands.executeCommand('nodeTaskRunner.start');
    await delay(800);
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await withTimeout('start', startPromise);
    await waitFor('npm 任务启动', () => runningNpmExecutions().length === 1);
    const first = runningNpmExecutions()[0];
    assert.equal(first.task.name, 'serve');

    await delay(1000);
    assert.equal(runningNpmExecutions().length, 1, '任务应持续运行');

    await withTimeout('restart', vscode.commands.executeCommand('nodeTaskRunner.restart'));
    await waitFor('npm 任务重启', () => {
        const current = runningNpmExecutions();
        return current.length === 1 && current[0] !== first;
    });
    assert.equal(runningNpmExecutions()[0].task.name, 'serve');

    await delay(1000);
    assert.equal(runningNpmExecutions().length, 1, '重启后任务应持续运行');

    await withTimeout('stop', vscode.commands.executeCommand('nodeTaskRunner.stop'));
    await waitFor('npm 任务终止', () => runningNpmExecutions().length === 0);

    log('integration test passed');
    console.log('真实 VS Code 集成测试全部通过');
};