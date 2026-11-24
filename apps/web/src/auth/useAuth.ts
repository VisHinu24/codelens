import type { AuthUser } from '@codelens/shared';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../api';

/** The signed-in user, or null when signed out. */
export function useAuth() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api<AuthUser>('/auth/me');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}
