# Deployment

One Fly.io machine serves the page and passes messages between the people in a room. Cloudflare's free plan sits in front. [alchemy.run.ts](../alchemy.run.ts) describes all of it, and one command creates or updates it.

```
visitor -> Cloudflare (TLS, CDN cache) -> Fly machine (shared-cpu-1x, 256 MB), no disk
```

- **Nothing is stored on the server.** Workbooks live in the browsers. The machine only passes on encrypted messages, and it never gets the key.
- **When idle** the machine is suspended. The next request wakes it. While somebody is in a room it stays awake.
- **Files with a hash in their name** (JavaScript, CSS, WASM, fonts) are cached for a year. The page itself is checked on every visit, so new code never meets an old WASM file.

## Deploy

You need a Fly.io account with a payment method or credit, and access to the `ericc.ch` zone on Cloudflare. The image is built on your computer and pushed to Fly, so you also need Docker, or Podman with its `docker` command. The first build downloads about 110 MB of compiler packages.

```sh
nix develop
bun install
bunx alchemy profile edit --add Fly   # once: paste an organization token from the Tokens page of the Fly dashboard
bun run plan                          # shows the changes, makes none
bun run deploy                        # also checks the public site in a browser afterwards
```

The certificate can take a few minutes the first time. Until then Cloudflare shows an SSL error.

To move to another address, change `ZONE` and `HOST` in `alchemy.run.ts`, the links in `index.html` and `test:live` in `package.json`.

A deploy disconnects everybody for a few seconds. The browsers reconnect by themselves and exchange what they missed.

A deploy can end with `NotFound: machine not found` although the new machine runs. Check the site, then run the deploy again so that Alchemy records the result.

## Check it

```sh
curl -s https://bloodcells.ericc.ch/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://bloodcells.fly.dev/   # 403
bun run test:live                                                      # opens a room between two browsers
```

## How it is protected

- **The fly.dev address answers 403.** The server only accepts requests for the public address, apart from `/api/health`, which Fly checks by IP address. Somebody who sends that name to Fly's IP address directly still gets in. They then skip Cloudflare's cache and can evade the limit below, nothing more.
- **Rooms** need the right key: the server checks a proof of it before it connects anybody. It allows 64 connections per visitor address, 64 people per room and 512 rooms. Whoever has more than 16 MB waiting for them is disconnected, so that one stuck connection cannot fill the memory. Somebody with many stuck connections at once still can; the machine then restarts, and the browsers reconnect and merge.
- **Formulas are JavaScript** and can arrive in a link from somebody else. They run in a sandboxed frame without network access, storage or access to the page, and are stopped after 350 ms.

`ericc.ch` is shared with other projects. This one only adds four DNS records. It has no rulesets, because a zone has one ruleset per phase and other projects own those.

## Cost

From Fly's price list, December 2026, region `iad`: about $2.20 a month if the machine never sleeps, and cents if it mostly does. Traffic out of Fly is $0.02/GB in North America and Europe. Cloudflare is free.

## Known gaps

- **A room lives as long as somebody has it open.** When the last person closes or reloads the page, its workbook is gone, unless they made a snapshot link or exported a CSV file.
- **One machine**, because the people in a room only reach each other through the same one.
