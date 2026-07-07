export function defaultErrorFormatter(err, req) { // eslint-disable-line no-unused-vars
    const status = err.status || err.statusCode || 500;
    const code = err.code || 'server_error';
    const message = status >= 500 && process.env.NODE_ENV === 'production'
        ? 'Internal Server Error'
        : (err.message || 'Internal Server Error');

    const body = { error: code, error_description: message };
    if (req?.id) body.request_id = req.id;

    return {
        status,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    };
}
