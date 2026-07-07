const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const DEFAULT_REDACT_KEYS = new Set([
    'authorization', 'cookie', 'set-cookie',
    'password', 'token', 'access_token', 'refresh_token', 'api_key', 'apikey',
    'ssn', 'mrn', 'patient_id',
]);

export class ConsoleLogger {
    constructor(level = 'info', { redactKeys, sink = console } = {}) {
        this.level = LEVELS[level] ?? LEVELS.info;
        this.redactKeys = new Set([
            ...DEFAULT_REDACT_KEYS,
            ...(redactKeys || []).map((k) => k.toLowerCase()),
        ]);
        this.sink = sink;
    }

    _shouldLog(level) { return LEVELS[level] >= this.level; }

    _redact(value, seen = new WeakSet()) {
        if (value == null || typeof value !== 'object') return value;
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        if (Array.isArray(value)) return value.map((v) => this._redact(v, seen));
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = this.redactKeys.has(k.toLowerCase()) ? '[REDACTED]' : this._redact(v, seen);
        }
        return out;
    }

    _emit(level, args) {
        if (!this._shouldLog(level)) return;
        const safe = args.map((a) => (typeof a === 'object' ? this._redact(a) : a));
        const fn = this.sink[level] || this.sink.log;
        fn.call(this.sink, ...safe);
    }

    debug(...a) { this._emit('debug', a); }
    info(...a)  { this._emit('info', a); }
    warn(...a)  { this._emit('warn', a); }
    error(...a) { this._emit('error', a); }
}
