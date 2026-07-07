import express from 'express';
import http from 'http';
import http2 from 'http2';
import https from 'https';
import fs from 'fs';
import { EventEmitter } from 'events';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import cors from 'cors';

import { ConsoleLogger } from '../utils/ConsoleLogger.js';
import { defaultErrorFormatter } from '../utils/errorFormatter.js';
import { resolveConfig } from '../utils/configResolver.js';
import { LoadShedder } from '../utils/LoadShedder.js';

/**
 * QuicoreExpressServer — fast-start Express server with production scaling primitives.
 *
 * Beginner usage (zero config):
 *   const server = new QuicoreExpressServer();
 *   server.setRoutes([{ method: 'get', path: '/', handlers: (req, res) => res.send('ok') }]);
 *   await server.start();
 *
 * Production tuning (config-driven):
 *   const server = new QuicoreExpressServer({
 *     http:  { port: 3000, http2: true },
 *     https: { enabled: true, port: 3443, ssl: { key, cert }, http2: true },
 *     timeouts: {
 *       keepAlive: 65_000,    // > typical LB idle timeout
 *       headers:   66_000,    // > keepAlive
 *       request:   30_000,    // total request time cap
 *     },
 *     loadShed: {
 *       maxInFlight: 1000,           // 503 above this
 *       maxEventLoopLagMs: 200,      // 503 when loop is saturated
 *       maxConnections: 10_000,
 *     },
 *     bodyParser: { json: { limit: '1mb' } },  // captureRaw OFF by default now
 *     shutdown: { gracePeriodMs: 30_000, drainDelayMs: 5_000 },
 *   });
 *
 * Power-user extension (plugins and hooks): see README.
 */
export class QuicoreExpressServer extends EventEmitter {
    static serverName = 'QuicoreExpressServer';

    /**
     * @param {object} [config] — see README and resolveConfig() for details.
     */
    constructor(config = {}) {
        super();

        this.config = resolveConfig(config);
        this.app = express();
        this.logger = this.config.logger || new ConsoleLogger(this.config.logLevel);
        this.errorFormatter = this.config.errorFormatter || defaultErrorFormatter;

        // Backward-compat
        this.additionalSupportedContents = [];

        // Plugin / hook machinery
        this._plugins = new Map();
        this._hooks = {
            beforeMiddleware: [],
            registerMiddleware: [],
            afterMiddleware: [],
            registerRoutes: [],
            afterRoutes: [],
            registerErrorHandler: [],
            beforeListen: [],
            afterListen: [],
            beforeShutdown: [],
            afterShutdown: [],
        };

        // Listening servers and connection tracking. We still track sockets
        // because Node < 18.2 lacks closeIdleConnections; on newer Node we
        // use the built-ins where possible.
        this._servers = new Set();
        this._connections = new Set();

        // Load shedding state (built on a separate helper so it's testable in isolation).
        this._loadShedder = new LoadShedder(this.config.loadShed, this.logger);

        this._started = false;
        this._shuttingDown = false;
        this._draining = false;     // true after SIGTERM, before connections close
        this._routesFlushed = false;

        this._pendingRoutes = [];
    }

    // =====================================================================
    // Public API — backward-compatible
    // =====================================================================

    setAdditionalSupportedContents(contentTypes) {
        if (Array.isArray(contentTypes)) {
            this.additionalSupportedContents.push(...contentTypes.map(String));
        } else if (typeof contentTypes === 'string') {
            this.additionalSupportedContents.push(contentTypes);
        } else {
            this.logger.warn(`[${this.constructor.serverName}] setAdditionalSupportedContents: expected string or array.`);
        }
        return this;
    }

    use(...args) {
        this.app.use(...args);
        return this;
    }

    setRoutes(routes = []) {
        if (!Array.isArray(routes)) {
            throw new TypeError('setRoutes expects an array of route objects.');
        }
        if (this._routesFlushed) {
            for (const r of routes) this._mountRoute(r);
        } else {
            this._pendingRoutes.push(...routes);
        }
        return this;
    }

