const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const script = require('node:fs').readFileSync(__dirname + '/guard.js', 'utf8');
const query = 'https://lampa.app/api/v2.0/indexers/all/results?Query=example&apikey=private';
const skaz = 'http://online3.skaz.tv/lite/sample?id=42&title=example';
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness() {
    let time = 0, index = 0;
    const timers = new Map(), events = {}, seen = [], calls = [], result = [];
    const env = {
        URL, AbortController, console, Date: {now: () => time},
        localStorage: {getItem: () => null, setItem: (key, value) => { env.saved = value; }},
        Lampa: {
            Android: {httpReq: (p, cb) => calls.push(cb)},
            Listener: {follow: (k, cb) => { events[k] = cb; }}
        },
        document: {hidden: false, addEventListener: (k, cb) => { events[k] = cb; }},
        addEventListener: (k, cb) => { events[k] = cb; },
        setTimeout(cb, delay) {
            timers.set(++index, {cb, time: time + delay});
            return index;
        },
        clearTimeout: id => timers.delete(id),
        fetch: (url, opts) => new Promise((resolve, reject) => {
            seen.push({url, opts, resolve, reject});
            opts.signal.addEventListener('abort', () => reject(new Error('abort')));
        })
    };
    env.window = env;
    const install = () => vm.runInNewContext(script, env);
    install();
    function tick(now) {
        time = now;
        for (const [id, t] of timers) {
            if (t.time <= time) {
                timers.delete(id);
                t.cb();
            }
        }
    }
    function go(options = {}) {
        env.Lampa.Android.httpReq({url: query, ...options}, {
            complite: data => result.push(data), error: err => result.push(err.statusText)
        });
    }
    return {env, install, tick, events, calls, seen, go, result, timers};
}

test('fast Android response, including double installation', () => {
    const h = harness();
    h.install();
    h.go();
    h.calls[0].complite('native');
    h.tick(40000);
    assert.deepEqual(h.result, ['native']);
    assert.equal(h.seen.length, 0);
    assert.equal(h.env.LampaNetGuard.history().length, 2);
});
test('parser recovery delivers JSON once and preserves only timings', async () => {
    const h = harness();
    h.go();
    h.tick(3500);
    h.seen[0].resolve({ok: true, json: async () => ({Results: ['example']})});
    await flush();
    h.calls[0].complite('late');
    h.tick(35000);
    assert.deepEqual(h.result, [{Results: ['example']}]);
    assert.doesNotMatch(h.env.saved, /private|example|https/);
    assert.equal(h.timers.size, 0);
});
test('WebView race lost to Android aborts fallback', async () => {
    const h = harness();
    h.go();
    h.tick(3600);
    h.calls[0].complite('native');
    await flush();
    assert.ok(h.seen[0].opts.signal.aborted);
    assert.deepEqual(h.result, ['native']);
});
test('TV HTTP parser uses HTTPS directly without redirects', async () => {
    const h = harness();
    h.go({url:query.replace('https:', 'http:')});
    h.tick(3600);
    assert.equal(h.seen[0].url, query);
    assert.equal(h.seen[0].opts.redirect, 'error');
    h.calls[0].complite('native');
    await flush();
});
test('hidden TV defers retry, resumes once with same Skaz headers', async () => {
    const h = harness();
    h.go({url: skaz, dataType: 'text', headers: {'X-Kit-AesGcm': 'private'}});
    h.env.document.hidden = true;
    h.tick(4100);
    assert.equal(h.seen.length, 0);
    h.env.document.hidden = false;
    h.events.visibilitychange();
    h.events.focus();
    assert.equal(h.seen.length, 1);
    const {opts, resolve} = h.seen[0];
    assert.equal(opts.headers['X-Kit-AesGcm'], 'private');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.credentials, 'omit');
    resolve({ok: true, text: async () => '<div class="videos__item">example</div>'});
    await flush();
    assert.equal(h.result.length, 1);
    assert.doesNotMatch(h.env.saved, /private|example/);
});
test('lost callbacks expire once even after a long pause', async () => {
    const h = harness();
    h.go({timeout: 9000});
    h.tick(4000);
    h.tick(9100);
    await flush();
    h.calls[0].complite('late');
    h.events.pageshow();
    assert.deepEqual(h.result, ['timeout']);
});
test('no retries for other domains, playback, writes, credentials or HTTP denial', () => {
    const h = harness();
    for (const o of [{url: query.replace('.app', '.app.example')}, {post_data: {}}, {type:'POST'},
        {url: skaz.replace('sample', 'video'), dataType:'text'}, {url:'http://localhost/test'},
        {headers:{Authorization:'private'}}, {withCredentials:true}, {returnHeaders:true}]) h.go(o);
    h.go();
    h.calls.at(-1).error({status:403, statusText:'denied'});
    h.tick(50000);
    assert.deepEqual(h.result, ['denied']);
    assert.equal(h.seen.length, 0);
});
test('invalid fallback waits for valid native answer', async () => {
    const h = harness();
    h.go();
    h.tick(4000);
    h.seen[0].resolve({ok:true, json:async () => ({msg:'error'})});
    await flush();
    h.calls[0].complite('native');
    assert.deepEqual(h.result, ['native']);
});
test('failed transport tries once and reports original failure if both fail', async () => {
    const h = harness();
    h.go();
    h.calls[0].error({status:0,statusText:'offline'});
    h.seen[0].reject(new Error('network'));
    await flush();
    h.tick(60000);
    assert.deepEqual(h.result, ['offline']);
});
test('web discovery is observed and bounded, with no duplicates', () => {
    const h = harness();
    for (let n=0; n<100; n++) {
        const e = {params:{url:'https://online3.skaz.tv/lite/events?title=example'}};
        h.events.request_before(e);
        h.events.request_secuses(e);
    }
    assert.equal(h.env.LampaNetGuard.history().length, 80);
    assert.doesNotMatch(h.env.saved, /https|example/);
    assert.equal(h.timers.size, 0);
});
