const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const EXTENSION_PATH = path.join(__dirname, '..', 'out', 'extension.js');
const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
        return globalThis.__fakeVscode;
    }
    return originalLoad.call(this, request, parent, isMain);
};

function createTask(name, options = {}) {
    const { script = name, type = 'npm', source = 'npm', scopeName = 'fixture' } = options;
    return {
        name,
        source,
        definition: { type, script },
        scope: scopeName === undefined ? undefined : { name: scopeName, uri: { fsPath: `/tmp/${scopeName}` } }
    };
}

function createHarness(options = {}) {
    const commands = new Map();
    const contextValues = new Map();
    const messages = { info: [], warning: [], error: [] };
    const startListeners = new Set();
    const endListeners = new Set();
    const taskExecutions = [];
    const terminated = [];
    let visibleTasks = options.tasks ?? [];
    let pickHandler = options.onPick ?? (() => undefined);
    let terminateMode = options.terminateMode ?? 'immediate';
    let fetchCalls = [];

    const api = {
        tasks: {
            taskExecutions,
            async fetchTasks(filter) {
                fetchCalls.push(filter);
                return visibleTasks;
            },
            async executeTask(task) {
                const execution = createExecution(task);
                taskExecutions.push(execution);
                for (const listener of [...startListeners]) {
                    listener({ execution });
                }
                return execution;
            },
            onDidStartTask(listener) {
                startListeners.add(listener);
                return { dispose: () => startListeners.delete(listener) };
            },
            onDidEndTask(listener) {
                endListeners.add(listener);
                return { dispose: () => endListeners.delete(listener) };
            }
        },
        commands: {
            registerCommand(id, handler) {
                commands.set(id, handler);
                return { dispose: () => commands.delete(id) };
            },
            async executeCommand(id, ...args) {
                if (id === 'setContext') {
                    contextValues.set(args[0], args[1]);
                    return undefined;
                }
                const handler = commands.get(id);
                return handler ? handler(...args) : undefined;
            }
        },
        window: {
            async showQuickPick(items, pickOptions) {
                return pickHandler(items, pickOptions);
            },
            showInformationMessage(message) {
                messages.info.push(message);
                return Promise.resolve(undefined);
            },
            showWarningMessage(message) {
                messages.warning.push(message);
                return Promise.resolve(undefined);
            },
            showErrorMessage(message) {
                messages.error.push(message);
                return Promise.resolve(undefined);
            }
        },
        ThemeIcon: class ThemeIcon {
            constructor(id) {
                this.id = id;
            }
        }
    };

    function createExecution(task) {
        const execution = {
            task,
            terminate() {
                if (terminated.includes(execution)) {
                    return;
                }
                terminated.push(execution);
                if (terminateMode === 'never') {
                    return;
                }
                const finish = () => {
                    const index = taskExecutions.indexOf(execution);
                    if (index >= 0) {
                        taskExecutions.splice(index, 1);
                    }
                    for (const listener of [...endListeners]) {
                        listener({ execution });
                    }
                };
                if (terminateMode === 'async') {
                    setTimeout(finish, 5);
                } else {
                    finish();
                }
            }
        };
        return execution;
    }

    for (const task of options.initialTasks ?? []) {
        taskExecutions.push(createExecution(task));
    }

    globalThis.__fakeVscode = api;
    delete require.cache[require.resolve(EXTENSION_PATH)];
    const extension = require(EXTENSION_PATH);
    const subscriptions = [];
    extension.activate({ subscriptions });

    return {
        api,
        extension,
        commands,
        contextValues,
        messages,
        taskExecutions,
        terminated,
        subscriptions,
        get fetchCalls() {
            return fetchCalls;
        },
        setTasks(tasks) {
            visibleTasks = tasks;
        },
        setPickHandler(handler) {
            pickHandler = handler;
        },
        setTerminateMode(mode) {
            terminateMode = mode;
        },
        isRunning() {
            return contextValues.get('nodeTaskRunner.running');
        },
        async runCommand(id) {
            const handler = commands.get(id);
            assert.ok(handler, `command ${id} should be registered`);
            await handler();
        },
        /** 模拟用户从命令面板或其他入口直接启动 npm 任务 */
        externalStart(task) {
            const execution = createExecution(task);
            taskExecutions.push(execution);
            for (const listener of [...startListeners]) {
                listener({ execution });
            }
            return execution;
        },
        externalEnd(execution) {
            const index = taskExecutions.indexOf(execution);
            if (index >= 0) {
                taskExecutions.splice(index, 1);
            }
            for (const listener of [...endListeners]) {
                listener({ execution });
            }
        },
        dispose() {
            for (const subscription of subscriptions) {
                subscription.dispose();
            }
        }
    };
}

