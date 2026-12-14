'use client';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';

interface Ctx {
  socket: Socket | null;
  connected: boolean;
}
const SocketContext = createContext<Ctx>({ socket: null, connected: false });

/**
 * `?node=a|b` pins this browser tab to one api copy (nginx /node-a/, /node-b/) — handy to watch
 * events cross copies. The choice sticks for the tab.
 */
export function socketPath(): string {
  if (typeof window === 'undefined') return '/socket.io';
  const fromUrl = new URLSearchParams(window.location.search).get('node');
  if (fromUrl === 'a' || fromUrl === 'b') sessionStorage.setItem('hd-node', fromUrl);
  if (fromUrl === 'any') sessionStorage.removeItem('hd-node');
  const node = sessionStorage.getItem('hd-node');
  return node ? `/node-${node}/socket.io` : '/socket.io';
}

/**
 * One socket per tab. Websocket transport only (no sticky sessions behind nginx). After a
 * reconnect every query is refetched: whatever happened while offline is pulled from the api, and
 * the server's newer state replaces anything stale.
 */
export function SocketProvider({ auth, children }: { auth?: Record<string, string>; children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<Ctx>({ socket: null, connected: false });
  const authKey = JSON.stringify(auth ?? {});

  useEffect(() => {
    const s = io({ path: socketPath(), transports: ['websocket'], auth: JSON.parse(authKey) as Record<string, string>, reconnectionDelayMax: 5_000 });
    let seenConnect = false;
    // 'ready', not 'connect': the server checks the session after the transport is up, and
    // anything emitted before that (ticket.join) would be refused as anonymous.
    s.on('ready', () => {
      setState({ socket: s, connected: true });
      if (seenConnect) void qc.invalidateQueries();
      seenConnect = true;
    });
    s.on('disconnect', () => setState({ socket: s, connected: false }));
    setState({ socket: s, connected: false });
    return () => {
      s.disconnect();
    };
  }, [authKey, qc]);

  return <SocketContext.Provider value={state}>{children}</SocketContext.Provider>;
}

export function useSocket(): Ctx {
  return useContext(SocketContext);
}

/** Subscribes to a socket event for the lifetime of the component (latest handler, no re-subscribe). */
export function useSocketEvent<T>(event: string, handler: (payload: T) => void): void {
  const { socket } = useSocket();
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!socket) return;
    const fn = (p: T) => ref.current(p);
    socket.on(event, fn);
    return () => {
      socket.off(event, fn);
    };
  }, [socket, event]);
}

/** Runs `fn` on every (re)connect — e.g. to re-join a ticket room. */
export function useOnConnect(fn: (s: Socket) => void): void {
  const { socket, connected } = useSocket();
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (socket && connected) ref.current(socket);
  }, [socket, connected]);
}
