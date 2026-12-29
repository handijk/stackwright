// Delivery: the notify rules, the webhook with its retries, the task's own webhook, the results topic at
// QoS 1 and what happens while the broker has not taken a result, the state retained.
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';

import {Notifier, resultDocument} from '../lib/notify.js';
import {fakeMqtt} from './helpers.js';

function fakes(mode) {
    const posts = [];
    const mq = fakeMqtt(mode);
    let fail = 0;
    const fetchImpl = async (url, init) => {
        posts.push({url, body: JSON.parse(init.body)});
        if (fail > 0) {
            fail--;
            return {ok: false, status: 500};
        }
        return {ok: true, status: 200};
    };
    return {posts, mq, published: mq.published, client: mq.client, fetchImpl, failNext: (n) => (fail = n)};
}

const MQTT = {url: 'mqtt://b', resultsTopic: 'sw/results', stateTopic: 'sw/state'};
const stillOpen = (promise) =>
    Promise.race([promise.then(() => false), new Promise((r) => setImmediate(() => r(true)))]);

const task = (over = {}) => ({
    task_id: 't1',
    branch: 'stackwright/x-t1',
    description: 'X',
    status: 'completed',
    commits: ['abc'],
    summary: 'done',
    started_at: 1,
    finished_at: 1_700_000_000_000,
    ...over,
});

