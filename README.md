# proxy-server

A small HTTP/HTTPS **forward proxy** in a single Node.js file, no dependencies.
Built for learning and personal use on Termux/Android (works anywhere Node runs).

## What it does

- **HTTP** requests (`GET http://site/...`) are parsed and forwarded upstream.
- **HTTPS / any TCP** traffic uses `CONNECT` and is piped through as a raw tunnel,
  so TLS stays end-to-end encrypted (the proxy never sees plaintext).
- Hop-by-hop headers are stripped, client disconnects cancel upstream requests,
  and errors return a proper `502` instead of crashing.
- Optional Basic auth (`407` when missing).

## Run it

```bash
cd ~/proxy-server
node server.js
# or: npm start
```

It listens on `127.0.0.1:8080` by default — **only your device can use it**, which is
the safe default.

### Configuration

| Variable     | Default     | Meaning                                   |
|--------------|-------------|-------------------------------------------|
| `PORT`       | `8080`      | Port to listen on                         |
| `HOST`       | `127.0.0.1` | Interface to bind                         |
| `PROXY_AUTH` | *(empty)*   | `user:pass` to require Basic auth         |

```bash
PORT=3128 PROXY_AUTH=me:s3cret node server.js
```

To share it on your Wi-Fi (e.g. use your phone as the proxy for a laptop):

```bash
HOST=0.0.0.0 PROXY_AUTH=me:s3cret node server.js
# then on the laptop:  <phone-ip>:8080  (Termux: ifconfig / ip addr)
```

Never expose it on `0.0.0.0` without `PROXY_AUTH` — an open proxy is an abuse magnet.
Ports below 1024 are not available to non-root apps on Android.

## Test it

```bash
# plain HTTP
curl -x http://127.0.0.1:8080 http://example.com/

# HTTPS through the CONNECT tunnel
curl -x http://127.0.0.1:8080 https://example.com/

# with auth
curl -x http://me:s3cret@127.0.0.1:8080 https://example.com/
```

Browser: set an HTTP proxy to `127.0.0.1` port `8080` (same for HTTP and HTTPS).
In Firefox use "Manual proxy configuration"; Chrome/Android follow the system Wi-Fi
proxy settings.

## How it works (the short version)

1. `http.createServer` receives plain requests whose URL is *absolute*
   (`http://host/path`), which is how clients address a forward proxy.
2. We rebuild the request with `http.request` to the real origin and pipe both
   directions. `req` → `upstream`, `upstream response` → `res`.
3. For HTTPS the client sends `CONNECT host:443` instead. We open a raw
   `net.connect`, reply `200 Connection Established`, then pipe the sockets.

## Ideas to extend

- Allow/deny list of hosts (block ads or limit where it can go).
- Bandwidth/connection limits per client.
- Response caching for repeated GETs.
- Persist logs to a file; add a small stats endpoint.
- Run it as a Termux service with `termux-services` or a `while true` loop.

## Notes for Termux

- Keep Termux alive: disable battery optimization for Termux, and/or run
  `termux-wake-lock` before starting the proxy.
- To auto-start on boot you'd need Termux:Boot plus a script in `~/.termux/boot/`.
