/**
 * What the scenarios work with: a bare "deploy" remote with a post-receive hook whose verdict the test sets,
 * a clone for the "other developer", a fake runtime that edits and commits as the test scripts it, a
 * notifier that keeps what it was given, and an MQTT client whose broker the test plays.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run} from '../lib/git.js';

export function tempDir(name) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

const ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

export async function git(cwd, ...args) {
    const {stdout} = await run('git', [...ID, ...args], {cwd});
    return stdout.trim();
}

/**
 * A bare repository with one commit on `main` and a post-receive hook that prints `[deploy] done: <sha>`,
 * or `[deploy] failed: <reason>` while the file `deploy-fail` exists next to it.
 */
export async function makeRemote({main = 'main'} = {}) {
    const dir = tempDir('stackwright-remote');
    const bare = path.join(dir, 'repo.git');
    await git(dir, 'init', '--bare', '-b', main, bare);
    const hook = path.join(bare, 'hooks', 'post-receive');
    fs.writeFileSync(
        hook,
        `#!/bin/sh\nif [ -f "$GIT_DIR/deploy-fail" ]; then echo "[deploy] failed: $(cat "$GIT_DIR/deploy-fail")" >&2; else echo "[deploy] done: $(git rev-parse ${main})" >&2; fi\n`,
    );
    fs.chmodSync(hook, 0o755);
    const seed = path.join(dir, 'seed');
    await git(dir, 'clone', '-q', bare, seed);
    await git(seed, 'checkout', '-q', '-b', main);
    fs.writeFileSync(path.join(seed, 'README.md'), '# a stack\n');
    fs.writeFileSync(path.join(seed, 'app.txt'), 'v1\n');
    await git(seed, 'add', '.');
    await git(seed, 'commit', '-q', '-m', 'Initial');
    await git(seed, 'push', '-q', 'origin', main);
    return {
        dir,
        url: bare,
        main,
        /** A clone for someone else's pushes. */
        async other() {
            const d = path.join(dir, `other-${Math.random().toString(36).slice(2, 6)}`);
            await git(dir, 'clone', '-q', bare, d);
            return d;
        },
        async head() {
            return git(bare, 'rev-parse', main);
        },
        async log() {
            const out = await git(bare, 'log', main, '--format=%s');
            return out.split('\n').filter(Boolean);
        },
        failDeploy(reason) {
            if (reason) fs.writeFileSync(path.join(bare, 'deploy-fail'), reason);
            else fs.rmSync(path.join(bare, 'deploy-fail'), {force: true});
        },
    };
}

/** Someone else lands a commit on the remote's main. */
export async function otherPush(remote, file, content, message) {
    const d = await remote.other();
    fs.writeFileSync(path.join(d, file), content);
    await git(d, 'add', '.');
    await git(d, 'commit', '-q', '-m', message);
    await git(d, 'push', '-q', 'origin', remote.main);
    return d;
}

/**
 * The runtime as the engine sees it. `script(call)` runs per attempt with {prompt, cwd, resume, attempt}
 * and does what the agent would: edit files, commit, and report through `call.onEvent` what Claude Code
 * would. Its return is the agent's last text, or {text, cost} when the run should report a cost.
 */
export function fakeRuntime(script, {auth = 'subscription', ready = true} = {}) {
    const calls = [];
    return {
        calls,
        authInUse: auth,
        ready,
        async run({prompt, cwd, systemPrompt, resume, abortController, onEvent = () => {}}) {
            const call = {prompt, cwd, systemPrompt, resume, attempt: calls.length + 1, abortController, onEvent};
            calls.push(call);
            const out = (await script(call)) ?? 'done';
            const {text, cost} = typeof out === 'string' ? {text: out, cost: null} : out;
            return {sessionId: `session-${calls.length}`, text, apiKeySource: 'none', turns: 1, cost};
        },
    };
}

/** An agent that writes `content` to `file` and commits with `message`. */
export const commits =
    (file, content, message = `Change ${file}`) =>
    async ({cwd}) => {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), {recursive: true});
        fs.writeFileSync(path.join(cwd, file), content);
        await git(cwd, 'add', '.');
        await git(cwd, 'commit', '-q', '-m', message);
        return `I changed ${file}.`;
    };

/** A notifier that keeps what it was given and has no results topic. */
export function fakeNotifier() {
    const results = [];
    const states = [];
    return {
        results,
        states,
        untaken: [],
        publishes() {
            return false;
        },
        async result(task) {
            results.push(JSON.parse(JSON.stringify(task)));
            return {webhook: null, broker: null};
        },
        state(doc) {
            states.push(doc);
        },
    };
}

/**
 * mqtt.js's client as the notifier uses it, and the broker behind it: `mode` 'takes' acknowledges a QoS 1
 * publish at once, 'silent' keeps it unanswered until `ack()`, 'refuses' answers it with an error.
 */
export function fakeMqtt(mode = 'takes') {
    const waiting = [];
    const f = {
        mode,
        /** Every publish: {topic, doc, retain, qos}. */
        published: [],
        /** The `force` of every end(). */
        ends: [],
        on(topic) {
            return f.published.filter((p) => p.topic === topic).map((p) => p.doc);
        },
        ack() {
            for (const cb of waiting.splice(0)) cb();
        },
        client: {
            connected: true,
            handlers: {},
            on(ev, fn) {
                this.handlers[ev] = fn;
            },
            publish(topic, payload, opts, cb) {
                f.published.push({topic, doc: JSON.parse(payload), retain: opts.retain, qos: opts.qos});
                if (opts.qos !== 1) return;
                if (f.mode === 'takes') queueMicrotask(() => cb());
                else if (f.mode === 'refuses') queueMicrotask(() => cb(new Error('refused')));
                else waiting.push(cb);
            },
            end(force, _opts, cb) {
                f.ends.push(force);
                cb();
            },
        },
    };
    return f;
}
