# Network Troubleshooting

Checkout is a Java service that asks Inventory whether item `SKU-42` is in stock. After an Inventory rollout, some checkout requests start returning HTTP `504`: Checkout did not get the upstream result in time. Other requests for the same item still succeed.

A request from your laptop succeeds. That tells you Inventory can answer someone, but it doesn't tell you whether Checkout can reach the same address. Increasing the timeout would make customers wait longer without telling you where the request stopped.

From Checkout's environment, you test both addresses returned for `inventory.example`. You keep the hostname and request path the same. One address returns stock data; the other never completes a TCP connection, the step that establishes a reliable byte stream between the two machines.

The Inventory network team matches the failed attempt to a dropped packet at its ingress control. The new address is missing the rule that permits traffic from Checkout. After the team restores that rule, both addresses answer and Checkout's timeout rate returns to its earlier level.

**Network troubleshooting is the practice of locating the first failed step in a real request by comparing what the application, operating system, and remote endpoint each observed.**

## Start With the Failing Request

Your first question is not “Is the network up?” It is “Which step did this request reach?” Start with the calling process, destination hostname and port, time of failure, and the full error. If you have the destination IP, keep it: two requests to the same hostname can take different paths.

```mermaid
flowchart LR
    Checkout["Checkout"] -->|New direct HTTPS connection| Lookup["Name lookup"]
    Lookup --> TCP["TCP connection"]
    TCP --> TLS["TLS handshake"]
    TLS --> HTTP["HTTP request and response"]
    Checkout -->|Reuse an existing HTTPS connection| HTTP
```

1. **Checkout** starts the outbound request. Its execution environment determines which name service and network path it can use.
2. **Name lookup** turns `inventory.example` into one or more candidate IP addresses. An address is a place to try, not proof of reachability.
3. **TCP connection** establishes a byte stream to a specific address and port. This step can fail before Inventory receives any HTTP data.
4. **TLS handshake** sets up encryption and lets Checkout verify the server's identity. A working TCP connection does not guarantee successful verification.
5. **HTTP response** arrives over the encrypted connection. A status such as `503` proves that an HTTP-speaking component answered, not necessarily that the Inventory application answered; a proxy can send it too.

Run your first checks in Checkout's environment. On Linux, a *network namespace* gives a process its own view of interfaces, routes, and sockets. A shell on the same host can be in a different namespace. Use the deployment platform's approved way to open a shell in the workload. Also match its proxy configuration: a proxy is an intermediary that receives requests on the client's behalf, so testing a direct connection when Checkout uses a proxy tests the wrong path.

Start with these name checks. The examples use a reserved domain and documentation addresses; substitute the names and addresses of a service you operate.

```bash
getent ahosts inventory.example
dig +noall +answer inventory.example A
dig +noall +answer inventory.example AAAA
```

`getent ahosts` exercises the operating system's configured host lookup, which can include a local hosts file as well as the Domain Name System, or DNS. It may print an address more than once for different socket types. `dig` asks DNS directly. An `A` record contains an IPv4 address; an `AAAA` record contains an IPv6 address. Neither command tells you which address an already-running JVM used: Java can cache lookup results, and a client can reuse a connection it opened earlier.

Use the error to choose your next observation, not to declare a cause. A name error points toward lookup. A refusal means the connection attempt received an explicit negative result, often a TCP reset. A connect timeout means the client did not complete connection establishment in its allotted time; it does not identify which device, if any, dropped a packet. An HTTP `504` indicates that a gateway timed out waiting for an upstream response. Find out which component generated it, not just which component forwarded it to the caller.

**Key points**
- Record the caller, hostname, port, failure time, and peer IP when known.
- Probe from the failing workload's environment, not merely the same host.
- Treat the last completed step as evidence and the next failed step as the place to investigate.

## Make the Failure Repeatable

Use a small, read-only request that behaves like the failing call. This Spring Boot example exposes `GET /checkout/stock` and makes one HTTPS call to Inventory. It uses Java's `HttpClient` directly so you can see which timeout belongs to the client and which belongs to the request.

```mermaid
flowchart LR
    Config["Inventory URL"] --> Handler["Stock controller"]
    Shared["Shared HTTP client"] --> Handler
    Caller["Checkout caller"] --> Handler
    Handler --> Inventory["Inventory stock endpoint"]
    Inventory --> Handler
    Handler -->|Stock result or error response| Caller
```

