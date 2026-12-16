import { useEffect, useState } from 'react';
import { session, type AuthSession } from './session';

export interface SessionState {
  ready: boolean;
  authenticated: boolean;
  state: AuthSession;
}

export function useSession(): SessionState {
  const [snap, setSnap] = useState<AuthSession>(session.snapshot);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const unsubscribe = session.subscribe(setSnap);
    void session.restore().finally(() => setReady(true));
    return unsubscribe;
  }, []);

  return { ready, authenticated: Boolean(snap.accessToken && snap.user), state: snap };
}
