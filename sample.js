/**
 * Sample configuration object.  Customize these settings as needed.
 */
export const sampleConfig = {
    express: {
        cookie: true,
        helmet: true,
        views: {
            path: "views",
            engine: "ejs"
        },
        proxy: {
            trust: true
        },
        urlencodedExtended: true // Configure extended option for urlencoded
    },
    webserver: {
        http: {
            enabled: false,
            port: 1901,
            defaultPort: 3001 // Added default HTTP port configuration
        },
        https: {
            enabled: false,
            ssl: {
                key: "", // Path or content of private key
                cert: "", // Path or content of certificate
                ca: ""    // Path or content of CA (optional)
            },
            ciphers: [], // Array of ciphers (optional)
            honorCipherOrder: true,
            port: 1900,
            keepAliveTimeout: 4800,
            headersTimeout: 4800
        }
    }
};