1. **Inventory URL** supplies the destination hostname and stock path to **Stock controller**.
2. **Shared HTTP client** is created at startup and injected into **Stock controller**, so requests can reuse connections.
3. **Checkout caller** asks **Stock controller** for stock.
4. **Stock controller** uses the shared client to send one request to **Inventory stock endpoint**.
5. **Inventory stock endpoint** returns a result to **Stock controller**, or the client reports a failure instead.
6. **Stock controller** returns `200` with the stock result, `502` for an upstream HTTP or I/O failure, `504` for a timeout, or `503` if the wait is interrupted.

Use `build.gradle` for the build and `src/main/resources/application.yml` for the service configuration. Put the Java classes in separate files under `src/main/java/com/example/checkout`. Run with `gradle bootRun` on a machine with Gradle 9 and Java 25 available.

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
}
```

```yaml
server:
  port: 8080

inventory:
  url: https://inventory.example/api/stock/SKU-42
```

```java
package com.example.checkout;

import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }

    @Bean
    HttpClient inventoryHttpClient() {
        return HttpClient.newBuilder()
                .proxy(HttpClient.Builder.NO_PROXY)
                .connectTimeout(Duration.ofSeconds(1))
                .version(HttpClient.Version.HTTP_1_1)
                .build(); // Reuse this client across checkout requests.
    }
}
```

```java
package com.example.checkout;

import java.io.IOException;
import java.lang.System.Logger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class StockController {

    private static final Logger LOGGER = System.getLogger(StockController.class.getName());

    private final HttpClient inventoryClient;
    private final URI inventoryUri;

    public StockController(
            HttpClient inventoryClient, @Value("${inventory.url}") String inventoryUrl) {
        this.inventoryClient = inventoryClient;
        this.inventoryUri = URI.create(inventoryUrl);
    }

    @GetMapping("/checkout/stock")
    public ResponseEntity<String> stock() {
        HttpRequest request = HttpRequest.newBuilder(inventoryUri)
                .timeout(Duration.ofSeconds(3))
                .GET()
                .build();

        long started = System.nanoTime();
        try {
            HttpResponse<String> result =
                    inventoryClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (result.statusCode() != 200) {
                return failure(HttpStatus.BAD_GATEWAY, "upstream_http_" + result.statusCode(), started);
            }
            return ResponseEntity.ok(result.body());
        } catch (HttpConnectTimeoutException exception) {
            return failure(HttpStatus.GATEWAY_TIMEOUT, "connect_timeout", started);
        } catch (HttpTimeoutException exception) {
            return failure(HttpStatus.GATEWAY_TIMEOUT, "request_timeout", started);
        } catch (IOException exception) {
            return failure(HttpStatus.BAD_GATEWAY, exception.getClass().getSimpleName(), started);
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            return failure(HttpStatus.SERVICE_UNAVAILABLE, "interrupted", started);
        }
    }

    private static ResponseEntity<String> failure(HttpStatus status, String reason, long started) {
        long elapsedMillis = Duration.ofNanos(System.nanoTime() - started).toMillis();
        LOGGER.log(Logger.Level.WARNING,
                "inventory failure={0} elapsedMs={1}", reason, elapsedMillis);
        return ResponseEntity.status(status).body("Inventory lookup failed");
    }
}
```

This deployment is designed for direct connections, so the client explicitly uses no proxy. Preserve the configured proxy if your deployment requires one. The body handler collects the whole response in memory, which is suitable here only because the stock reply is small. The code logs a failure category and elapsed time rather than an Inventory response body. For an unexpected I/O failure, inspect the exception's cause chain in controlled diagnostics; the outer class can hide the useful detail.

To compare two addresses, do not put the IP in the HTTPS URL. That changes the server identity the client verifies and may change which configured site handles the request. It answers a different question.

```bash
curl --connect-timeout 1 --max-time 3 \
  https://192.0.2.42/api/stock/SKU-42 # Wrong: the URL now identifies the server by IP.
```

Use `curl --resolve` to supply an address for this invocation while retaining `inventory.example` as the hostname. First make an unpinned request to observe normal behavior. Then change only the address. Use a separate `curl` invocation for each attempt so a connection from the previous attempt cannot be reused.

```bash
format='peer=%{remote_ip} dns=%{time_namelookup} tcp=%{time_connect} tls=%{time_appconnect} first=%{time_starttransfer} total=%{time_total} http=%{http_code}\n'

