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

| Operation | Configuration handoff | What to observe from the client |
| --- | --- | --- |
| Caddy native configuration load | `caddy reload` submits the new configuration to the admin API. Caddy documents applying the new configuration without downtime and retaining the previous working configuration if loading fails. | A delayed dashboard response through the public listener. Also watch established WebSockets, which Caddy's reverse proxy closes on configuration unload by default. |
| NGINX configuration reload | On `HUP`, the master checks the configuration and tries to open the required resources. On success it starts new workers and asks old workers to finish serving existing clients. On failure it continues with the old configuration. | New requests should reach the updated route. Observe how long existing connections survive, including the effect of a configured worker shutdown timeout. |
| Process replacement | The process manager starts a replacement according to its own service and readiness configuration. Listener continuity depends on how the deployment hands off connections. | Measure request completion across the replacement, including requests already in flight. A successful request after the replacement only demonstrates that the entry point recovered. |

[Caddy configuration load](https://caddyserver.com/docs/api#post-load) · [Caddy reverse-proxy streaming](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming) · [NGINX signal handling](https://nginx.org/en/docs/control.html#reconfiguration) · [NGINX worker shutdown timeout](https://nginx.org/en/docs/ngx_core_module.html#worker_shutdown_timeout)

In Caddy, `stream_close_delay` can delay closing existing proxied streams when their configuration is unloaded. This can spread out reconnects after routine changes. Evaluate the delay separately when a route change revokes access and existing connections must close promptly. For clients that reconnect, use the application's own event cursor or a fresh state read to recover the part of the stream the client missed. [Caddy reverse-proxy streaming](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming) · [HTML standard on Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html#the-last-event-id-header)

## Recover from an unknown save result

For a save that also changes ingress, reload completion and response delivery have separate failure modes. The interface can treat a dropped connection as an unknown result and fetch current state when the entry point responds again. If the saved policy matches the desired policy and the component still has its previous launch policy, show the restart as the remaining action. If the save took effect and the component already started under the desired policy, show the actual running state. If that state cannot be read, retain the unknown result until the next successful read.

HTTP permits retrying an idempotent request such as a conventional `PUT` after a connection failure. A second request can still produce incidental effects. Inspect the operation behind the method, especially if saving can apply a route, enqueue work, or restart a process. A conditional update with `If-Match` can keep a stale browser from overwriting a newer edit. Where a separate restart action has side effects, an operation record or an explicit check of the running revision can help determine whether it already executed. [RFC 9110 on idempotence](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2) · [RFC 9110 on If-Match](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1)

For work that genuinely must replace the listener, returning an operation ID before starting a durable background operation can reduce reliance on a long-lived save request. The client still needs a recovery path if it loses the initial acknowledgment. For a simple synchronous update, read-back of the saved and active state is often enough.

## Verify the request that triggered the change

Exercise the following cases in a disposable deployment with the same proxy and process-management arrangement as production. Collect the browser outcome, route probes, backend response record, and component revision for the same operation.

| Case | Evidence |
| --- | --- |
| Valid configuration applied with a save response in flight | The saving client receives the complete expected response. An independent client can reach the dashboard during the handoff, and fresh route probes observe the intended change. |
| Configuration cannot be loaded | Requests continue through the previously active configuration. The UI identifies which part of the operation failed, including whether the policy was already saved. |
| Connection closes after the policy is written | Refresh displays the saved policy and the actual running revision. The user can complete the remaining action without issuing a duplicate restart. |
| Long-lived client is connected during reload | Measure interruption and reconnection separately from ordinary HTTP requests. Verify the configured behavior for revoked routes and check whether reconnecting clients resume or refresh their state. |

Run the first case through the public entry point. A loopback call directly to the dashboard can confirm that the backend generated a response, but it bypasses the connection being changed. A successful reload command likewise confirms the proxy accepted the configuration. The browser-side check establishes whether the operator got the result of the action that triggered it.
