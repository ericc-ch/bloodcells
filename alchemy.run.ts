// The whole deployment: one Fly machine, and Cloudflare in front. See docs/deployment.md.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Fly from "@alchemy.run/fly";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const ZONE = "ericc.ch";
const HOST = `bloodcells.${ZONE}`; // also in index.html and package.json
const PORT = 3000;

export default Alchemy.Stack(
  "bloodcells",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Fly.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stack = yield* Stack;
    if (stack.stage !== "prod") {
      return yield* Effect.die(
        new Error(`There is only one site; got stage "${stack.stage}". Pass --stage prod.`),
      );
    }

    // Read only: other projects share this zone.
    const zone = Cloudflare.Zone.Zone.lookup({ name: ZONE });

    const app = yield* Fly.App("App", { name: "bloodcells" });
    const ipv4 = yield* Fly.IpAssignment("Ipv4", { app, type: "shared_v4" });
    const ipv6 = yield* Fly.IpAssignment("Ipv6", { app, type: "v6" });

    yield* Fly.Service("Server", {
      app,
      context: ".",
      // Fly's remote builders are slow and drop builds. Building here also keeps the layers.
      build: { remote: false },
      region: "iad",
      // Not more than one: the people in a room only reach each other through the same machine.
      count: 1,
      guest: { cpuKind: "shared", cpus: 1, memoryMb: 256 },
      port: PORT,
      env: { SITE_HOST: HOST },
      services: [
        {
          protocol: "tcp",
          internalPort: PORT,
          ports: [
            { port: 80, handlers: ["http"], forceHttps: true },
            { port: 443, handlers: ["tls", "http"] },
          ],
          // Sleep when nobody is connected, and wake on the next request.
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

    const certificate = yield* Fly.Certificate("Certificate", { app, hostname: HOST });
    const dns = certificate.dnsRequirements;

    yield* Cloudflare.DNS.Record("A", {
      zoneId: zone.zoneId,
      name: HOST,
      type: "A",
      content: ipv4.ip,
      proxied: true,
    });
    yield* Cloudflare.DNS.Record("Aaaa", {
      zoneId: zone.zoneId,
      name: HOST,
      type: "AAAA",
      content: ipv6.ip,
      proxied: true,
    });
    // Behind the proxy Fly cannot see its own addresses, so it checks these two records instead.
    yield* Cloudflare.DNS.Record("Ownership", {
      zoneId: zone.zoneId,
      name: `_fly-ownership.${HOST}`,
      type: "TXT",
      content: Output.map(dns, (d) => required(d?.ownership?.appValue, "ownership value")),
    });
    yield* Cloudflare.DNS.Record("AcmeChallenge", {
      zoneId: zone.zoneId,
      name: `_acme-challenge.${HOST}`,
      type: "CNAME",
      content: Output.map(dns, (d) => required(d?.acmeChallenge?.target, "ACME challenge target")),
      proxied: false,
    });

    return { url: `https://${HOST}`, origin: app.url };
  }),
);

function required(value: string | undefined, what: string): string {
  if (value === undefined) throw new Error(`Fly returned no ${what} for ${HOST}`);
  return value;
}