curl --noproxy '*' --http1.1 --connect-timeout 1 --max-time 3 \
  --silent --show-error --output /dev/null --write-out "$format" \
  https://inventory.example/api/stock/SKU-42

for address in 192.0.2.41 192.0.2.42; do
  printf 'candidate=%s\n' "$address"
  curl --noproxy '*' --http1.1 --connect-timeout 1 --max-time 3 \
    --silent --show-error --output /dev/null --write-out "$format" \
    --resolve "inventory.example:443:${address}" \
    https://inventory.example/api/stock/SKU-42 # Right: retain the hostname and path.
done
```

The timing fields are cumulative seconds from the start. When both milestones complete, `tls - tcp` approximates the time spent setting up TLS after TCP connects. A failed attempt can leave a milestone at zero; that does not mean the stage finished instantly. The pinned probe supplies the address itself, so its lookup time does not measure normal DNS performance.

For `curl`, the connection time limit covers name lookup and connection handshakes, including TLS here. The overall time limit covers the transfer. Do not equate those options to the Java timers just because the numbers match. Compare the observed stages, and keep the Java request as the final check: `curl` and Java can differ in address selection, connection reuse, and trusted certificate authorities.

**Key points**
- Keep the hostname, method, and path fixed when comparing destination IPs.
- Reuse an HTTP client in the application; use separate processes for fresh shell probes.
- Compare timing milestones only when the attempt actually reached them.

## Under the Hood

At startup, Spring calls the `@Bean` method once for the shared `HttpClient` and injects that client into `StockController`. Spring MVC registers the `/checkout/stock` handler. Creating the client does not preconnect to Inventory: the destination is supplied later by the `HttpRequest` built inside `stock()`.

At request time, a Tomcat worker runs `stock()` and waits in `HttpClient.send`. The client can use an existing connection or establish a new one. The diagram shows a fresh connection for this direct HTTPS request, using a normal certificate-based TLS 1.3 handshake. The TLS and HTTP arrows show exchanges between protocol endpoints; their bytes travel through the kernel, and one arrow need not correspond to one packet.

```mermaid
sequenceDiagram
    participant Work as Worker
    participant Http as Client
    participant Dns as Resolver
    participant Net as Kernel
    participant Svc as Peer
    Work->>Http: Send stock request
    Http->>Dns: Resolve inventory.example
    Dns-->>Http: Return address result
    Http->>Net: Start nonblocking connect
    Net->>Svc: SYN
    Svc-->>Net: SYN ACK
    Net->>Svc: ACK
    Net-->>Http: Report connect readiness
    Http->>Svc: TLS ClientHello
    Svc-->>Http: TLS server handshake messages
    Http->>Svc: TLS client finishes
    Http->>Svc: Send encrypted HTTP request
    Svc-->>Http: Send encrypted HTTP response
    Http-->>Work: Return status and body
