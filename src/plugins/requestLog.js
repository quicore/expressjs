export function requestLogPlugin(options = {}) {
    const { logBody = false, logHeaders = false, level = 'info' } = options;

    return {
        name: 'request-log',
        registerMiddleware(server) {
            server.use((req, res, next) => {
                const start = process.hrtime.bigint();
                res.on('finish', () => {
                    const ms = Number(process.hrtime.bigint() - start) / 1e6;
                    const entry = {
                        method: req.method,
                        path: req.path,
                        status: res.statusCode,
                        durationMs: Math.round(ms * 100) / 100,
                        requestId: req.id,
                    };
                    if (logHeaders) entry.headers = req.headers;
                    if (logBody)    entry.body    = req.body;
                    server.logger[level]('[request]', entry);
                });
                next();
            });
        },
    };
}
