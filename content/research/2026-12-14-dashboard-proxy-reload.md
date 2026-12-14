---
date: "2026-12-14"
title: "When a Dashboard Changes the Proxy Carrying Its Request"
description: "How self-hosted agent dashboards can apply reverse-proxy changes without losing the save response, and how to recover when the response never arrives."
tags: ["research", "reverse-proxy", "caddy", "nginx", "reliability", "ai-agents"]
---

## Executive Summary

A self-hosted agent dashboard can change a route through the same reverse proxy that carries the save request. If applying the change stops that proxy before the response reaches the browser, the server can commit the change while the UI reports an error. Any follow-up action chained to the successful response, such as starting the agent under new permissions, can then be skipped.

Use the proxy's native configuration reload when its contract fits the change. Independently verify that the route took effect, that the saving client received its response, and that any long-lived connections recover. If the result is unknown, read back the saved configuration and the running service before offering a retry. [Caddy CLI](https://caddyserver.com/docs/command-line#caddy-reload) · [NGINX configuration reload](https://nginx.org/en/docs/control.html#reconfiguration) · [RFC 9110 on retry semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)

## A successful write can leave the workflow halfway done

Consider a dashboard that saves a component's new launch policy and removes its old public webhook route. The component must then restart to pick up the launch policy. A plausible sequence is:

1. The browser submits the save through the public reverse proxy.
2. The dashboard writes the policy and applies the route change.
3. The proxy closes the browser connection before the save response arrives.
4. The browser never sends the follow-up restart. The component is still running with its previous launch policy.

There are three independently observable outcomes. The policy is saved, the proxy is serving the new route configuration, and the component has started with the new policy. A process-manager badge can show the component online throughout the sequence. A backend access log can record HTTP 200 even though the browser lacks a complete response. Checking these signals together distinguishes partial completion from a rejected save.

The impact depends on what changed. Removing a public route can take effect while the component is still running with its old permissions. If the affected component was responsible for delivering incoming messages, restarting it later can impose a second interruption. Showing the saved policy and the running state gives the operator enough information to finish the operation without guessing which step ran.

## What proxy reloads preserve

- **Caddy native configuration load.** `caddy reload` needs access to the running instance's admin API. A successful admin load response confirms that Caddy accepted the configuration. Caddy documents applying configuration without downtime and rolling back a failed load. Measure a delayed dashboard response through the public listener and separately watch established WebSockets, which the reverse proxy closes at configuration unload by default. [Caddy CLI](https://caddyserver.com/docs/command-line#caddy-reload) · [Caddy configuration load](https://caddyserver.com/docs/api#post-load) · [Caddy reverse-proxy streaming](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming)
- **NGINX configuration reload.** `nginx -s reload` signals the master, which applies the configuration separately. If it cannot open a new listener, the master keeps the old configuration even if the signal command exited successfully. Check the master log and probe the intended route over a fresh connection. On success, new workers serve the new configuration while old workers close idle connections and drain active requests. A configured worker shutdown timeout limits how long old workers wait before trying to close remaining connections. [NGINX signal handling](https://nginx.org/en/docs/control.html#reconfiguration) · [NGINX worker shutdown source](https://github.com/nginx/nginx/blob/master/src/os/unix/ngx_process_cycle.c) · [NGINX worker shutdown timeout](https://nginx.org/en/docs/ngx_core_module.html#worker_shutdown_timeout)
- **Process replacement.** The process manager starts a replacement according to its service and readiness configuration. Listener continuity depends on how the deployment hands off connections. Measure whether requests already in flight finish across the replacement. Use a fresh request to check that the entry point has recovered.

In Caddy, `stream_close_delay` can delay closing existing proxied streams when their configuration is unloaded. This can spread out reconnects after routine changes. Evaluate the delay separately when a route change revokes access and existing connections must close promptly. For clients that reconnect, use the application's own event cursor or a fresh state read to recover the part of the stream the client missed. [Caddy reverse-proxy streaming](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming) · [HTML standard on Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html#the-last-event-id-header)

## Recover from an unknown save result

For a save that also changes ingress, treat a dropped connection as an unknown result. Read back the saved policy, the active route and the component's running policy. If the changed route carried status requests, provide a separate authenticated management path that survives the change. Use it to read the status and correlate it with a fresh probe of the affected route.

If the policy was saved but the proxy still serves the old route, show the route change as unfinished and surface any confirmed reload error. If the route probe is inconclusive, keep the route's status unknown. Show restart as the sole remaining action once both the saved policy and active route match the intended change and the running policy is still old. Once all three match, show completion. Keep any unreadable state marked as unknown until a successful read.

HTTP permits retrying an idempotent request such as a conventional `PUT` after a connection failure. A repeat request can still have incidental effects. Check what the operation actually does, especially if saving can apply a route, enqueue work, or restart a process. To protect concurrent edits, send `If-Match` with the strong ETag of the version being edited. After a `412 Precondition Failed`, fetch and reconcile the current state before making a new save with its current strong ETag. A server may also return success when the requested change appears to have already been applied. Read back the resulting state and use the operation record, if available, to identify which attempt ran. [RFC 9110 on idempotence](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2) · [RFC 9110 on If-Match](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1)

If replacing the listener requires a background operation, commit both the operation record and the intent to run it before acknowledging the operation ID. Have the client supply a key it retains before sending the request. If the acknowledgment is lost, the client can look up the same operation by that key through the surviving management path. For a synchronous update, read back the three outcomes before deciding what to repeat.

## Verify the request that triggered the change

Exercise the following cases in a disposable deployment with the same proxy and process-management arrangement as production. Collect the browser outcome, route probes, backend response record, and component revision for the same operation.

- **Valid configuration with a save response in flight.** The saving client receives the complete response through the public entry point. An independent client reaches the dashboard during handoff, and fresh connections observe the intended change.
- **Configuration cannot be loaded.** Fresh requests still observe the previous configuration. The UI reports the apply failure and shows whether the policy was saved. For NGINX, compare the signal command's result with the master log and the fresh route probe.
- **Connection closes after the policy is written.** Refresh shows the saved policy, active route and running revision, including any outcome that remains unknown. Verify that the operator can finish the remaining work without a duplicate restart. If the background operation's acknowledgment is lost, verify that lookup by the original client key finds the durable operation.
- **Existing stream spans the reload.** Observe idle HTTP connections, in-flight HTTP responses and established WebSocket or SSE streams separately. When revocation has a deadline, hold open an existing stream and verify that it closes by that deadline. Separately verify that a fresh connection to the revoked route is denied. For routes that remain available, check whether clients resume or refresh their state on reconnect.

A loopback request directly to the dashboard can show that the backend generated a response. The browser-side check through the public listener shows whether the saving client received it.
