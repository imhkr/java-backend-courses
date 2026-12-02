# HTTP/1.1, HTTP/2 and HTTP/3

Open the order dashboard for order `42`. The page requests the order, its shipment, and its recent events from the same address. The order arrives quickly, but the events panel waits. In a test that sends all three requests in order over one HTTP/1.1 connection, a slow shipment response makes the events response wait its turn.

The browser can work around that wait by opening several connections. Now the shipment and events responses can arrive independently, but the browser has more connections to establish and the server has more connections to maintain. That trade works for three requests. It gets harder to justify when a page makes thirty.

Switch to HTTP/2 and the browser can carry all three exchanges on one connection without waiting for the shipment response to finish. The events panel fills in first. Then you try the same page on a train: a lost packet can briefly stall delivery for both panels, even though their HTTP exchanges are independent.

HTTP/3 changes how that last case works. A lost packet carrying only shipment data need not hold up events data. The dashboard still makes the same requests, and the Java controller still returns the same responses. What changes is where the exchanges have to wait for one another.

**HTTP/1.1, HTTP/2, and HTTP/3 are versions of the same request-response protocol that differ in how they encode exchanges, share connections, and recover from lost data.**

## One API, Three Ways to Carry It

An HTTP exchange is one request and its response. In all three versions, `GET /orders/42/events` can return `200` and a JSON body. The method still means the same thing, the status still means the same thing, and the application still decides which events to return. Start there when debugging: changing the protocol version does not change what the endpoint is supposed to do.

HTTP/1.1 sends a text start line and text headers, followed by a body if the message has one. The body itself can be binary. With a persistent connection, the client can reuse the same connection for another exchange. HTTP/1.1 also permits pipelining, which means sending another request before receiving the previous response. The server still has to send responses in request order. Browsers generally use multiple connections rather than relying on pipelining.

HTTP/2 divides messages into **frames**, typed pieces such as headers or body data. Each exchange gets a **stream**, a numbered channel within the connection. Frames from different streams can be interleaved, so a ready events response can make progress while the shipment handler is still working. Carrying independent exchanges concurrently on one connection is called **multiplexing**.

HTTP/3 also uses frames and streams, but it runs over **QUIC** instead of TCP. QUIC is a transport protocol carried in UDP datagrams. A datagram is a discrete message handed to the network; UDP itself does not promise delivery or order. QUIC supplies reliable, ordered delivery within each stream. It does not require shipment bytes to arrive before it can deliver unrelated events bytes.

```mermaid
flowchart LR
    R["Shipment and events requests"]
    H1["HTTP/1.1 on one connection"]
    H2["HTTP/2 on one connection"]
    H3["HTTP/3 on one connection"]
    O1["Responses stay in request order"]
    O2["Streams share ordered TCP bytes"]
    O3["QUIC orders bytes per stream"]
    R --> H1 --> O1
    R --> H2 --> O2
    R --> H3 --> O3
```

1. **Shipment and events requests** are the same two API calls in all three branches, with shipment requested first.
2. **HTTP/1.1 on one connection** leads to **Responses stay in request order**. Even if the server receives both requests before responding, it cannot place the events response ahead of the shipment response.
3. **HTTP/2 on one connection** leads to **Streams share ordered TCP bytes**. The server can send events frames first, but the receiver still needs TCP to deliver the connection's bytes in order.
4. **HTTP/3 on one connection** leads to **QUIC orders bytes per stream**. An events stream can deliver its available bytes even while the shipment stream is missing some of its own bytes.

A delay at the front of an ordered queue that holds up ready work behind it is called **head-of-line blocking**. The useful question is which queue. HTTP/2 removes the HTTP/1.1 response-order constraint across exchanges on a connection. HTTP/3 also removes TCP's connection-wide delivery-order constraint. Neither removes a queue in your Java executor or the wait for a database connection.

**Key points**
- HTTP versions change how exchanges travel, not what an HTTP method or status means.
- Connection reuse and multiplexing are different: reuse saves setup; multiplexing lets exchanges overlap.
- To explain a stall, name the queue and the resources it shares.

## Build an API and Observe Its Protocol

Run this controller in a Spring Boot application with `spring-boot-starter-webmvc`. The shipment handler deliberately waits for 750 milliseconds. The events handler has nothing to wait for. This is a teaching fixture, not a recommendation to sleep in a request handler.

