import { randomUUID } from 'crypto';

export function requestIdPlugin(options = {}) {
    const header = (options.header || 'x-request-id').toLowerCase();
    const responseHeader = options.responseHeader || 'X-Request-ID';
    const generator = options.generator || (() => randomUUID());

    return {
        name: 'request-id',
        registerMiddleware(server) {
            server.use((req, res, next) => {
                const incoming = req.headers[header];
                req.id = (typeof incoming === 'string' && incoming.trim()) || generator();
                res.setHeader(responseHeader, req.id);
                next();
            });
        },
    };
}
