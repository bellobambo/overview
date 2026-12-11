"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.authenticate = authenticate;
exports.requireTeacher = requireTeacher;
exports.requireStudent = requireStudent;
const supabaseClient_1 = __importStar(require("../supabaseClient"));
const apiResponse_1 = require("../utils/apiResponse");
async function loadProfileRole(user) {
    const readRole = () => supabaseClient_1.default.from('profiles').select('role').eq('id', user.id)
        .maybeSingle();
    const profile = await readRole();
    if (profile.error || profile.data)
        return profile;
    // Only server-managed metadata may restore a missing authorization record.
    const role = user.app_metadata?.role;
    if (role !== 'teacher' && role !== 'student')
        return profile;
    const { error } = await supabaseClient_1.default.from('profiles').upsert({
        id: user.id,
        role,
        full_name: user.user_metadata?.full_name ?? null,
    }, { onConflict: 'id', ignoreDuplicates: true });
    if (error)
        return { data: null, error };
    return readRole(); // Another request may already have created the authoritative row.
}
async function authenticate(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return (0, apiResponse_1.sendError)(res, 401, 'Authentication required. Please provide a valid bearer token.', undefined, 'Authorization header missing or malformed');
        }
        const token = authHeader.slice('Bearer '.length).trim();
        if (!token) {
            return (0, apiResponse_1.sendError)(res, 401, 'Authentication failed. The access token is empty.', undefined, 'Authorization token is empty');
        }
        const { data, error } = await (0, supabaseClient_1.createRequestAuth)().getUser(token);
        if (error || !data?.user) {
            return (0, apiResponse_1.sendError)(res, 401, 'Authentication failed. Your session may have expired.', undefined, 'Invalid or expired access token');
        }
        const profile = await loadProfileRole(data.user);
        if (profile.error) {
            console.error('Profile lookup failed', { code: profile.error.code });
            return (0, apiResponse_1.sendError)(res, 500, 'The server could not load your profile. Please try again later.');
        }
        const userRole = profile.data?.role;
        if (!userRole) {
            return (0, apiResponse_1.sendError)(res, 403, 'Your account profile is incomplete. Please contact support.');
        }
        req.user = {
            id: data.user.id,
            email: data.user.email ?? undefined,
            user_metadata: { ...data.user.user_metadata, role: userRole },
            role: userRole,
        };
        next();
    }
    catch (error) {
        next(error);
    }
}
function requireTeacher(req, res, next) {
    if (req.user?.role !== 'teacher') {
        return (0, apiResponse_1.sendError)(res, 403, 'Access denied. Teacher privileges are required.', undefined, 'Teacher role required');
    }
    next();
}
function requireStudent(req, res, next) {
    if (req.user?.role !== 'student') {
        return (0, apiResponse_1.sendError)(res, 403, 'Access denied. Student privileges are required.', undefined, 'Student role required');
    }
    next();
}