The controller exposes the protocol reported by the servlet request in a response header. That header is a diagnostic for the connection that reached the application container. A **reverse proxy** is a server that accepts a client request and forwards it to an application. If a proxy is present, the header says nothing about the protocol between the client and that proxy.

```java
package com.example.httpversions;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders/42")
public class OrderPanelsController {

    @GetMapping("/shipment")
    public ResponseEntity<Panel> shipment(HttpServletRequest request)
            throws InterruptedException {
        Thread.sleep(750); // Simulate a slow shipment lookup.
        return panel(request, "shipment", "Label printed");
    }

    @GetMapping("/events")
    public ResponseEntity<Panel> events(HttpServletRequest request) {
        return panel(request, "events", "Order accepted");
    }

    private ResponseEntity<Panel> panel(
            HttpServletRequest request, String name, String value) {
        return ResponseEntity.ok()
                .header("X-App-Http-Protocol", request.getProtocol())
                .body(new Panel(name, value));
    }

    public record Panel(String name, String value) {}
}
```

Use an already provisioned PKCS#12 keystore containing the server certificate and its private key. Put `order-local.p12` on the application's classpath and supply its password in `ORDER_TLS_KEYSTORE_PASSWORD`. For the commands on this page, the certificate must be valid for `localhost` and trusted by the client.

**TLS**, short for Transport Layer Security, is what protects HTTP/1.1 and HTTP/2 connections in this HTTPS example. **ALPN**, short for Application-Layer Protocol Negotiation, lets the two sides select an application protocol during the TLS handshake. For HTTP/2 over TLS, the protocol identifier is `h2`. The following `application.yml` enables HTTP/2 on the embedded server; it does not turn that listener into an HTTP/3 endpoint.

```yaml
server:
  port: 8443
  ssl:
    enabled: true
    key-store: "classpath:order-local.p12"
    key-store-type: "PKCS12"
    key-store-password: "${ORDER_TLS_KEYSTORE_PASSWORD}"
  http2:
    enabled: true
```

```mermaid
flowchart LR
    C["Java client"]
    T["TLS handshake with optional ALPN"]
    S["Embedded server"]
    P["OrderPanelsController"]
    R["Response with app protocol"]
    C --> T --> S --> P --> R
```

1. **Java client** connects to the HTTPS address and starts a TLS handshake.
2. **TLS handshake with optional ALPN** lets the server select a protocol from the client's ALPN offer. HTTP/2 over TLS requires `h2` to be selected; HTTP/1.1 can be used without an ALPN selection. The controller does not make this choice.
3. **Embedded server** decodes the incoming HTTP/2 or HTTP/1.1 request and passes an ordinary servlet request into Spring MVC.
4. **OrderPanelsController** handles the requested panel. It reads the protocol already recorded on the servlet request; it does not negotiate anything.
5. **Response with app protocol** includes the diagnostic header and the panel body. The server encodes both in the selected wire format.

Here is the wrong way to verify HTTP/2: print what the client was configured to prefer. This program makes a real request, but its output describes the configuration, not the exchange. A successful response over HTTP/1.1 would not change what it prints.

```java
package com.example.httpversions;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public class ConfigOnlyProtocolProbe {

    public static void main(String[] args) throws Exception {
        try (HttpClient client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_2)
                .build()) {
            HttpRequest request = HttpRequest.newBuilder(
                    URI.create("https://localhost:8443/orders/42/events")).build();
            client.send(request, HttpResponse.BodyHandlers.discarding());
            System.out.println(client.version()); // Preference, not result.
        }
    }
}
```

Read `HttpResponse.version()` instead. Compare it with `X-App-Http-Protocol` to see the two observation points. The Java 25 JDK client used here supports HTTP/1.1 and HTTP/2, not HTTP/3. Pass either `1.1` or `2` to select a preference, followed optionally by the base URI. Reuse one client for the warm-up and both subsequent requests.

