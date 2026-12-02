# Reverse Proxies with Nginx

Your Spring Boot orders service answers `GET /api/orders/42` on port `8080`. It works from your laptop. In production, clients need a public HTTPS address, but you don’t want them connecting directly to the Java process.

You put Nginx at `https://orders.example.com`. It accepts the public connection and forwards the request to the Java service over a separate, private connection. The client gets one public address; the application keeps listening on its private port.

The first deployment has a surprise. An order response contains a link to `http://127.0.0.1:8080`. The request succeeded, but the application built the link from the scheme and authority visible on the upstream HTTP request rather than from the public URL the client used.

You fix that by having Nginx replace client-supplied forwarding headers and configuring Spring to use the resulting public scheme and host. Spring does not verify who supplied those headers, so keep Java off the public network and restrict direct access to trusted local callers. Then you test the failure path: stop Java, and clients get a gateway error from Nginx, not an application error.

**A reverse proxy is a server that accepts requests on behalf of an application. It can forward a request to a backend over a separate connection, or answer it locally without contacting the backend.**

## One Public Address, Two Connections

A *backend* is the service that does the application work. Nginx calls that service an *upstream*. Here, the upstream is a single Spring Boot process on `127.0.0.1:8080`; the public entry point is Nginx on port `443`. The loopback address `127.0.0.1` keeps the Java listener reachable only from the same machine.

*TLS termination* means Nginx participates in the client’s HTTPS connection and decrypts the HTTP request there. In this deployment, Nginx then speaks plain HTTP to Java over loopback. HTTPS on one connection does not make the other connection HTTPS. If you later put the backend on another host, reassess whether the network between the two is trusted enough for plaintext.

```mermaid
flowchart LR
    Client["Client"]
    Nginx["Nginx on port 443"]
    Java["Spring Boot on 127.0.0.1:8080"]
    Client -->|"HTTPS request"| Nginx
    Nginx -->|"HTTP request"| Java
    Java -->|"HTTP response"| Nginx
    Nginx -->|"HTTPS response"| Client
```
1. **Client** sends an HTTPS request to **Nginx on port 443**. The public certificate authenticates the public hostname to the client.
2. **Nginx on port 443** sends an HTTP request to **Spring Boot on 127.0.0.1:8080**. That request travels on a different connection.
3. **Spring Boot on 127.0.0.1:8080** handles the order lookup and sends its HTTP response back to Nginx.
4. **Nginx on port 443** sends the response over its HTTPS connection to **Client**. The client never connects to the Java listener.

Why add another process? You get a place to manage the public certificate, reject oversized requests, and choose which application receives a path without changing Java code. You also get another process to deploy and another place to investigate when a request fails. If a platform already provides a managed HTTP entry point with the controls you need, adding Nginx may buy little.

Moving the public address outside Java does not make Java independent of HTTP. Java still decides whether `/api/orders/42` exists, who can see it, and what a successful response means. Nginx decides whether and how the request reaches Java.

**Key points**
- Nginx handles the public connection; Spring Boot handles application behavior.
- Client-to-Nginx and Nginx-to-backend connections have independent protocols and failure modes.
- Adding a proxy is useful when you need an edge policy, not merely because you run Java.

## Build the Smallest Useful Proxy

Start with an application that makes the public-address problem visible. The controller returns the order’s `self` link, an absolute URL a client can use to fetch the same resource. There is no database in this example; the only order is `42`. Use `spring-boot-starter-webmvc` for the application.

```java
package com.example.orders;

import java.net.URI;
import java.util.Map;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.support.ServletUriComponentsBuilder;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class OrdersController {

    @GetMapping("/api/orders/{id}")
    ResponseEntity<Map<String, Object>> findOrder(@PathVariable("id") long orderId) {
        if (orderId != 42L) {
            return ResponseEntity.notFound().build();
        }

        URI self = ServletUriComponentsBuilder.fromCurrentRequestUri()
                .build(true)
                .toUri();

        return ResponseEntity.ok(Map.of(
                "id", orderId,
                "status", "READY",
                "self", self.toString()));
    }
}
```

In `application.yml`, bind the application to loopback and enable Spring’s support for *forwarded headers*: headers a trusted proxy uses to describe the request it received from the client. In a servlet application, the `framework` strategy uses Spring’s `ForwardedHeaderFilter` to expose the original scheme and authority through the servlet request.

```yaml
server:
  address: 127.0.0.1
  port: 8080
  forward-headers-strategy: framework
```

