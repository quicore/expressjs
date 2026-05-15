import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import http from 'http';
import https from 'https';
import fs from 'fs';

/**
 * Base class for creating Express.js servers. Provides common middleware setup,
 * routing, and server start/stop functionality.
 */
export class QuicoreExpressServer {
    /**
     * Constructor for the BaseExpressServer.
     * @param {object} [config={}] - Configuration object.
     */
    constructor(config = {}) {
        this.config = config;
        this.app = express();
        this.additionalSupportedContents = [];
        this.defaultHttpPort = config?.http?.defaultPort || 3000; // Added default port config
    }

    setAdditionalSupportedContents(contentTypes) {
        if (Array.isArray(contentTypes)) {
            this.additionalSupportedContents.push(...contentTypes);
        } else if (typeof contentTypes === 'string') {
            this.additionalSupportedContents.push(contentTypes);
        } else {
            console.warn(`Not a valid format to add additional supported content type, supports array and string.`);
        }
    }

    /**
     * Initializes the core middleware for the server.
     */
    initializeCommonMiddlewares() {
        const { express: expressConfig = {} } = this.config;

        this.app.use(this.parseJSON);
        this.app.use(express.urlencoded({ extended: expressConfig.urlencodedExtended ?? true })); // Use config value or default
        this.app.use(express.text());

        if (this.additionalSupportedContents.length > 0) {
            this.app.use(express.text({
                type: (req) => {
                    const contentType = req?.headers['content-type']?.toLowerCase();
                    return this.additionalSupportedContents.includes(contentType);
                }
            }));
        }

        this.app.use(express.raw());

        this.enableMiddleware(cookieParser, expressConfig.cookie);
        this.enableMiddleware(helmet, expressConfig.helmet);

        if (expressConfig.views) {
            this.app.set('views', expressConfig.views.path);
            this.app.set('view engine', expressConfig.views.engine || 'ejs');
        }

        if (expressConfig.proxy?.trust) {
            this.app.set('trust proxy', expressConfig.proxy.trust);
        }
    }



    /**
     * Enables a middleware if the condition is met.
     * @param {function} middleware - The middleware function to use.
     * @param {boolean} [enabled=true] - Whether to enable the middleware.
     * @private
     */
    enableMiddleware(middleware, enabled = true) {
        if (enabled) {
            this.app.use(middleware());
        }
    }

    /**
     * Parses JSON request bodies and adds the raw body to the request object.
     * @param {object} req - Express request object.
     * @param {object} res - Express response object.
     * @param {function} next - Express next function.
     * @private
     */
    parseJSON(req, res, next) {
        express.json({
            verify: (req, res, buf) => {
                req.rawBody = buf.toString();
            },
        })(req, res, (err) => {
            if (err) {
                console.error("[JSON Parsing Error]:", err);
                return res.status(400).json({
                    error: 'syntax_error',
                    error_description: 'Invalid JSON payload',
                });
            }
            next();
        });
    }

    /**
     * Central error handler for the server.  Logs errors and sends a JSON error response.
     * @param {Error} err - The error object.
     * @param {object} req - Express request object.
     * @param {object} res - Express response object.
     * @param {function} next - Express next function.
     * @private
     */
    errorHandler(err, req, res, next) {
        const errorLog = {
            timestamp: new Date().toISOString(),
            path: req.path,
            ip: req.ip,
            body: req.body,
            headers: req.headers,
            error: err.stack || err.message || err,
        };

        console.error("[Server Error]:", JSON.stringify(errorLog, null, 2));

        const statusCode = err.status || 500;
        const errorMessage = err.message || 'Internal Server Error';

        res.status(statusCode).json({
            error: 'server_error',
            error_description: errorMessage,
        });
    }


    /**
     * Adds middleware to the Express app.  Can accept multiple middleware functions.
     * @param {...function} middlewares - Middleware functions to add.
     */
    use(...middlewares) {
        this.app.use(...middlewares);
    }

    /**
     * Sets up routes for the server.
     * @param {Array<object>} [routes=[]] - Array of route objects. Each route object should have:
     * - `type`: HTTP method (e.g., 'get', 'post', 'use').
     * - `path`: The route path.
     * - `handlers`: Middleware or handler function, or an array of those.
     */
    setRoutes(routes = []) {
        routes.forEach(({ type, path, handlers }) => {
            const allHandlers = Array.isArray(handlers) ? handlers : [handlers];
            this.addRoute(type, path, ...allHandlers);
        });
    }

