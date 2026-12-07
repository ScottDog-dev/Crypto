// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
type GetTokenFn = () => Promise<string | null>;

let getTokenFn: GetTokenFn | null = null;

const isDevelopmentMode = typeof window !== 'undefined' && 
  (window.location.hostname.includes('replit') || 
   window.location.hostname.includes('localhost') ||
   window.location.hostname.includes('127.0.0.1'));

function isDevAdminMode(): boolean {
  if (typeof window === 'undefined') return false;
  return localStorage.getItem('dev-admin-mode') === 'true';
}

// Custom error class that preserves HTTP status code
export class ApiError extends Error {
  status: number;
  
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

export function configureApiAuth(tokenFn: GetTokenFn) {
  getTokenFn = tokenFn;
}

async function getAuthToken(): Promise<string | null> {
  if (isDevelopmentMode) {
    return null;
  }
  
  if (!getTokenFn) {
    return null;
  }
  
  return await getTokenFn();
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    throw new ApiError(`${res.status}: ${text}`, res.status);
  }
}

export async function authenticatedApiRequest(
  method: string,
  url: string,
  data?: unknown,
  options?: { timeout?: number },
): Promise<Response> {
  const headers: Record<string, string> = {};
  
  if (data) {
    headers['Content-Type'] = 'application/json';
  }
  
  if (isDevelopmentMode) {
    // In development, pass admin mode header
    if (isDevAdminMode()) {
      headers['X-Dev-Admin-Mode'] = 'true';
    }
  } else {
    const token = await getAuthToken();
    if (token && token.length > 0) {
      headers['Authorization'] = `Bearer ${token}`;
    }
  }
  
  // Create AbortController for timeout if specified
  const controller = options?.timeout ? new AbortController() : undefined;
  const timeoutId = options?.timeout 
    ? setTimeout(() => controller?.abort(), options.timeout)
    : undefined;
  
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: data ? JSON.stringify(data) : undefined,
      credentials: 'include',
      signal: controller?.signal,
    });

    await throwIfResNotOk(res);
    return res;
  } catch (error: any) {
    if (error.name === 'AbortError') {
      throw new ApiError('Request timed out - AI analysis may take longer for complex charts', 408);
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export function isApiAuthConfigured(): boolean {
  return getTokenFn !== null || isDevelopmentMode;
}