```

1. **Worker** calls `send` on **Client** and waits for the result. The worker does not need to watch the network socket itself.
2. **Client** asks **Resolver** for an address for `inventory.example`. Java's `InetAddress` lookup can use a JVM-cached result; a lookup at this step does not always put a DNS query on the wire.
3. **Resolver** returns the lookup result to **Client**. The connection attempt uses a particular IP. Seeing two DNS records is not evidence that this attempt tried both.
4. **Client** starts a nonblocking connection to that IP and port through **Kernel**. Nonblocking means the call can return while connection establishment is still in progress.
5. **Kernel** chooses a route and a local source address and port for the socket. It sends **Peer** a `SYN`, the TCP message that starts the connection.
6. **Peer** replies with `SYN ACK` if TCP accepts the attempt. This is a reply from the remote network stack, not proof that the Inventory request handler is ready.
7. **Kernel** sends `ACK` to **Peer**, completing the TCP handshake on the successful path.
8. **Kernel** makes the socket's connect event visible to **Client**. Java uses socket readiness to resume the connection attempt and checks its outcome; readiness does not by itself mean success.
9. **Client** sends a TLS `ClientHello` to **Peer**. It includes the requested hostname through Server Name Indication, or SNI, which lets a server at a shared address select the appropriate TLS configuration.
10. **Peer** sends its TLS handshake messages to **Client**, including its certificate in this example. The client checks that the certificate chains to a trusted authority and identifies `inventory.example`.
11. **Client** sends its final handshake message to **Peer** after the checks pass. If verification fails, the client does not proceed with HTTP.
12. **Client** sends the encrypted HTTP request to **Peer**, which can then read the stock path.
13. **Peer** sends the encrypted HTTP response to **Client**. The client parses the status and collects the body for `BodyHandlers.ofString()`.
14. **Client** returns the status and body to **Worker**, which resumes the controller method and builds Checkout's response.

In OpenJDK, `jdk.internal.net.http.HttpClientImpl` backs the public client. A `SocketChannel` represents a socket that can operate in blocking or nonblocking mode. The HTTP client uses nonblocking mode and watches many channels for readiness from one selector thread. When a pending connection becomes ready, `SocketChannel.finishConnect()` checks whether it succeeded or throws if it failed. The client can schedule other work on an executor rather than making the selector thread or the Servlet request thread handle every step.

After TCP connects, Java's `SSLEngine` handles TLS protocol state and encryption. The socket carries bytes, but successful TCP establishment says nothing about whether Java trusts the certificate. That is why a capture showing `SYN`, `SYN ACK`, and `ACK` tells you to move your investigation past TCP, not to declare the whole request healthy.

For HTTP/1.1, the client's `ConnectionPool` tracks idle connections available for reuse. On a reused connection there is no new TCP or TLS handshake for that request. That saves round trips and source ports, but it also means healthy traffic can keep using `.41` while fresh connections to `.42` fail. A connection pool is not a quota on how many requests can be in flight.

If no usable answer comes back to a `SYN`, Linux can retransmit it. Java can give up before Linux would otherwise finish retransmitting. This is why you correlate the application timeout with the packet timestamps: a one-second client limit tells you how long the client was willing to wait, not how long the fault lasted. The request timeout belongs to this outbound `HttpRequest`; it is not a deadline for the entire checkout operation. Measure body consumption separately rather than assuming every body handler, especially a streaming one, obeys the same deadline.

### See It Yourself

From Checkout's network namespace, look up the route Linux would select for `.42`. Then inspect sockets during a failing probe. A socket in `SYN-SENT` has started a TCP connection and is waiting for it to progress. Sample while the attempt is active; a timed-out socket can be gone by the time you inspect it.

```bash
ip route get 192.0.2.42

ss -nto state syn-sent '( dst 192.0.2.42 and dport = :443 )'
```

`ip route get` shows the selected interface and source address for the lookup, and a next hop when one is needed. It does not send a test packet or prove that the peer can reply. If routing policy differs between the shell and the application, validate the application's actual path with socket or packet evidence.

If socket state is too brief to catch, use a short, authorized packet capture while you run one pinned probe in another terminal. This filter is for the IPv4 example. It selects packets with TCP's `SYN` or reset (`RST`) flag, so it includes `SYN ACK` but deliberately omits the final plain `ACK`. The capture stops after 15 seconds or 20 matching packets, whichever comes first.

```bash
sudo timeout 15s tcpdump -i any -nn -s 96 -c 20 \
  'host 192.0.2.42 and tcp port 443 and (tcp[tcpflags] & (tcp-syn|tcp-rst) != 0)'
```

Repeated outbound `SYN` packets without a matching inbound `SYN ACK` or `RST` show that the capture recorded no such TCP reply. This filter does not show ICMP errors. Unanswered `SYN` packets do not tell you whether the outbound packet or the return packet was lost. If you need to distinguish those cases, coordinate a capture or a policy-log check at the Inventory side and match the timestamp, source and destination addresses, and ports. Account for address translation if it changes what the other side sees.

**Key points**
- A new direct HTTPS connection needs a destination address and goes through TCP and TLS setup before carrying HTTP. A new request on a reused connection skips those handshakes.
- A blocking Java `send` can wait on a client that uses nonblocking sockets internally.
- A capture shows what crossed its observation point, not what happened along the entire path.

## Diagnose Failures Under Load

A failure that appears only under traffic can come from queues rather than a broken route. Slow outbound calls occupy Checkout workers longer. If callers also retry immediately, they can increase demand just as Checkout's capacity to finish work is falling.

```mermaid
flowchart LR
    Slow["Slow Inventory calls"] --> Flight["More admitted calls in flight"]
    Flight --> Workers["Fewer free Checkout workers"]
    Workers -->|If incoming work queues| Queue["More requests waiting"]
    Queue --> Deadlines["More caller deadlines missed"]
    Deadlines -->|If retries are enabled| Retries["Immediate caller retries"]
    Retries --> Demand["More incoming demand"]
    Demand -->|If admitted| Flight
    Demand -->|If queued| Queue