Put the following directives in the `http` context of `nginx.conf`, or in a file included from that context. Replace the example hostname in both the proxy and the commands with a hostname you control, and provision its certificate and private key at the configured paths. This example serves HTTPS only; it does not open port `80` or redirect from it.

```nginx
log_format orders_timing '$request_method $uri status=$status '
                         'upstream=$upstream_addr upstream_status=$upstream_status '
                         'connect=$upstream_connect_time header=$upstream_header_time '
                         'upstream_time=$upstream_response_time total=$request_time';

upstream orders_app {
    server 127.0.0.1:8080;
}

server {
    listen 443 ssl;
    server_name orders.example.com;

    ssl_certificate     /etc/nginx/tls/orders.example.com.crt;
    ssl_certificate_key /etc/nginx/tls/orders.example.com.key;

    access_log /var/log/nginx/orders-access.log orders_timing;
    error_log  /var/log/nginx/orders-error.log warn;

    location /api/ {
        client_max_body_size 1m;
        proxy_connect_timeout 1s;
        proxy_send_timeout 10s;
        proxy_read_timeout 10s;

        proxy_set_header Host orders.example.com;
        proxy_set_header Forwarded "";
        proxy_set_header X-Forwarded-Host orders.example.com;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Port 443;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Prefix "";
        proxy_set_header X-Forwarded-Ssl "";

        proxy_pass http://orders_app; # No URI part: keep /api/ in the request path.
    }

    location / {
        return 404;
    }
}
```

