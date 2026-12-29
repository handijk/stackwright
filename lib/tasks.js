/**
 * The tasks: a serial queue, the record of each on disk, and the loop of one task: the branch, the agent,
 * the checks, the landing on the deploy remote with its replays and its rollback, the result.
 */

import fs from 'node:fs';
import path from 'node:path';
import {applicable, runChecks} from './checks.js';
import {DEPLOY, MIRROR} from './git.js';
import {systemPrompt} from './prompt.js';

export const BRANCH_PREFIX = 'stackwright/';
export const NOTIFY = ['always', 'on_failure', 'never'];

export function slugify(text, maxLen = 40) {
    return (
        String(text)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, maxLen) || 'change'
    );
}

/** The cost of a task: its chains of sessions added up, dollars and tokens per model. */
export function sumCosts(costs) {
    const total = {usd: 0, models: {}};
    for (const c of costs) {
        total.usd += c.usd ?? 0;
        for (const [model, u] of Object.entries(c.models ?? {})) {
            const m = (total.models[model] ??= {input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0});
            for (const k of Object.keys(m)) m[k] += u[k] ?? 0;
        }
    }
    total.usd = Number(total.usd.toFixed(6));
    for (const m of Object.values(total.models)) m.usd = Number(m.usd.toFixed(6));
    return total;
}

const tail = (text, n = 40) =>
    String(text ?? '')
        .split('\n')
        .filter(Boolean)
        .slice(-n)
        .join('\n');

