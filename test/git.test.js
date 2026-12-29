// A command with a time limit and what it started, a check that runs into its limit, and the clone's
// answers about git: "no" and "none" only when git said so, an error when it could not say.
import {test, describe, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {runChecks} from '../lib/checks.js';
import {Workspace, run} from '../lib/git.js';
import {git, makeRemote, tempDir} from './helpers.js';

const dirs = [];
after(() => {
    for (const d of dirs) fs.rmSync(d, {recursive: true, force: true});
});

const alive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        // expected: no such process is the answer asked for
        return false;
    }
};

describe('a command with a time limit', () => {
    test('is ended with everything it started, and the caller does not wait for what it started', async () => {
        const dir = tempDir('stackwright-run');
        dirs.push(dir);
        const pidFile = path.join(dir, 'pid');
        const started = Date.now();
        // `sh` stays, what it started holds its output: killing `sh` alone leaves both the process and the wait.
        await assert.rejects(
            run('sh', ['-c', `sleep 20 & echo $! > ${pidFile}; wait`], {timeoutMs: 300}),
            (err) => err.timedOut === true && / killed by SIGKILL after 300 ms: /.test(err.message),
        );
        assert.ok(Date.now() - started < 5_000, `settled after ${Date.now() - started} ms`);
        const pid = Number(fs.readFileSync(pidFile, 'utf-8'));
        for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
        assert.equal(alive(pid), false, 'what the command started is still running');
    });

    test('settles at its own end when something it started elsewhere still holds its output', async () => {
        // A process in a session of its own: the limit does not reach it, and it keeps the pipes open.
        const holder =
            "require('node:child_process').spawn('sleep', ['5'], {detached: true, stdio: ['ignore', 'inherit', 'inherit']}).unref(); setTimeout(() => {}, 60000)";
        const started = Date.now();
        await assert.rejects(run(process.execPath, ['-e', holder], {timeoutMs: 500}), / after 500 ms: /);
        assert.ok(Date.now() - started < 3_000, `settled after ${Date.now() - started} ms`);
    });

    test('says "after N ms" only when the limit fired', async () => {
        await assert.rejects(run('sh', ['-c', 'kill -TERM $$'], {timeoutMs: 60_000}), (err) => {
            assert.equal(err.timedOut, false);
            assert.match(err.message, / killed by SIGTERM: /);
            return true;
        });
        const {stdout} = await run('sh', ['-c', 'echo fine'], {timeoutMs: 60_000});
        assert.equal(stdout, 'fine\n');
    });

    test('a check that runs into its limit says so, before what it had printed', async () => {
        const logs = [];
        const started = Date.now();
        const r = await runChecks([{command: 'echo compiling; sleep 20; echo never'}], {
            cwd: os.tmpdir(),
            timeoutMs: 300,
            log: (m) => logs.push(m),
        });
        assert.ok(Date.now() - started < 5_000, `settled after ${Date.now() - started} ms`);
        assert.equal(r.ok, false);
        assert.equal(
            r.failed.output,
            'The check did not finish within 0.005 minute(s) and was killed, with everything it had started.\ncompiling',
        );
        assert.deepEqual(logs, [
            'check: echo compiling; sleep 20; echo never',
            'check killed at its time limit of 0.005 min: echo compiling; sleep 20; echo never',
        ]);
        // A check that fails by itself is not worded as a timeout.
        const failed = await runChecks([{command: 'echo broken; exit 3'}], {cwd: os.tmpdir(), timeoutMs: 60_000});
        assert.equal(failed.failed.output, 'broken');
    });
});

describe('the clone', () => {
    async function clone() {
        const remote = await makeRemote();
        dirs.push(remote.dir);
        const work = tempDir('stackwright-git');
        dirs.push(work);
        const logs = [];
        const ws = new Workspace({
            dir: path.join(work, 'clone'),
            deploy: remote.url,
            main: remote.main,
            log: (m) => logs.push(m),
        });
        await ws.ensure();
        return {remote, ws, logs};
    }

    const commit = async (ws, file, content, message) => {
        fs.writeFileSync(path.join(ws.dir, file), content);
        await git(ws.dir, 'add', '.');
        await git(ws.dir, 'commit', '-q', '-m', message);
    };

    test('does not answer for a remote it cannot ask', async () => {
        const {remote, ws} = await clone();
        assert.equal(await ws.remoteMain(), await remote.head());
        await git(ws.dir, 'remote', 'set-url', 'deploy', path.join(remote.dir, 'gone.git'));
        // The clone still has a copy of the remote's main; that copy is not the answer.
        await assert.rejects(ws.remoteMain(), /gone\.git/);
    });

    test('tells "not on main" from "cannot say"', async () => {
        const {ws} = await clone();
        await ws.startBranch('stackwright/x');
        assert.equal(await ws.isAncestor('stackwright/x', 'deploy/main'), true);
        await commit(ws, 'x.txt', 'x\n', 'X');
        assert.equal(await ws.isAncestor('stackwright/x', 'deploy/main'), false);
        await assert.rejects(ws.isAncestor('stackwright/gone', 'deploy/main'), /stackwright\/gone/);
    });

    test('does not answer "none" for commits and files it could not list', async () => {
        const {ws} = await clone();
        await ws.startBranch('stackwright/x');
        assert.deepEqual(await ws.commitsSince('main'), []);
        assert.deepEqual(await ws.changedFiles('main'), []);
        await commit(ws, 'x.txt', 'x\n', 'X');
        assert.deepEqual(
            (await ws.commitsSince('main')).map((c) => c.subject),
            ['X'],
        );
        assert.deepEqual(await ws.changedFiles('main'), ['x.txt']);
        await assert.rejects(ws.commitsSince('no-such-ref'), /no-such-ref/);
        await assert.rejects(ws.changedFiles('no-such-ref'), /no-such-ref/);
    });

    test('lists what is uncommitted, and does not go on from a tree it could not clean', async () => {
        const {ws, logs} = await clone();
        fs.writeFileSync(path.join(ws.dir, 'app.txt'), 'edited\n');
        fs.writeFileSync(path.join(ws.dir, 'new.txt'), 'new\n');
        assert.deepEqual(await ws.uncommitted(), [' M app.txt', '?? new.txt']);
        // A lock that an aborted git left behind: nothing can be reset.
        const lock = path.join(ws.dir, '.git', 'index.lock');
        fs.writeFileSync(lock, '');
        await assert.rejects(ws.discardUncommitted(), /index\.lock/);
        await assert.rejects(ws.startBranch('stackwright/y'), /index\.lock/);
        assert.equal(await ws.tip('stackwright/y'), '');
        fs.rmSync(lock);
        // What the previous task left is discarded at the next start, and the log says what that was.
        await ws.startBranch('stackwright/y');
        assert.deepEqual(await ws.uncommitted(), []);
        assert.ok(
            logs.includes('discarding what the previous task left uncommitted in the clone:  M app.txt, ?? new.txt'),
            logs.join('\n'),
        );
    });

    test('does not move a task branch when it cannot get onto main for the rollback', async () => {
        const {ws} = await clone();
        const mainSha = await ws.head();
        await ws.startBranch('stackwright/z');
        await git(ws.dir, 'rm', '-q', 'app.txt');
        await git(ws.dir, 'commit', '-q', '-m', 'Drop app');
        const tip = await ws.head();
        // Untracked here and tracked on main: git refuses the checkout.
        fs.writeFileSync(path.join(ws.dir, 'app.txt'), 'in the way\n');
        await assert.rejects(ws.resetMainTo(mainSha));
        assert.equal(await ws.tip('stackwright/z'), tip);
    });
});
