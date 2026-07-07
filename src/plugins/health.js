/**
 * Health and readiness endpoints with draining and load-shedding awareness.
 *
 * /health (liveness) — returns 200 if the process is alive. Does NOT consider
 * load or draining state. The kubelet uses this to decide whether to restart
 * the container; we want a restart only when the process is truly broken.
 *
 * /ready (readiness) — returns 503 when ANY of:
 *   - server is in draining state (SIGTERM received)
 *   - any user check fails or times out
 *   - load shedder metrics exceed thresholds (when configured)
 *
 * The 503 from draining is the cornerstone of graceful shutdown: the LB
 * removes us from rotation BEFORE we stop accepting connections.
 */
export function healthPlugin(options = {}) {
    const {
        livenessPath = '/health',
        readinessPath = '/ready',
        metricsPath = '/metrics',     // optional, off if not configured
        checks = {},
        timeoutMs = 2000,
        exposeMetrics = false,
    } = options;

    return {
        name: 'health',
        registerRoutes(server) {
            const routes = [
                {
                    method: 'get',
                    path: livenessPath,
                    handlers: (_req, res) => {
                        res.status(200).json({
                            status: 'ok',
                            uptime: process.uptime(),
                        });
                    },
                },
                {
                    method: 'get',
                    path: readinessPath,
                    handlers: async (_req, res) => {
                        // Drain check first — short-circuit
                        if (server.isDraining) {
                            return res.status(503).json({
                                status: 'draining',
                                message: 'Server is shutting down',
                            });
                        }

                        const results = {};
                        let allOk = true;

                        await Promise.all(Object.entries(checks).map(async ([name, fn]) => {
                            try {
                                await Promise.race([
                                    Promise.resolve(fn()),
                                    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
                                ]);
                                results[name] = { status: 'ok' };
                            } catch (err) {
                                allOk = false;
                                results[name] = { status: 'fail', error: err.message };
                            }
                        }));

                        // Load-shedder check — reflect overload state
                        const m = server.metrics;
                        const overloaded =
                            (m.maxInFlight != null && m.inFlight >= m.maxInFlight) ||
                            (m.maxEventLoopLagMs != null && m.eventLoopLagMs > m.maxEventLoopLagMs);
                        if (overloaded) allOk = false;

                        res.status(allOk ? 200 : 503).json({
                            status: allOk ? 'ok' : 'fail',
                            checks: results,
                            load: m,
                        });
                    },
                },
            ];

            if (exposeMetrics) {
                routes.push({
                    method: 'get',
                    path: metricsPath,
                    handlers: (_req, res) => {
                        res.status(200).json({
                            uptime: process.uptime(),
                            memory: process.memoryUsage(),
                            load: server.metrics,
                        });
                    },
                });
            }

            server.setRoutes(routes);
        },
    };
}
