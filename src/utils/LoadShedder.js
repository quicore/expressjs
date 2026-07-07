import { monitorEventLoopDelay } from 'perf_hooks';

/**
 * LoadShedder — applies backpressure to protect the process from collapse.
 *
 * Why this exists: Node's HTTP server has no built-in backpressure. Under
 * sustained overload, the event loop saturates, latency balloons, GC spirals,
 * and eventually the process OOMs or dies of CPU starvation. The fix is to
 * reject excess work fast (503) so upstream clients/LBs can route elsewhere.
 *
 * Three independent shedding signals:
 *   1. In-flight request cap   — reject when concurrent requests > maxInFlight
 *   2. Event-loop lag          — reject when p99 EL delay > maxEventLoopLagMs
 *   3. Connection cap          — applied at TCP layer via server.maxConnections
 *
 * All three default to OFF. Opt in via config.loadShed.{...}.
 *
 * Exposes a `metrics()` snapshot for /ready and observability:
 *   { inFlight, maxInFlight, eventLoopLagMs, shed: { inFlight, eventLoop } }
 */
export class LoadShedder {
    constructor(config = {}, logger) {
        this.config = config || {};
        this.logger = logger;

        this.inFlight = 0;
        this.shedInFlight = 0;     // total requests rejected for in-flight cap
        this.shedEventLoop = 0;    // total requests rejected for EL lag

        // perf_hooks EL delay monitor — only enabled if EL-lag shedding is on.
        this._elMonitor = null;
        this._elTimer = null;
        this._currentLagMs = 0;
    }

    start() {
        if (this.config.maxEventLoopLagMs != null) {
            this._elMonitor = monitorEventLoopDelay({ resolution: 20 });
            this._elMonitor.enable();

            // Sample every 500ms — cheap, frequent enough for shedding decisions.
            this._elTimer = setInterval(() => {
                // p99 in nanoseconds → ms
                this._currentLagMs = this._elMonitor.percentile(99) / 1e6;
                this._elMonitor.reset();
            }, 500);
            this._elTimer.unref();
        }
    }

    stop() {
        if (this._elTimer) clearInterval(this._elTimer);
        if (this._elMonitor) this._elMonitor.disable();
        this._elTimer = null;
        this._elMonitor = null;
    }

    metrics() {
        return {
            inFlight: this.inFlight,
            maxInFlight: this.config.maxInFlight ?? null,
            eventLoopLagMs: Math.round(this._currentLagMs * 100) / 100,
            maxEventLoopLagMs: this.config.maxEventLoopLagMs ?? null,
            shed: {
                inFlight: this.shedInFlight,
                eventLoop: this.shedEventLoop,
            },
        };
    }

    /**
     * Express middleware. Place FIRST in the chain so we reject before any
     * other middleware runs work.
     */
    middleware() {
        const maxInFlight = this.config.maxInFlight;
        const maxLag = this.config.maxEventLoopLagMs;
        const retryAfter = this.config.retryAfterSeconds ?? 1;

        return (req, res, next) => {
            // Skip shedding for health/readiness endpoints — otherwise
            // overloaded pods can't report they're overloaded.
            if (req.path === '/health' || req.path === '/ready') {
                return next();
            }

            if (maxInFlight != null && this.inFlight >= maxInFlight) {
                this.shedInFlight++;
                res.setHeader('Retry-After', retryAfter);
                return res.status(503).json({
                    error: 'service_unavailable',
                    error_description: 'Server at capacity',
                });
            }

            if (maxLag != null && this._currentLagMs > maxLag) {
                this.shedEventLoop++;
                res.setHeader('Retry-After', retryAfter);
                return res.status(503).json({
                    error: 'service_unavailable',
                    error_description: 'Server under load',
                });
            }

            this.inFlight++;
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                this.inFlight--;
            };
            res.on('finish', release);
            res.on('close',  release);
            next();
        };
    }
}