    mount(path, router) {
        this.app.use(path, router);
        return this;
    }

    // Expose load shedder metrics for readiness probes and dashboards
    get metrics() {
        return this._loadShedder.metrics();
    }

    get isDraining() { return this._draining; }

    // =====================================================================
    // Power-user API
    // =====================================================================

    register(plugin) {
        if (!plugin || typeof plugin !== 'object' || !plugin.name) {
            throw new Error('Plugin must be an object with a `name` property.');
        }
        if (this._plugins.has(plugin.name)) {
            throw new Error(`Plugin "${plugin.name}" is already registered.`);
        }
        if (this._started) {
            throw new Error(`Cannot register plugin "${plugin.name}" after start().`);
        }
        this._plugins.set(plugin.name, plugin);
        for (const phase of Object.keys(this._hooks)) {
            if (typeof plugin[phase] === 'function') {
                this._hooks[phase].push(plugin[phase].bind(plugin));
            }
        }
        if (typeof plugin.install === 'function') plugin.install(this);
        this.logger.debug(`[${this.constructor.serverName}] Plugin registered: ${plugin.name}`);
        return this;
    }

    hook(phase, fn) {
        if (!(phase in this._hooks)) throw new Error(`Unknown lifecycle phase: ${phase}`);
        if (typeof fn !== 'function') throw new Error('Hook must be a function.');
        if (this._started) throw new Error(`Cannot add hook "${phase}" after start().`);
        this._hooks[phase].push(fn);
        return this;
    }

    // =====================================================================
    // Syntactic Sugar Shorthands
    // =====================================================================

    get(path, ...handlers) {
        return this.setRoutes([{ method: 'get', path, handlers }]);
    }

    post(path, ...handlers) {
        return this.setRoutes([{ method: 'post', path, handlers }]);
    }

    put(path, ...handlers) {
        return this.setRoutes([{ method: 'put', path, handlers }]);
    }

    delete(path, ...handlers) {
        return this.setRoutes([{ method: 'delete', path, handlers }]);
    }

    patch(path, ...handlers) {
        return this.setRoutes([{ method: 'patch', path, handlers }]);
    }

    // =====================================================================
    // Lifecycle: start
    // =====================================================================

    async start() {
        if (this._started) throw new Error(`[${this.constructor.serverName}] Server already started.`);
        this._started = true;

        this._applyAppSettings();

        // Load shedder runs FIRST — reject overloaded traffic before any work.
        this._loadShedder.start();
        this.app.use(this._loadShedder.middleware());

        await this._runHooks('beforeMiddleware');
        this._installDefaultMiddleware();
        await this._runHooks('registerMiddleware');
        await this._runHooks('afterMiddleware');

        this._routesFlushed = true;
        this._flushPendingRoutes();
        await this._runHooks('registerRoutes');
        await this._runHooks('afterRoutes');

        if (this._hooks.registerErrorHandler.length === 0) {
            this.app.use(this._defaultErrorHandler.bind(this));
        } else {
            await this._runHooks('registerErrorHandler');
        }

        await this._runHooks('beforeListen');

        const result = {};
        if (this.config.http?.enabled !== false) {
            result.http = await this._listenHTTP();
        }
        if (this.config.https?.enabled) {
            result.https = await this._listenHTTPS();
        }

        if (this.config.shutdown?.handleSignals !== false) {
            this._installSignalHandlers();
        }

        await this._runHooks('afterListen');
        return result;
    }

    // =====================================================================
    // Internals: default middleware
    // =====================================================================

    _applyAppSettings() {
        const { views, trustProxy } = this.config;
        if (views) {
            this.app.set('views', views.path);
            this.app.set('view engine', views.engine || 'ejs');
        }
        if (trustProxy !== undefined) this.app.set('trust proxy', trustProxy);
    }