```java
package com.example.httpversions;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public class ObservedProtocolProbe {

    public static void main(String[] args) throws Exception {
        HttpClient.Version preferred = args.length > 0 && args[0].equals("1.1")
                ? HttpClient.Version.HTTP_1_1
                : HttpClient.Version.HTTP_2;
        URI base = URI.create(args.length > 1 ? args[1] : "https://localhost:8443");
        HttpRequest shipment = request(base, "/orders/42/shipment");
        HttpRequest events = request(base, "/orders/42/events");

        try (HttpClient client = HttpClient.newBuilder()
                .version(preferred)
                .connectTimeout(Duration.ofSeconds(5))
                .build()) {
            HttpResponse<String> warmup =
                    client.send(events, HttpResponse.BodyHandlers.ofString());
            print("warm-up", warmup);

            var shipmentDone = client.sendAsync(
                    shipment, HttpResponse.BodyHandlers.ofString())
                    .thenAccept(response -> print("shipment", response));
            var eventsDone = client.sendAsync(
                    events, HttpResponse.BodyHandlers.ofString())
                    .thenAccept(response -> print("events", response));

            shipmentDone.join();
            eventsDone.join();
        }
    }

    private static HttpRequest request(URI base, String path) {
        return HttpRequest.newBuilder(base.resolve(path))
                .timeout(Duration.ofSeconds(10))
                .GET()
                .build();
    }

    private static void print(String label, HttpResponse<String> response) {
        String appProtocol = response.headers()
                .firstValue("X-App-Http-Protocol").orElse("not reported");
        System.out.printf("%s status=%d client=%s app=%s%n",
                label, response.statusCode(), response.version(), appProtocol);
    }
}
```

The warm-up makes a connection available for reuse. It does not prove reuse. In particular, concurrent HTTP/1.1 requests can use separate connections, so seeing events finish first in HTTP/1.1 does not contradict the response-order rule for a single connection. Each completion line confirms that the client had collected that response's whole body before the callback printed. The lines do not establish exact body completion times, show individual frames, or provide a performance benchmark.

**Key points**
- `HttpClient.version()` describes a preference; `HttpResponse.version()` reports the exchange.
- `HttpServletRequest.getProtocol()` observes the connection to the application container.
- Asynchronous Java calls can overlap even without HTTP multiplexing; inspect the connections to tell the difference.

## Under the Hood

Start with what already exists before the request. At application startup, Spring Boot configures the embedded Tomcat HTTPS connector. The connector has the certificate material and the protocol configuration needed to accept connections. Spring MVC's `RequestMappingHandlerMapping` registers mappings for the controller methods. No connection has negotiated a protocol yet, and no request stream exists.

On the client, `HttpClient.newBuilder()` configures a reusable JDK `HttpClient`. Building it does not connect it to `localhost`. In the probe, the warm-up sends the first request, and the client opens a TCP connection and completes TLS if it has no suitable connection to reuse. With HTTP/2 enabled and negotiated, the two HTTP/2 endpoints also exchange `SETTINGS` frames, which advertise connection parameters such as limits on concurrent streams.

For the two `sendAsync(...)` calls, an existing HTTP/2 connection can carry both requests if it has stream capacity. The following trace assumes a warmed connection and shows shipment sent first. The API does not promise that two asynchronous submissions always go onto the wire in that order.

```mermaid
sequenceDiagram
    participant J as Java client
    participant T as Tomcat
    participant M as Spring MVC
    participant P as Panels
    J->>T: TLS ClientHello offers h2 via ALPN
    T-->>J: TLS handshake selects h2 via ALPN
    Note over J,T: Remaining TLS handshake messages omitted
    par Client connection preface
        J->>T: Client preface including initial SETTINGS
    and Server connection preface
        T-->>J: Server preface with initial SETTINGS
    end
    Note over J,T: Warm-up request and response omitted
    J->>T: Shipment HEADERS
    T->>M: Dispatch shipment
    M->>P: Call shipment
    J->>T: Events HEADERS
    T->>M: Dispatch events
    M->>P: Call events
    P-->>M: Events result
    M-->>T: Write events response
    T-->>J: Events HEADERS and DATA
    P-->>M: Shipment result
    M-->>T: Write shipment response
    T-->>J: Shipment HEADERS and DATA
```

