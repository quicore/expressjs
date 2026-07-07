import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

/**
 * Streaming body strategies for large-payload routes (FHIR, HL7).
 *
 * The default JSON parser buffers the entire body in V8 heap. At 10MB JSON
 * with a few hundred concurrent requests, you OOM. These middlewares give
 * you bounded, streaming alternatives.
 *
 * Three patterns:
 *
 * 1. rawBodyCapture({ limit, asBuffer })
 *    Reads up to `limit` bytes into a Buffer on req.rawBody. Above the limit,
 *    returns 413. Use for HMAC/webhook signature verification where you need
 *    the bytes but they're small (a few KB to a few hundred KB).
 *
 * 2. streamBodyToFile({ limit, dir })
 *    Pipes the body to a temp file. Sets req.bodyFile = { path, size,
 *    contentType }. Use for large FHIR Bundles or HL7 batches you'll
 *    forward to a downstream service or persist for processing.
 *
 * 3. streamBodyToHandler(handler)
 *    Hands the raw request stream to your handler unchanged. Handler is
 *    responsible for piping it somewhere (S3, Kafka, downstream HTTP).
 *    Zero buffering inside the framework.
 *
 * All three SKIP if Express's body parser has already consumed the body
 * (i.e., req.body is already populated). Mount them on routes that need
 * raw access, NOT globally.
 */

const DEFAULT_LIMIT = 10 * 1024 * 1024; // 10 MB

function parseLimit(limit) {
    if (typeof limit === 'number') return limit;
    if (typeof limit !== 'string') return DEFAULT_LIMIT;
    const m = /^(\d+)\s*(b|kb|mb|gb)?$/i.exec(limit.trim());
    if (!m) return DEFAULT_LIMIT;
    const n = Number(m[1]);
    const unit = (m[2] || 'b').toLowerCase();
    const mult = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 }[unit];
    return n * mult;
}

function tooLarge(res, limitBytes) {
    if (!res.headersSent) {
        res.status(413).json({
            error: 'payload_too_large',
            error_description: `Request body exceeds limit (${limitBytes} bytes)`,
        });
    }
}

/**
 * Capture the raw body into a Buffer with a hard size limit.
 * Default limit: 10MB. Above that, response is 413 and the request
 * stream is destroyed (no further data is read into memory).
 */
export function rawBodyCapture(options = {}) {
    const limitBytes = parseLimit(options.limit ?? DEFAULT_LIMIT);

    return (req, res, next) => {
        if (req.body != null && Object.keys(req.body).length > 0) {
            // Body already parsed by an upstream parser; nothing to capture.
            return next();
        }

        const chunks = [];
        let received = 0;
        let aborted = false;

        const onData = (chunk) => {
            if (aborted) return;
            received += chunk.length;
            if (received > limitBytes) {
                aborted = true;
                req.removeListener('data', onData);
                req.removeListener('end', onEnd);
                req.removeListener('error', onError);
                tooLarge(res, limitBytes);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        };

        const onEnd = () => {
            if (aborted) return;
            req.rawBody = Buffer.concat(chunks, received);
            next();
        };

        const onError = (err) => {
            if (aborted) return;
            aborted = true;
            next(err);
        };

        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onError);
    };
}

/**
 * Stream the body to a temp file. Memory stays bounded regardless of
 * payload size. After the middleware runs, req.bodyFile = { path, size,
 * contentType }. The handler is responsible for cleanup (or use a
 * cleanup hook via res.on('finish')).
 */
export function streamBodyToFile(options = {}) {
    const limitBytes = parseLimit(options.limit ?? 1024 * 1024 * 1024); // 1GB default
    const dir = options.dir || tmpdir();
    const filenameFn = options.filename || (() => `quicore-body-${randomUUID()}`);

    return async (req, res, next) => {
        if (req.body != null && Object.keys(req.body).length > 0) return next();

        const path = join(dir, filenameFn(req));
        const out = createWriteStream(path);
        let received = 0;
        let aborted = false;

        const onData = (chunk) => {
            received += chunk.length;
            if (received > limitBytes && !aborted) {
                aborted = true;
                req.unpipe(out);
                out.destroy();
                tooLarge(res, limitBytes);
                req.destroy();
            }
        };

        req.on('data', onData);

        try {
            await pipeline(req, out);
            if (aborted) return; // 413 already sent
            req.bodyFile = {
                path,
                size: received,
                contentType: req.headers['content-type'] || 'application/octet-stream',
            };
            // Auto-cleanup on response finish unless caller opts out.
            if (options.autoCleanup !== false) {
                const fs = await import('fs/promises');
                res.on('finish', () => { fs.unlink(path).catch(() => {}); });
                res.on('close',  () => { fs.unlink(path).catch(() => {}); });
            }
            next();
        } catch (err) {
            if (!aborted) next(err);
        }
    };
}

/**
 * Hand the raw request stream to a custom handler. The handler is
 * responsible for ALL stream management — piping to S3, Kafka, a
 * downstream HTTP service, etc. The framework does nothing to the body.
 *
 * Signature: handler(req, res, next, { limitBytes }) => Promise<void>
 */
export function streamBodyToHandler(handler, options = {}) {
    if (typeof handler !== 'function') {
        throw new TypeError('streamBodyToHandler requires a handler function.');
    }
    const limitBytes = options.limit != null ? parseLimit(options.limit) : null;

    return async (req, res, next) => {
        // Optional size enforcement before handing off.
        if (limitBytes != null) {
            const declared = Number(req.headers['content-length']);
            if (!Number.isNaN(declared) && declared > limitBytes) {
                return tooLarge(res, limitBytes);
            }
        }
        try {
            await handler(req, res, next, { limitBytes });
        } catch (err) {
            next(err);
        }
    };
}