    _installDefaultMiddleware() {
        const cfg = this.config;
        const bp = cfg.bodyParser;

        if (bp !== false) {
            // JSON — note captureRaw is now OFF by default. Routes that need raw
            // bytes for HMAC/webhook verification should use the rawBodyCapture
            // middleware (../middleware/rawBody.js) per-route, OR pass
            // bodyParser.json.captureRaw: true at the server level if they
            // accept the memory cost across all routes.
            if (bp.json !== false) {
                const jsonOpts = { limit: '1mb', ...(bp.json || {}) };
                if (jsonOpts.captureRaw === true) {
                    // Buffer-based (not toString) to avoid double-allocation.
                    const prevVerify = jsonOpts.verify;
                    jsonOpts.verify = (req, res, buf, encoding) => {
                        req.rawBody = buf;
                        if (typeof prevVerify === 'function') prevVerify(req, res, buf, encoding);
                    };
                }
                delete jsonOpts.captureRaw;

                this.app.use((req, res, next) => {
                    express.json(jsonOpts)(req, res, (err) => {
                        if (err) {
                            // Specific shape preserved from v1
                            if (err.type === 'entity.too.large') {
                                return res.status(413).json({
                                    error: 'payload_too_large',
                                    error_description: `Request body exceeds limit (${jsonOpts.limit})`,
                                });
                            }
                            this.logger.error(`[${this.constructor.serverName}] JSON parsing error:`, err.message);
                            return res.status(400).json({
                                error: 'syntax_error',
                                error_description: 'Invalid JSON payload',
                            });
                        }
                        next();
                    });
                });
            }

            if (bp.urlencoded !== false) {
                this.app.use(express.urlencoded({ extended: true, limit: '1mb', ...(bp.urlencoded || {}) }));
            }
            if (bp.text !== false) {
                const opts = bp.text === true ? {} : (bp.text || {});
                this.app.use(express.text({ limit: '1mb', ...opts }));
            }
            if (this.additionalSupportedContents.length > 0) {
                const allowed = this.additionalSupportedContents.map((t) => t.toLowerCase());
                this.app.use(express.text({
                    limit: '1mb',
                    type: (req) => {
                        const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
                        return allowed.includes(ct);
                    },
                }));
            }
            if (bp.raw !== false) {
                const opts = bp.raw === true ? {} : (bp.raw || {});
                this.app.use(express.raw({ limit: '1mb', ...opts }));
            }
        }

        if (cfg.cookie !== false) {
            const c = cfg.cookie || {};
            this.app.use(cookieParser(c.secret, c.options));
        }
        if (cfg.helmet !== false) {
            this.app.use(helmet(cfg.helmet || {}));
        }
        if (cfg.cors) {
            this.app.use(cors(cfg.cors === true ? {} : cfg.cors));
        }
    }

    _flushPendingRoutes() {
        for (const r of this._pendingRoutes) this._mountRoute(r);
        this._pendingRoutes.length = 0;
    }

    _mountRoute({ type, method, path, handlers }) {
        const verb = String(method || type || '').toLowerCase();
        const fns = Array.isArray(handlers) ? handlers : [handlers];
        if (typeof this.app[verb] !== 'function') {
            this.logger.warn(`[${this.constructor.serverName}] Unknown HTTP method "${type || method}", mounting via app.use().`);
            this.app.use(path, ...fns);
            return;
        }
        this.app[verb](path, ...fns);
    }

    async _runHooks(phase) {
        this.emit(phase, this);
        for (const fn of this._hooks[phase]) await fn(this);
    }

    // =====================================================================
    // Internals: listening (HTTP / HTTPS / HTTP-2)
    // =====================================================================

