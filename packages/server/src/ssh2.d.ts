declare module "ssh2" {
  import { EventEmitter } from "node:events";
  export type ConnectConfig = { host: string; port?: number; username: string; readyTimeout?: number; password?: string };
  export class Client extends EventEmitter {
    connect(config: ConnectConfig): this;
    end(): this;
  }
  export type AuthContext = { method: string; username: string; password?: string; accept(): void; reject(): void };
  export class ServerClient extends EventEmitter {}
  export class Server extends EventEmitter {
    constructor(config: { hostKeys: Array<string | Buffer> }, listener?: (client: ServerClient) => void);
    listen(port: number, host: string, listener?: () => void): this;
    address(): import("node:net").AddressInfo | string | null;
    close(callback?: () => void): this;
  }
}