/** What a push or a git command said, on one line: the remote's own words when there are any, else git's last lines. */
const said = (output) => {
    const lines = String(output ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    const remote = lines
        .filter((l) => l.startsWith('remote:'))
        .map((l) => l.slice('remote:'.length).trim())
        .filter(Boolean);
    return (remote.length > 0 ? remote : lines).slice(-3).join(' | ');
};

const fixIt =
    'Inspect the code you wrote and fix the specific issue above. Make another commit on the same branch; do not start over.';

export class Tasks {
    /**
     * @param {object} a
     * @param {object} a.cfg the merged configuration
     * @param {import('./git.js').Workspace} a.workspace
     * @param {object} a.runtime run({...}), authInUse, ready
     * @param {import('./notify.js').Notifier} a.notifier
     * @param {string} a.storePath the JSON file of the task records
     * @param {string} [a.prompt] appended to the system prompt
     * @param {object} [a.mcpServers]
     * @param {(msg: string) => void} [a.log]
     * @param {() => number} [a.now]
     */
    constructor({
        cfg,
        workspace,
        runtime,
        notifier,
        storePath,
        prompt = '',
        mcpServers = {},
        log = () => {},
        now = Date.now,
    }) {
        this.cfg = cfg;
        this.ws = workspace;
        this.runtime = runtime;
        this.notifier = notifier;
        this.storePath = storePath;
        this.extraPrompt = prompt;
        this.mcpServers = mcpServers;
        this.log = log;
        this.now = now;
        this.tasks = new Map();
        this.queue = [];
        this.current = null;
        /**
         * What a person has to look at and that is not one task's to carry: sentences, kept until a task
         * lands. A task's own escalation is on its record (`escalation`), so that it outlives a restart.
         */
        this.escalations = [];
        /** Why the task records cannot be written, for as long as they cannot. */
        this.recordsProblem = null;
        this.load();
    }

    get queued() {
        return this.queue.length;
    }

    get running() {
        return this.current !== null;
    }

    get notReadyMessage() {
        const pin = this.cfg.agent.auth;
        const what =
            pin === 'subscription'
                ? 'subscription login (CLAUDE_CODE_OAUTH_TOKEN)'
                : pin === 'api-key'
                  ? 'API key (ANTHROPIC_API_KEY)'
                  : 'credential (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN)';
        return `stackwright has no ${what} and takes no tasks`;
    }

    /** Read the records. No file is a first start; a file that cannot be read is moved aside and said. */
    load() {
        let text;
        try {
            text = fs.readFileSync(this.storePath, 'utf-8');
        } catch (err) {
            // expected: no file yet is a first start
            if (err?.code === 'ENOENT') return;
            return this.setAside(err);
        }
        try {
            const records = JSON.parse(text);
            if (!Array.isArray(records)) throw new Error('it is not a list of task records');
            for (const t of records) this.tasks.set(t.task_id, t);
        } catch (err) {
            this.tasks.clear();
            this.setAside(err);
        }
    }

    /**
     * Records that cannot be read are not started over on: the file is kept under another name, so that the
     * next write does not replace it, and the state says that what was in flight is not reported.
     */
    setAside(err) {
        const aside = `${this.storePath}.unreadable-${this.now()}`;
        let kept = `moved to ${aside}`;
        try {
            fs.renameSync(this.storePath, aside);
        } catch (again) {
            kept = `could not be moved aside (${again.message})`;
        }
        const sentence = `the task records at ${this.storePath} could not be read (${err.message}) and were ${kept}; tasks that were queued or running before this start are not reported`;
        this.log(sentence);
        this.escalations.push(sentence);
    }

    /**
     * Write the records; answers whether that worked. While it does not, the state says action_required
     * with the reason and new tasks are refused. A task under way goes on and hands its result out.
     */
    save() {
        let problem = null;
        try {
            fs.mkdirSync(path.dirname(this.storePath), {recursive: true});
            const tmp = `${this.storePath}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.list().slice(0, 1000), null, 2));
            fs.renameSync(tmp, this.storePath);
        } catch (err) {
            problem = `task records cannot be written to ${this.storePath}: ${err.message}`;
        }
        if (problem !== this.recordsProblem) {
            this.log(problem ?? `task records are written to ${this.storePath} again`);
            this.recordsProblem = problem;
            this.publishState();
        }
        return problem === null;
    }

    /** Newest first. */
    list() {
        return [...this.tasks.values()].sort((a, b) => b.started_at - a.started_at);
    }

    get(id) {
        return this.tasks.get(id) ?? null;
    }

    /** Queue a task. Resolves with its record as queued; throws on a body that is not one. */
    submit({description, context, notify, webhook} = {}) {
        description = typeof description === 'string' ? description.trim() : '';
        if (!description) throw new Error('description required');
        if (notify !== undefined && !NOTIFY.includes(notify))
            throw new Error(`notify must be one of ${NOTIFY.join(', ')}`);
        if (webhook !== undefined && !/^https?:\/\//.test(String(webhook)))
            throw new Error('webhook must be an http(s) URL');
        const ts = this.now();
        const id = `${ts}-${Math.random().toString(36).slice(2, 8)}`;
        const task = {
            task_id: id,
            branch: `${BRANCH_PREFIX}${slugify(description)}-${id}`,
            description,
            ...(typeof context === 'string' ? {context} : {}),
            ...(notify ? {notify} : {}),
            ...(webhook ? {webhook} : {}),
            status: 'queued',
            started_at: ts,
        };
        this.tasks.set(id, task);
        if (!this.save()) {
            // A task that is in no record would answer 404 to whoever follows it, and be gone after a restart.
            this.tasks.delete(id);
            throw Object.assign(new Error(`${this.recordsProblem}; the task was not taken`), {status: 500});
        }
        this.queue.push(id);
        this.log(`queued ${id}: ${description.slice(0, 80)}`);
        this.publishState();
        const queued = {...task};
        this.pump();
        return queued;
    }

    pump() {
        if (this.current || this.queue.length === 0) return;
        const id = this.queue.shift();
        this.current = id;
        this.runTask(this.tasks.get(id))
            .catch((err) => this.fellThrough(id, err))
            .finally(() => {
                this.current = null;
                this.pump();
            });
    }

    /**
     * Something threw out of the task's own handling: before its first step, or while its result was handed
     * out. The task is not left running for ever: it fails with what was thrown and is reported like any
     * other, and the state says a person has to look.
     */
    async fellThrough(id, err) {
        const t = this.tasks.get(id);
        const why = err?.message ?? String(err);
        this.log(`${id}: ${why}`);
        try {
            if (t.status === 'running' || t.status === 'queued') {
                t.status = 'failed';
                t.error = `stackwright itself failed on this task: ${why}`;
                t.finished_at = this.now();
                this.escalate(t, `Task ${t.branch}: stackwright itself failed on it (${why}); a person has to look`);
                await this.deliver(t);
            } else {
                // The task had its outcome; what threw came after it, while the result was handed out.
                this.escalate(
                    t,
                    `Task ${t.branch} ended ${t.status}, but handing its result out failed (${why}); GET /tasks/${id} has it`,
                );
                this.save();
            }
            this.publishState();
        } catch (again) {
            const sentence = `Task ${id}: its failure could not be reported (${again?.message ?? again}); GET /tasks/${id} has what is known`;
            this.log(sentence);
            this.escalations.push(sentence);
        }
    }

    /**
     * Resolves when nothing is queued or running. With a limit it rejects when that takes longer, and says
     * what is still in flight: a caller that cannot wait for ever (a test, a shutdown) gives one.
     */
    async idle(timeoutMs = 0) {
        const until = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
        while (this.current || this.queue.length > 0) {
            if (Date.now() > until)
                throw new Error(
                    `not idle after ${timeoutMs} ms: ${this.current ? `${this.current} is running` : 'nothing is running'}, ${this.queue.length} queued`,
                );
            await new Promise((r) => setTimeout(r, 20));
        }
    }

    /** Put on a task's record what a person has to look at. It stays there, and in the state, until a task lands. */
    escalate(task, message) {
        task.escalation = task.escalation ? `${task.escalation}; ${message}` : message;
    }

    /** A task landed: a push went through and its deploy reported done, so what was escalated before is behind us. */
    clearEscalations() {
        this.escalations = [];
        for (const t of this.tasks.values()) delete t.escalation;
    }

    /** Everything the state says action_required for, as sentences. */
    needs() {
        return [
            ...this.list()
                .filter((t) => t.escalation)
                .map((t) => t.escalation),
            ...this.escalations,
            ...(this.recordsProblem ? [this.recordsProblem] : []),
            ...(this.runtime.ready ? [] : [this.notReadyMessage]),
        ];
    }

    /** The state as the retained document says it. */
    state() {
        const at = new Date(this.now()).toISOString();
        const auth = this.runtime.authInUse;
        // Results the broker has not taken ride along on every state, whatever else it says.
        const untaken = this.notifier.untaken;
        const out = untaken.length > 0 ? {results_untaken: {count: untaken.length, tasks: untaken}} : {};
        const say = (message) =>
            untaken.length > 0 ? `${message}; ${untaken.length} result(s) not taken by the MQTT broker` : message;
        const active = this.list().filter((t) => t.status === 'running' || t.status === 'queued');
        const flight =
            active.length > 0
                ? {
                      message: `${active.length} task(s) in flight: ${active.map((t) => t.branch).join(', ')}`,
                      tasks: active.map((t) => t.task_id),
                  }
                : null;
        // What needs a person stays in the state while other tasks run: the next task does not answer it.
        const needs = this.needs();
        if (needs.length > 0)
            return {
                status: 'action_required',
                message: say([...needs, ...(flight ? [flight.message] : [])].join('; ')),
                ...(flight ? {tasks: flight.tasks} : {}),
                auth,
                ...out,
                at,
            };
        if (!flight) return {status: 'idle', message: say('idle, no tasks in flight'), auth, ...out, at};
        return {status: 'running', message: say(flight.message), tasks: flight.tasks, auth, ...out, at};
    }

    publishState() {
        this.notifier.state(this.state());
    }

    /**
     * Hand a finished task's result out. The webhook is waited for, the broker is not: from before the
     * publish until the broker's acknowledgement the record says `result_taken: false`, the state lists the
     * task under `results_untaken`, and the next start publishes the result again. A webhook that never
     * took the result leaves `webhook_taken: false` on the record and an escalation in the state.
     */
    async deliver(task) {
        if (this.notifier.publishes(task)) task.result_taken = false;
        this.save();
        const sent = await this.notifier.result(task);
        if (sent.webhook !== null) {
            // The webhook is tried a few times and then given up on for good: the record and the state keep that.
            task.webhook_taken = sent.webhook;
            if (!sent.webhook) {
                this.log(`${task.task_id} result did not reach the webhook; GET /tasks/${task.task_id} has it`);
                this.escalate(
                    task,
                    `Task ${task.branch}: its result did not reach the webhook; GET /tasks/${task.task_id} has it`,
                );
            }
            this.save();
        }
        if (sent.broker) this.whenTaken(task, sent.broker);
    }

    /** Mark the record once the broker has the result. Not awaited: the queue goes on while the broker is away. */
    whenTaken(task, broker) {
        // The promise never rejects; a refusal is in the notifier's log and leaves the record as it is.
        broker
            .then((taken) => {
                if (!taken) return;
                task.result_taken = true;
                this.save();
                this.publishState();
            })
            .catch((err) => this.log(`${task.task_id}: its result was taken, but saying so failed: ${err.message}`));
    }

    /**
     * After a restart. A result the broker had not taken is published again. A task that was running and
     * whose own commits are on the remote's main landed (the result was lost to the restart, and with it
     * the deploy's answer); one that was running otherwise, its branch still where it started included,
     * and one that was queued, failed.
     */
    async recover() {
        for (const t of this.list()) {
            if (t.result_taken !== false || t.status === 'running' || t.status === 'queued') continue;
            if (!this.notifier.publishes(t)) {
                this.log(
                    `${t.task_id}: the broker never took its result and there is no results topic for it now; GET /tasks/${t.task_id} has it, it is not tried again`,
                );
                delete t.result_taken;
                continue;
            }
            this.log(`${t.task_id}: the broker had not taken its result before the restart; publishing it again`);
            this.whenTaken(t, this.notifier.publishResult(t));
        }
        let asked = false;
        // Why the remote could not be asked where its main is, when it could not: the ref in the clone is then
        // as old as the last fetch, and "not on main" is not an answer.
        let unreachable = null;
        for (const t of this.list()) {
            if (t.status !== 'running' && t.status !== 'queued') continue;
            let lost = 'stackwright restarted while the task was in flight';
            if (t.status === 'running') {
                if (!asked) {
                    asked = true;
                    try {
                        await this.ws.remoteMain();
                    } catch (err) {
                        unreachable = err.message;
                        this.log(`${DEPLOY} could not be asked where ${this.cfg.repository.main} is: ${unreachable}`);
                    }
                }
                lost = await this.lostToRestart(t, unreachable);
            }
            if (lost) {
                t.status = 'failed';
                t.error = lost;
                this.log(`${t.task_id} failed: ${lost}`);
            } else {
                t.status = 'completed';
                t.summary = `Branch ${t.branch} landed; the result was lost to a restart of stackwright.`;
                // The restart cut the push off, so nobody read what the remote's hook answered.
                if (this.cfg.repository.deployDonePattern) {
                    t.error =
                        "the deploy's verdict is not known: stackwright restarted before it read the answer to the push";
                    t.summary += ` The push reached ${this.cfg.repository.main}, but its answer was not read, so whether the deploy went through is not known: check it.`;
                }
                this.log(`${t.task_id} landed before the restart${t.error ? `; ${t.error}` : ''}`);
            }
            t.finished_at = this.now();
            await this.deliver(t);
        }
        this.save();
    }

    /**
     * Why a task that was running when stackwright stopped counts as failed, or null when it landed: its
     * branch has commits of its own and they are on the remote's main. A branch still at the commit it was
     * made from is on main too, and did nothing. A record from before 0.1.3 does not say where its branch
     * started; there the commits the record lists are the evidence that the branch had any. When the remote
     * could not be asked (`unreachable`), a branch that is on the clone's copy of main still landed, and one
     * that is not may have: the reason says that it is not known.
     */
    async lostToRestart(t, unreachable = null) {
        const restarted = 'stackwright restarted while the task was in flight';
        const main = this.cfg.repository.main;
        let tip;
        try {
            tip = await this.ws.tip(t.branch);
        } catch (err) {
            return `${restarted}, and its branch could not be read: ${err.message}`;
        }
        if (!tip) return restarted;
        let onMain;
        try {
            onMain = await this.ws.isAncestor(t.branch, `${DEPLOY}/${main}`);
        } catch (err) {
            return `${restarted}, and whether its branch is on ${main} could not be read: ${err.message}`;
        }
        if (!onMain)
            return unreachable
                ? `${restarted}; whether its commits reached ${main} is not known, because ${DEPLOY} could not be asked: ${unreachable}`
                : restarted;
        if (t.branched_from) return tip === t.branched_from ? `${restarted}, before its first commit` : null;
        return (t.commits?.length ?? 0) > 0
            ? null
            : `${restarted}; its record lists no commit, so nothing counts as landed`;
    }

    async runTask(task) {
        const {attempts, attemptTimeoutMinutes} = this.cfg.agent;
        const main = this.cfg.repository.main;
        const ws = this.ws;
        task.status = 'running';
        this.save();
        this.publishState();
        let finished = false;
        // MCP servers Claude Code could not use when a run started: name → the status it gave.
        const withoutMcp = new Map();
        // What is wrong with the remote's main after a deploy that failed, until a rollback or a landing has put it right.
        let unrewound = null;
        const finish = async () => {
            if (finished) return;
            finished = true;
            task.finished_at = task.finished_at ?? this.now();
            if (withoutMcp.size > 0)
                task.summary = [
                    task.summary ?? '',
                    '',
                    `The agent worked without these MCP servers, which Claude Code could not use when a run started: ${[...withoutMcp].map(([name, status]) => `${name} (${status})`).join(', ')}.`,
                ]
                    .join('\n')
                    .trim();
            if (task.cost) this.log(`${task.task_id} cost $${task.cost.usd.toFixed(2)} (Claude Code's estimate)`);
            await this.deliver(task);
            this.publishState();
        };
        const prompt = systemPrompt({cwd: ws.dir, main, checks: this.cfg.checks, extra: this.extraPrompt});
        const brief = task.context
            ? `${task.description}\n\n--- Context from the caller ---\n${task.context}`
            : task.description;

        try {
            await ws.startBranch(task.branch);
            // Where the branch started: after a restart, a branch still here did nothing (see lostToRestart).
            task.branched_from = await ws.head();
            this.save();
            this.log(`${task.task_id} on ${task.branch}`);
            let lastText = '';
            let lastFailure = null;
            let sessionId = null;
            let resumable = false;
            let commits = [];
            let succeededAt = 0;
            // Commits an earlier attempt left on the branch without landing them (it was aborted, or it stopped
            // with uncommitted work): the next attempt's to finish.
            let carried = false;
            // The failure text says itself how to go on: there may be no code to fix, or no commit to make.
            let toldHow = false;
            // Attempts so far that made no commit and stopped with uncommitted work.
            let untidy = 0;
            // A run's cost is cumulative over its session, so a resumed attempt's figure replaces the chain's.
            const chains = new Map(); // chain key → the latest cost of that chain of sessions
            const chainOf = new Map(); // session id → chain key

            for (let attempt = 1; attempt <= attempts; attempt++) {
                const before = await ws.head();
                const resume = lastFailure && resumable && sessionId ? sessionId : null;
                const hint = toldHow ? '' : `\n\n${fixIt}`;
                toldHow = false;
                const text = !lastFailure
                    ? brief
                    : resume
                      ? `Your last attempt did not land:\n${lastFailure}${hint}`
                      : `${brief}\n\n--- The previous attempt did not land ---\n${lastFailure}${hint}`;
                resumable = false;
                this.log(`${task.task_id} attempt ${attempt}/${attempts}${resume ? ` (resuming ${resume})` : ''}`);

                const abortController = new AbortController();
                let timedOut = false;
                let aborted = null;
                const timer = setTimeout(() => {
                    timedOut = true;
                    abortController.abort();
                }, attemptTimeoutMinutes * 60_000);
                try {
                    const result = await this.runtime.run({
                        prompt: text,
                        cwd: ws.dir,
                        systemPrompt: prompt,
                        mcpServers: this.mcpServers,
                        resume,
                        abortController,
                        onEvent: (e) => {
                            if (e.type === 'init') {
                                this.log(
                                    `${task.task_id} runs on ${e.apiKeySource === 'none' || e.apiKeySource === 'oauth' ? 'the subscription login' : `API key (${e.apiKeySource})`}, model ${e.model}`,
                                );
                                for (const s of e.mcp ?? []) {
                                    if (s.status === 'connected') continue;
                                    this.log(
                                        `${task.task_id} MCP server ${s.name} is ${s.status} at the start of the run`,
                                    );
                                    // "pending" may still connect and "disabled" is the operator's choice; the rest is a server the agent does not have.
                                    if (s.status !== 'pending' && s.status !== 'disabled')
                                        withoutMcp.set(s.name, s.status);
                                }
                            } else if (e.type === 'tool') this.log(`${task.task_id} tool ${e.name}`);
                            else if (e.text) this.log(`${task.task_id} agent: ${e.text.slice(0, 200)}`);
                        },
                    });
                    if (result?.sessionId) sessionId = result.sessionId;
                    if (result?.text) lastText = result.text;
                    if (result?.cost) {
                        const key = resume
                            ? (chainOf.get(resume) ?? resume)
                            : (result.sessionId ?? `attempt-${attempt}`);
                        if (result.sessionId) chainOf.set(result.sessionId, key);
                        chains.set(key, result.cost);
                        task.cost = sumCosts(chains.values());
                    }
                } catch (err) {
                    if (!timedOut) throw err;
                    // The abort ends the run with an error; the log line below carries what it said.
                    aborted = err;
                } finally {
                    clearTimeout(timer);
                }
                resumable = !timedOut;

                const after = await ws.head();
                if (timedOut) {
                    // An aborted attempt is a failed attempt whatever it committed: the agent did not get to
                    // say it was done, so nothing of it is checked or landed. Its commits wait for the next one.
                    const made = after !== before;
                    carried = carried || made;
                    const gone = await ws.uncommitted();
                    await ws.discardUncommitted();
                    this.log(
                        `${task.task_id} attempt ${attempt} timed out after ${attemptTimeoutMinutes} min ${made ? 'with commits on the branch, which are not landed' : 'without a commit'}; uncommitted work discarded${gone.length > 0 ? `: ${gone.join(', ')}` : ' (there was none)'}${aborted ? ` (the run ended with: ${String(aborted?.message ?? aborted).slice(0, 200)})` : ''}`,
                    );
                    lastFailure = [
                        `Attempt ${attempt} exceeded the ${attemptTimeoutMinutes}-minute limit and was aborted.`,
                        carried
                            ? `The commits made before an abort are on this branch (\`git log ${main}..HEAD\`); nothing of them is checked or landed yet. Whatever was not committed at the abort is gone. Go on from those commits and commit what is missing; if nothing is missing, say so and stop without a commit, and the branch is checked and landed as it is.`
                            : 'Nothing was committed, and whatever was not committed at the abort is gone. The previous reasoning may have been stuck in a loop; take a simpler, more direct approach this time.',
                        ...(gone.length > 0
                            ? [`What was discarded at the abort (\`git status\` format):\n${gone.join('\n')}`]
                            : []),
                    ].join(' ');
                    toldHow = true;
                    continue;
                }
                // Commits of this attempt, or of an aborted one before it that this attempt took over.
                const landed = after !== before || carried;
                carried = false;
                const headRef = await ws.headRef();
                if (headRef !== `refs/heads/${task.branch}`) {
                    task.status = 'failed';
                    task.error = `the agent moved HEAD off the task branch (now ${headRef || 'detached'})`;
                    task.summary = [
                        `Branch ${task.branch} kept for inspection.`,
                        '',
                        'Last agent output:',
                        lastText || '(empty)',
                    ].join('\n');
                    return;
                }
                // Only commits are checked and landed. What the agent left in the work tree is not thrown away
                // unseen and the rest landed without it: the attempt fails and the agent is told what it left.
                const left = await ws.uncommitted();
                if (left.length > 0) {
                    carried = landed;
                    if (!landed) untidy++;
                    this.log(
                        `${task.task_id} attempt ${attempt}: the agent stopped with uncommitted work, nothing is landed: ${left.join(', ')}`,
                    );
                    lastFailure = [
                        'You stopped with work that is in no commit (`git status` format):',
                        ...left,
                        '',
                        `Only commits are checked and landed, so nothing was${landed ? '; the commits you made are still on this branch' : ''}. Commit what belongs to the task (a new file needs \`git add\`), remove or revert what does not, and stop with a clean \`git status\`. If nothing has to change after all, a clean tree without a new commit is an answer too.`,
                    ].join('\n');
                    toldHow = true;
                    continue;
                }
                if (!landed) {
                    // Attempts that only left uncommitted work behind did not change the question: no commit is still "no changes".
                    if (attempt === 1 || untidy === attempt - 1) {
                        task.status = 'no-changes';
                        task.summary = lastText || 'The agent made no changes.';
                        return;
                    }
                    task.status = 'failed';
                    task.error = `the agent did not commit a fix on attempt ${attempt}`;
                    task.summary = [
                        `Branch ${task.branch} kept for inspection.`,
                        '',
                        'Last failure that was fed back:',
                        lastFailure ?? '(none)',
                        '',
                        'Last agent output:',
                        lastText || '(empty)',
                    ].join('\n');
                    return;
                }

                commits = await ws.commitsSince(main);
                task.commits = commits.map((c) => c.sha);
                this.save();

                const due = applicable(this.cfg.checks, await ws.changedFiles(main));
                if (due.length > 0) {
                    const check = await runChecks(due, {
                        cwd: ws.dir,
                        timeoutMs: this.cfg.checkTimeoutMinutes * 60_000,
                        log: (m) => this.log(`${task.task_id} ${m}`),
                    });
                    // What the checks wrote into the clone is theirs, not the agent's: it goes, and the log says what.
                    const debris = await ws.uncommitted();
                    if (debris.length > 0) {
                        this.log(`${task.task_id} the checks left files in the clone, removed: ${debris.join(', ')}`);
                        await ws.discardUncommitted();
                    }
                    if (!check.ok) {
                        lastFailure = `The check \`${check.failed.command}\` failed:\n${check.failed.output}`;
                        this.log(`${task.task_id} attempt ${attempt}: a check failed`);
                        continue;
                    }
                }

                const land = await this.land(task);
                if (land.commits) {
                    commits = land.commits;
                    task.commits = commits.map((c) => c.sha);
                    this.save();
                }
                if (land.rebaseConflict) {
                    lastFailure = [
                        `\`${main}\` moved while you worked, and your commits no longer apply on top of it: \`git rebase ${DEPLOY}/${main}\` hit conflicts.`,
                        `Run \`git rebase ${DEPLOY}/${main}\` on this branch yourself, resolve each conflict so that both the other change and yours are kept, and finish the rebase. Do not discard the other side.`,
                        '',
                        land.rebaseConflict,
                    ].join('\n');
                    this.log(`${task.task_id} attempt ${attempt}: the rebase conflicted`);
                    await ws.checkout(task.branch).catch(() => {});
                    continue;
                }
                if (land.deployFailure) {
                    let remote;
                    try {
                        remote = await ws.remoteMain();
                    } catch (err) {
                        // Without the remote's answer a forced push could remove someone else's commit, so there is none.
                        task.status = 'failed';
                        task.error = `deploy failed; ${DEPLOY}/${main} could not be read afterwards, so it was not rewound: ${said(err.message)}`;
                        task.summary = [
                            `Branch ${task.branch} kept for inspection.`,
                            `${main} was NOT rewound: nobody could see whether ${DEPLOY} holds ${land.mergedSha.slice(0, 10)}, whose deploy failed, or someone else's commit.`,
                            '',
                            'The deploy failure:',
                            land.deployFailure,
                        ].join('\n');
                        this.escalate(
                            task,
                            `Task ${task.branch}: the deploy failed and ${DEPLOY}/${main} could not be read afterwards; it may still hold ${land.mergedSha.slice(0, 10)}, whose deploy failed; a person has to look`,
                        );
                        return;
                    }
                    if (remote !== land.preMergeSha && remote !== land.mergedSha) {
                        this.escalate(
                            task,
                            `Task ${task.branch}: the deploy failed and ${DEPLOY}/${main} moved meanwhile (expected ${land.preMergeSha.slice(0, 10)} or ${land.mergedSha.slice(0, 10)}, found ${remote.slice(0, 10)}); a person has to reconcile`,
                        );
                        task.status = 'failed';
                        task.error = `deploy failed; a concurrent push to ${DEPLOY}/${main} blocked the rollback`;
                        task.summary = [
                            `Branch ${task.branch} kept for inspection.`,
                            `${main} was NOT rewound: that would destroy the concurrent commit.`,
                            '',
                            'The deploy failure:',
                            land.deployFailure,
                        ].join('\n');
                        return;
                    }
                    if (remote === land.mergedSha) {
                        const holds = `${DEPLOY}/${main} still holds ${land.mergedSha.slice(0, 10)}, whose deploy failed`;
                        unrewound = `${holds}: the rollback stopped before its push`;
                        await ws.resetMainTo(land.preMergeSha);
                        const back = await ws.pushMain(DEPLOY, {force: true});
                        if (!back.ok) {
                            unrewound = `${holds}: the push that rewinds it was refused (${said(back.output)})`;
                            this.log(`${task.task_id} rollback push failed: ${tail(back.output, 5)}`);
                        } else if (this.deployDone && !this.deployDone.test(back.output)) {
                            // The rollback is a push like any other: the remote deploys it and says how that went.
                            unrewound = `${DEPLOY}/${main} is back at ${land.preMergeSha.slice(0, 10)}, but the deploy of that rollback did not report done (${said(back.output) || 'the push printed nothing'})`;
                            this.log(
                                `${task.task_id} attempt ${attempt}: deploy failed; ${main} back at ${land.preMergeSha.slice(0, 10)}, and the deploy of the rollback did not report done:\n${tail(back.output, 20)}`,
                            );
                        } else {
                            unrewound = null;
                            this.log(
                                `${task.task_id} attempt ${attempt}: deploy failed; ${main} back at ${land.preMergeSha.slice(0, 10)}`,
                            );
                        }
                    } else {
                        await ws.resetMainTo(land.preMergeSha);
                        this.log(`${task.task_id} attempt ${attempt}: the push did not land`);
                    }
                    await ws.checkout(task.branch).catch(() => {});
                    lastFailure = `The deploy failed:\n${land.deployFailure}`;
                    continue;
                }

                task.status = 'completed';
                task.summary = [
                    attempt === 1 ? 'Landed on the first attempt.' : `Landed after ${attempt} attempts.`,
                    `Branch: ${task.branch}`,
                    'Commits:',
                    ...commits.map((c) => `  ${c.sha} ${c.subject}`),
                    ...(lastText ? ['', lastText] : []),
                ].join('\n');
                succeededAt = attempt;
                // A push went through and its deploy reported done: main is right again, and what was escalated is behind us.
                unrewound = null;
                this.clearEscalations();
                // Before the result goes out, so that the result can say how it went.
                if (this.cfg.repository.mirror) {
                    const mirror = await ws.pushMain(MIRROR);
                    if (!mirror.ok) {
                        const why = tail(mirror.output, 3);
                        this.log(`${task.task_id} mirror push failed: ${why}`);
                        task.error = `landed, but the push to the mirror failed: ${said(mirror.output)}`;
                        task.summary += `\n\nThe push to the mirror failed, so the mirror does not have this change:\n${why}`;
                        this.escalate(
                            task,
                            `Task ${task.branch} landed, but the push to the mirror failed; the mirror no longer follows ${main}`,
                        );
                    }
                }
                await finish();
                break;
            }

            if (succeededAt === 0) {
                task.status = 'failed';
                task.error = `not landed after ${attempts} attempts`;
                task.summary = [
                    `Branch ${task.branch} kept for inspection.`,
                    '',
                    'Last failure:',
                    lastFailure ?? '(unknown)',
                    '',
                    'Last agent output:',
                    lastText || '(empty)',
                ].join('\n');
                this.escalate(task, `Task ${task.branch} failed after ${attempts} attempts; a person has to look`);
                return;
            }

            this.log(`${task.task_id} ${task.status}: ${commits.length} commit(s), ${succeededAt} attempt(s)`);
        } catch (err) {
            // The task had landed: what threw came after it, and does not turn a landing into a failure.
            if (task.status === 'completed') throw err;
            task.status = 'failed';
            task.error = err?.message ?? String(err);
            this.log(`${task.task_id} failed: ${task.error}`);
        } finally {
            if (unrewound && task.status === 'failed') {
                // No later attempt put it right: the result and the state say where main was left.
                task.error = `${task.error}; ${unrewound}`;
                this.escalate(task, `Task ${task.branch}: ${unrewound}; a person has to look`);
            }
            await finish();
        }
    }

    /** What the output of a push must match for its deploy to count as done, or null when git's verdict is the verdict. */
    get deployDone() {
        const pattern = this.cfg.repository.deployDonePattern;
        return pattern ? new RegExp(pattern) : null;
    }

    /**
     * Land the branch: replayed on the remote's current main, fast-forwarded, pushed; a push that lost a race
     * is replayed. {commits, preMergeSha, mergedSha, rebaseConflict, deployFailure}.
     */
    async land(task) {
        const {pushRetries, main} = this.cfg.repository;
        const done = this.deployDone;
        const out = {commits: null, preMergeSha: '', mergedSha: '', rebaseConflict: null, deployFailure: null};
        const tries = Math.max(1, Number(pushRetries) || 1);
        for (let i = 1; i <= tries; i++) {
            await this.ws.checkout(task.branch).catch(() => {});
            const conflict = await this.ws.rebaseOnRemoteMain();
            if (conflict) {
                out.rebaseConflict = conflict;
                return out;
            }
            out.commits = await this.ws.commitsSince(`${DEPLOY}/${main}`);
            const {before, after} = await this.ws.fastForwardMain(task.branch);
            out.preMergeSha = before;
            out.mergedSha = after;
            const push = await this.ws.pushMain(DEPLOY);
            if (push.ok) {
                if (done && !done.test(push.output)) {
                    out.deployFailure = tail(push.output) || '(the push printed nothing)';
                    this.log(`${task.task_id} push output:\n${tail(push.output, 20)}`);
                } else {
                    out.deployFailure = null;
                    const said = tail(push.output, 5);
                    if (said) this.log(`${task.task_id} push: ${said.split('\n').at(-1)}`);
                }
                return out;
            }
            if (push.rejected && i < tries) {
                this.log(
                    `${task.task_id} push lost a race with another push (try ${i}/${tries}); replaying on the new ${main}`,
                );
                continue;
            }
            out.deployFailure = tail(push.output);
            return out;
        }
        return out;
    }
}
