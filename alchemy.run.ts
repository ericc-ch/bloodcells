// Fly.io deployment stack for Bloodcells via Alchemy v2.
// Modeled on ericc-ch/mcdonalds-blood and alchemy-run/alchemy (@alchemy.run/fly).
//
// Usage:
//   FLY_API_TOKEN=... npm run plan
//   FLY_API_TOKEN=... npm run deploy
//   FLY_API_TOKEN=... npm run destroy

import * as Fly from "@alchemy.run/fly";
import * as Alchemy from "alchemy";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";

const PORT = 3000;

export default Alchemy.Stack(
  "bloodcells",
  {
    providers: Fly.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const stack = yield* Stack;
    const baseName = (process.env.FLY_APP_NAME || "bloodcells").trim().toLowerCase();
    const appName = stack.stage === "prod" ? baseName : `${baseName}-${stack.stage}`;
    const region = (process.env.FLY_REGION || "iad").trim() as Fly.Region;
    // Match mcdonalds-blood: local Docker build by default for fast layer caching.
    // Set FLY_REMOTE_BUILD=true to use Fly's remote builder instead of local Docker.
    const remoteBuild = process.env.FLY_REMOTE_BUILD === "true";

    const app = yield* Fly.App("App", { name: appName });
    const ipv4 = yield* Fly.IpAssignment("Ipv4", { app, type: "shared_v4" });
    const ipv6 = yield* Fly.IpAssignment("Ipv6", { app, type: "v6" });

    // Single Machine so all peers joining the same E2EE room (/ws/room/:roomId)
    // land on the same in-memory blind WebSocket relay.
    const server = yield* Fly.Service("Server", {
      app,
      context: ".",
      build: { remote: remoteBuild },
      region,
      count: 1,
      guest: { cpuKind: "shared", cpus: 1, memoryMb: 256 },
      port: PORT,
      env: {
        NODE_ENV: "production",
        PORT: String(PORT),
      },
      services: [
        {
          protocol: "tcp",
          internalPort: PORT,
          ports: [
            { port: 80, handlers: ["http"], forceHttps: true },
            { port: 443, handlers: ["tls", "http"] },
          ],
          // Suspend when idle; active HTTP or WebSocket traffic wakes the Machine automatically.
          autostop: "suspend",
          autostart: true,
          minMachinesRunning: 0,
          checks: [
            {
              type: "http",
              port: PORT,
              method: "GET",
              path: "/api/health",
              interval: "30s",
              timeout: "5s",
              gracePeriod: "30s",
            },
          ],
        },
      ],
    });

    return {
      appName: app.appName,
      url: app.url,
      ipv4: ipv4.ip,
      ipv6: ipv6.ip,
      region: server.region,
      machineId: server.machineId,
    };
  }),
);
