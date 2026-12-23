const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

async function main() {
    const projectRoot = path.resolve(__dirname, '..', '..');
    const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH ||
        path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Microsoft VS Code', 'Code.exe');
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-task-runner-test-'));
    const logPath = path.join(tempRoot, 'integration.log');
    process.env.NODE_TASK_RUNNER_TEST_LOG = logPath;
    let succeeded = false;

    try {
        const exitCode = await runTests({
            vscodeExecutablePath,
            extensionDevelopmentPath: projectRoot,
            extensionTestsPath: path.join(__dirname, 'index.js'),
            launchArgs: [
                path.join(projectRoot, 'test', 'fixture'),
                '--disable-extensions',
                '--disable-workspace-trust',
                '--disable-gpu',
                '--skip-welcome',
                '--skip-release-notes',
                '--user-data-dir=' + path.join(tempRoot, 'user-data'),
                '--extensions-dir=' + path.join(tempRoot, 'extensions')
            ]
        });
        if (fs.existsSync(logPath)) {
            console.log('--- 集成测试步骤日志 ---');
            console.log(fs.readFileSync(logPath, 'utf8'));
        }
        console.log('runTests exit code:', exitCode);
        if (exitCode !== 0) {
            throw new Error(`VS Code 集成测试失败，退出码 ${exitCode}`);
        }
        succeeded = true;
    } catch (error) {
        if (fs.existsSync(logPath)) {
            console.error('--- 集成测试步骤日志 ---');
            console.error(fs.readFileSync(logPath, 'utf8'));
        }
        throw error;
    } finally {
        if (succeeded || !process.env.KEEP_TEST_TMP) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } else {
            console.error('已保留测试临时目录：' + tempRoot);
        }
    }
}

main().catch(error => {
    console.error('集成测试失败：', error);
    process.exit(1);
});