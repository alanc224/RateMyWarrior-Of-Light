import { useCallback } from 'react';
import { useAuth } from '@clerk/clerk-react';

export function useApiToken() {
  const { getToken, isSignedIn, isLoaded, userId } = useAuth();

  const getApiToken = useCallback(() => getToken({ template: 'api-template' }), [getToken]);

  const requireApiToken = useCallback(async (): Promise<string> => {
    const token = await getToken({ template: 'api-template' });
    if (!token) {
      throw new Error('Your session expired. Please sign in again.');
    }
    return token;
  }, [getToken]);

  return { getApiToken, requireApiToken, isSignedIn, isLoaded, userId };
}