    async _listenHTTP() {
        const cfg = this.config.http || {};
        const port = cfg.port ?? 3000;
        const host = cfg.host ?? '0.0.0.0';

        // Plaintext HTTP/2 (h2c) requires Node's http2.createServer with
        // allowHTTP1: true. Most deployments run h2 over TLS; plain h2c is
        // mostly for service-mesh use.
        const server = cfg.http2
            ? http2.createServer({ allowHTTP1: true }, this.app)
            : http.createServer(this.app);

        this._applyServerTimeouts(server);
        this._wireServerToLoadShedder(server);
        this._trackConnections(server);
        await this._listen(server, port, host, cfg.http2 ? 'HTTP/2 (h2c)' : 'HTTP');
        return server;
    }

    async _listenHTTPS() {
        const cfg = this.config.https;
        const port = cfg.port ?? 3443;
        const host = cfg.host ?? '0.0.0.0';
        const tlsOptions = this._buildTlsOptions(cfg);

        // For HTTPS we can run HTTP/2 with HTTP/1.1 fallback in the same server.
        // This is the recommended production setup for origin-terminated H2.
        const server = cfg.http2
            ? http2.createSecureServer({ ...tlsOptions, allowHTTP1: true }, this.app)
            : https.createServer(tlsOptions, this.app);

        this._applyServerTimeouts(server, cfg);
        this._wireServerToLoadShedder(server);
        this._trackConnections(server);
        await this._listen(server, port, host, cfg.http2 ? 'HTTP/2' : 'HTTPS');
        return server;
    }

    /**
     * Apply production-grade timeout defaults. These are CRITICAL at 5–20k RPS:
     *  - keepAliveTimeout must be > the LB idle timeout to prevent the LB
     *    sending requests on sockets the origin is about to close.
     *  - headersTimeout must be > keepAliveTimeout per Node docs.
     *  - requestTimeout caps total request lifetime — defends against slow body
     *    attacks and runaway handlers.
     */
    _applyServerTimeouts(server, overrides = {}) {
        const t = { ...this.config.timeouts, ...(overrides.timeouts || {}) };
        if (t.keepAlive != null) server.keepAliveTimeout = t.keepAlive;
        if (t.headers   != null) server.headersTimeout   = t.headers;
        if (t.request   != null) server.requestTimeout   = t.request;
    }

    /**
     * Hard ceiling on concurrent TCP connections per process. Above this,
     * the kernel queues SYNs and eventually drops — better than letting
     * Node process them and OOM.
     */
    _wireServerToLoadShedder(server) {
        const max = this.config.loadShed?.maxConnections;
        if (max != null) server.maxConnections = max;
    }

    _buildTlsOptions(cfg) {
        const { ssl = {}, tlsOptions = {} } = cfg;
        const opts = { ...tlsOptions };
        if (ssl.key)  opts.key  = this._readMaterial(ssl.key);
        if (ssl.cert) opts.cert = this._readMaterial(ssl.cert);
        if (ssl.ca) {
            opts.ca = Array.isArray(ssl.ca) ? ssl.ca.map((c) => this._readMaterial(c)) : this._readMaterial(ssl.ca);
        }
        if (cfg.ciphers) {
            opts.ciphers = Array.isArray(cfg.ciphers) ? cfg.ciphers.join(':') : cfg.ciphers;
        }
        if (cfg.honorCipherOrder != null) opts.honorCipherOrder = cfg.honorCipherOrder;
        return opts;
    }

    _readMaterial(pathOrContent) {
        if (Buffer.isBuffer(pathOrContent)) return pathOrContent;
        if (typeof pathOrContent !== 'string') return pathOrContent;
        if (pathOrContent.includes('-----BEGIN')) return pathOrContent;
        try {
            const stat = fs.statSync(pathOrContent);
            if (stat.isFile()) return fs.readFileSync(pathOrContent);
        } catch (err) {
            if (err.code === 'ENOENT') return pathOrContent;
            throw err;
        }
        return pathOrContent;
    }

