export interface ServerEndpointProfile {
  id: string;
  name: string;
  host: string;
  gamePort: number;
  statusUrl: string;
  mode: 'local-dev' | 'public';
}

export interface ServerLiveStatus {
  endpointId: string;
  name: string;
  host: string;
  gamePort: number;
  mode: 'local-dev' | 'public';
  state: 'online' | 'offline' | 'checking' | 'not-tested';
  players?: number;
  maxPlayers?: number;
  pingMs?: number;
  uptimeSeconds?: number;
  checkedAt?: string;
  error?: string;
}

export interface MetadataHealth {
  runtimeExpiresAt?: string;
  runtimeHoursRemaining?: number;
  runtimeStatus: 'ok' | 'expiring-soon' | 'expired' | 'unknown';
}
