import { useEffect, useRef, useState } from 'react';
import {
  parseWebSocketData,
  type SocketEvent,
} from '../features/messages/conversationEvents';
import { wsUrl } from '../runtime/runtimeConfig';

export function useWebSocket() {
  const [lastEvent, setLastEvent] = useState<SocketEvent | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let stopped = false;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (stopped) return;
      const ws = new WebSocket(wsUrl('/ws'));
      wsRef.current = ws;
      ws.onopen = () => {
        if (stopped || wsRef.current !== ws) return;
        setConnected(true);
        setConnectionGeneration((current) => current + 1);
      };
      ws.onclose = () => {
        if (stopped || wsRef.current !== ws) return;
        wsRef.current = null;
        setConnected(false);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, 1_000);
      };
      ws.onmessage = (event) => {
        if (stopped || wsRef.current !== ws) return;
        const parsed = parseWebSocketData(event.data);
        if (parsed) setLastEvent(parsed);
      };
    };

    connect();
    return () => {
      stopped = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
  }, []);

  return { lastEvent, connected, connectionGeneration, ws: wsRef };
}