    /**
     * Adds a single route to the server.
     * @param {string} type - HTTP method (e.g., 'get', 'post', 'use').
     * @param {string} path - The route path.
     * @param {...function} handlers - Middleware and the final handler function.
     * @private
     */
    addRoute(type, path, ...handlers) {
        const routeMethod = this.app[type.toLowerCase()];
        if (routeMethod) {
            routeMethod.call(this.app, path, ...handlers);
        } else {
            console.warn(`[Unsupported HTTP method]: ${type}`);
            this.app.use(path, ...handlers); // Fallback to app.use
        }
    }

    /**
     * Starts the HTTP server. If no port is configured, it tries to listen on a default port.
     * @returns {http.Server | null} The HTTP server instance or null if it couldn't start.
     */
    startHTTP() {
        const { http: httpConfig } = this.config || {};
        const portToUse = httpConfig?.port || this.defaultHttpPort;

        const server = http.createServer(this.app).listen(portToUse, () => {
            console.log(`[HTTP Server]: Listening on port ${portToUse}`);
        });

        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                console.warn(`[HTTP Server]: Port ${portToUse} is in use. Trying to listen on the next available port...`);
                this.findAvailablePortAndListenHTTP(portToUse + 1);
            } else {
                console.error("[HTTP Server Error]:", err);
            }
        });

        return server;
    }

    /**
     * Attempts to find an available port and start the HTTP server.
     * @param {number} startPort - The port to start checking from.
     * @private
     */
    findAvailablePortAndListenHTTP(startPort) {
        const server = http.createServer(this.app);
        server.listen(startPort, () => {
            console.log(`[HTTP Server]: Listening on available port ${startPort}`);
        });

        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                // You might want to add a limit to the number of ports to try
                this.findAvailablePortAndListenHTTP(startPort + 1);
            } else {
                console.error("[HTTP Server Error]:", err);
            }
        });
    }

    /**
     * Starts the HTTPS server.
     * @returns {void}
     */
    startHTTPS() {
        const { https: httpsConfig } = this.config || {};
        if (!httpsConfig?.enabled || !httpsConfig?.ssl) {
            return;
        }

        const { ssl: sslConfig } = httpsConfig;

        try {
            const options = {
                key: this.readOrUseContent(sslConfig.key),
                cert: this.readOrUseContent(sslConfig.cert),
                ca: sslConfig.ca ? this.readOrUseContent(sslConfig.ca) : undefined,
                ciphers: httpsConfig.ciphers?.join(':'),
                honorCipherOrder: httpsConfig.honorCipherOrder ?? true,
            };

            const otherHttpsOptions = Object.fromEntries(
                Object.entries(httpsConfig).filter(([key]) => !['key', 'cert', 'ca', 'ciphers', 'honorCipherOrder', 'enabled', 'ssl', 'port', 'keepAliveTimeout', 'headersTimeout'].includes(key))
            );
            Object.assign(options, otherHttpsOptions);


            const server = https.createServer(options, this.app);

            server.listen(httpsConfig.port, () => {
                console.log(`[HTTPS Server]: Listening on port ${httpsConfig.port}`);
            });

            // Conditionally set timeouts if they are present in the config
            if (httpsConfig.keepAliveTimeout) {
                server.keepAliveTimeout = httpsConfig.keepAliveTimeout;
            }
            if (httpsConfig.headersTimeout) {
                server.headersTimeout = httpsConfig.headersTimeout;
            }

            return server;

        } catch (err) {
            console.error("[HTTPS Server Error]:", err);
        }
        return null;
    }

    /**
     * Reads file content or returns the input if it's already content.
     * @param {string} pathOrContent - The path to the file or the content itself.
     * @returns {string} - The file content or the original content.
     * @private
     */
    readOrUseContent(pathOrContent) {
        try {
            return fs.readFileSync(pathOrContent, 'utf8');
        } catch {
            return pathOrContent;
        }
    }

    startServer() {
        this.app.use(this.errorHandler); // Error handler should be last
        this.startHTTP();
        this.startHTTPS();
    }
}