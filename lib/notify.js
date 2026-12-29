/**
 * Where results and the state go: the webhook (the task's own or the configured one, retried), the
 * results topic (QoS 1, followed until the broker has acknowledged it), and the state retained on MQTT.
 */

import mqtt from 'mqtt';

/** The result of a task as it is delivered. */
export function resultDocument(task) {
    return {
        task_id: task.task_id,
        branch: task.branch,
        status: task.status,
        commits: task.commits ?? [],
        summary: task.summary ?? '',
        error: task.error ?? null,
        cost: task.cost ?? null,
        description: task.description,
        notify: task.notify ?? 'always',
        finished_at: new Date(task.finished_at ?? Date.now()).toISOString(),
    };
}

export class Notifier {
    /**
     * @param {object} a
     * @param {string|null} [a.webhook]
     * @param {object|null} [a.mqtt] {url, username, password, resultsTopic, stateTopic}
     * @param {(msg: string) => void} [a.log]
     * @param {typeof fetch} [a.fetch]
     * @param {typeof mqtt.connect} [a.connect]
     * @param {number[]} [a.retryDelaysMs] the waits between webhook tries
     * @param {number} [a.ackWarnMs] how long the broker may take over a result before the log says so
     * @param {number} [a.closeWaitMs] how long close() waits for the broker to take the results still out
     */
    constructor({
        webhook = null,
        mqtt: mq = null,
        log = () => {},
        fetch: fetchImpl = globalThis.fetch,
        connect = mqtt.connect,
        retryDelaysMs = [5_000, 30_000],
        ackWarnMs = 30_000,
        closeWaitMs = 2_000,
    } = {}) {
        this.webhook = webhook;
        this.log = log;
        this.fetch = fetchImpl;
        this.retryDelaysMs = retryDelaysMs;
        this.ackWarnMs = ackWarnMs;
        this.closeWaitMs = closeWaitMs;
        this.client = null;
        this.topics = null;
        /** The connection to the broker as it is now, null without MQTT: {connected, error}. */
        this.link = null;
        /** The results the broker has not acknowledged: task id → {said, refused, timer}. */
        this.out = new Map();
        if (mq?.url) {
            this.topics = {results: mq.resultsTopic, state: mq.stateTopic};
            this.client = connect(mq.url, {
                username: mq.username,
                password: mq.password,
                clientId: `stackwright_${Math.random().toString(16).slice(2, 10)}`,
                reconnectPeriod: 5000,
            });
            const link = (this.link = {connected: false, error: null});
            this.client.on('connect', () => {
                link.connected = true;
                link.error = null;
                log(`mqtt connected ${mq.url}`);
            });
            // mqtt.js tries again by itself; one line per lost connection, not one per try.
            this.client.on('close', () => {
                if (link.connected) log(`mqtt: the connection to ${mq.url} is gone; trying again every 5 s`);
                link.connected = false;
            });
            this.client.on('error', (err) => {
                link.error = String(err?.message ?? err);
                log(`mqtt: ${link.error}`);
            });
        }
    }

    /**
     * The connection to the broker: {connected, error: the last error since it was last connected}, or
     * null without MQTT. While it is away the retained state on the broker is the last one that got
     * through; `/health` shows this, so that a reader can tell.
     */
    get mqtt() {
        return this.link ? {...this.link} : null;
    }

    /** The ids of the tasks whose result the broker has not taken. */
    get untaken() {
        return [...this.out.keys()];
    }

    /** Whether `notify` lets this task's result out at all. */
    wants(task) {
        const notify = task.notify ?? 'always';
        return !(notify === 'never' || (notify === 'on_failure' && task.status !== 'failed'));
    }

    /** Whether this task's result goes to the results topic: there is one, and `notify` allows it. */
    publishes(task) {
        return Boolean(this.client && this.topics?.results) && this.wants(task);
    }

