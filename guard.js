// Lampa Net Guard 1.0.1. No external dependencies or telemetry.
(function (w, L) {
    'use strict';
    if (w.LampaNetGuard || !L || !L.Android || typeof L.Android.httpReq !== 'function') return;

    const key = 'lampa_net_guard_v1';
    const bridge = L.Android.httpReq;
    const active = new Set();
    const web = new WeakMap();
    const names = ['Lampa', 'Парсер', 'Skaz', 'Поиск Skaz', 'Опрос Skaz'];
    const labels = ['запуск', 'Android', 'резерв', 'ошибка', 'тайм-аут', 'WebView',
        'возврат', 'ожидание', 'резерв недоступен', 'в фоне', 'долгий запрос'];
    let rows = [];
    let storageOK = true;
    try {
        const saved = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(saved)) rows = saved.filter(r => Array.isArray(r) && r.length === 4 &&
            r.every(Number.isSafeInteger) && names[r[1]] && labels[r[2]]).slice(-80);
    } catch (e) {
        console.warn('Net Guard: local history unavailable');
    }

    function record(site, event, ms) {
        rows.push([Date.now(), site, event, Math.max(0, Math.round(ms || 0))]);
        if (rows.length > 80) rows.shift();
        if (storageOK) {
            try {
                localStorage.setItem(key, JSON.stringify(rows));
            } catch (e) {
                storageOK = false;
                console.warn('Net Guard: session-only history');
            }
        }
    }

    // Restrict retries to known read-only endpoints. Never follow a redirect with headers.
    function classify(p) {
        if (!p || typeof p.url !== 'string' || !/^https?:\/\//i.test(p.url) ||
            p.post_data || p.body || p.returnHeaders || p.withCredentials || p.beforeSend ||
            [p.type, p.method].some(v => v && String(v).toUpperCase() !== 'GET')) return 0;
        let u;
        try { u = new URL(p.url); } catch (e) { return 0; }
        if (u.username || u.password || u.port || u.hash) return 0;
        const headers = Object.keys(p.headers || {});
        if (headers.some(k => !/^(accept|x-kit-aesgcm)$/i.test(k))) return 0;
        if (u.hostname === 'lampa.app' && /^\/api\/v2\.0\/indexers\/(all|status:healthy)\/results$/.test(u.pathname) &&
            u.searchParams.has('Query') && (!p.dataType || p.dataType === 'json') &&
            headers.every(k => /^accept$/i.test(k))) return 1;
        if (!/^online\d+\.skaz\.tv$/.test(u.hostname)) return 0;
        if (u.pathname === '/lite/events') return 3;
        if (u.pathname === '/lifeevents') return 4;
        if (/^\/lite\/[a-z0-9_-]+$/i.test(u.pathname) && p.dataType === 'text' &&
            !/\/(video|stream|play|file|download|subtitles|proxy|playlist|token|auth)$/i.test(u.pathname) &&
            (u.searchParams.has('title') || u.searchParams.has('id') || u.searchParams.has('original_title'))) return 2;
        return 0;
    }

    function guard(site, p, callback, context) {
        const started = Date.now();
        const elapsed = () => Date.now() - started;
        const limit = Math.min(site === 1 ? 30000 : 21000, Math.max(1000, Number(p.timeout) || 20000));
        const delay = Math.min(3500, Math.floor(limit / 2));
        // The TV redirects lampa.app to HTTPS. Avoid forwarding any headers through redirects.
        const url = site === 1 ? p.url.replace(/^http:/i, 'https:') : p.url;
        const headers = Object.assign({}, p.headers);
        let done = false, tried = false, controller, failure, late, expiry, cutoff;

        function settle(event, value, error) {
            if (done) return;
            done = true;
            active.delete(check);
            clearTimeout(late);
            clearTimeout(expiry);
            clearTimeout(cutoff);
            if (controller) controller.abort();
            record(site, event, elapsed());
            const target = callback;
            callback = null;
            if (error) target.error(value, event === 4 ? 'timeout' : 'error');
            else target.complite(value);
        }

        async function read(signal) {
            const response = await fetch(url, {method: 'GET', headers, signal, mode: 'cors',
                credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer'});
            if (!response.ok) throw new Error('HTTP');
            if (site === 1) {
                const json = await response.json();
                if (!json || !Array.isArray(json.Results)) throw new Error('Invalid parser response');
                return json;
            }
            const text = await response.text();
            if (!text || /<(!doctype|html|head|body)\b/i.test(text) ||
                !/videos__|data-json|lampac|^(\s*)[\[{]/i.test(text)) throw new Error('Unknown source format');
            return text;
        }

        function retry() {
            if (done || tried || document.hidden) return;
            tried = true;
            controller = new AbortController();
            record(site, 7, elapsed());
            cutoff = setTimeout(() => controller.abort(), 9000);
            read(controller.signal).then(result => settle(2, result), () => {
                if (done) return;
                controller = null;
                clearTimeout(cutoff);
                record(site, 8, elapsed());
                if (failure) settle(3, failure, true);
            });
        }

        function check() {
            if (done) return;
            if (elapsed() >= limit) {
                settle(4, {status: 0, statusText: 'timeout', timeout: true}, true);
            } else if (elapsed() >= delay || failure) retry();
        }

        active.add(check);
        late = setTimeout(check, delay);
        expiry = setTimeout(() => settle(4, {status: 0, statusText: 'timeout', timeout: true}, true), limit);
        try {
            return bridge.call(context, p, {
                complite: data => settle(1, data),
                error: e => {
                    if (done) return;
                    if ((e && e.status > 0) || document.hidden || (tried && !controller)) {
                        settle(3, e, true);
                    } else {
                        failure = e || {status: 0};
                        retry();
                    }
                }
            });
        } catch (e) {
            if (!done) settle(3, {status: 0, statusText: 'bridge'}, true);
            throw e;
        }
    }

    L.Android.httpReq = function (p, callback) {
        const site = classify(p);
        if ((site !== 1 && site !== 2) || !callback || typeof callback.complite !== 'function' ||
            typeof callback.error !== 'function' || typeof AbortController !== 'function' ||
            typeof fetch !== 'function') return bridge.apply(this, arguments);
        return guard(site, p, callback, this);
    };

    // Initial discovery already uses WebView. Leave its own polling and cancellation intact.
    if (L.Listener && L.Listener.follow) {
        L.Listener.follow('request_before', e => {
            const site = classify(e.params);
            if (site < 3) return;
            const entry = {site, start: Date.now()};
            entry.timer = setTimeout(() => record(site, 10, Date.now() - entry.start), site === 3 ? 12000 : 3500);
            web.set(e.params, entry);
        });
        ['request_secuses', 'request_error'].forEach((name, i) => L.Listener.follow(name, e => {
            const entry = web.get(e.params);
            if (!entry) return;
            clearTimeout(entry.timer);
            web.delete(e.params);
            record(entry.site, i ? 3 : 5, Date.now() - entry.start);
        }));
    }
    function resume() {
        if (document.hidden) return;
        record(0, 6);
        active.forEach(check => check());
    }
    document.addEventListener('visibilitychange', () => document.hidden ? record(0, 9) : resume());
    w.addEventListener('pageshow', resume);
    w.addEventListener('focus', () => { if (active.size) resume(); });
    w.LampaNetGuard = {version: '1.0.1', history: () => rows.map(r => r.slice())};
    record(0, 0);

    if (L.SettingsApi && L.Select) {
        const component = 'lampa_net_guard';
        L.SettingsApi.addComponent({component, name: 'Сеть Lampa',
            icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h6l2-5 4 10 2-5h6"/></svg>'});
        L.SettingsApi.addParam({component, param: {name: component + '_journal', type: 'button'},
            field: {name: 'Журнал запросов', description: 'Net Guard 1.0.1 · последние 80 событий на этом ТВ'},
            onChange: () => {
                const back = L.Controller.enabled().name;
                L.Select.show({title: 'Сеть Lampa', items: rows.slice().reverse().map(r => ({
                    title: new Date(r[0]).toLocaleTimeString() + ' · ' + names[r[1]] + ' · ' + labels[r[2]] +
                        (r[3] ? ' · ' + r[3] + ' мс' : '')
                })), onBack: () => L.Controller.toggle(back), onSelect: () => L.Controller.toggle(back)});
            }});
    }
})(window, window.Lampa);
