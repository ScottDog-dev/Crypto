// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { useState, useEffect } from 'react';
import { isDevelopment } from './useCryptoAuth';
import { useAuth } from '@clerk/clerk-react';

interface AuthReadyState {
  ready: boolean;
  token: string | null;
  error: Error | null;
  isLoading: boolean;
}

function useClerkAuth() {
  // In development, skip Clerk hooks entirely to avoid ClerkProvider requirement
  // Must check BEFORE calling any hooks
  if (isDevelopment) {
    return {
      isLoaded: true,
      isSignedIn: true,
      getToken: async () => 'dev-token',
    };
  }
  
  // Only call useAuth in production where ClerkProvider is available
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const auth = useAuth();
  return auth;
}

export function useEnsureAuthReady(maxRetries = 10, retryDelay = 300): AuthReadyState {
  const { isLoaded, isSignedIn, getToken } = useClerkAuth();
  const [state, setState] = useState<AuthReadyState>({
    ready: isDevelopment,
    token: null,
    error: null,
    isLoading: !isDevelopment,
  });

  useEffect(() => {
    if (isDevelopment) {
      setState({
        ready: true,
        token: null,
        error: null,
        isLoading: false,
      });
      return;
    }
    
    let cancelled = false;
    let retryCount = 0;

    const checkAuth = async () => {
      if (!isLoaded) {
        return;
      }

      if (!isSignedIn) {
        setState({
          ready: false,
          token: null,
          error: null,
          isLoading: false,
        });
        return;
      }

      try {
        const token = await getToken();
        
        if (token && token.length > 0) {
          if (!cancelled) {
            setState({
              ready: true,
              token,
              error: null,
              isLoading: false,
            });
          }
          return;
        }

        if (retryCount < maxRetries) {
          retryCount++;
          setTimeout(checkAuth, retryDelay);
        } else {
          if (!cancelled) {
            setState({
              ready: false,
              token: null,
              error: new Error('Failed to obtain authentication token after multiple attempts'),
              isLoading: false,
            });
          }
        }
      } catch (error) {
        if (retryCount < maxRetries) {
          retryCount++;
          setTimeout(checkAuth, retryDelay);
        } else {
          if (!cancelled) {
            setState({
              ready: false,
              token: null,
              error: error instanceof Error ? error : new Error('Unknown authentication error'),
              isLoading: false,
            });
          }
        }
      }
    };

    checkAuth();

    return () => {
      cancelled = true;
    };
  }, [isLoaded, isSignedIn, getToken, maxRetries, retryDelay]);

  return state;
}