test('激活时同步已有运行中的 npm 任务并设置上下文', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task], initialTasks: [task] });

    assert.equal(harness.isRunning(), true);
    assert.equal(harness.taskExecutions.length, 1);

    await harness.runCommand('nodeTaskRunner.stop');
    assert.equal(harness.taskExecutions.length, 0);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('空闲时上下文为 false', () => {
    const harness = createHarness({ tasks: [createTask('dev')] });
    assert.equal(harness.isRunning(), false);
    harness.dispose();
});

test('空闲时上下文为 false，启动单个 npm 任务后变为 true', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task] });

    assert.equal(harness.isRunning(), false);
    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, task);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('fetchTasks 使用 type=npm 过滤器，且会过滤掉非 npm 任务', async () => {
    const npmTask = createTask('dev');
    const shellTask = createTask('lint', { type: 'shell', source: 'Workspace' });
    const harness = createHarness({ tasks: [shellTask, npmTask] });

    await harness.runCommand('nodeTaskRunner.start');
    assert.deepEqual(harness.fetchCalls, [{ type: 'npm' }]);
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, npmTask);

    harness.dispose();
});

test('存在多个 npm 任务时弹出选择器并启动选中项', async () => {
    const dev = createTask('dev');
    const build = createTask('build');
    const harness = createHarness({
        tasks: [build, dev],
        onPick: items => items.find(item => item.label.includes('build'))
    });

    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, build);

    harness.dispose();
});

test('没有 npm 任务时给出警告且不执行任何任务', async () => {
    const harness = createHarness({ tasks: [] });
    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.taskExecutions.length, 0);
    assert.equal(harness.messages.warning.length, 1);
    assert.match(harness.messages.warning[0], /未找到 npm 任务/);
    harness.dispose();
});

test('启动后终止：任务被终止且上下文恢复为 false', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task] });

    await harness.runCommand('nodeTaskRunner.start');
    const execution = harness.taskExecutions[0];

    await harness.runCommand('nodeTaskRunner.stop');
    assert.ok(harness.terminated.includes(execution));
    assert.equal(harness.taskExecutions.length, 0);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('重启：先终止旧实例，再用同一任务定义启动新实例', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task], terminateMode: 'async' });

    await harness.runCommand('nodeTaskRunner.start');
    const first = harness.taskExecutions[0];

    await harness.runCommand('nodeTaskRunner.restart');
    assert.ok(harness.terminated.includes(first));
    assert.equal(harness.taskExecutions.length, 1);
    assert.notEqual(harness.taskExecutions[0], first);
    assert.equal(harness.taskExecutions[0].task, task);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('重启时任务同步结束（terminate 立即触发 onDidEndTask）也能正确重启', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task], terminateMode: 'immediate' });

    await harness.runCommand('nodeTaskRunner.start');
    const first = harness.taskExecutions[0];

    await harness.runCommand('nodeTaskRunner.restart');
    assert.ok(harness.terminated.includes(first));
    assert.equal(harness.taskExecutions.length, 1);
    assert.notEqual(harness.taskExecutions[0], first);

    harness.dispose();
});

test('通过命令面板等外部入口启动的任务同样会被跟踪并可终止', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task] });

    const execution = harness.externalStart(task);
    assert.equal(harness.isRunning(), true);

    await harness.runCommand('nodeTaskRunner.stop');
    assert.ok(harness.terminated.includes(execution));
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('任务自行结束时上下文自动恢复为 false', () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task] });

    const execution = harness.externalStart(task);
    assert.equal(harness.isRunning(), true);
    harness.externalEnd(execution);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('空闲时终止或重启只提示信息，不抛错', async () => {
    const harness = createHarness({ tasks: [createTask('dev')] });

    await harness.runCommand('nodeTaskRunner.stop');
    await harness.runCommand('nodeTaskRunner.restart');

    assert.equal(harness.messages.info.length, 2);
    assert.match(harness.messages.info[0], /没有正在运行/);
    assert.equal(harness.taskExecutions.length, 0);

    harness.dispose();
});

test('同时运行多个 npm 任务时通过选择器决定终止哪一个', async () => {
    const dev = createTask('dev');
    const mock = createTask('mock');
    const harness = createHarness({
        onPick: items => items.find(item => item.label.includes('mock'))
    });

    const devExecution = harness.externalStart(dev);
    const mockExecution = harness.externalStart(mock);

    await harness.runCommand('nodeTaskRunner.stop');
    assert.ok(harness.terminated.includes(mockExecution));
    assert.ok(!harness.terminated.includes(devExecution));
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('执行状态与真实列表校准：漏掉 start 事件的任务仍能被终止', async () => {
    const task = createTask('dev');
    const harness = createHarness({ tasks: [task] });

    // 直接塞入执行列表，不触发 onDidStartTask
    const execution = {
        task,
        terminate() {
            const index = harness.taskExecutions.indexOf(execution);
            if (index >= 0) {
                harness.taskExecutions.splice(index, 1);
            }
            harness.externalEnd(execution);
        }
    };
    harness.taskExecutions.push(execution);

    await harness.runCommand('nodeTaskRunner.stop');
    assert.equal(harness.taskExecutions.length, 0);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});