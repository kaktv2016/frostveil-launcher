import net from 'node:net';
import {randomUUID} from 'node:crypto';
import type {DiscordPresenceState} from '../shared/lifecycle';

export interface DiscordPresenceActivity {
  details: string;
  state: string;
  startTimestamp?: number;
  largeImageKey?: string;
  largeImageText?: string;
}

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;

export function encodeDiscordFrame(op: number, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

export function decodeDiscordFrames(buf: Buffer): Array<{op: number; payload: unknown}> {
  const frames: Array<{op: number; payload: unknown}> = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const op = buf.readInt32LE(offset);
    const len = buf.readInt32LE(offset + 4);
    if (len < 0 || len > 65536 || offset + 8 + len > buf.length) break;
    const raw = buf.subarray(offset + 8, offset + 8 + len).toString('utf8');
    try {
      frames.push({op, payload: JSON.parse(raw)});
    } catch {
      /* ignore malformed frame */
    }
    offset += 8 + len;
  }
  return frames;
}

/**
 * Lightweight zero-dependency Discord Rich Presence IPC client.
 * - Opt-in ONLY (default OFF).
 * - Sends ONLY coarse status ("Playing Frostveil RP" / "In Frostveil Launcher").
 * - NEVER exposes server IPs, ports, SteamIDs, character secrets, or local paths.
 */
export class DiscordRpcClient {
  private socket: net.Socket | null = null;
  private enabled = false;
  private connected = false;
  private disposed = false;
  private lastActivity: DiscordPresenceActivity | null = null;
  private readonly pipeCandidates: string[];

  constructor(
    private readonly clientId: string | null,
    pipeCandidates?: string[]
  ) {
    this.pipeCandidates =
      pipeCandidates ??
      Array.from({length: 10}, (_, i) =>
        process.platform === 'win32' ? `\\\\.\\pipe\\discord-ipc-${i}` : `/tmp/discord-ipc-${i}`
      );
  }

  snapshot(): DiscordPresenceState {
    const statusKey = !this.enabled
      ? 'disabled'
      : !this.clientId
        ? 'awaiting-app-id'
        : this.connected
          ? 'connected'
          : 'not-detected';
    return {
      enabled: this.enabled,
      configured: Boolean(this.clientId),
      connected: this.connected,
      statusKey,
      statusText: !this.enabled
        ? 'Disabled (opt-in)'
        : !this.clientId
          ? 'Enabled — awaiting official Discord Application ID'
          : this.connected
            ? 'Connected to local Discord client'
            : 'Discord client not detected (will retry safely)',
    };
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.disposed) return;
    this.enabled = enabled;
    if (!enabled) {
      await this.clearAndDisconnect();
      return;
    }
    if (!this.clientId) return;
    await this.connect();
    if (this.connected && this.lastActivity) {
      this.sendActivity(this.lastActivity);
    }
  }

  async updateForGameState(playing: boolean, startedAtMs?: number): Promise<void> {
    this.lastActivity = playing
      ? {
          details: 'Frostveil Skyrim RP',
          state: 'In Skyrim (Local Session)',
          startTimestamp: startedAtMs ? Math.floor(startedAtMs / 1000) : Math.floor(Date.now() / 1000),
          largeImageKey: 'frostveil_crest',
          largeImageText: 'Frostveil RP',
        }
      : {
          details: 'Frostveil Launcher',
          state: 'Ready to play',
          largeImageKey: 'frostveil_crest',
          largeImageText: 'Frostveil RP',
        };

    if (!this.enabled || !this.clientId || this.disposed) return;
    if (!this.connected) {
      await this.connect();
    }
    if (this.connected) {
      this.sendActivity(this.lastActivity);
    }
  }

  private async connect(): Promise<boolean> {
    if (this.connected || !this.clientId || this.disposed) return this.connected;
    for (const pipe of this.pipeCandidates) {
      const ok = await this.tryConnectPipe(pipe);
      if (ok) return true;
    }
    return false;
  }

  private tryConnectPipe(pipePath: string): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      const done = (result: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const socket = net.createConnection(pipePath);
      const timer = setTimeout(() => {
        socket.destroy();
        done(false);
      }, 1000);

      socket.once('connect', () => {
        socket.write(encodeDiscordFrame(OP_HANDSHAKE, {v: 1, client_id: this.clientId}));
      });
      socket.once('data', chunk => {
        const frames = decodeDiscordFrames(Buffer.from(chunk));
        if (frames.length > 0) {
          this.socket = socket;
          this.connected = true;
          socket.once('close', () => {
            if (this.socket === socket) {
              this.socket = null;
              this.connected = false;
            }
          });
          done(true);
        } else {
          socket.destroy();
          done(false);
        }
      });
      socket.once('error', () => {
        socket.destroy();
        done(false);
      });
    });
  }

  private sendActivity(activity: DiscordPresenceActivity | null): void {
    if (!this.socket || !this.connected) return;
    const payload = {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: process.pid,
        activity: activity
          ? {
              details: activity.details,
              state: activity.state,
              timestamps: activity.startTimestamp ? {start: activity.startTimestamp} : undefined,
              assets: activity.largeImageKey
                ? {large_image: activity.largeImageKey, large_text: activity.largeImageText ?? 'Frostveil'}
                : undefined,
            }
          : null,
      },
      nonce: randomUUID(),
    };
    try {
      this.socket.write(encodeDiscordFrame(OP_FRAME, payload));
    } catch {
      this.connected = false;
    }
  }

  async clearAndDisconnect(): Promise<void> {
    if (this.socket && this.connected) {
      try {
        this.sendActivity(null);
        this.socket.write(encodeDiscordFrame(OP_CLOSE, {}));
      } catch {
        /* ignore disconnect error */
      }
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.clearAndDisconnect();
  }
}