1. **Java client** offers `h2` via ALPN, and **Tomcat** selects it during the TLS handshake. This happens on the warm-up path, not once per panel.
2. **Java client** and **Tomcat** each send their own initial `SETTINGS` as part of their HTTP/2 connection prefaces. Neither initial frame acknowledges the other. The diagram omits the separate settings acknowledgments.
3. **Java client** sends the shipment `HEADERS` on one stream. **Tomcat** dispatches the shipment request to **Spring MVC**, which calls `shipment` in **Panels**. That invocation waits.
4. **Java client** sends events `HEADERS` on a different stream. **Tomcat** dispatches events independently. **Spring MVC** calls `events` in **Panels** without waiting for the shipment invocation to return.
5. **Panels** returns the events result to **Spring MVC**. MVC writes the response through **Tomcat**, which sends events `HEADERS` and `DATA` to **Java client** on the events stream.
6. **Panels** returns the shipment result after the delay. **Spring MVC** writes it through **Tomcat**, which sends shipment `HEADERS` and `DATA` to **Java client** on the shipment stream.

On HTTP/2, the connection keeps stream state keyed by stream identifier. Incoming `HEADERS` describe the request, including special fields such as `:method` and `:path`. `DATA` carries body bytes. The receiver uses the stream identifier to route stream-specific frames. Connection-level frames such as `SETTINGS` and `PING` use stream ID `0` and do not belong to an exchange. HTTP/2 uses **HPACK**, a header compression format that can refer to entries in tables rather than sending every header name and value in full. That saves bytes but requires the endpoints to maintain connection-level compression state.

Tomcat separates network I/O from request execution. An incoming request can be handed to a worker while the connection continues receiving frames. For this synchronous Spring MVC controller, `DispatcherServlet` finds the handler through its mappings, and `RequestMappingHandlerAdapter` invokes the method. The response is serialized to JSON by an HTTP message converter. The worker that calls `shipment` remains occupied during `Thread.sleep`; HTTP multiplexing does not release it. If no worker can run `events`, the second stream can exist without the second handler making progress.

On the client side, `sendAsync` returns a `CompletableFuture` instead of making the caller wait for the network. One future represents each exchange; it is not a dedicated thread or connection. With `BodyHandlers.ofString()`, the future delivers the response once the whole body has been collected as a string. The probe shows which callback reported completion first. It does not establish which response body finished arriving first or when the first body bytes arrived.

Now put loss on the wire. TCP provides an ordered byte stream for the entire HTTP/2 connection. Suppose a missing TCP segment contains shipment data and a later segment carrying events frames arrives. The receiving TCP stack can hold the later bytes, but it cannot deliver them past the gap. The HTTP/2 decoder cannot route frames it has not received. Once the missing bytes are recovered, the decoder can resume delivery to both streams.

For HTTP/3, a QUIC-capable endpoint replaces that TCP and TLS connection setup with a QUIC handshake that integrates TLS 1.3. `h3` identifies HTTP/3 during negotiation. An HTTP request and its response use a QUIC stream that carries data in both directions. Rather than rebuilding one ordered sequence of application bytes, the receiver uses stream identifiers and byte offsets to assemble each stream separately. If a packet containing only shipment bytes is lost, the receiver can still deliver contiguous events bytes that arrive in a later packet. If the packet carried bytes for both streams, both can have gaps.

QUIC still applies **congestion control**, which limits how much data a sender puts on a network path as it estimates what that path can carry. Loss can reduce the sending rate for the whole connection. HTTP/3 also uses **QPACK** for header compression. A header block that refers to a dynamic table entry can wait for that entry to arrive on a separate stream. Per-stream delivery removes one specific ordering dependency, not every shared dependency.

### See It Yourself

Start with a `curl` build whose `curl --version` output lists HTTP/2 support. Ask each request to use a version and print what actually happened. The commands also show the application diagnostic header. If your local trust configuration does not include the issuing certificate, provide its CA certificate with `--cacert` rather than skipping verification.

```bash
curl --version

curl --http1.1 --silent --show-error --dump-header - \
  --write-out '\nclient HTTP version: %{http_version}\n' \
  https://localhost:8443/orders/42/events

curl --http2 --silent --show-error --dump-header - \
  --write-out '\nclient HTTP version: %{http_version}\n' \
  https://localhost:8443/orders/42/events
```

To connect the wire observation to the controller, put a breakpoint in `OrderPanelsController.panel` and inspect `request.getProtocol()` and `Thread.currentThread().getName()`. For the overlap experiment, use a breakpoint that suspends only the shipment request thread, then watch whether the events handler runs. To verify multiplexing rather than overlap on separate connections, use a request or frame trace that shows both exchanges active at the same time on one connection under different stream identifiers.

