/* global vm */
const {test, describe, before} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const {describeEachBrowser} = require('../helper/browsers');

const allGpuModes = ['ForceCPU', 'ForceGPU', 'Automatic'];

const indexHTML = path.resolve(__dirname, 'index.html');
const testDir = (...args) => path.resolve(__dirname, 'scratch-tests', ...args);

/**
 * Check the messages that a test project said. Projects say "plan N", then "pass ..." or "fail ..." for each
 * assertion, then "end". Anything else is logged as a diagnostic.
 * @param {import('node:test').TestContext} t The test context.
 * @param {string[]} says Everything the project said, in order.
 */
const checkSays = (t, says) => {
    let plannedCount = null;
    let assertionCount = 0;
    let didEnd = false;
    const failures = [];

    for (const text of says) {
        const command = text.split(/\s+/, 1)[0].toLowerCase();
        const rest = text.substring(command.length).trim();
        if (command === 'pass') {
            assertionCount++;
        } else if (command === 'fail') {
            assertionCount++;
            failures.push(rest);
        } else if (command === 'plan') {
            plannedCount = Number(rest);
        } else if (command === 'end') {
            didEnd = true;
        } else {
            t.diagnostic(command === 'comment' ? rest : text);
        }
    }

    assert.deepEqual(failures, []);
    // If the project has a say "end" block but that block did not run, this makes sure it's noticed.
    assert.ok(didEnd, 'did not say "end"');
    if (plannedCount === null) {
        t.diagnostic('did not say "plan NUMBER_OF_TESTS"');
    } else {
        assert.equal(assertionCount, plannedCount, 'number of pass and fail messages does not match plan');
    }
};

const runFile = async (file, page) => {
    // start each test by going to the index.html, and loading the scratch file
    await page.goto(`file://${indexHTML}`);
    const fileInput = await page.$('#file');
    await fileInput.setInputFiles(testDir(file));
    await page.evaluate(() =>
        // `loadFile` is defined on the page itself.
        // eslint-disable-next-line no-undef
        loadFile()
    );
    return page.evaluate(async useGpuModes => {
        // This function runs inside the browser. Collect everything the project says in each GPU mode
        // and send it back to be checked by checkSays().
        const allMessages = {};
        const TIMEOUT = 5000;

        vm.runtime.on('SAY', (_, __, message) => {
            const messages = allMessages[vm.renderer._useGpuMode];
            messages.push(message);
        });

        for (const useGpuMode of useGpuModes) {
            const messages = allMessages[useGpuMode] = [];

            vm.renderer.setUseGpuMode(useGpuMode);
            vm.greenFlag();
            const startTime = Date.now();

            // wait for all threads to complete before moving on to the next mode
            while (vm.runtime.threads.some(thread => vm.runtime.isActiveThread(thread))) {
                if ((Date.now() - startTime) >= TIMEOUT) {
                    messages.unshift(`fail Threads still running after ${TIMEOUT}ms`);
                    break;
                }

                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }

        return allMessages;
    }, allGpuModes);
};

const files = fs.readdirSync(testDir())
    .filter(uri => uri.endsWith('.sb2') || uri.endsWith('.sb3'));

describeEachBrowser(context => {
    for (const file of files) {
        describe(file, () => {
            let says;
            before(async () => {
                says = await runFile(file, context.page);
            });

            for (const gpuMode of allGpuModes) {
                test(`GPU Mode: ${gpuMode}`, t => checkSays(t, says[gpuMode]));
            }
        });
    }
});