    _listen(server, port, host, label) {
        return new Promise((resolve, reject) => {
            const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
            const onListening = () => {
                server.removeListener('error', onError);
                this._servers.add(server);
                const addr = server.address();
                this.logger.info(`[${this.constructor.serverName}] Listening on ${host}:${addr.port}`);
                resolve(server);
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });
    }

    _trackConnections(server) {
        server.on('connection', (conn) => {
            this._connections.add(conn);
            conn.on('close', () => this._connections.delete(conn));
        });
        // HTTP/2 secure streams arrive as 'secureConnection' or 'session'
        server.on('session', (session) => {
            this._connections.add(session);
            session.on('close', () => this._connections.delete(session));
        });
    }

    // =====================================================================
    // Internals: shutdown (two-phase: drain → close)
    // =====================================================================

    _installSignalHandlers() {
        const signals = this.config.shutdown?.signals ?? ['SIGTERM', 'SIGINT'];
        for (const sig of signals) {
            process.once(sig, () => {
                this.logger.info(`[${this.constructor.serverName}] Received ${sig}, beginning drain...`);
                this.shutdown().catch((err) => {
                    this.logger.error(`[${this.constructor.serverName}] Shutdown error:`, err);
                    process.exit(1);
                });
            });
        }
    }

    /**
     * Two-phase graceful shutdown for K8s / load-balanced environments:
     *
     *   Phase 1 — DRAIN (drainDelayMs):
     *     - Set `_draining = true` and emit 'draining' event
     *     - Health check plugins flip /ready to 503 immediately
     *     - LB stops sending new traffic (takes a few seconds to propagate)
     *     - Existing requests continue to be served
     *
     *   Phase 2 — CLOSE (gracePeriodMs):
     *     - server.close() refuses new connections
     *     - closeIdleConnections() drops keep-alive idle sockets immediately
     *     - In-flight requests get up to gracePeriodMs to complete
     *     - After that, surviving sockets are destroyed
     *
     * Why two phases? Calling server.close() immediately on SIGTERM means
     * any traffic the LB sends during deregistration propagation hits a
     * closed socket and the client sees a connection error. The drain phase
     * lets readiness probes fail first so the LB removes the pod before we
     * stop accepting.
     */
    async shutdown() {
        if (this._shuttingDown) return;
        this._shuttingDown = true;
        this._draining = true;
        this.emit('draining', this);

        await this._runHooks('beforeShutdown');

        const drainDelay = this.config.shutdown?.drainDelayMs ?? 5_000;
        const grace = this.config.shutdown?.gracePeriodMs ?? 30_000;

        this.logger.info(`[${this.constructor.serverName}] Drain phase: ${drainDelay}ms for LB to deregister...`);
        await new Promise((r) => setTimeout(r, drainDelay));

        this.logger.info(`[${this.constructor.serverName}] Close phase: grace ${grace}ms.`);
        const closes = [...this._servers].map((s) => new Promise((res) => s.close(() => res())));

        // Node 18.2+: close idle keep-alive connections immediately.
        for (const s of this._servers) {
            if (typeof s.closeIdleConnections === 'function') s.closeIdleConnections();
        }

        const forceTimer = setTimeout(() => {
            this.logger.warn(`[${this.constructor.serverName}] Grace exceeded; destroying connections.`);
            for (const s of this._servers) {
                if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
            }
            for (const c of this._connections) {
                try { c.destroy?.(); } catch { /* ignore */ }
            }
        }, grace);
        forceTimer.unref();

        await Promise.all(closes);
        clearTimeout(forceTimer);

        this._loadShedder.stop();

        await this._runHooks('afterShutdown');
        this.logger.info(`[${this.constructor.serverName}] Shutdown complete.`);
    }

    // =====================================================================
    // Default error handler
    // =====================================================================

    _defaultErrorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
        const formatted = this.errorFormatter(err, req);
        this.logger.error(`[${this.constructor.serverName}] Request error`, {
            path: req.path,
            method: req.method,
            requestId: req.id,
            error: err.stack || err.message || String(err),
        });
        if (res.headersSent) return;
        res.status(formatted.status).set(formatted.headers || {}).send(formatted.body);
    }
}