**Key points**
- Startup prepares the connector and handler mappings; any ALPN selection happens during a new connection's TLS handshake.
- HTTP/2 parses frames from one ordered TCP byte stream and routes stream-specific frames by stream ID.
- QUIC reassembles bytes per stream; congestion and compression dependencies can still affect several requests.

## Where Production Gets Expensive

Most callers do not connect directly to the Java process. A public-facing proxy can accept HTTP/3 and send the request to Spring Boot over HTTP/1.1 or HTTP/2. The proxy **terminates** HTTP/3: it receives and decodes the client's exchange, then issues a separate upstream exchange to the application. The two connections need not share a protocol, stream identifiers, or lifetime.

```mermaid
flowchart LR
    B["Browser"]
    E["Public proxy"]
    S["Spring Boot"]
    D["Order database"]
    B -->|HTTP/3 over UDP| E
    B -->|HTTP/2 over TCP fallback| E
    E -->|HTTP/1.1 connection pool| S
    S -->|SQL over a database connection| D
```

1. **Browser** can send the request to **Public proxy** using **HTTP/3 over UDP** if the proxy supports it, the browser discovers it, and the network path permits UDP.
2. **Browser** can instead reach **Public proxy** using **HTTP/2 over TCP fallback** when HTTP/3 is unavailable and both sides support HTTP/2. These are alternative ways to reach the same proxy.
3. **Public proxy** sends an upstream request to **Spring Boot** using an **HTTP/1.1 connection pool**. The pool reuses connections; it does not copy the browser's QUIC stream to the application.
4. **Spring Boot** can issue **SQL over a database connection** to **Order database**. Changing the public HTTP version cannot make that database call run faster.

A proxy can advertise HTTP/3 to clients that first connect using another HTTP version by returning an `Alt-Svc` header. For example, `Alt-Svc: h3=":443"` advertises an HTTP/3 alternative on port `443`. It does not convert the current TCP connection into QUIC. A client that uses the advertisement makes a separate connection. If UDP is blocked by a corporate firewall or a network policy, that connection can fail even while HTTPS over TCP works.

When validating an HTTP/3 deployment, the wrong check is treating any successful HTTPS response as proof that QUIC works. Even a request that prefers HTTP/3 can succeed over a fallback protocol. Run both an ordinary check and a strict check against the same public endpoint. For the strict check, use a `curl` build whose feature list includes HTTP/3.

```bash
: "${ORDER_EDGE_URL:?Set this to the public HTTPS base URL}"

# Wrong as HTTP/3 proof: a successful response may have used TCP.
curl --fail --silent --show-error \
  "$ORDER_EDGE_URL/orders/42/events"

# Right: require HTTP/3 and report the protocol actually used.
curl --http3-only --fail --silent --show-error --max-time 10 \
  --write-out '\nclient HTTP version: %{http_version}\n' \
  "$ORDER_EDGE_URL/orders/42/events"
```

Run that strict check from a network your users actually use, not just from the proxy's own network. Also check that the ordinary HTTPS path works. A successful strict probe confirms HTTP/3 from that vantage point. On failure, distinguish QUIC or TLS setup errors from an HTTP error returned over a working HTTP/3 connection and reported by `--fail`. A successful fallback measures whether callers can still reach the API when it is not.

Multiplexing reduces the number of connections you need, but a connection count stops being a useful stand-in for concurrency. A single client connection can carry many requests. If your proxy accepts more simultaneous streams than its upstream pool can service, requests can queue at the proxy. If the proxy can dispatch them all at once, the queue may move to the servlet executor or the database pool. Cap in-flight work where you can see the scarce resource, and record how long requests spend waiting as well as executing.

There is also a byte-level limit. **Flow control** lets a receiver tell a sender how much more data it is ready to accept. HTTP/2 has stream-level and connection-level flow control for body data. If a shared connection runs out of credit, a sender can be unable to send more body data even on a stream that otherwise has room. This is different from congestion control: flow control protects the receiver from excess data; congestion control responds to conditions on the network path.

HTTP/3 is worth testing when many exchanges overlap on a lossy client path and your public endpoint can operate QUIC. It is not the first fix for a dashboard that runs one slow SQL query per panel on a reliable internal network. Compare client-observed latency by protocol, inspect fallback and errors, and check upstream queue time. If the time is spent in the database pool under every protocol, fix the pool contention or the database work before changing how the browser connects.