    /**
     * Deliver a task's result as its `notify` allows. Resolves, once the webhook has answered or given up,
     * with {webhook, broker}. `webhook`: whether the POST got through, null when none was due. `broker`: a
     * promise of whether the broker took the publish, null when none was due. The broker is not waited for
     * here: it can be away for as long as it likes.
     */
    async result(task) {
        if (!this.wants(task)) return {webhook: null, broker: null};
        const broker = this.publishes(task) ? this.publishResult(task) : null;
        const url = task.webhook ?? this.webhook;
        const webhook = url ? await this.post(url, resultDocument(task)) : null;
        return {webhook, broker};
    }

    /**
     * Publish a task's result on the results topic at QoS 1. mqtt.js keeps the message until the broker
     * acknowledges it and sends it again after a reconnect, so the promise stays open for as long as the
     * broker is away. It resolves with whether the broker took it and never rejects; until then, and after
     * a refusal, the task is in `untaken`.
     */
    publishResult(task) {
        const id = task.task_id;
        const entry = {said: false, refused: false, timer: null};
        clearTimeout(this.out.get(id)?.timer);
        this.out.set(id, entry);
        const waits = (how) => {
            entry.said = true;
            this.log(`mqtt: the result of ${id} ${how}`);
        };
        return new Promise((resolve) => {
            const answered = (err) => {
                clearTimeout(entry.timer);
                if (err) {
                    entry.refused = true;
                    this.log(
                        `mqtt: the result of ${id} was not taken by the broker: ${err?.message ?? err}; the next start publishes it again`,
                    );
                } else {
                    if (this.out.get(id) === entry) this.out.delete(id);
                    if (entry.said) this.log(`mqtt: the result of ${id} was taken by the broker`);
                }
                resolve(!err);
            };
            entry.timer = setTimeout(
                () => waits(`was not taken by the broker within ${this.ackWarnMs / 1000} s; it stays queued`),
                this.ackWarnMs,
            );
            entry.timer.unref?.();
            try {
                if (this.client.connected === false)
                    waits('waits for the broker: not connected, it is sent when the connection is back');
                const payload = JSON.stringify(resultDocument(task));
                this.client.publish(this.topics.results, payload, {retain: false, qos: 1}, answered);
            } catch (err) {
                answered(err);
            }
        });
    }

    state(doc) {
        this.publish(this.topics?.state, doc, true);
    }

    publish(topic, doc, retain) {
        if (!this.client || !topic) return;
        this.client.publish(topic, JSON.stringify(doc), {retain, qos: 0});
    }

    async post(url, doc) {
        for (let i = 0; ; i++) {
            try {
                const res = await this.fetch(url, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(doc),
                    signal: AbortSignal.timeout(30_000),
                });
                if (res.ok) return true;
                throw new Error(`HTTP ${res.status}`);
            } catch (err) {
                this.log(`webhook ${url}: ${err.message}`);
                if (i >= this.retryDelaysMs.length) return false;
                await new Promise((r) => setTimeout(r, this.retryDelaysMs[i]));
            }
        }
    }

    /**
     * End the connection. mqtt.js does not finish a graceful end while a QoS 1 message is unacknowledged,
     * so after a short wait for the results still out the end is forced. The record of such a task still
     * says its result was not taken, and the next start publishes it again.
     */
    async close() {
        if (!this.client) return;
        const queued = () => [...this.out.values()].some((e) => !e.refused);
        const until = Date.now() + this.closeWaitMs;
        while (queued() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
        for (const e of this.out.values()) clearTimeout(e.timer);
        if (this.out.size > 0)
            this.log(
                `mqtt: closing with ${this.out.size} result(s) the broker has not taken (${this.untaken.join(', ')}); the next start publishes them again`,
            );
        await new Promise((resolve) =>
            this.client.end(queued(), {}, (err) => {
                if (err) this.log(`mqtt: closing: ${err?.message ?? err}`);
                resolve();
            }),
        );
    }
}
