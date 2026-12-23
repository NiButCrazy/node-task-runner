const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const EXTENSION_PATH = path.join(__dirname, '..', 'out', 'extension.js');
const EN_BUNDLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'l10n', 'bundle.l10n.json'), 'utf8'));
const ZH_BUNDLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8'));
const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
        return globalThis.__fakeVscode;
    }
    return originalLoad.call(this, request, parent, isMain);
};

function createTask(name, options = {}) {
    const { script = name, type = 'npm', source = 'npm', scopeName = 'fixture', definitionPath, detail } = options;
    const definition = { type, script };
    if (definitionPath) {
        definition.path = definitionPath;
    }
    const defaultArgs = script === 'install' ? ['install'] : ['run', script];
    const execution = 'execution' in options
        ? options.execution
        : { command: options.command ?? 'npm', args: options.args ?? defaultArgs };
    return {
        name,
        source,
        detail,
        definition,
        execution,
        scope: scopeName === undefined ? undefined : {
            name: scopeName,
            uri: {
                fsPath: `/tmp/${scopeName}`,
                toString: () => `file:///tmp/${scopeName}`
            }
        }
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
    const workspaceStateData = new Map(Object.entries(options.workspaceState ?? {}));
    const pickCalls = [];
    let visibleTasks = options.tasks ?? [];
    let pickHandler = options.onPick ?? (() => undefined);
    let terminateMode = options.terminateMode ?? 'immediate';
    let fetchCalls = [];

    // 终端与调试会话模拟（JavaScript 调试终端）
    const fakeTerminals = [];
    const terminalOpenListeners = new Set();
    const terminalCloseListeners = new Set();
    const debugSessions = [];
    const terminatedDebugSessions = new Set();
    const terminalSessions = new Map();
    const debugTerminalCalls = [];
    const debugStopCalls = [];
    const debugStartListeners = new Set();
    const debugTerminateListeners = new Set();
    const workspaceConfigListeners = new Set();
    const workspaceFolderListeners = new Set();
    const fileWatcherListeners = { create: new Set(), change: new Set(), delete: new Set() };
    let debugTerminalMode = options.debugTerminalMode ?? 'normal';
    let nextDebugId = 1;
    let nextTerminalId = 1;

    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

    const workspaceFolders = options.folders ?? [{
        name: 'fixture',
        uri: { fsPath: '/tmp/fixture', toString: () => 'file:///tmp/fixture' }
    }];

    function terminateSession(session) {
        const index = debugSessions.indexOf(session);
        if (index >= 0) {
            debugSessions.splice(index, 1);
        }
        terminatedDebugSessions.add(session.id);
        for (const [terminal, active] of [...terminalSessions.entries()]) {
            if (active === session) {
                terminalSessions.delete(terminal);
            }
        }
        for (const listener of [...debugTerminateListeners]) {
            listener(session);
        }
    }

    function createDebugTerminal(cwd) {
        const terminal = {
            id: `terminal-${nextTerminalId++}`,
            name: 'JavaScript Debug Terminal',
            creationOptions: { name: 'JavaScript Debug Terminal', cwd, isTransient: true },
            disposed: false,
            dispose() {
                if (terminal.disposed) {
                    return;
                }
                terminal.disposed = true;
                const index = fakeTerminals.indexOf(terminal);
                if (index >= 0) {
                    fakeTerminals.splice(index, 1);
                }
                for (const listener of [...terminalCloseListeners]) {
                    listener(terminal);
                }
                const session = terminalSessions.get(terminal);
                if (session) {
                    terminateSession(session);
                }
            }
        };
        return terminal;
    }

    function startRootSession(terminal, cwd) {
        if (terminal.disposed) {
            return undefined;
        }
        const session = {
            id: `debug-${nextDebugId++}`,
            name: 'Node.js Process',
            type: 'node-terminal',
            configuration: { cwd },
            parentSession: undefined
        };
        debugSessions.push(session);
        terminalSessions.set(terminal, session);
        for (const listener of [...debugStartListeners]) {
            listener(session);
        }
        return session;
    }

    const debugApi = {
        activeDebugSession: undefined,
        async stopDebugging(session) {
            debugStopCalls.push(session);
            terminateSession(session);
        },
        onDidStartDebugSession(listener) {
            debugStartListeners.add(listener);
            return { dispose: () => debugStartListeners.delete(listener) };
        },
        onDidTerminateDebugSession(listener) {
            debugTerminateListeners.add(listener);
            return { dispose: () => debugTerminateListeners.delete(listener) };
        }
    };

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
        debug: debugApi,
        workspace: {
            workspaceFolders,
            getConfiguration() {
                return { get: () => false };
            },
            createFileSystemWatcher() {
                return {
                    onDidCreate(listener) {
                        fileWatcherListeners.create.add(listener);
                        return { dispose: () => fileWatcherListeners.create.delete(listener) };
                    },
                    onDidChange(listener) {
                        fileWatcherListeners.change.add(listener);
                        return { dispose: () => fileWatcherListeners.change.delete(listener) };
                    },
                    onDidDelete(listener) {
                        fileWatcherListeners.delete.add(listener);
                        return { dispose: () => fileWatcherListeners.delete.delete(listener) };
                    },
                    dispose() {}
                };
            },
            onDidChangeConfiguration(listener) {
                workspaceConfigListeners.add(listener);
                return { dispose: () => workspaceConfigListeners.delete(listener) };
            },
            onDidChangeWorkspaceFolders(listener) {
                workspaceFolderListeners.add(listener);
                return { dispose: () => workspaceFolderListeners.delete(listener) };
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
                if (id === 'extension.js-debug.createDebuggerTerminal') {
                    const [command, folder, terminalOptions] = args;
                    const cwd = terminalOptions?.cwd;
                    debugTerminalCalls.push({ command, folder, cwd });
                    if (debugTerminalMode === 'fail') {
                        throw new Error('JavaScript 调试终端不可用');
                    }
                    let terminal = fakeTerminals.find(candidate =>
                        candidate.name === 'JavaScript Debug Terminal' &&
                        candidate.creationOptions.cwd === cwd &&
                        !terminalSessions.has(candidate)
                    );
                    if (!terminal) {
                        terminal = createDebugTerminal(cwd);
                        fakeTerminals.push(terminal);
                        for (const listener of [...terminalOpenListeners]) {
                            listener(terminal);
                        }
                    }
                    startRootSession(terminal, folder?.uri?.fsPath ?? cwd);
                    return undefined;
                }
                const handler = commands.get(id);
                return handler ? handler(...args) : undefined;
            }
        },
        window: {
            get terminals() {
                return fakeTerminals;
            },
            onDidOpenTerminal(listener) {
                terminalOpenListeners.add(listener);
                return { dispose: () => terminalOpenListeners.delete(listener) };
            },
            onDidCloseTerminal(listener) {
                terminalCloseListeners.add(listener);
                return { dispose: () => terminalCloseListeners.delete(listener) };
            },
            async showQuickPick(items, pickOptions) {
                pickCalls.push({ items, options: pickOptions });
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
        },
        l10n: {
            t(message, ...args) {
                const bundle = options.locale === 'zh-cn' ? ZH_BUNDLE : EN_BUNDLE;
                let result = bundle[message] ?? message;
                if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
                    for (const [key, value] of Object.entries(args[0])) {
                        result = result.split(`{${key}}`).join(String(value));
                    }
                } else {
                    args.forEach((value, index) => {
                        result = result.split(`{${index}}`).join(String(value));
                    });
                }
                return result;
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

    const workspaceState = {
        get(key, defaultValue) {
            return workspaceStateData.has(key) ? workspaceStateData.get(key) : defaultValue;
        },
        async update(key, value) {
            if (value === undefined) {
                workspaceStateData.delete(key);
            } else {
                workspaceStateData.set(key, value);
            }
        }
    };

    globalThis.__fakeVscode = api;
    delete require.cache[require.resolve(EXTENSION_PATH)];
    const extension = require(EXTENSION_PATH);
    const subscriptions = [];
    extension.activate({ subscriptions, workspaceState });

    return {
        api,
        extension,
        commands,
        contextValues,
        messages,
        taskExecutions,
        terminated,
        subscriptions,
        pickCalls,
        debugSessions,
        terminatedDebugSessions,
        debugTerminalCalls,
        debugStopCalls,
        workspaceStateData,
        get terminals() {
            return fakeTerminals;
        },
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
        setDebugTerminalMode(mode) {
            debugTerminalMode = mode;
        },
        isRunning() {
            return contextValues.get('nodeTaskRunner.running');
        },
        hasTasks() {
            return contextValues.get('nodeTaskRunner.hasTasks');
        },
        async waitForHasTasksRefresh() {
            await wait(5);
        },
        async triggerPackageJsonChange(kind = 'change') {
            for (const listener of [...fileWatcherListeners[kind]]) {
                listener({ fsPath: '/tmp/fixture/package.json' });
            }
            await wait(260);
        },
        async triggerWorkspaceConfigChange(section) {
            for (const listener of [...workspaceConfigListeners]) {
                listener({ affectsConfiguration: value => value === section || value.startsWith(`${section}.`) });
            }
            await wait(260);
        },
        async triggerWorkspaceFoldersChange() {
            for (const listener of [...workspaceFolderListeners]) {
                listener({ added: [], removed: [] });
            }
            await wait(260);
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
        /** 模拟调试终端中的命令自然执行结束（终端保留） */
        endDebugSessionNaturally() {
            const session = debugSessions[debugSessions.length - 1];
            if (session) {
                terminateSession(session);
            }
        },
        /** 模拟其它来源（非本插件）的调试会话 */
        externalDebugSession(name = 'Other Debug') {
            const session = {
                id: `external-${nextDebugId++}`,
                name,
                type: 'node-terminal',
                configuration: { cwd: '/tmp/fixture' },
                parentSession: undefined
            };
            debugSessions.push(session);
            for (const listener of [...debugStartListeners]) {
                listener(session);
            }
            return session;
        },
        dispose() {
            for (const subscription of subscriptions) {
                subscription.dispose();
            }
        }
    };
}

/** 先执行「配置」命令选择指定任务，供后续启动 / 调试使用 */
async function configureTask(harness, labelPart) {
    harness.setPickHandler(items => items.find(item => item.label.includes(labelPart)));
    await harness.runCommand('nodeTaskRunner.configure');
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

test('默认隐藏按钮：没有 npm 任务时 hasTasks 为 false', async () => {
    const harness = createHarness({ tasks: [] });
    assert.equal(harness.hasTasks(), false);
    await harness.waitForHasTasksRefresh();
    assert.equal(harness.hasTasks(), false);
    harness.dispose();
});

test('检测到 npm 任务后 hasTasks 为 true', async () => {
    const harness = createHarness({ tasks: [createTask('dev')] });
    await harness.waitForHasTasksRefresh();
    assert.equal(harness.hasTasks(), true);
    harness.dispose();
});

test('只有非 npm 任务时 hasTasks 仍为 false', async () => {
    const shellTask = createTask('lint', { type: 'shell', source: 'Workspace' });
    const harness = createHarness({ tasks: [shellTask] });
    await harness.waitForHasTasksRefresh();
    assert.equal(harness.hasTasks(), false);
    harness.dispose();
});

test('package.json、配置或工作区变化后动态刷新按钮显隐', async () => {
    const harness = createHarness({ tasks: [] });
    await harness.waitForHasTasksRefresh();
    assert.equal(harness.hasTasks(), false);

    harness.setTasks([createTask('dev')]);
    await harness.triggerPackageJsonChange('create');
    assert.equal(harness.hasTasks(), true);

    harness.setTasks([]);
    await harness.triggerWorkspaceConfigChange('npm.exclude');
    assert.equal(harness.hasTasks(), false);

    harness.setTasks([createTask('dev')]);
    await harness.triggerWorkspaceFoldersChange();
    assert.equal(harness.hasTasks(), true);

    harness.dispose();
});

test('配置命令保存默认任务但不启动任务', async () => {
    const dev = createTask('dev');
    const build = createTask('build');
    const harness = createHarness({ tasks: [build, dev] });

    await configureTask(harness, 'build');
    assert.equal(harness.taskExecutions.length, 0);
    assert.equal(harness.isRunning(), false);
    assert.equal(harness.workspaceStateData.size, 1);
    assert.match(harness.messages.info[0], /Default npm task selected/);
    assert.match(harness.messages.info[0], /build/);

    harness.dispose();
});

test('启动按钮只启动配置所选任务，不再弹出选择器', async () => {
    const dev = createTask('dev');
    const build = createTask('build');
    const harness = createHarness({ tasks: [build, dev] });

    await configureTask(harness, 'build');
    const picksAfterConfigure = harness.pickCalls.length;

    harness.setPickHandler(() => {
        throw new Error('启动时不应再次弹出选择器');
    });
    await harness.runCommand('nodeTaskRunner.start');

    assert.equal(harness.pickCalls.length, picksAfterConfigure);
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, build);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('未配置默认任务时点击启动会先引导选择，选择后保存并启动', async () => {
    const dev = createTask('dev');
    const build = createTask('build');
    const harness = createHarness({
        tasks: [build, dev],
        onPick: items => items.find(item => item.label.includes('dev'))
    });

    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.pickCalls.length, 1);
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, dev);
    assert.equal(harness.workspaceStateData.size, 1);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('默认任务已不存在时提示并重新选择', async () => {
    const dev = createTask('dev');
    const harness = createHarness({
        tasks: [dev],
        workspaceState: { 'nodeTaskRunner.selectedTask': '["stale-key"]' }
    });
    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.messages.warning.length, 1);
    assert.match(harness.messages.warning[0], /no longer exists/);
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, dev);

    harness.dispose();
});

test('配置失效且用户取消选择时不执行任务', async () => {
    const harness = createHarness({
        tasks: [createTask('dev'), createTask('build')],
        workspaceState: { 'nodeTaskRunner.selectedTask': '["stale-key"]' },
        onPick: () => undefined
    });

    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.messages.warning.length, 1);
    assert.equal(harness.taskExecutions.length, 0);

    harness.dispose();
});

test('fetchTasks 使用 type=npm 过滤器，且会过滤掉非 npm 任务', async () => {
    const npmTask = createTask('dev');
    const shellTask = createTask('lint', { type: 'shell', source: 'Workspace' });
    const harness = createHarness({ tasks: [shellTask, npmTask] });

    await harness.runCommand('nodeTaskRunner.start');
    assert.ok(harness.fetchCalls.length >= 1);
    assert.ok(harness.fetchCalls.every(filter => filter.type === 'npm'));
    assert.equal(harness.taskExecutions.length, 1);
    assert.equal(harness.taskExecutions[0].task, npmTask);

    harness.dispose();
});

test('没有 npm 任务时给出警告且不执行任何任务', async () => {
    const harness = createHarness({ tasks: [] });
    await harness.runCommand('nodeTaskRunner.start');
    assert.equal(harness.taskExecutions.length, 0);
    assert.equal(harness.messages.warning.length, 1);
    assert.match(harness.messages.warning[0], /No npm tasks found/);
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
    await configureTask(harness, 'dev');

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
    assert.match(harness.messages.info[0], /no npm tasks currently running/);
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

test('调试命令通过 JavaScript 调试终端运行配置任务的正常命令', async () => {
    const serve = createTask('serve');
    const harness = createHarness({ tasks: [serve] });

    await configureTask(harness, 'serve');
    await harness.runCommand('nodeTaskRunner.debug');

    assert.equal(harness.taskExecutions.length, 0, '调试模式不应走普通任务执行');
    assert.equal(harness.debugTerminalCalls.length, 1);
    const call = harness.debugTerminalCalls[0];
    assert.equal(call.command, 'npm run serve');
    assert.equal(call.folder.name, 'fixture');
    assert.equal(call.cwd, '/tmp/fixture');

    assert.equal(harness.terminals.length, 1);
    assert.equal(harness.terminals[0].name, 'JavaScript Debug Terminal');
    assert.equal(harness.debugSessions.length, 1);
    assert.equal(harness.debugSessions[0].type, 'node-terminal');
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('未配置默认任务时点击调试会先引导选择再在调试终端运行', async () => {
    const dev = createTask('dev');
    const build = createTask('build');
    const harness = createHarness({
        tasks: [build, dev],
        onPick: items => items.find(item => item.label.includes('build'))
    });

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.pickCalls.length, 1);
    assert.equal(harness.debugTerminalCalls.length, 1);
    assert.equal(harness.debugTerminalCalls[0].command, 'npm run build');
    assert.equal(harness.debugSessions.length, 1);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('调试模式运行期间可以终止，调试终端被关闭且上下文恢复为 false', async () => {
    const harness = createHarness({ tasks: [createTask('serve')] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    const terminal = harness.terminals[0];

    await harness.runCommand('nodeTaskRunner.stop');
    assert.equal(terminal.disposed, true);
    assert.equal(harness.terminals.length, 0);
    assert.equal(harness.debugSessions.length, 0);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('调试模式运行期间重启：关闭旧调试终端并重新在调试终端运行', async () => {
    const harness = createHarness({ tasks: [createTask('serve')] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    const firstTerminal = harness.terminals[0];
    const firstSession = harness.debugSessions[0];

    await harness.runCommand('nodeTaskRunner.restart');
    assert.equal(firstTerminal.disposed, true);
    assert.ok(harness.terminatedDebugSessions.has(firstSession.id));
    assert.equal(harness.debugTerminalCalls.length, 2);
    assert.equal(harness.terminals.length, 1);
    assert.notEqual(harness.terminals[0], firstTerminal);
    assert.equal(harness.debugSessions.length, 1);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('调试终端中的命令自然结束后恢复空闲，并复用调试终端再次运行', async () => {
    const harness = createHarness({ tasks: [createTask('serve')] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    const terminal = harness.terminals[0];

    harness.endDebugSessionNaturally();
    assert.equal(harness.debugSessions.length, 0);
    assert.equal(harness.terminals.length, 1, '命令结束后调试终端应保留');
    assert.equal(harness.isRunning(), false);

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.debugTerminalCalls.length, 2);
    assert.equal(harness.terminals.length, 1, '应复用已有调试终端而不是新建');
    assert.equal(harness.terminals[0], terminal);
    assert.equal(harness.debugSessions.length, 1);
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('用户手动关闭调试终端后上下文恢复为 false', async () => {
    const harness = createHarness({ tasks: [createTask('serve')] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    harness.terminals[0].dispose();

    assert.equal(harness.terminals.length, 0);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('已有任务运行时不允许通过调试命令重复启动', async () => {
    const harness = createHarness({ tasks: [createTask('serve')] });
    await configureTask(harness, 'serve');
    await harness.runCommand('nodeTaskRunner.start');

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.debugTerminalCalls.length, 0);
    assert.equal(harness.messages.info.length, 2);
    assert.match(harness.messages.info[harness.messages.info.length - 1], /already running/);

    harness.dispose();
});

test('非本插件发起的调试会话不会被跟踪，也不影响上下文', () => {
    const harness = createHarness({ tasks: [createTask('serve')] });

    harness.externalDebugSession('Other Debug');
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('创建 JavaScript 调试终端失败时给出错误提示且上下文保持 false', async () => {
    const harness = createHarness({ tasks: [createTask('serve')], debugTerminalMode: 'fail' });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.messages.error.length, 1);
    assert.match(harness.messages.error[0], /Failed to start debug task/);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('子目录 package.json 任务调试时在对应目录运行命令', async () => {
    const task = createTask('serve', { definitionPath: 'packages/api', scopeName: 'fixture' });
    const harness = createHarness({ tasks: [task] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.debugTerminalCalls.length, 1);
    assert.equal(harness.debugTerminalCalls[0].cwd, path.join('/tmp/fixture', 'packages/api'));

    harness.dispose();
});

test('install 任务在调试终端中运行普通任务对应的命令', async () => {
    const task = createTask('install');
    const harness = createHarness({ tasks: [task] });
    await configureTask(harness, 'install');

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.debugTerminalCalls.length, 1);
    assert.equal(harness.debugTerminalCalls[0].command, 'npm install');

    harness.dispose();
});

test('调试命令直接复用内置任务的执行命令，pnpm 项目不会退化为 npm', async () => {
    const serve = createTask('serve', {
        execution: { command: 'pnpm', args: ['run', 'serve'] }
    });
    const harness = createHarness({ tasks: [serve] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.debugTerminalCalls.length, 1);
    assert.equal(harness.debugTerminalCalls[0].command, 'pnpm run serve');
    assert.equal(harness.isRunning(), true);

    harness.dispose();
});

test('调试命令支持 yarn / node / --silent / install / ShellQuotedString / commandLine', async () => {
    const cases = [
        {
            name: 'serve',
            execution: { command: 'yarn', args: ['run', 'serve'] },
            expected: 'yarn run serve'
        },
        {
            name: 'install',
            execution: { command: 'yarn', args: ['install'] },
            expected: 'yarn install'
        },
        {
            name: 'dev',
            execution: { command: 'pnpm', args: ['run', '--silent', 'dev'] },
            expected: 'pnpm run --silent dev'
        },
        {
            name: 'test',
            execution: { command: 'node', args: ['--run', 'test'] },
            expected: 'node --run test'
        },
        {
            name: 'build',
            execution: {
                command: { value: 'pnpm', quoting: 2 },
                args: [{ value: 'run', quoting: 2 }, { value: 'build', quoting: 2 }]
            },
            expected: 'pnpm run build'
        },
        {
            name: 'preview',
            execution: { commandLine: 'vp run preview' },
            expected: 'vp run preview'
        }
    ];

    for (const item of cases) {
        const task = createTask(item.name, { execution: item.execution });
        const harness = createHarness({ tasks: [task] });
        await configureTask(harness, item.name);

        await harness.runCommand('nodeTaskRunner.debug');
        assert.equal(harness.debugTerminalCalls.length, 1, item.name);
        assert.equal(harness.debugTerminalCalls[0].command, item.expected, item.name);

        harness.dispose();
    }
});

test('配置与运行目标列表像 VS Code 原版任务列表一样展示脚本命令内容', async () => {
    const serve = createTask('serve', {
        detail: 'vp dev --host',
        execution: { command: 'pnpm', args: ['run', 'serve'] }
    });
    const build = createTask('build', {
        detail: 'tsc -b && vp build',
        execution: { command: 'pnpm', args: ['run', 'build'] }
    });
    const harness = createHarness({ tasks: [build, serve] });
    harness.setPickHandler(() => undefined);

    await harness.runCommand('nodeTaskRunner.configure');
    const items = harness.pickCalls[0].items;
    const serveItem = items.find(item => item.label.includes('serve'));
    const buildItem = items.find(item => item.label.includes('build'));
    assert.equal(serveItem.label, 'serve');
    assert.equal(buildItem.label, 'build');
    assert.equal(serveItem.detail, 'vp dev --host');
    assert.equal(buildItem.detail, 'tsc -b && vp build');

    harness.dispose();
});

test('任务没有 detail 时命令提示回退为实际执行命令', async () => {
    const serve = createTask('serve', {
        execution: { command: 'pnpm', args: ['run', 'serve'] }
    });
    const build = createTask('build', {
        execution: { command: 'pnpm', args: ['run', 'build'] }
    });
    const harness = createHarness({ tasks: [build, serve] });
    harness.setPickHandler(() => undefined);

    await harness.runCommand('nodeTaskRunner.configure');
    const items = harness.pickCalls[0].items;
    const serveItem = items.find(item => item.label.includes('serve'));
    assert.equal(serveItem.detail, 'pnpm run serve');

    harness.dispose();
});

test('内置任务缺少执行命令时调试给出错误提示且不启动调试终端', async () => {
    const serve = createTask('serve', { execution: undefined });
    const harness = createHarness({ tasks: [serve] });
    await configureTask(harness, 'serve');

    await harness.runCommand('nodeTaskRunner.debug');
    assert.equal(harness.messages.error.length, 1);
    assert.match(harness.messages.error[0], /Unable to read the run command/);
    assert.equal(harness.debugTerminalCalls.length, 0);
    assert.equal(harness.isRunning(), false);

    harness.dispose();
});

test('package.nls 与 l10n bundle 中英文键一致', () => {
    const root = path.join(__dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const nlsEn = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.json'), 'utf8'));
    const nlsZh = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.zh-cn.json'), 'utf8'));

    assert.equal(pkg.l10n, './l10n');
    assert.equal(pkg.displayName, '%displayName%');
    assert.equal(pkg.description, '%description%');
    assert.deepEqual(Object.keys(nlsEn).sort(), Object.keys(nlsZh).sort());
    assert.deepEqual(Object.keys(EN_BUNDLE).sort(), Object.keys(ZH_BUNDLE).sort());

    for (const command of pkg.contributes.commands) {
        const match = /^%(.+)%$/.exec(command.title);
        assert.ok(match, `command ${command.command} title should use %key%`);
        assert.ok(match[1] in nlsEn, `missing package.nls.json key ${match[1]}`);
        assert.ok(match[1] in nlsZh, `missing package.nls.zh-cn.json key ${match[1]}`);
    }
});

test('运行时文案支持英文默认与中文 zh-cn', async () => {
    const enHarness = createHarness({ tasks: [createTask('serve')] });
    await configureTask(enHarness, 'serve');
    assert.equal(enHarness.messages.info[0], 'Default npm task selected: serve');
    enHarness.dispose();

    const zhHarness = createHarness({
        tasks: [createTask('serve'), createTask('build')],
        locale: 'zh-cn'
    });
    await configureTask(zhHarness, 'serve');
    assert.equal(zhHarness.messages.info[0], '已选择默认 npm 任务：serve');

    zhHarness.setPickHandler(() => undefined);
    await zhHarness.runCommand('nodeTaskRunner.configure');
    const items = zhHarness.pickCalls[zhHarness.pickCalls.length - 1].items;
    const serveItem = items.find(item => item.label.includes('serve'));
    assert.match(serveItem.description, /当前配置/);

    zhHarness.dispose();
});