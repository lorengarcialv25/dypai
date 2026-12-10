import net from "node:net";
import postgres from "postgres";
import { resolveSafeTcpTarget } from "../../../core/net-guard";

export const createExternalPostgresConnection = async (config: any) => {
  const { host, port, database, username, password, ssl } = config;

  // The host comes from a tenant credential: internal targets are refused
  // (the platform's own Postgres lives on this network).
  const target = await resolveSafeTcpTarget(host, "postgresql");
  const portNumber = Number(port);

  return postgres({
    host,
    port: portNumber,
    // Connect to the address that was checked, so the name cannot be re-pointed
    // between the check and the connection. postgres.js reads `socket.host` for
    // the TLS server name, so it stays the hostname (SNI-routed providers need it).
    ...(target
      ? {
          socket: () =>
            new Promise<net.Socket>((resolve, reject) => {
              const socket = net.connect({ host: target.address, port: portNumber, family: target.family });
              const onError = (error: Error) => reject(error);
              socket.once("error", onError);
              socket.once("connect", () => {
                socket.removeListener("error", onError);
                (socket as any).host = target.hostname;
                (socket as any).port = portNumber;
                resolve(socket);
              });
            }),
        }
      : {}),
    database,
    username,
    password,
    ssl: ssl === 'disabled' ? false : (ssl === 'preferred' ? 'prefer' : 'require'),
    max: 1,
    idle_timeout: 20,
    connect_timeout: 10,
  });
};
