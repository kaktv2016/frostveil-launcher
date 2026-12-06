export interface ServerEndpointProfile {
  id: string;
  name: string;
  host: string;
  gamePort: number;
  statusUrl: string;
  mode: 'local-dev' | 'public';
}

export type ServerStatusState =
  | 'online'
  | 'maintenance'
  | 'offline'
  | 'unreachable'
  | 'checking'
  | 'not-tested'
  | 'unknown';

export interface ServerLiveStatus {
  endpointId: string;
  name: string;
  host: string;
  gamePort: number;
  mode: 'local-dev' | 'public';
  state: ServerStatusState;
  players?: number;
  maxPlayers?: number;
  /** Clearly labeled API round-trip time in ms (NOT in-game UDP ping). */
  apiRttMs?: number;
  /** Alias preserved for backward compatibility with v0.1.35 tests/consumers. */
  pingMs?: number;
  uptimeSeconds?: number;
  maintenanceMessage?: string;
  scheduledRestartAt?: string;
  requiredPackVersion?: string;
  checkedAt?: string;
  error?: string;
}

export interface MetadataHealth {
  runtimeExpiresAt?: string;
  runtimeHoursRemaining?: number;
  runtimeStatus: 'ok' | 'expiring-soon' | 'expired' | 'unknown';
}