```mermaid
flowchart LR
    Public["HTTPS request"]
    Match["Match the request path"]
    Api["Proxy location /api/"]
    Fallback["Fallback location /"]
    Orders["orders_app"]
    NotFound["Nginx 404"]
    Public --> Match
    Match -->|"Path starts with /api/"| Api
    Match -->|"Other path"| Fallback
    Api -->|"Preserve path"| Orders
    Fallback -->|"Return locally"| NotFound
```
1. An **HTTPS request** reaches Nginx. **Match the request path** means Nginx chooses a `location` using the request path, not the query string.
2. A path starting with `/api/` enters **Proxy location /api/**. Nginx applies that location’s request limits and header rules.
3. **Proxy location /api/** sends the request to **orders_app**. The `proxy_pass` directive has no URI part, so, for these requests without rewrites, Java receives the original path and query string.
4. Any other path enters **Fallback location /**, which returns **Nginx 404** without contacting Java.

The absence of a slash after `orders_app` is deliberate. Adding it gives `proxy_pass` a URI part of `/`; for this prefix location, Nginx replaces the matched `/api/` with `/`. The backend then receives `/orders/42`, which does not match the controller.

```nginx
# Wrong for a controller mapped to /api/orders/{id}: sends /orders/42.
location /api/ {
    proxy_pass http://orders_app/;
}
```

```nginx
# Right for that controller: sends /api/orders/42.
location /api/ {
    proxy_pass http://orders_app;
}
```

Those two excerpts isolate the path rule. Keep the limits and header directives from the full configuration. If you intentionally publish a different prefix from the one Java serves, document the public and upstream paths separately and test the links Java generates. Path rewriting and link generation are two different operations.

On the Nginx host, validate the configuration and reload the running instance. Use `--resolve` for a local test before changing public DNS. It makes `curl` connect to the given IP while still using the hostname for TLS verification and HTTP. If you use a development certificate authority, supply its certificate with `--cacert`; don’t disable verification to make the test pass.

```bash
sudo nginx -t && sudo nginx -s reload

curl -fsS --resolve orders.example.com:443:127.0.0.1 \
  https://orders.example.com/api/orders/42

curl -sS -o /dev/null -w '%{http_code}\n' \
  --resolve orders.example.com:443:127.0.0.1 \
  https://orders.example.com/api/orders/99
```

The first response should contain `https://orders.example.com/api/orders/42` as `self`. The second request should return `404` from Spring MVC. Compare it with `GET /favicon.ico`, which also returns `404` but never reaches Java. A status code alone does not tell you who produced it.

**Key points**
- `proxy_pass` without a URI part preserves `/api/` in this configuration.
- The proxy sets the public address; Spring uses it to build links.
- Test the public URL and a backend miss, not just whether port `443` responds.

## Under the Hood

Nginx separates configuration work from request processing. Its *master process* reads the configuration, opens listening sockets, and manages *worker processes*. A worker handles connections. Each worker has an *event loop*: it waits for sockets to become ready, reads or writes what it can without blocking on a slow peer, and moves to the next ready connection.

At startup or successful reload, Nginx prepares the virtual server configuration for the public listener, the locations, and the upstream group containing `127.0.0.1:8080`. It also loads the configured certificate and key. That work does not require opening a connection to Java. `nginx -t` can therefore pass while the backend is stopped. On a successful reload, new workers take the new configuration while old workers stop accepting new connections and finish serving existing ones.

Spring Boot starts separately. During application startup, Spring MVC’s `RequestMappingHandlerMapping` discovers the controller method and registers its request mapping. That mapping is reused for subsequent requests; Spring does not scan the controller class each time. Boot also configures the servlet filter that interprets the forwarded headers. The filter runs before the request reaches Spring MVC’s `DispatcherServlet`, the servlet that coordinates request routing and response handling.

Trace one successful request on a fresh HTTPS connection and a fresh backend connection:

```mermaid
sequenceDiagram
    participant C as Client
    participant N as Nginx worker
    participant T as Tomcat
    participant F as ForwardedHeaderFilter
    participant M as Spring MVC
    C->>N: Connect and negotiate TLS
    C->>N: GET /api/orders/42
    N->>T: Connect and send HTTP request
    T->>F: Invoke servlet filter chain
    F->>M: Pass wrapped request
    M-->>T: Write order JSON
    T-->>N: Send HTTP response
    N-->>C: Send HTTPS response
```
1. **Client** connects to **Nginx worker** and negotiates TLS. Nginx uses the hostname sent during the handshake to select the TLS configuration when the listener serves multiple hostnames. The client checks the certificate.
2. **Client** sends `GET /api/orders/42` to **Nginx worker**. Nginx parses the request and selects `/api/`, which supplies the upstream destination and header rules.
3. **Nginx worker** connects to **Tomcat** and sends a new HTTP request. It preserves the method and path for this configuration and applies the configured header replacements.
4. **Tomcat** parses that request and invokes the servlet filter chain, including **ForwardedHeaderFilter**. Tomcat received HTTP from loopback; that connection alone does not tell it the public scheme or host.
5. **ForwardedHeaderFilter** passes a wrapped request to **Spring MVC** through the remaining filter chain. The wrapper exposes the forwarded scheme, host, and port to downstream code.
6. **Spring MVC** matches the controller method, converts `42` to a `long`, and calls the controller. The controller builds the public `self` link from the wrapped request, and MVC writes the order as JSON to the servlet response supplied by **Tomcat**.
7. **Tomcat** sends the HTTP status, headers, and body to **Nginx worker** on the upstream connection.
8. **Nginx worker** sends the response to **Client** over TLS. It does not need to parse the JSON to forward it.

The controller runs on a Tomcat request-processing thread in this synchronous example. A controller blocked on a database call holds that thread. An Nginx worker waiting for upstream bytes can continue serving other sockets, but the waiting request still occupies connection slots and may retain buffered data. Those are different costs, and neither process has unlimited capacity.

The two connections also need not have the same lifetime. A client can send more than one request over its existing HTTPS connection. Nginx can reuse upstream connections when upstream keep-alive is configured appropriately. Client-side reuse does not imply upstream reuse; Nginx manages the two sides separately.

*Response buffering* means Nginx reads upstream response data into buffers rather than requiring Java to write every byte at the client’s pace. If the response can be buffered fast enough, Java can finish writing even while the client is still downloading. If Nginx cannot keep draining the response within its buffer and temporary-file limits, the upstream send can slow down too. Buffering changes where the waiting happens; it does not remove the cost.

### See It Yourself

Set a breakpoint in `OrdersController.findOrder`. Inspect the URI returned by `ServletUriComponentsBuilder`, then compare it with the request’s actual network destination. From the Nginx host, you can call Java directly for comparison: the direct call has no forwarded headers and should generate an `http://127.0.0.1:8080` link.

```bash
curl -fsS http://127.0.0.1:8080/api/orders/42

curl -fsS --resolve orders.example.com:443:127.0.0.1 \
  https://orders.example.com/api/orders/42

sudo tail -n 20 /var/log/nginx/orders-access.log
```

The access log shows elapsed time from the start of the upstream attempt to connection establishment, receipt of complete response headers, and the end of the upstream attempt. Total request time starts when Nginx reads the first client request bytes and ends when it logs the request. These timings overlap; do not add them. A high upstream header time alone does not distinguish connection setup, sending the request, and waiting for Java to respond.

**Key points**
- Nginx builds its routing configuration before requests arrive; backend connections are made as requests need them.
- Forwarded headers affect Spring’s view of the public URL, not the network connection Tomcat accepted.
- A waiting Nginx socket and a blocked Java thread consume different resources.

## Where Production Requests Fail

Start with the trust boundary: the place where data goes from untrusted input to information the application relies on. Any HTTP client can send `Forwarded` or `X-Forwarded-Host`. Trust only forwarding metadata established by a trusted hop. At this single public edge, replace client-supplied values. In a controlled proxy chain, downstream code can retain trusted entries as long as it ignores entries that could have come from an untrusted source. In the single-host example, the backend is not publicly reachable, and Nginx overwrites the host, scheme, port, and client address it passes on.

This is the wrong default when Nginx is the first public hop and the application expects a trustworthy client address:

```nginx
# Wrong at the public edge: keeps any client-supplied addresses in the list.
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

```nginx
# Right for this one-proxy topology: replace the incoming list.
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header Forwarded "";
```

`$proxy_add_x_forwarded_for` appends the peer address to an existing header if one is present. Appending is useful in some controlled chains, but it is not a way to make an untrusted list trustworthy. `$remote_addr` here is the address Nginx sees for its direct peer. If a load balancer is added in front of Nginx, that peer may be the load balancer; revise the trust configuration before using the header for audit or rate-limit decisions. Also remember that loopback blocks remote callers, not other processes on the same host.

Use the proxy’s logs to distinguish an application response from an upstream failure. For example, a connection refusal produces a different diagnostic from a successful connection followed by silence. Both are different from a route Nginx rejected before attempting a backend connection.

```mermaid
flowchart TD
    Start["Nginx selects a location"]
    Route{"Proxy to Java?"}
    Local["Return local response"]
    Connect{"Connect to Java?"}
    Refused["502 on connection refusal"]
    Headers{"Receive valid headers in time?"}
    Timeout["504 on read timeout before headers"]
    Relay["Relay Java response"]
    Start --> Route
    Route -->|"No"| Local
    Route -->|"Yes"| Connect
    Connect -->|"Connection refused"| Refused
    Connect -->|"Connected"| Headers
    Headers -->|"Read times out"| Timeout
    Headers -->|"Valid headers arrive"| Relay
```
1. **Nginx selects a location**, then checks **Proxy to Java?** In this configuration, only the `/api/` location does.
2. The **No** branch leads to **Return local response**, such as the fallback `404`. There is no upstream response to inspect.
3. The **Yes** branch leads to **Connect to Java?** If the upstream port refuses the connection, **502 on connection refusal** describes the gateway error Nginx returns.
4. The **Connected** branch leads to **Receive valid headers in time?** Nginx waits for the beginning of an upstream response.
5. If the read times out while Nginx is still waiting for headers, **504 on read timeout before headers** describes the gateway response it can send instead.
6. If valid headers arrive, Nginx can **Relay Java response**, including a Java-generated `404` or `500`. The diagram stops at that boundary: a failed connection or malformed response can have other causes, and a later body failure can interrupt a response already underway.

`proxy_connect_timeout` limits how long Nginx waits to establish the upstream connection. `proxy_send_timeout` limits the interval between successive writes to the upstream. `proxy_read_timeout` limits the interval between successive reads from it. The example’s `10s` read timeout is **not** a ten-second deadline for the entire request. A response that keeps sending data often enough can last longer.

Choose timeouts together. For an ordinary lookup, give Java and its dependencies a chance to fail with a useful response before the proxy gives up, and leave the client enough time to receive that response. Raising only the proxy timeout when Java is already saturated keeps more requests in flight. It does not free database connections or make the controller finish sooner.

Check request size and buffering separately. The `1m` body limit protects an API that does not accept large uploads; clients exceeding it can get `413` from Nginx instead of reaching the controller. Nginx normally buffers a request body before passing it upstream. That can spare Java from a slow sender, but moves buffering cost to Nginx. For a streaming response, the response buffer is the relevant control. Keep the default for small JSON replies; if you add a streaming endpoint, decide explicitly whether small updates must reach the client as they arrive.

```nginx
# Streaming response location only: put this beside its proxy directives.
proxy_buffering off;
```

Disabling response buffering lets Nginx pass data along as it receives it, but a slow reader can then keep the backend connection busy for longer. It also does not rescue an idle stream from the upstream read timeout. Test with a slow client as well as a fast one.

**Key points**
- Replace client-supplied forwarding headers at the trust boundary.
- Read the error log and upstream timings before changing a timeout.
- Set request limits and buffering according to what each route actually serves.
- Once response headers reach the client, a later failure cannot replace that status with a clean gateway error.

## What a Reverse Proxy Is NOT

```mermaid
flowchart LR
    Client["Client"]
    Nginx["Reverse proxy"]
    Java["Java application"]
    Decision["Order access decision for real orders"]
    Client -->|"Connect to public entry"| Nginx
    Nginx -->|"Forward to one origin"| Java
    Java -->|"Production: authorize caller for this order"| Decision
```
1. **Client** connects to **Reverse proxy**, the public entry point that serves the application’s address rather than acting on behalf of the client.
2. **Reverse proxy** forwards to **Java application**. The example has one origin, meaning one backend that produces the response; no traffic distribution or response cache is required.
3. Before serving real order data, **Java application** must enforce an **Order access decision for real orders**. It can evaluate the policy itself or delegate the decision to a service that knows the caller and the order. The sample does not perform this check.

### Not a Forward Proxy

A *forward proxy* acts on behalf of clients, for example when employees send outbound requests through a company gateway. A reverse proxy acts on behalf of servers: callers use the orders service address, and Nginx knows which backend to contact. The distinction is whose side the proxy serves, not whether bytes flow in one direction or both.

### Not Automatically a Load Balancer or Cache

A *load balancer* distributes traffic across backends. A *cache* keeps a reusable copy of a response so another request can avoid a backend call. Nginx can do both, but this configuration has one backend and does not enable an HTTP response cache. Response buffering is not caching: holding bytes while delivering one reply does not make that reply available for a later request.

### Not Your Application’s Authorization Layer

*Authorization* decides whether a request is permitted, including whether to allow an anonymous caller. Nginx can enforce coarse rules, such as exposing only `/api/`. That does not determine whether a caller may read order `42`. The sample controller demonstrates request routing and URL generation, not an authorization check. Add that check in the application before exposing real orders.

**Key points**
- Reverse and forward proxies serve different sides of a connection.
- Balancing and caching are optional capabilities, not outcomes of adding `proxy_pass`.
- Keep resource-level authorization with the code that knows the resource.

## Putting It All Together

Treat the proxy configuration and the application’s public-address settings as one deployment contract. For this contract, Nginx owns `https://orders.example.com`, Java owns `/api/orders/{id}`, and the forwarding headers translate between the two views of the request. A change to the hostname, prefix, or number of proxy hops should trigger a test of that contract, not just a syntax check.

```mermaid
flowchart LR
    Config["Validate Nginx config"]
    Public["Check public route and self link"]
    Headers["Check forwarded header handling"]
    Fail["Check stopped backend"]
    Restore["Restore backend and check again"]
    Config --> Public
    Public --> Headers
    Headers --> Fail
    Fail --> Restore
```
1. **Validate Nginx config** before reloading. This catches configuration errors but does not establish that Java is listening.
2. **Check public route and self link** with `/api/orders/42`. This exercises TLS, the location match, upstream connectivity, and the public URL seen by Spring.
3. **Check forwarded header handling** by supplying a conflicting host and scheme. The order’s link must still use the configured public address.
4. **Check stopped backend** in a disposable environment. With nothing listening at `127.0.0.1:8080`, the same public request should return `502`; compare the access and error logs.
5. **Restore backend and check again**. A successful call confirms the failure was tied to backend availability and that the proxy can reach the restarted process.

```bash
curl -fsS --resolve orders.example.com:443:127.0.0.1 \
  -H 'Forwarded: proto=http;host=client-supplied.example' \
  -H 'X-Forwarded-Host: client-supplied.example' \
  -H 'X-Forwarded-Proto: http' \
  https://orders.example.com/api/orders/42

# Run only in a disposable environment after stopping the Java process.
curl -sS -o /dev/null -w '%{http_code}\n' \
  --resolve orders.example.com:443:127.0.0.1 \
  https://orders.example.com/api/orders/42
```

A useful integration check verifies the body as well as the status: a `200` with an internal or client-supplied `self` link still violates the contract. Likewise, a `404` for a missing order and a `404` for an unproxied path should show different upstream activity in the logs.

Start with one upstream, unchanged paths, and explicit forwarding headers. Add more routing, caching, or streaming rules only when you can say which workload needs them and how you’ll recognize a failure. That keeps the public entry point useful without turning it into a second application.

**Key points**
- Verify the public URL, the generated links, and the gateway failure path together.
- Test header handling with conflicting input, not only well-behaved clients.
- Keep routing simple until a concrete requirement justifies more policy.
