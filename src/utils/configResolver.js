/**
 * Resolve user config into the canonical shape. Fills defaults; throws on
 * the silently-broken cases (HTTPS enabled without certs, wrong types).
 */
export function resolveConfig(input) {
    if (input != null && typeof input !== 'object') {
        throw new TypeError('Server config must be an object.');
    }
    const c = { ...(input || {}) };

    // http
    c.http = c.http === false ? { enabled: false } : { enabled: true, ...(c.http || {}) };
    if (c.http.port != null && !Number.isInteger(c.http.port)) {
        throw new TypeError('config.http.port must be an integer.');
    }

    // https
    if (c.https && c.https.enabled) {
        if (!c.https.ssl || !c.https.ssl.key || !c.https.ssl.cert) {
            throw new Error('config.https.ssl.key and config.https.ssl.cert are required when https.enabled = true.');
        }
        if (c.https.port != null && !Number.isInteger(c.https.port)) {
            throw new TypeError('config.https.port must be an integer.');
        }
    }

    // bodyParser
    if (c.bodyParser === undefined) c.bodyParser = {};
    if (c.bodyParser !== false && typeof c.bodyParser !== 'object') {
        throw new TypeError('config.bodyParser must be an object or false.');
    }

    // timeouts — sensible production defaults
    // keepAlive 65s is just over typical LB idle (60s), preventing the
    // race where the LB sends on a socket the origin is about to close.
    c.timeouts = {
        keepAlive: 65_000,
        headers:   66_000,
        request:   30_000,
        ...(c.timeouts || {}),
    };
    if (c.timeouts.headers <= c.timeouts.keepAlive) {
        throw new Error('config.timeouts.headers must be greater than config.timeouts.keepAlive (Node requirement).');
    }

    // loadShed — all OFF unless explicitly enabled
    if (c.loadShed != null && typeof c.loadShed !== 'object') {
        throw new TypeError('config.loadShed must be an object.');
    }
    c.loadShed = c.loadShed || {};

    // shutdown — two-phase defaults
    c.shutdown = {
        gracePeriodMs: 30_000,
        drainDelayMs:   5_000,
        ...(c.shutdown || {}),
    };

    // logger
    if (c.logger != null) {
        if (typeof c.logger !== 'object') {
            throw new TypeError('config.logger must implement debug/info/warn/error.');
        }
        for (const m of ['debug', 'info', 'warn', 'error']) {
            if (typeof c.logger[m] !== 'function') {
                throw new TypeError(`config.logger must implement ${m}().`);
            }
        }
    }

    if (c.errorFormatter != null && typeof c.errorFormatter !== 'function') {
        throw new TypeError('config.errorFormatter must be a function.');
    }

    return c;
}