```

1. **Slow Inventory calls** take longer to complete than usual.
2. **More admitted calls in flight** accumulate while new calls start faster than old ones finish, up to the available capacity.
3. **Fewer free Checkout workers** remain because the controller uses a blocking `send`.
4. **More requests waiting** means callers with an end-to-end deadline spend part of that budget before an Inventory call starts.
5. **More caller deadlines missed** can include requests that would have succeeded promptly if they had started earlier.
6. **Immediate caller retries**, if enabled, increase incoming demand. They add to outbound concurrency only if admitted; otherwise they can queue or be rejected.

For scale, suppose 120 Inventory attempts start per second and each takes three seconds to time out. If the system sustains that rate and nothing limits admission earlier, that is about 360 concurrent attempts. If the original rate stays at 120 calls per second and each original call can generate at most one retry, the offered rate can reach 240 attempts per second. Those are illustrative calculations, not estimates of what a particular server can handle.

When TCP completes but the response stalls, check both sides. On Checkout, inspect sockets to the actual peer. On the machine that terminates Inventory's TCP connections, inspect the listening socket. A listener's *accept queue* contains connections waiting for the server process to accept them. With ordinary TCP, these have completed the handshake and are distinct from half-open attempts. Server-side TCP Fast Open can make a socket available to `accept()` before the handshake finishes.

```bash
# On Checkout, inspect the sockets for this dependency.
ss -ntio '( dst 192.0.2.42 and dport = :443 )'

# On the Inventory TCP terminator, inspect the listener and snapshot counters.
ss -ltn 'sport = :443'
nstat -az TcpExtListenOverflows TcpExtListenDrops
```

On the listener line, `Recv-Q` shows connections waiting to be accepted and `Send-Q` shows the configured backlog limit. For an established socket, those columns describe queued data instead. The `nstat` command gives absolute counter values for the network namespace, not for that one listener. Take two snapshots across the failure window and compare the change. A busy listener and rising overflow counts support a queueing hypothesis; a namespace-wide counter alone does not identify a service.

If failures instead coincide with a surge in new connections, count those connections before tuning TCP. A client needs a temporary source port for each new connection. A gateway performing network address translation also needs space to track flows. Heavy connection churn can exhaust a client or gateway limit, even when the server is healthy. Many sockets in `TIME-WAIT`, a normal state after connection close, can indicate churn; they do not prove port exhaustion. Confirm with application errors and measurements at the device that owns the suspected limit.

Cap concurrent calls below the worker capacity you want to preserve, and reject excess work promptly or bound how many workers can wait for admission. Pick the cap from measured capacity and the latency budget, and decide explicitly what to do when it is reached: reject promptly or use a small queue with a deadline. Reserve time for Checkout to return its own response. Retry only operations that are safe to repeat, for failures a fresh attempt might fix, and only within the remaining budget. Retrying the same unreachable path is not a repair.

**Key points**
- Under load, measure attempts, time in flight, and queue depth together.
- Interpret listener queues and established socket queues differently.
- Bound concurrent dependency calls before increasing timeouts or adding retries.

## What Network Troubleshooting Is NOT

A shortcut earns its place only if it answers the same question as the failing request. These three shortcuts each leave out the part you need to observe.

```mermaid
flowchart LR
    Check["Shortcut"] --> Ping["Ping only"]
    Check --> Verify["Skip identity checks"]
    Check --> Wait["Wait longer"]
