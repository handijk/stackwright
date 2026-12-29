// The loop of a task against a real git remote and a scripted agent: landing, no changes, a check that
// fails and is fixed, a deploy the remote reports as failed and the rollback (also one that does not go
// through), a main that moved, an attempt aborted at its time limit, work left uncommitted, the attempts
// running out and the escalation that stays, the mirror, delivery rules, a broker and a webhook that do not
// take a result, records that cannot be written or read, and the recovery after a restart.
import {test, describe, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {mergeConfig} from '../config.js';
import {Workspace} from '../lib/git.js';
import {Notifier} from '../lib/notify.js';
import {Tasks, sumCosts} from '../lib/tasks.js';
import {ClaudeCodeRuntime, costOf} from '../lib/runtime/claude-code.js';
import {commits, fakeMqtt, fakeNotifier, fakeRuntime, git, makeRemote, otherPush, tempDir} from './helpers.js';

const dirs = [];
after(() => {
    for (const d of dirs) fs.rmSync(d, {recursive: true, force: true});
});

async function setup(script, {cfg = {}, runtime: rt, notifier: nf, mirror = null} = {}) {
    const remote = await makeRemote();
    dirs.push(remote.dir);
    const work = tempDir('stackwright-work');
    dirs.push(work);
    const config = mergeConfig({
        repository: {
            deploy: remote.url,
            mirror,
            main: remote.main,
            deployDonePattern: '\\[deploy\\] done:',
            pushRetries: 3,
        },
        agent: {attempts: 3, attemptTimeoutMinutes: 1},
        ...cfg,
    });
    const workspace = new Workspace({dir: path.join(work, 'clone'), deploy: remote.url, mirror, main: remote.main});
    await workspace.ensure();
    const runtime = rt ?? fakeRuntime(script);
    const notifier = nf ?? fakeNotifier();
    const logs = [];
    const tasks = new Tasks({
        cfg: config,
        workspace,
        runtime,
        notifier,
        storePath: path.join(work, 'tasks.json'),
        log: (m) => logs.push(m),
    });
    return {remote, workspace, runtime, notifier, tasks, work, config, logs};
}

/** The real notifier on an MQTT client whose broker the test plays. */
function mqttNotifier(mode) {
    const mq = fakeMqtt(mode);
    const log = [];
    const notifier = new Notifier({
        mqtt: {url: 'mqtt://b', resultsTopic: 'sw/results', stateTopic: 'sw/state'},
        connect: () => mq.client,
        log: (m) => log.push(m),
    });
    return {mq, log, notifier};
}

const onDisk = (work) => JSON.parse(fs.readFileSync(path.join(work, 'tasks.json'), 'utf-8'));
const settled = () => new Promise((r) => setImmediate(r));

/** tasks.idle() with an end: a queue that waited for a silent broker would never be idle. */
async function drained(tasks, ms = 10_000) {
    const until = Date.now() + ms;
    while ((tasks.running || tasks.queued > 0) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.equal(tasks.running, false, 'the queue waits for the broker');
}

/** An agent that goes on until the time limit aborts it. */
const hangs = ({abortController}) =>
    new Promise((_, reject) =>
        abortController.signal.addEventListener('abort', () => reject(new Error('aborted at the time limit'))),
    );
const SHORT = {agent: {attempts: 3, attemptTimeoutMinutes: 0.005}};

describe('a task', () => {
    test('lands: the agent commits on the branch, main is fast-forwarded and pushed, the hook deploys', async () => {
        const {remote, runtime, notifier, tasks} = await setup(commits('app.txt', 'v2\n', 'Bump app to v2'));
        const t = tasks.submit({description: 'Bump the app to v2', context: 'v1 is old'});
        assert.equal(t.status, 'queued');
        assert.match(t.branch, /^stackwright\/bump-the-app-to-v2-\d+-[a-z0-9]+$/);
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(done.commits.length, 1);
        assert.deepEqual(await remote.log(), ['Bump app to v2', 'Initial']);
        assert.match(done.summary, /Landed on the first attempt/);
        assert.match(runtime.calls[0].prompt, /Bump the app to v2[\s\S]*Context from the caller[\s\S]*v1 is old/);
        assert.match(runtime.calls[0].systemPrompt, /do not push/);
        assert.equal(notifier.results.length, 1);
        assert.equal(notifier.results[0].status, 'completed');
        assert.equal(notifier.states.at(-1).status, 'idle');
        assert.ok(notifier.states.some((s) => s.status === 'running'));
    });

    test('is no-changes when the agent commits nothing', async () => {
        const {remote, notifier, tasks} = await setup(async () => 'Nothing to do: it already is v1.');
        const t = tasks.submit({description: 'Make sure the app is v1'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'no-changes');
        assert.equal(tasks.get(t.task_id).summary, 'Nothing to do: it already is v1.');
        assert.deepEqual(await remote.log(), ['Initial']);
        assert.equal(notifier.results[0].status, 'no-changes');
    });

    test('runs the checks the commits touch; a failed check comes back to the agent, which resumes its session', async () => {
        const {remote, runtime, tasks, work} = await setup(
            async (call) => {
                const file = call.attempt === 1 ? 'broken\n' : 'fixed\n';
                const text = await commits('svc/x.txt', file, `Attempt ${call.attempt}`)(call);
                // Cumulative over the session: the resumed attempt's figure holds the first attempt too.
                const usd = call.attempt === 1 ? 0.5 : 0.8;
                return {
                    text,
                    cost: {
                        usd,
                        models: {'claude-opus-5-5': {input: 10, output: 5, cache_read: 0, cache_write: 0, usd}},
                    },
                };
            },
            {
                cfg: {
                    checks: [
                        {paths: ['svc/'], command: 'grep -q fixed svc/x.txt || { echo "x.txt is broken"; exit 1; }'},
                        {paths: ['other/'], command: 'exit 1'},
                    ],
                },
            },
        );
        const t = tasks.submit({description: 'Fix svc'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(runtime.calls.length, 2);
        assert.match(runtime.calls[1].prompt, /The check `grep -q fixed[^`]*` failed:\nx\.txt is broken/);
        assert.equal(runtime.calls[1].resume, 'session-1');
        assert.deepEqual(await remote.log(), ['Attempt 2', 'Attempt 1', 'Initial']);
        assert.match(done.summary, /Landed after 2 attempts/);
        assert.equal(done.cost.usd, 0.8);
        assert.deepEqual(done.cost.models['claude-opus-5-5'], {
            input: 10,
            output: 5,
            cache_read: 0,
            cache_write: 0,
            usd: 0.8,
        });
        assert.ok(fs.existsSync(path.join(work, 'tasks.json')));
    });

    test('rolls main back when the remote reports a failed deploy, and lands the fix on the next attempt', async () => {
        const {remote, runtime, tasks} = await setup(async (call) => {
            if (call.attempt === 2) remote.failDeploy(null);
            return commits('app.txt', `v${call.attempt + 1}\n`, `Attempt ${call.attempt}`)(call);
        });
        const before = await remote.head();
        remote.failDeploy('the container did not come up');
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(runtime.calls.length, 2);
        assert.match(runtime.calls[1].prompt, /The deploy failed:[\s\S]*the container did not come up/);
        assert.deepEqual(await remote.log(), ['Attempt 2', 'Attempt 1', 'Initial']);
        assert.notEqual(await remote.head(), before);
    });

    test('replays the branch when main moved while the agent worked', async () => {
        const {remote, tasks} = await setup(async (call) => {
            await otherPush(remote, 'other.txt', 'hello\n', 'Someone else');
            return commits('app.txt', 'v2\n', 'Bump app')(call);
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.deepEqual(await remote.log(), ['Bump app', 'Someone else', 'Initial']);
    });

    test('hands a rebase conflict to the agent', async () => {
        const {remote, runtime, tasks} = await setup(async (call) => {
            if (call.attempt === 1) {
                await otherPush(remote, 'app.txt', 'v9\n', 'Someone else bumps');
                return commits('app.txt', 'v2\n', 'Bump app')(call);
            }
            // The agent resolves it as told: rebase, keep both sides, finish.
            await git(call.cwd, 'fetch', 'deploy');
            await git(call.cwd, 'rebase', 'deploy/main').catch(() => {});
            fs.writeFileSync(path.join(call.cwd, 'app.txt'), 'v9+v2\n');
            await git(call.cwd, 'add', 'app.txt');
            await git(call.cwd, '-c', 'core.editor=true', 'rebase', '--continue');
            return 'resolved';
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.match(runtime.calls[1].prompt, /hit conflicts/);
        assert.deepEqual(await remote.log(), ['Bump app', 'Someone else bumps', 'Initial']);
    });

    test('lands nothing of an attempt aborted at the time limit, whatever it committed; the next one goes on from its commits', async () => {
        const seen = {};
        const {remote, runtime, tasks} = await setup(
            async (call) => {
                if (call.attempt === 1) {
                    await commits('part-1.txt', 'one\n', 'Part 1')(call);
                    fs.writeFileSync(path.join(call.cwd, 'part-2.txt'), 'half written');
                    return hangs(call);
                }
                seen.remote = await remote.log();
                seen.half = fs.existsSync(path.join(call.cwd, 'part-2.txt'));
                seen.branch = await git(call.cwd, 'log', 'main..HEAD', '--format=%s');
                return commits('part-2.txt', 'two\n', 'Part 2')(call);
            },
            {cfg: SHORT},
        );
        const t = tasks.submit({description: 'Both parts'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(runtime.calls.length, 2);
        // The aborted attempt's commit was neither checked nor pushed, and its uncommitted half is gone.
        assert.deepEqual(seen, {remote: ['Initial'], half: false, branch: 'Part 1'});
        assert.equal(runtime.calls[1].resume, null);
        assert.match(runtime.calls[1].prompt, /Attempt 1 exceeded the 0\.005-minute limit and was aborted/);
        assert.match(runtime.calls[1].prompt, /commits made before an abort are on this branch/);
        assert.match(runtime.calls[1].prompt, /not committed at the abort is gone/);
        assert.match(runtime.calls[1].prompt, /What was discarded at the abort[^\n]*\n\?\? part-2\.txt/);
        assert.doesNotMatch(runtime.calls[1].prompt, /Inspect the code you wrote/);
        assert.deepEqual(await remote.log(), ['Part 2', 'Part 1', 'Initial']);
        assert.match(done.summary, /Landed after 2 attempts/);
    });

    test('lands the commits an aborted attempt left when the next attempt finds nothing missing', async () => {
        const {remote, runtime, tasks} = await setup(
            async (call) => {
                if (call.attempt > 1) return 'Nothing is missing.';
                await commits('app.txt', 'v2\n', 'Whole change')(call);
                return hangs(call);
            },
            {cfg: SHORT},
        );
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(runtime.calls.length, 2);
        assert.deepEqual(await remote.log(), ['Whole change', 'Initial']);
        assert.match(done.summary, /Landed after 2 attempts[\s\S]*Nothing is missing\./);
    });

    test('fails and says why when the last attempt is aborted, with its commits kept on the branch', async () => {
        const {remote, notifier, workspace, tasks} = await setup(
            async (call) => {
                await commits('app.txt', 'v2\n', 'Half the change')(call);
                return hangs(call);
            },
            {cfg: {agent: {attempts: 1, attemptTimeoutMinutes: 0.005}}},
        );
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(done.error, /not landed after 1 attempts/);
        assert.match(done.summary, /Attempt 1 exceeded the 0\.005-minute limit and was aborted/);
        assert.deepEqual(await remote.log(), ['Initial']);
        assert.equal(await git(workspace.dir, 'log', `main..${t.branch}`, '--format=%s'), 'Half the change');
        assert.equal(notifier.results[0].status, 'failed');
        assert.equal(notifier.states.at(-1).status, 'action_required');
    });

    test('says so, and starts clean, when an attempt is aborted without a commit', async () => {
        const {runtime, tasks} = await setup(
            async (call) => {
                if (call.attempt > 1) return commits('app.txt', 'v2\n', 'Bump app')(call);
                fs.writeFileSync(path.join(call.cwd, 'scratch.txt'), 'half');
                return hangs(call);
            },
            {cfg: SHORT},
        );
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.match(
            runtime.calls[1].prompt,
            /Nothing was committed, and whatever was not committed at the abort is gone/,
        );
        assert.equal(fs.existsSync(path.join(runtime.calls[1].cwd, 'scratch.txt')), false);
    });

    test('fails and escalates when the attempts run out; the escalation stays until a task lands', async () => {
        const agent = {idle: false};
        const {remote, workspace, notifier, tasks, work, config} = await setup(async (call) =>
            agent.idle
                ? 'Nothing to do.'
                : commits('app.txt', `v${call.attempt + 1}\n`, `Attempt ${call.attempt}`)(call),
        );
        remote.failDeploy('never comes up');
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(done.error, /not landed after 3 attempts/);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /failed after 3 attempts/);
        assert.deepEqual(await remote.log(), ['Initial']);
        // The next task does not answer it: not when it starts, and not when it ends without landing.
        remote.failDeploy(null);
        agent.idle = true;
        const reads = tasks.submit({description: 'Read the release notes', notify: 'never'});
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /failed after 3 attempts.*; 1 task\(s\) in flight: /);
        assert.deepEqual(notifier.states.at(-1).tasks, [reads.task_id]);
        await tasks.idle();
        assert.equal(tasks.get(reads.task_id).status, 'no-changes');
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /failed after 3 attempts/);
        // Nor does a restart: the escalation is on the record of the task it came from.
        assert.match(onDisk(work).find((r) => r.task_id === t.task_id).escalation, /failed after 3 attempts/);
        const again = new Tasks({
            cfg: config,
            workspace,
            runtime: fakeRuntime(commits('app.txt', 'landed\n', 'Lands')),
            notifier,
            storePath: path.join(work, 'tasks.json'),
        });
        assert.equal(again.state().status, 'action_required');
        // A task that lands does: a push went through and its deploy reported done.
        again.submit({description: 'Try again'});
        assert.equal(notifier.states.at(-1).status, 'action_required');
        await again.idle();
        assert.equal(notifier.states.at(-1).status, 'idle');
        assert.equal(
            onDisk(work).some((r) => r.escalation),
            false,
        );
    });

    test('leaves main alone when the deploy failed and someone else pushed meanwhile', async () => {
        const {remote, notifier, tasks} = await setup(async (call) => {
            if (call.attempt === 1) {
                await commits('app.txt', 'v2\n', 'Bump app')(call);
                return 'done';
            }
            return 'nothing more';
        });
        remote.failDeploy('boom');
        // The hook is where "someone else" lands: a second push arrives between the failed deploy and the check.
        // (A hook inherits GIT_DIR; the other developer's commands must not.)
        const hook = path.join(remote.url, 'hooks', 'post-receive');
        const other = await remote.other();
        fs.writeFileSync(
            hook,
            [
                '#!/bin/sh',
                'echo "[deploy] failed: boom" >&2',
                `( unset GIT_DIR GIT_WORK_TREE; cd ${other} && git fetch -q origin && git checkout -q -B main origin/main && echo late > late.txt && git add late.txt && git -c user.name=O -c user.email=o@x commit -q -m "Late push" && git push -q origin main ) >/dev/null 2>&1`,
                '',
            ].join('\n'),
        );
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(done.error, /concurrent push/);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.deepEqual(await remote.log(), ['Late push', 'Bump app', 'Initial']);
    });

    test('says where main was left when the rollback of a failed deploy is refused', async () => {
        const {remote, notifier, tasks} = await setup(commits('app.txt', 'v2\n', 'Bump app'), {
            cfg: {agent: {attempts: 1, attemptTimeoutMinutes: 1}},
        });
        remote.failDeploy('the container did not come up');
        // The remote takes the push and refuses the forced one that would take it back.
        await git(remote.url, 'config', 'receive.denyNonFastForwards', 'true');
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(
            done.error,
            /^not landed after 1 attempts; deploy\/main still holds [0-9a-f]{10}, whose deploy failed: the push that rewinds it was refused \(.+\)$/,
        );
        // The commit whose deploy failed is still what the remote has.
        assert.deepEqual(await remote.log(), ['Bump app', 'Initial']);
        assert.equal(notifier.results[0].error, done.error);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /deploy\/main still holds [0-9a-f]{10}, whose deploy failed/);
    });

    test('a later attempt that lands on a main that was not rewound puts it right', async () => {
        const {remote, notifier, tasks} = await setup(async (call) => {
            if (call.attempt === 2) remote.failDeploy(null);
            return commits('app.txt', `v${call.attempt + 1}\n`, `Attempt ${call.attempt}`)(call);
        });
        remote.failDeploy('the container did not come up');
        await git(remote.url, 'config', 'receive.denyNonFastForwards', 'true');
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(done.error, undefined);
        assert.equal(done.escalation, undefined);
        assert.deepEqual(await remote.log(), ['Attempt 2', 'Attempt 1', 'Initial']);
        assert.equal(notifier.states.at(-1).status, 'idle');
    });

    test('says so when the deploy of the rollback itself does not report done', async () => {
        const {remote, notifier, tasks} = await setup(commits('app.txt', 'v2\n', 'Bump app'), {
            cfg: {agent: {attempts: 1, attemptTimeoutMinutes: 1}},
        });
        // The hook fails on the rollback's push as well: main is back, what runs is not known.
        remote.failDeploy('the stack is down');
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(
            done.error,
            /^not landed after 1 attempts; deploy\/main is back at [0-9a-f]{10}, but the deploy of that rollback did not report done \(\[deploy\] failed: the stack is down\)$/,
        );
        assert.deepEqual(await remote.log(), ['Initial']);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /the deploy of that rollback did not report done/);
    });

    test('does not rewind main when the remote cannot be read after a failed deploy', async () => {
        const {remote, workspace, runtime, notifier, tasks} = await setup(commits('app.txt', 'v2\n', 'Bump app'));
        remote.failDeploy('boom');
        workspace.remoteMain = async () => {
            throw new Error('ssh: connect to host nas port 22: Connection refused');
        };
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(done.error, /could not be read afterwards, so it was not rewound: ssh: connect to host nas/);
        assert.match(done.summary, /was NOT rewound[\s\S]*The deploy failure:[\s\S]*boom/);
        // No forced push without knowing what it would remove, and no attempt spent on a deploy nobody can see.
        assert.deepEqual(await remote.log(), ['Bump app', 'Initial']);
        assert.equal(runtime.calls.length, 1);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /could not be read afterwards; it may still hold [0-9a-f]{10}/);
    });

    test('pushes the mirror before the result goes out; a mirror that refuses is in the result and in the state', async () => {
        const mirrorDir = tempDir('stackwright-mirror');
        dirs.push(mirrorDir);
        // Not there yet: every push to it fails.
        const mirror = path.join(mirrorDir, 'mirror.git');
        const {notifier, tasks} = await setup(
            async (call) => commits(`file-${call.attempt}.txt`, 'x\n', `Change ${call.attempt}`)(call),
            {mirror},
        );
        const a = tasks.submit({description: 'First'});
        await tasks.idle();
        const first = tasks.get(a.task_id);
        assert.equal(first.status, 'completed');
        assert.match(first.error, /^landed, but the push to the mirror failed: .+/);
        assert.match(first.summary, /Landed on the first attempt[\s\S]*The push to the mirror failed/);
        // The result that went out carries it: the mirror was pushed before the result, not after.
        assert.equal(notifier.results[0].error, first.error);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(
            notifier.states.at(-1).message,
            /landed, but the push to the mirror failed; the mirror no longer follows main/,
        );
        // The mirror is there again: the next landing pushes it and the state has nothing left to say.
        await git(mirrorDir, 'init', '-q', '--bare', '-b', 'main', mirror);
        const b = tasks.submit({description: 'Second'});
        await tasks.idle();
        assert.equal(tasks.get(b.task_id).status, 'completed');
        assert.equal(tasks.get(b.task_id).error, undefined);
        assert.equal(notifier.states.at(-1).status, 'idle');
        assert.equal(await git(mirror, 'log', 'main', '--format=%s'), 'Change 2\nChange 1\nInitial');
    });

    test('fails an attempt that stops with uncommitted work and hands the list back: nothing lands without it', async () => {
        const seen = {};
        const {remote, runtime, tasks} = await setup(async (call) => {
            if (call.attempt === 1) {
                await commits('app.txt', 'v2\n', 'Bump app')(call);
                // What `git commit -am` leaves out: a file that is new.
                fs.writeFileSync(path.join(call.cwd, 'module.txt'), 'v2 needs this\n');
                return 'I bumped the app and added the module.';
            }
            seen.remote = await remote.log();
            seen.module = fs.readFileSync(path.join(call.cwd, 'module.txt'), 'utf-8');
            await git(call.cwd, 'add', 'module.txt');
            await git(call.cwd, 'commit', '-q', '-m', 'Add the module');
            return 'Committed the module too.';
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        // Nothing was pushed without the file, and the file was not thrown away either.
        assert.deepEqual(seen, {remote: ['Initial'], module: 'v2 needs this\n'});
        assert.match(runtime.calls[1].prompt, /work that is in no commit[^\n]*\n\?\? module\.txt\n/);
        assert.match(runtime.calls[1].prompt, /the commits you made are still on this branch/);
        assert.doesNotMatch(runtime.calls[1].prompt, /Inspect the code you wrote/);
        assert.equal(runtime.calls[1].resume, 'session-1');
        assert.deepEqual(await remote.log(), ['Add the module', 'Bump app', 'Initial']);
        assert.match(done.summary, /Landed after 2 attempts/);
    });

    test('lands the commits of an attempt that left scratch behind once the next one has removed it', async () => {
        const {remote, runtime, tasks} = await setup(async (call) => {
            if (call.attempt === 1) {
                await commits('app.txt', 'v2\n', 'Bump app')(call);
                fs.writeFileSync(path.join(call.cwd, 'notes.txt'), 'scratch\n');
                return 'Done.';
            }
            fs.rmSync(path.join(call.cwd, 'notes.txt'));
            return 'Removed my notes.';
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.equal(runtime.calls.length, 2);
        assert.deepEqual(await remote.log(), ['Bump app', 'Initial']);
    });

    test('does not call it no-changes when the agent changed files and committed nothing', async () => {
        const {remote, runtime, tasks} = await setup(async (call) => {
            if (call.attempt === 1) {
                fs.writeFileSync(path.join(call.cwd, 'app.txt'), 'v2\n');
                return 'I bumped the app to v2.';
            }
            await git(call.cwd, 'checkout', '--', 'app.txt');
            return 'On a second look v1 is what is wanted; I put it back.';
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(runtime.calls.length, 2);
        assert.match(runtime.calls[1].prompt, /work that is in no commit[^\n]*\n M app\.txt\n/);
        // A clean tree without a commit is still an answer: the agent decided nothing has to change.
        assert.equal(done.status, 'no-changes');
        assert.match(done.summary, /I put it back/);
        assert.deepEqual(await remote.log(), ['Initial']);
    });

    test('fails, with the list, when the last attempt still stops with uncommitted work', async () => {
        const {remote, tasks, logs} = await setup(
            async (call) => {
                fs.writeFileSync(path.join(call.cwd, 'app.txt'), 'v2\n');
                return 'I bumped the app to v2.';
            },
            {cfg: {agent: {attempts: 1, attemptTimeoutMinutes: 1}}},
        );
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(done.error, /not landed after 1 attempts/);
        assert.match(done.summary, /work that is in no commit[^\n]*\n M app\.txt\n/);
        assert.ok(logs.some((l) => /stopped with uncommitted work, nothing is landed: {2}M app\.txt/.test(l)));
        assert.deepEqual(await remote.log(), ['Initial']);
    });

    test('removes what a check wrote into the clone and does not hold it against the agent', async () => {
        const {remote, runtime, tasks, logs} = await setup(
            async (call) => {
                if (call.attempt === 2) remote.failDeploy(null);
                return commits('svc/x.txt', `v${call.attempt}\n`, `Attempt ${call.attempt}`)(call);
            },
            {cfg: {checks: [{paths: ['svc/'], command: 'echo report > check-report.txt'}]}},
        );
        remote.failDeploy('boom');
        const t = tasks.submit({description: 'Add x'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        // The second attempt is about the deploy; the check's file is not handed to the agent as its own.
        assert.equal(runtime.calls.length, 2);
        assert.match(runtime.calls[1].prompt, /The deploy failed/);
        assert.equal(fs.existsSync(path.join(runtime.calls[0].cwd, 'check-report.txt')), false);
        assert.ok(logs.some((l) => /the checks left files in the clone, removed: \?\? check-report\.txt/.test(l)));
    });

    test('says in the summary which MCP servers the agent did not have', async () => {
        const {tasks, logs} = await setup(async (call) => {
            call.onEvent({
                type: 'init',
                apiKeySource: 'none',
                model: 'm',
                mcp: [
                    {name: 'house', status: 'failed'},
                    {name: 'slow', status: 'pending'},
                    {name: 'logs', status: 'connected'},
                ],
            });
            return commits('app.txt', 'v2\n', 'Bump app')(call);
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.match(
            done.summary,
            /Landed on the first attempt[\s\S]*worked without these MCP servers[^\n]*: house \(failed\)\.$/,
        );
        // One that is still connecting may yet come up: the log has it, the summary does not claim it was missing.
        assert.doesNotMatch(done.summary, /slow/);
        assert.ok(logs.some((l) => /MCP server slow is pending at the start of the run/.test(l)));
        assert.equal(
            logs.some((l) => /MCP server logs/.test(l)),
            false,
        );
    });

    test('fails and reports a task when stackwright itself throws outside the attempts', async () => {
        const {notifier, tasks} = await setup(commits('app.txt', 'v2\n', 'Bump app'));
        const state = notifier.state.bind(notifier);
        let n = 0;
        // The second state is the one a task publishes when it starts, before any of its own handling.
        notifier.state = (doc) => {
            if (++n === 2) throw new Error('the state could not be published');
            state(doc);
        };
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle(10_000);
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.equal(done.error, 'stackwright itself failed on this task: the state could not be published');
        assert.equal(notifier.results.length, 1);
        assert.equal(notifier.results[0].status, 'failed');
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /stackwright itself failed on it/);
    });

    test('says so when the result of a task could not be handed out at all', async () => {
        const {notifier, tasks, work} = await setup(async () => {
            throw new Error('the agent broke');
        });
        notifier.result = async () => {
            throw new Error('the notifier broke');
        };
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle(10_000);
        // The outcome stands; that nobody was told is what the state says.
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'failed');
        assert.match(done.error, /the agent broke/);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(
            notifier.states.at(-1).message,
            /ended failed, but handing its result out failed \(the notifier broke\); GET \/tasks\/\S+ has it/,
        );
        assert.match(onDisk(work)[0].escalation, /handing its result out failed/);
    });

    test('a task that landed stays landed when its result could not be handed out', async () => {
        const {remote, notifier, tasks} = await setup(commits('app.txt', 'v2\n', 'Bump app'));
        notifier.result = async () => {
            throw new Error('the notifier broke');
        };
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle(10_000);
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed');
        assert.equal(done.error, undefined);
        assert.deepEqual(await remote.log(), ['Bump app', 'Initial']);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(
            notifier.states.at(-1).message,
            /ended completed, but handing its result out failed \(the notifier broke\)/,
        );
    });

    test('a webhook that never took the result is on the record and in the state', async () => {
        let answer = {ok: false, status: 500};
        const notifier = new Notifier({
            webhook: 'http://hook.example/result',
            fetch: async () => answer,
            retryDelaysMs: [],
        });
        const {tasks, work, logs} = await setup(async (call) => commits(`file-${call.attempt}.txt`, 'x\n')(call), {
            notifier,
        });
        const a = tasks.submit({description: 'A'});
        await tasks.idle();
        assert.equal(tasks.get(a.task_id).status, 'completed');
        assert.equal(tasks.get(a.task_id).webhook_taken, false);
        assert.equal(onDisk(work).find((r) => r.task_id === a.task_id).webhook_taken, false);
        assert.equal(tasks.state().status, 'action_required');
        assert.match(tasks.state().message, /its result did not reach the webhook; GET \/tasks\/\S+ has it/);
        assert.ok(logs.some((l) => /result did not reach the webhook/.test(l)));
        answer = {ok: true, status: 200};
        const b = tasks.submit({description: 'B'});
        await tasks.idle();
        assert.equal(tasks.get(b.task_id).webhook_taken, true);
        assert.equal(tasks.state().status, 'idle');
        // What was lost stays lost, and the record of the first task goes on saying so.
        assert.equal(tasks.get(a.task_id).webhook_taken, false);
    });

    test('idle() with a limit says what is still in flight instead of waiting for ever', async () => {
        const {runtime, tasks} = await setup(hangs);
        const t = tasks.submit({description: 'Never ends'});
        tasks.submit({description: 'Waits behind it'});
        await assert.rejects(
            tasks.idle(150),
            new RegExp(`^Error: not idle after 150 ms: ${t.task_id} is running, 1 queued$`),
        );
        // Let them end: an agent that ends with an error fails its task, and the queue drains.
        while (tasks.running) {
            runtime.calls.at(-1).abortController.abort();
            await new Promise((r) => setTimeout(r, 20));
        }
        await tasks.idle(10_000);
        assert.equal(tasks.get(t.task_id).status, 'failed');
    });

    test('delivers results as notify says, with the task’s own webhook', async () => {
        let n = 0;
        const {notifier, tasks} = await setup(async (call) => commits(`file-${++n}.txt`, 'x\n')(call));
        const a = tasks.submit({description: 'A', notify: 'never'});
        const b = tasks.submit({description: 'B', notify: 'on_failure'});
        const c = tasks.submit({description: 'C', webhook: 'http://localhost:1/hook'});
        await tasks.idle();
        for (const t of [a, b, c]) assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        // The fake notifier keeps every call; the rules live in Notifier.result (notify.test.js).
        assert.equal(notifier.results.length, 3);
        assert.equal(notifier.results[2].webhook, 'http://localhost:1/hook');
        assert.throws(() => tasks.submit({description: 'D', notify: 'sometimes'}), /notify must be one of/);
        assert.throws(() => tasks.submit({description: 'E', webhook: 'ftp://x'}), /webhook must be/);
        assert.throws(() => tasks.submit({description: '  '}), /description required/);
    });

    test('goes on to the next task while the broker has not taken a result; the record and the state say which', async () => {
        const {mq, notifier} = mqttNotifier('silent');
        let n = 0;
        const {tasks, work} = await setup(async (call) => commits(`file-${++n}.txt`, 'x\n')(call), {notifier});
        const a = tasks.submit({description: 'A'});
        const b = tasks.submit({description: 'B'});
        const quiet = tasks.submit({description: 'C', notify: 'never'});
        await drained(tasks);
        for (const t of [a, b, quiet]) assert.equal(tasks.get(t.task_id).status, 'completed');
        assert.deepEqual(
            mq.on('sw/results').map((d) => d.task_id),
            [a.task_id, b.task_id],
        );
        assert.equal(tasks.get(a.task_id).result_taken, false);
        assert.equal(tasks.get(b.task_id).result_taken, false);
        assert.equal('result_taken' in tasks.get(quiet.task_id), false);
        assert.equal(onDisk(work).find((r) => r.task_id === a.task_id).result_taken, false);
        const state = mq.on('sw/state').at(-1);
        assert.equal(state.status, 'idle');
        assert.deepEqual(state.results_untaken, {count: 2, tasks: [a.task_id, b.task_id]});
        assert.equal(state.message, 'idle, no tasks in flight; 2 result(s) not taken by the MQTT broker');

        mq.ack();
        await settled();
        assert.equal(tasks.get(a.task_id).result_taken, true);
        assert.equal(onDisk(work).find((r) => r.task_id === b.task_id).result_taken, true);
        assert.deepEqual(
            {...mq.on('sw/state').at(-1), at: 0},
            {status: 'idle', message: 'idle, no tasks in flight', auth: 'subscription', at: 0},
        );
    });

    test('is refused while the runtime has no credential, and the state says so', async () => {
        const {notifier, tasks} = await setup(null, {
            runtime: fakeRuntime(async () => 'x', {auth: 'none', ready: false}),
            cfg: {agent: {auth: 'subscription'}},
        });
        tasks.publishState();
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /no subscription login/);
        assert.match(tasks.notReadyMessage, /CLAUDE_CODE_OAUTH_TOKEN/);
    });
});

describe('after a restart', () => {
    test('a running task whose branch landed is completed, one that did not is failed, a queued one is failed', async () => {
        const {remote, workspace, notifier, tasks, work, config} = await setup(commits('app.txt', 'v2\n', 'Landed'));
        const landed = tasks.submit({description: 'Landed change'});
        await tasks.idle();
        assert.equal(tasks.get(landed.task_id).status, 'completed');
        // Rewrite the records as a crash would have left them.
        const records = JSON.parse(fs.readFileSync(path.join(work, 'tasks.json'), 'utf-8'));
        records[0].status = 'running';
        delete records[0].finished_at;
        delete records[0].summary;
        records.push({
            task_id: 'x-lost',
            branch: 'stackwright/lost-x',
            description: 'Lost',
            status: 'running',
            started_at: 1,
        });
        records.push({
            task_id: 'x-queued',
            branch: 'stackwright/queued-x',
            description: 'Queued',
            status: 'queued',
            started_at: 2,
        });
        fs.writeFileSync(path.join(work, 'tasks.json'), JSON.stringify(records));
        await git(workspace.dir, 'checkout', '-q', '-b', 'stackwright/lost-x');
        fs.writeFileSync(path.join(workspace.dir, 'lost.txt'), 'never pushed\n');
        await git(workspace.dir, 'add', 'lost.txt');
        await git(workspace.dir, 'commit', '-q', '-m', 'Lost');
        await git(workspace.dir, 'checkout', '-q', 'main');
        const again = new Tasks({
            cfg: config,
            workspace,
            runtime: fakeRuntime(async () => 'x'),
            notifier,
            storePath: path.join(work, 'tasks.json'),
        });
        await again.recover();
        assert.equal(again.get(landed.task_id).status, 'completed');
        assert.match(again.get(landed.task_id).summary, /lost to a restart/);
        // The restart cut the push off: nobody read what the hook answered.
        assert.match(again.get(landed.task_id).error, /the deploy's verdict is not known/);
        assert.match(again.get(landed.task_id).summary, /whether the deploy went through is not known/);
        assert.equal(again.get('x-lost').status, 'failed');
        assert.equal(again.get('x-queued').status, 'failed');
        assert.equal(notifier.results.filter((r) => r.error?.includes('restarted while')).length, 2);
        assert.deepEqual(await remote.log(), ['Landed', 'Initial']);
    });

    test('a running task whose branch has no commit of its own is failed, though that branch is on main', async () => {
        const {remote, workspace, notifier, tasks, work, config} = await setup(commits('app.txt', 'v2\n', 'Landed'));
        // A task that did land, as a version before 0.1.3 recorded it: no `branched_from`, its commits listed.
        const old = tasks.submit({description: 'Landed under the old version'});
        await tasks.idle();
        const base = await remote.head();
        const records = onDisk(work);
        assert.match(records[0].branched_from, /^[0-9a-f]{40}$/);
        records[0].status = 'running';
        for (const k of ['finished_at', 'summary', 'branched_from']) delete records[0][k];
        // Three that were caught before their first commit: with the commit the branch was made from, from
        // before 0.1.3 without it, and before the branch itself existed.
        await git(workspace.dir, 'branch', 'stackwright/fresh-a', base);
        await git(workspace.dir, 'branch', 'stackwright/old-b', base);
        records.push(
            {
                task_id: 'a-fresh',
                branch: 'stackwright/fresh-a',
                description: 'Fresh',
                status: 'running',
                started_at: 3,
                branched_from: base,
            },
            {task_id: 'b-old', branch: 'stackwright/old-b', description: 'Old', status: 'running', started_at: 2},
            {task_id: 'c-none', branch: 'stackwright/none-c', description: 'None', status: 'running', started_at: 1},
        );
        fs.writeFileSync(path.join(work, 'tasks.json'), JSON.stringify(records));
        // Without a deploy pattern git's verdict is the verdict, so a landed branch has nothing unknown.
        const plain = mergeConfig({repository: {deploy: remote.url, main: remote.main}});
        const again = new Tasks({
            cfg: plain,
            workspace,
            runtime: fakeRuntime(async () => 'x'),
            notifier,
            storePath: path.join(work, 'tasks.json'),
        });
        await again.recover();
        assert.equal(again.get('a-fresh').status, 'failed');
        assert.equal(
            again.get('a-fresh').error,
            'stackwright restarted while the task was in flight, before its first commit',
        );
        assert.equal(again.get('b-old').status, 'failed');
        assert.match(again.get('b-old').error, /restarted while the task was in flight; its record lists no commit/);
        assert.equal(again.get('c-none').status, 'failed');
        assert.equal(again.get('c-none').error, 'stackwright restarted while the task was in flight');
        assert.equal(again.get(old.task_id).status, 'completed');
        assert.equal(again.get(old.task_id).error, undefined);
        assert.doesNotMatch(again.get(old.task_id).summary, /not known/);
        assert.deepEqual(
            notifier.results
                .slice(-4)
                .map((r) => r.status)
                .sort(),
            ['completed', 'failed', 'failed', 'failed'],
        );
        assert.equal(config.repository.deployDonePattern, '\\[deploy\\] done:');
    });

    test('a result the broker had not taken is published again, once', async () => {
        const first = mqttNotifier('silent');
        const {workspace, tasks, work, config} = await setup(commits('app.txt', 'v2\n', 'Bump app'), {
            notifier: first.notifier,
        });
        const t = tasks.submit({description: 'Bump the app'});
        const quiet = tasks.submit({description: 'Nothing to say', notify: 'never'});
        await drained(tasks);
        // stackwright stops with the result still out: the record keeps that.
        await first.notifier.close();
        assert.deepEqual(first.mq.ends, [true]);
        assert.equal(onDisk(work).find((r) => r.task_id === t.task_id).result_taken, false);

        const restart = async (mode) => {
            const next = mqttNotifier(mode);
            const again = new Tasks({
                cfg: config,
                workspace,
                runtime: fakeRuntime(async () => 'x'),
                notifier: next.notifier,
                storePath: path.join(work, 'tasks.json'),
                log: (m) => next.log.push(m),
            });
            await again.recover();
            await settled();
            return {...next, again};
        };
        const second = await restart('takes');
        assert.deepEqual(
            second.mq.on('sw/results').map((d) => [d.task_id, d.status]),
            [[t.task_id, 'completed']],
        );
        assert.match(
            second.log.join('\n'),
            /the broker had not taken its result before the restart; publishing it again/,
        );
        assert.equal(second.again.get(t.task_id).result_taken, true);
        assert.equal(onDisk(work).find((r) => r.task_id === t.task_id).result_taken, true);
        assert.equal('result_taken' in second.again.get(quiet.task_id), false);
        // Taken now: the next start has nothing to send.
        const third = await restart('takes');
        assert.deepEqual(third.mq.on('sw/results'), []);
    });
});

describe('after a restart, with a remote that cannot be asked', () => {
    /** A task that landed and one with a commit that never left the clone, both `running` on disk as a crash left them. */
    async function crashed() {
        const s = await setup(commits('app.txt', 'v2\n', 'Landed'));
        const landed = s.tasks.submit({description: 'Landed change'});
        await s.tasks.idle();
        const records = onDisk(s.work);
        records[0].status = 'running';
        delete records[0].finished_at;
        delete records[0].summary;
        const from = await git(s.workspace.dir, 'rev-parse', 'deploy/main');
        records.push({
            task_id: 'x-lost',
            branch: 'stackwright/lost-x',
            description: 'Lost',
            status: 'running',
            started_at: 1,
            branched_from: from,
        });
        fs.writeFileSync(path.join(s.work, 'tasks.json'), JSON.stringify(records));
        await git(s.workspace.dir, 'checkout', '-q', '-b', 'stackwright/lost-x', 'deploy/main');
        fs.writeFileSync(path.join(s.workspace.dir, 'lost.txt'), 'never pushed, as far as the clone knows\n');
        await git(s.workspace.dir, 'add', 'lost.txt');
        await git(s.workspace.dir, 'commit', '-q', '-m', 'Lost');
        await git(s.workspace.dir, 'checkout', '-q', 'main');
        const again = () =>
            new Tasks({
                cfg: s.config,
                workspace: s.workspace,
                runtime: fakeRuntime(async () => 'x'),
                notifier: s.notifier,
                storePath: path.join(s.work, 'tasks.json'),
            });
        return {...s, landed, again};
    }

    test('a branch that is not on the clone’s copy of main is failed as not known, one that is there landed', async () => {
        const {remote, workspace, landed, again} = await crashed();
        await git(workspace.dir, 'remote', 'set-url', 'deploy', path.join(remote.dir, 'gone.git'));
        const tasks = again();
        await tasks.recover();
        // What the clone already knew to be on main is on main, however old that knowledge is.
        assert.equal(tasks.get(landed.task_id).status, 'completed');
        assert.equal(tasks.get('x-lost').status, 'failed');
        assert.match(
            tasks.get('x-lost').error,
            /^stackwright restarted while the task was in flight; whether its commits reached main is not known, because deploy could not be asked: .*gone\.git/,
        );
    });

    test('a branch git cannot place is failed with what git said, and the others are still reported', async () => {
        const {workspace, notifier, landed, again} = await crashed();
        const real = workspace.isAncestor.bind(workspace);
        workspace.isAncestor = async (ref, of) => {
            if (ref === 'stackwright/lost-x') throw new Error('fatal: bad object deploy/main');
            return real(ref, of);
        };
        const tasks = again();
        await tasks.recover();
        assert.equal(tasks.get('x-lost').status, 'failed');
        assert.match(
            tasks.get('x-lost').error,
            /whether its branch is on main could not be read: fatal: bad object deploy\/main$/,
        );
        assert.equal(tasks.get(landed.task_id).status, 'completed');
        assert.equal(notifier.results.filter((r) => r.task_id === 'x-lost').length, 1);
    });
});

describe('the task records', () => {
    test('refuses a task while they cannot be written, says so in the state, and takes tasks again when they can', async () => {
        const {notifier, tasks, work} = await setup(commits('app.txt', 'v2\n', 'Bump app'));
        // A directory where the records are written first: every write fails.
        fs.mkdirSync(path.join(work, 'tasks.json.tmp'));
        assert.throws(
            () => tasks.submit({description: 'Bump the app'}),
            (err) =>
                err.status === 500 &&
                /^task records cannot be written to \S+tasks\.json: .+; the task was not taken$/.test(err.message),
        );
        assert.equal(tasks.list().length, 0);
        assert.equal(tasks.queued, 0);
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /^task records cannot be written to /);
        fs.rmdirSync(path.join(work, 'tasks.json.tmp'));
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.equal(notifier.states.at(-1).status, 'idle');
        assert.equal(onDisk(work)[0].status, 'completed');
    });

    test('a task under way goes on when they cannot be written: its result goes out and the state says why', async () => {
        const {notifier, tasks, work, logs} = await setup(async (call) => {
            fs.mkdirSync(path.join(work, 'tasks.json.tmp'));
            return commits('app.txt', 'v2\n', 'Bump app')(call);
        });
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.equal(notifier.results.length, 1);
        assert.equal(notifier.results[0].status, 'completed');
        assert.equal(notifier.states.at(-1).status, 'action_required');
        assert.match(notifier.states.at(-1).message, /^task records cannot be written to /);
        // One line when it starts, not one per write.
        assert.equal(logs.filter((l) => /task records cannot be written/.test(l)).length, 1);
        assert.equal(onDisk(work)[0].status, 'running');
    });

    test('that cannot be read are kept aside, not started over on, and the state says so until a task lands', async () => {
        const {workspace, notifier, work, config} = await setup(null);
        const store = path.join(work, 'tasks.json');
        const cut = '[{"task_id": "x-1", "branch": "stackwright/x-1", "status": "running"';
        fs.writeFileSync(store, cut);
        const logs = [];
        const tasks = new Tasks({
            cfg: config,
            workspace,
            runtime: fakeRuntime(commits('app.txt', 'v2\n', 'Bump app')),
            notifier,
            storePath: store,
            log: (m) => logs.push(m),
        });
        assert.equal(tasks.list().length, 0);
        const aside = fs.readdirSync(work).filter((f) => f.startsWith('tasks.json.unreadable-'));
        assert.equal(aside.length, 1);
        assert.equal(fs.existsSync(store), false);
        assert.equal(fs.readFileSync(path.join(work, aside[0]), 'utf-8'), cut);
        assert.equal(tasks.state().status, 'action_required');
        assert.match(
            tasks.state().message,
            /^the task records at \S+ could not be read \(.+\) and were moved to \S+unreadable-\d+; tasks that were queued or running before this start are not reported$/,
        );
        assert.equal(logs.length, 1);
        // The next write leaves what was kept alone, and a task that lands clears the state.
        const t = tasks.submit({description: 'Bump the app'});
        await tasks.idle();
        assert.equal(tasks.get(t.task_id).status, 'completed', tasks.get(t.task_id).error);
        assert.equal(fs.readFileSync(path.join(work, aside[0]), 'utf-8'), cut);
        assert.equal(tasks.state().status, 'idle');
    });

    test('that are no list of records are kept aside too', async () => {
        const {workspace, notifier, work, config} = await setup(null);
        const store = path.join(work, 'tasks.json');
        fs.writeFileSync(store, '{"task_id": "x-1"}');
        const tasks = new Tasks({cfg: config, workspace, runtime: fakeRuntime(null), notifier, storePath: store});
        assert.equal(tasks.list().length, 0);
        assert.match(tasks.state().message, /could not be read \(it is not a list of task records\)/);
        assert.equal(fs.existsSync(store), false);
    });
});

describe('the start of a run', () => {
    test('reports every MCP server with the status Claude Code gave it', async () => {
        const runtime = new ClaudeCodeRuntime({
            model: 'm',
            query: async function* () {
                yield {
                    type: 'system',
                    subtype: 'init',
                    session_id: 's-1',
                    apiKeySource: 'none',
                    model: 'm',
                    mcp_servers: [
                        {name: 'house', status: 'failed'},
                        {name: 'logs', status: 'connected'},
                    ],
                };
                yield {type: 'result', result: 'done'};
            },
        });
        const events = [];
        const out = await runtime.run({prompt: 'x', cwd: '/tmp', systemPrompt: '', onEvent: (e) => events.push(e)});
        assert.equal(out.text, 'done');
        assert.deepEqual(events[0].mcp, [
            {name: 'house', status: 'failed'},
            {name: 'logs', status: 'connected'},
        ]);
    });
});

describe('the cost of a task', () => {
    test('is read from the result message, per model', () => {
        assert.equal(costOf({type: 'result', subtype: 'success'}), null);
        assert.deepEqual(
            costOf({
                type: 'result',
                total_cost_usd: 0.42,
                modelUsage: {
                    'claude-opus-5-5': {
                        inputTokens: 1,
                        outputTokens: 2,
                        cacheReadInputTokens: 3,
                        cacheCreationInputTokens: 4,
                        costUSD: 0.42,
                        webSearchRequests: 0,
                    },
                },
            }),
            {usd: 0.42, models: {'claude-opus-5-5': {input: 1, output: 2, cache_read: 3, cache_write: 4, usd: 0.42}}},
        );
    });

    test('adds up the chains of sessions', () => {
        const m = (usd, input) => ({input, output: 0, cache_read: 0, cache_write: 0, usd});
        const total = sumCosts([
            {usd: 0.1, models: {a: m(0.1, 10)}},
            {usd: 0.2, models: {a: m(0.15, 20), b: m(0.05, 5)}},
        ]);
        assert.deepEqual(total, {usd: 0.3, models: {a: m(0.25, 30), b: m(0.05, 5)}});
    });

    test('a fresh session adds to the task; the resumed one above replaced its chain', async () => {
        // Attempt 1 reports no session id, so attempt 2 cannot resume it and starts afresh.
        const base = fakeRuntime(async (call) => {
            const text = await commits(
                'svc/x.txt',
                call.attempt === 1 ? 'broken\n' : 'fixed\n',
                `Attempt ${call.attempt}`,
            )(call);
            return {text, cost: {usd: call.attempt === 1 ? 0.3 : 0.7, models: {}}};
        });
        const runtime = {
            ...base,
            async run(call) {
                const r = await base.run(call);
                return base.calls.length === 1 ? {...r, sessionId: null} : r;
            },
        };
        const {tasks} = await setup(null, {
            runtime,
            cfg: {checks: [{paths: ['svc/'], command: 'grep -q fixed svc/x.txt || { echo "broken"; exit 1; }'}]},
        });
        const t = tasks.submit({description: 'Fix svc'});
        await tasks.idle();
        const done = tasks.get(t.task_id);
        assert.equal(done.status, 'completed', done.error);
        assert.equal(base.calls.length, 2);
        assert.equal(base.calls[1].resume, null);
        assert.equal(done.cost.usd, 1);
    });
});
