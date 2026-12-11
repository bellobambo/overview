import { Request, Response, NextFunction } from 'express';
import type { User } from '@supabase/supabase-js';
import supabase, { createRequestAuth } from '../supabaseClient';
import type { UserRole } from '../types/database';
import { sendError } from '../utils/apiResponse';

async function loadProfileRole(user: User) {
    const readRole = () => supabase.from('profiles').select('role').eq('id', user.id)
        .maybeSingle<{ role: UserRole | null }>();
    const profile = await readRole();
    if (profile.error || profile.data) return profile;

    // Only server-managed metadata may restore a missing authorization record.
    const role = user.app_metadata?.role;
    if (role !== 'teacher' && role !== 'student') return profile;
    const { error } = await supabase.from('profiles').upsert({
        id: user.id,
        role,
        full_name: user.user_metadata?.full_name ?? null,
    }, { onConflict: 'id', ignoreDuplicates: true });
    if (error) return { data: null, error };
    return readRole(); // Another request may already have created the authoritative row.
}

export async function authenticate(req: Request, res: Response, next: NextFunction) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return sendError(res, 401, 'Authentication required. Please provide a valid bearer token.', undefined, 'Authorization header missing or malformed');
        }

        const token = authHeader.slice('Bearer '.length).trim();
        if (!token) {
            return sendError(res, 401, 'Authentication failed. The access token is empty.', undefined, 'Authorization token is empty');
        }

        const { data, error } = await createRequestAuth().getUser(token);
        if (error || !data?.user) {
            return sendError(res, 401, 'Authentication failed. Your session may have expired.', undefined, 'Invalid or expired access token');
        }

        const profile = await loadProfileRole(data.user);
        if (profile.error) {
            console.error('Profile lookup failed', { code: profile.error.code });
            return sendError(res, 500, 'The server could not load your profile. Please try again later.');
        }

        const userRole = profile.data?.role;
        if (!userRole) {
            return sendError(res, 403, 'Your account profile is incomplete. Please contact support.');
        }

        req.user = {
            id: data.user.id,
            email: data.user.email ?? undefined,
            user_metadata: { ...data.user.user_metadata, role: userRole },
            role: userRole,
        };
        next();
    } catch (error) {
        next(error);
    }
}

export function requireTeacher(req: Request, res: Response, next: NextFunction) {
    if (req.user?.role !== 'teacher') {
        return sendError(res, 403, 'Access denied. Teacher privileges are required.', undefined, 'Teacher role required');
    }
    next();
}

export function requireStudent(req: Request, res: Response, next: NextFunction) {
    if (req.user?.role !== 'student') {
        return sendError(res, 403, 'Access denied. Student privileges are required.', undefined, 'Student role required');
    }
    next();
}
