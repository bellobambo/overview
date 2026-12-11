"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createRequestAuth = createRequestAuth;
const supabase_js_1 = require("@supabase/supabase-js");
function isServiceKey(key) {
    if (!key)
        return false;
    if (key.startsWith('sb_secret_'))
        return true;
    const parts = key.split('.');
    if (parts.length !== 3)
        return false;
    try {
        // This only catches a misconfigured environment. Supabase validates the key.
        return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role === 'service_role';
    }
    catch {
        return false;
    }
}
function readConfig() {
    const url = process.env.SUPABASE_URL?.trim();
    const serviceKey = [process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_SERVICE_ROLE_KEY]
        .map(key => key?.trim())
        .find(isServiceKey);
    if (!url || !serviceKey) {
        throw new Error('Set SUPABASE_URL and a server secret or legacy service_role key for the same project.');
    }
    const authKey = process.env.SUPABASE_PUBLISHABLE_KEY?.trim() || process.env.SUPABASE_ANON_KEY?.trim() || serviceKey;
    return { url, serviceKey, authKey };
}
const { url, serviceKey, authKey } = readConfig();
// With no user access token the SDK sends the configured server key for table requests.
// Supplying accessToken also disables the session-changing Auth API on this client.
const database = (0, supabase_js_1.createClient)(url, serviceKey, { accessToken: async () => null });
function createRequestAuth() {
    return (0, supabase_js_1.createClient)(url, authKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }).auth;
}
exports.default = database;