**Key points**
- Measure the public connection and the upstream connection independently.
- Keep TCP fallback working, and use a no-fallback probe to test QUIC reachability.
- Budget active requests and queued work; a low connection count does not mean low load.
- Separate flow-control stalls, network loss, and application saturation before choosing a fix.

## What HTTP Versions Are NOT

```mermaid
flowchart LR
    V["HTTP version"]
    A["Does not define the API contract"]
    P["Does not set the upstream version"]
    C["Does not supply execution capacity"]
    V --> A
    V --> P
    V --> C
```

1. **HTTP version** describes how one connection carries requests and responses.
2. **Does not define the API contract** means the same method, path, status, and application body can travel over different versions.
3. **Does not set the upstream version** means a proxy can accept one version from the caller and use another toward Spring Boot.
4. **Does not supply execution capacity** means concurrent streams do not create worker threads, database connections, or CPU time.

### Not an API Version

HTTP/2 is not version `2` of your order API. You can expose `/v1/orders/42/events` on HTTP/3, and `/v2/orders/42/events` on HTTP/1.1. Changing an application contract, such as replacing a field in the JSON body, is a separate decision. Do not use the HTTP version to choose a response schema.

### Not an End-to-End Label

The browser's protocol column and `X-App-Http-Protocol` can disagree without either being wrong. They refer to different connections. If the browser reports HTTP/3 and the application reports HTTP/1.1, verify where the proxy terminates the client connection before investigating a server configuration problem. In the same way, turning on HTTP/2 in Boot does not prove a proxy uses it upstream.

### Not a Concurrency Limit

An HTTP/2 stream limit bounds concurrent streams on a connection. It is not an application-wide limit. Several connections can each reach that limit, and work from HTTP/1.1 callers can arrive at the same executor. Size and protect the database pool and request execution separately from the stream settings.

**Key points**
- HTTP versions and API versions evolve independently.
- A protocol observation needs a named connection to be meaningful.
- Protocol limits protect protocol resources; application limits protect application resources.

## Putting It All Together

When you investigate a slow dashboard, start with the two questions the reader can now answer: which protocol carried the slow exchange, and where did ready work have to wait? Those questions keep you from crediting HTTP/3 for a database fix or blaming TCP for a full executor.

```mermaid
flowchart LR
    S["Record client protocol"]
    H["Map connection hops and their protocols"]
    Q["Locate the wait"]
    N["Network or stream wait"]
    A["Executor or database wait"]
    V["Retest under the same load"]
    S --> H --> Q
    Q --> N --> V
    Q --> A --> V
```

1. **Record client protocol** using the browser's network tools or the version reported by the client response. This tells you what the caller actually used.
2. **Map connection hops and their protocols** by identifying where proxies terminate connections and correlating the same request across hops. Use proxy observations and the application diagnostic header to label the protocols. Matching protocol labels do not prove the observations describe the same connection.
3. **Locate the wait** by comparing connection or stream traces with the timing of proxy and application work. Make sure the slow and fast observations are for comparable requests.
4. **Network or stream wait** means checking for response ordering, connection reuse, loss, or shared connection limits. Test a different protocol only on the connection where it can remove the wait.
5. **Executor or database wait** means checking in-flight work, queue time, and the slow dependency. A different public protocol does not increase the capacity of that dependency.
6. **Retest under the same load** after changing the relevant setting or code. Hold the request mix and network conditions as steady as you can so the comparison answers the original question.

For the order dashboard, keep HTTP/1.1 working for clients that need it. Use HTTP/2 when it lets concurrent calls share a connection without waiting for responses in order. Consider HTTP/3 at the public proxy when observations point to loss on client networks, and test both strict QUIC reachability and fallback. Change the upstream protocol only if it solves a problem on that upstream connection.

The intended result is not that every connection uses the highest version number. It is that ready work reaches the user without waiting for unrelated work any more than necessary, and that you can explain the waits that remain.

**Key points**
- Verify the protocol that was used, not the one you configured or advertised.
- Match the remedy to the queue: HTTP ordering, transport delivery, or application capacity.
- Judge a rollout by request completion and failures under comparable load, not by protocol adoption alone.