describe('the notifier', () => {
    test('delivers to the webhook and the results topic, and the state retained', async () => {
        const f = fakes();
        const n = new Notifier({
            webhook: 'http://hook/x',
            mqtt: MQTT,
            fetch: f.fetchImpl,
            connect: () => f.client,
            retryDelaysMs: [],
        });
        const sent = await n.result(task());
        assert.deepEqual(f.published[0], {topic: 'sw/results', doc: resultDocument(task()), retain: false, qos: 1});
        assert.equal(sent.webhook, true);
        assert.equal(await sent.broker, true);
        assert.deepEqual(n.untaken, []);
        assert.equal(f.posts.length, 1);
        assert.equal(f.posts[0].url, 'http://hook/x');
        assert.deepEqual(f.posts[0].body, resultDocument(task()));
        assert.equal(f.posts[0].body.finished_at, '2023-11-14T22:13:20.000Z');
        assert.equal(f.posts[0].body.error, null);
        assert.equal(f.posts[0].body.cost, null);
        n.state({status: 'idle'});
        assert.deepEqual(f.published[1], {topic: 'sw/state', doc: {status: 'idle'}, retain: true, qos: 0});
        await n.close();
        assert.deepEqual(f.mq.ends, [false]);
    });

    test('follows notify, and a task’s own webhook', async () => {
        const f = fakes();
        const n = new Notifier({webhook: 'http://hook/x', fetch: f.fetchImpl, retryDelaysMs: []});
        assert.deepEqual(await n.result(task({notify: 'never'})), {webhook: null, broker: null});
        assert.deepEqual(await n.result(task({notify: 'on_failure'})), {webhook: null, broker: null});
        assert.deepEqual(await n.result(task({notify: 'on_failure', status: 'failed', error: 'boom'})), {
            webhook: true,
            broker: null,
        });
        assert.equal((await n.result(task({webhook: 'http://mine/y'}))).webhook, true);
        assert.deepEqual(
            f.posts.map((p) => p.url),
            ['http://hook/x', 'http://mine/y'],
        );
        assert.equal(f.posts[0].body.error, 'boom');
    });

    test('publishes nothing for a result notify keeps in', async () => {
        const f = fakes();
        const n = new Notifier({mqtt: MQTT, connect: () => f.client});
        assert.equal(n.publishes(task({notify: 'never'})), false);
        assert.equal(n.publishes(task({notify: 'on_failure'})), false);
        assert.equal(n.publishes(task({notify: 'on_failure', status: 'failed'})), true);
        assert.deepEqual(await n.result(task({notify: 'never'})), {webhook: null, broker: null});
        assert.deepEqual(await n.result(task({notify: 'on_failure'})), {webhook: null, broker: null});
        assert.deepEqual(f.published, []);
        assert.deepEqual(n.untaken, []);
    });

    test('retries the webhook as many times as it has delays, and says whether it got through', async () => {
        const f = fakes();
        const n = new Notifier({webhook: 'http://hook/x', fetch: f.fetchImpl, retryDelaysMs: [1, 1]});
        f.failNext(2);
        assert.equal((await n.result(task())).webhook, true);
        assert.equal(f.posts.length, 3);
        f.failNext(5);
        assert.equal((await n.result(task())).webhook, false);
        assert.equal(f.posts.length, 6);
    });

    test('knows whether the broker is there, keeps the last error until it is, and says once that it went', () => {
        const f = fakes();
        const log = [];
        const n = new Notifier({mqtt: MQTT, connect: () => f.client, log: (m) => log.push(m)});
        assert.deepEqual(n.mqtt, {connected: false, error: null});
        f.client.handlers.connect();
        assert.deepEqual(n.mqtt, {connected: true, error: null});
        f.client.handlers.close();
        f.client.handlers.error(new Error('connect ECONNREFUSED 127.0.0.1:1883'));
        // mqtt.js closes again after every try that fails.
        f.client.handlers.close();
        assert.deepEqual(n.mqtt, {connected: false, error: 'connect ECONNREFUSED 127.0.0.1:1883'});
        assert.deepEqual(log, [
            'mqtt connected mqtt://b',
            'mqtt: the connection to mqtt://b is gone; trying again every 5 s',
            'mqtt: connect ECONNREFUSED 127.0.0.1:1883',
        ]);
        f.client.handlers.connect();
        assert.deepEqual(n.mqtt, {connected: true, error: null});
        assert.equal(new Notifier({webhook: 'http://hook/x'}).mqtt, null);
    });

    test('does not wait for a broker that has not taken the result, lists it as untaken, and says so', async () => {
        const f = fakes('silent');
        const log = [];
        const n = new Notifier({mqtt: MQTT, connect: () => f.client, log: (m) => log.push(m), ackWarnMs: 5});
        const sent = await n.result(task());
        assert.equal(sent.webhook, null);
        assert.equal(await stillOpen(sent.broker), true);
        assert.deepEqual(n.untaken, ['t1']);
        await new Promise((r) => setTimeout(r, 30));
        assert.deepEqual(log, ['mqtt: the result of t1 was not taken by the broker within 0.005 s; it stays queued']);
        f.mq.ack();
        assert.equal(await sent.broker, true);
        assert.deepEqual(n.untaken, []);
        assert.equal(log.at(-1), 'mqtt: the result of t1 was taken by the broker');
    });

    test('says so when the client is not connected at the publish', async () => {
        const f = fakes('silent');
        f.client.connected = false;
        const log = [];
        const n = new Notifier({mqtt: MQTT, connect: () => f.client, log: (m) => log.push(m)});
        const sent = await n.result(task());
        assert.match(log[0], /the result of t1 waits for the broker: not connected/);
        f.mq.ack();
        assert.equal(await sent.broker, true);
        await n.close();
    });

    test('keeps a result the broker refused as untaken', async () => {
        const f = fakes('refuses');
        const log = [];
        const n = new Notifier({mqtt: MQTT, connect: () => f.client, log: (m) => log.push(m)});
        const sent = await n.result(task());
        assert.equal(await sent.broker, false);
        assert.deepEqual(n.untaken, ['t1']);
        assert.match(
            log[0],
            /the result of t1 was not taken by the broker: refused; the next start publishes it again/,
        );
        // Refused, so mqtt.js no longer holds it: nothing to wait for or to force at the end.
        await n.close();
        assert.deepEqual(f.mq.ends, [false]);
        assert.match(log.at(-1), /closing with 1 result\(s\) the broker has not taken \(t1\)/);
    });

    test('ends the connection by force when a result is still out: a graceful end would wait for ever', async () => {
        const f = fakes('silent');
        const log = [];
        const n = new Notifier({mqtt: MQTT, connect: () => f.client, log: (m) => log.push(m), closeWaitMs: 60});
        await n.result(task());
        const started = Date.now();
        await n.close();
        assert.ok(Date.now() - started >= 50, 'waited for the broker first');
        assert.deepEqual(f.mq.ends, [true]);
        assert.match(
            log.at(-1),
            /closing with 1 result\(s\) the broker has not taken \(t1\); the next start publishes/,
        );
    });
});