```

1. **Shortcut** starts with a change that appears to make the test easier, but drops part of the original question.
2. **Ping only** substitutes a different protocol for the service's TCP and HTTPS path.
3. **Skip identity checks** removes part of the HTTPS behavior the real client must pass.
4. **Wait longer** changes failure timing without showing which step caused the delay.

### An Echo Test

`ping` sends echo requests using the Internet Control Message Protocol, or ICMP. A reply can be useful evidence that echo traffic makes the round trip. It cannot tell you whether TCP port `443` accepts a connection, and a missing echo reply does not prove that HTTPS is down.

```bash
ping -c 2 192.0.2.42  # Wrong as a verdict on HTTPS.
```

Use the pinned HTTPS probe to test the service. Use `ping` only when you specifically want evidence about echo traffic.

### An Excuse to Skip TLS Verification

Once TCP completes, inspect the handshake while keeping the expected identity. SNI supplies the intended hostname so the server can select a TLS configuration and certificate. Hostname verification checks whether the certificate the server presents actually identifies the intended server. Setting one does not replace the other.

```bash
timeout 5s openssl s_client -connect 192.0.2.42:443 \
  </dev/null # Wrong: does not verify the expected hostname.

timeout 5s openssl s_client -connect 192.0.2.42:443 \
  -servername inventory.example \
  -verify_hostname inventory.example \
  -verify_return_error </dev/null # Right: check identity and fail on verification errors.
```

OpenSSL and the JVM may trust different certificate authorities. If OpenSSL succeeds and Java fails, compare their trust configuration and the certificate chain the server presents. Do not disable verification to make the two agree.

### A Larger Timeout

If the path is healthy and a legitimate operation needs more time, a timeout change may be appropriate. First identify the slow phase and check that callers can afford to wait. In the Inventory incident, no response to the `SYN` reaches Checkout. Giving the HTTP request ten more seconds does not make that address reachable or extend the one-second connect timeout. Raising the deadline that actually fires could make Checkout wait longer, but it would not repair the missing ingress rule.

**Key points**
- An echo reply is not an HTTPS health check.
- Keep TLS identity and verification intact when isolating a destination.
- Raise a timeout only after you know what needs more time and who pays for the wait.

## Putting It All Together

During the rollout incident, the useful comparison is not laptop versus Checkout. It is `.41` versus `.42` from the same Checkout environment, for the same endpoint, at about the same time. That comparison holds the important parts of the request steady while changing the suspected variable.

```mermaid
flowchart TD
    Error["Checkout connect timeout"] --> Compare["Probe both Inventory addresses"]
    Compare --> Good["41 completes HTTPS"]
    Compare --> Bad["Checkout retransmits SYNs to .42"]
    Bad --> Confirm["Match ingress drop"]
    Confirm --> Fix["Restore intended rule"]
    Fix --> Verify["Verify Checkout and both addresses"]
```

1. **Checkout connect timeout** gives you the failing operation, the caller, and a time window to investigate.
2. **Probe both Inventory addresses** keeps the caller's network environment, hostname, and path fixed.
3. **41 completes HTTPS** provides a working comparison. It shows that at least one path can carry this exact request.
4. **Checkout retransmits SYNs to .42** places the failing attempt before TLS or HTTP. It does not yet locate the packet drop.
5. **Match ingress drop** means the Inventory network team correlates the attempt with its ingress policy log and confirms the intended rule is missing for the new address.
6. **Restore intended rule** permits the approved Checkout sources on port `443`, without opening Inventory more broadly.
7. **Verify Checkout and both addresses** checks fresh connections to each address as well as the real Java call.

After the rule change, repeat both pinned probes from Checkout. Then exercise the Java endpoint. In the example deployment, run this from the same namespace as the Boot application:

```bash
curl --noproxy '*' --http1.1 --connect-timeout 1 --max-time 4 \
  --include http://127.0.0.1:8080/checkout/stock
```

One successful checkout request is not enough: it might have reused a connection to `.41`. The fresh probes verify both addresses independently. The Java endpoint confirms that the real client can complete the stock call. To verify the JVM's lookup and certificate validation, deliberately exercise a new Java connection and confirm the peer it used. Test error handling separately with a controlled failure. Watch its connect-timeout count and request latency under ordinary traffic before calling the incident resolved.

Record the failing peer, the working comparison, the matching ingress evidence, and the post-change checks in the incident notes. Then add a rollout check from a representative caller network for each new Inventory address before advertising it. That check catches a policy mismatch at deploy time instead of waiting for the first customer to get a fresh connection.

**Key points**
- Change one variable at a time and keep a known-good comparison.
- Confirm a suspected drop at the device or policy boundary that can account for it.
- Verify fresh connections to every affected address and recovery through the real application.
