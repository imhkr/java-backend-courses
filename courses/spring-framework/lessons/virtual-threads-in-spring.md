# Virtual Threads in Spring

The availability endpoint was easy to read: accept a SKU, ask the warehouse for its stock count, and return the answer. It ran on Spring MVC with embedded Tomcat. When the warehouse slowed down, Tomcat’s request workers spent most of their time waiting for replies.

A new request still needed a worker, even if it only wanted to make another warehouse call and wait. Once all the workers were occupied, requests queued before reaching the controller. Adding workers bought some room, but it also let the application send more simultaneous calls to a warehouse that was already struggling.

The team changed two things. It let Tomcat run request work on virtual threads, which can give up their underlying workers while waiting. It also put a four-call limit in front of the warehouse client. A fifth caller now gets a quick `503 Service Unavailable` instead of joining an unbounded wait.

The controller still calls the warehouse and returns a `String`. There is no callback chain. The important question is not how many Java threads you can start; it is which resources a request still holds when that thread stops running.

**A virtual thread is a Java thread scheduled by the JVM that can suspend during supported blocking operations without occupying the platform thread that was running it.**

## Spend Threads on Work, Not Waiting

A *platform thread* is a Java thread backed by an operating-system thread. A *carrier* is a platform thread while it is running a virtual thread. When the JVM assigns a virtual thread to a carrier, it *mounts* it. When the JVM suspends that virtual thread and frees its carrier, it *unmounts* it. Your controller still sees the same Java thread before and after the wait, even if it resumes on a different carrier.

Consider a service completing 600 requests per second, each spending an average of 250 milliseconds in a warehouse lookup. In steady state, those numbers imply about 150 lookups in progress on average: `600 × 0.25 = 150`. That is a concurrency estimate, not a benchmark or a pool-size recommendation. If lookup time doubles and the service maintains the same completion rate, the average number of outstanding lookups doubles too.

```mermaid
flowchart LR
    R["Incoming requests"] --> P["Fixed platform pool"]
    P --> W["Warehouse wait holds worker"]
    R --> V["Virtual thread per task"]
    V --> C["Code runs on carrier"]
    C --> S["Virtual thread parked"]
    S --> C
```
1. **Incoming requests** enter one of two execution models. In the first, a **Fixed platform pool** assigns each executing task one of a bounded number of platform workers.
2. **Warehouse wait holds worker** means that worker cannot serve a different task while its current call is blocked. Once every worker is occupied, more tasks must wait or be rejected.
3. With **Virtual thread per task**, the request work instead gets its own Java thread. Its application **Code runs on carrier** while it has instructions to execute.
4. **Virtual thread parked** means the caller is suspended at a supported wait and the carrier can run something else. When the response makes the caller runnable again, **Code runs on carrier** resumes from the wait, not from the start of the method.

Parking changes what you pay for waiting. It does not send the warehouse request faster. The parked caller can still retain a socket, a request body, or application objects. If it has borrowed a database connection, unmounting does not return that connection to its pool. A pool of database connections allows a limited number of connections to be reused; it solves a different problem from scheduling threads.

This is a good fit for a service that spends much of its request time waiting on blocking clients and still has CPU available. If the endpoint spends most of its time compressing files, verifying signatures, or calculating prices, those instructions still need CPU time. A queue of runnable virtual threads is not an improvement over a queue of CPU tasks by itself.

**Key points**
- A parked virtual thread can free its carrier; it does not free the resources held by the request.
- Estimate outstanding work from throughput and time spent, not from a target thread count.
- Virtual threads reduce the cost of supported waits, not the cost of computation or downstream work.

## Build a Blocking MVC Endpoint

Build an availability service with Spring Boot 4.2.0 and Java 25. The public endpoint is `GET /availability/{sku}`. It calls `GET /stock/{sku}` on a warehouse service, which returns a plain-text stock count such as `17`. The MVC starter supplies the servlet application and embedded Tomcat. The REST client starter supplies the auto-configured `RestClient.Builder`.

Use this `pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>availability</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-restclient</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the settings in `src/main/resources/application.yml`. A *daemon thread* does not, on its own, keep the JVM alive. Virtual threads are daemon threads. `spring.main.keep-alive` makes process lifetime explicit even if you later run work without a servlet server. It is separate from the setting that selects virtual threads, and it has nothing to do with keeping HTTP connections open.

```yaml
spring:
  threads:
    virtual:
      enabled: true
  main:
    keep-alive: true
warehouse:
  base-url: http://127.0.0.1:9090
```

Place each application class in its own file under `src/main/java/com/example/availability`. The entry point needs no executor declaration. The controller stays synchronous: the method that starts the look-up also returns its result.

```java
package com.example.availability;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class AvailabilityApplication {

    public static void main(String[] args) {
        SpringApplication.run(AvailabilityApplication.class, args);
    }
}
```

```java
package com.example.availability;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AvailabilityController {

    private final WarehouseClient warehouse;

    public AvailabilityController(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    @GetMapping(path = "/availability/{sku}", produces = MediaType.TEXT_PLAIN_VALUE)
    public String stock(@PathVariable("sku") String sku) {
        return warehouse.stock(sku); // Stay on the request's virtual thread.
    }
}
```

A *semaphore* manages a fixed number of permits. Here, a permit represents permission to have one warehouse call in progress in this JVM. `tryAcquire()` gets a permit immediately or returns `false`. The `finally` block returns the permit even if the dependency responds with an error or the client fails to read the response.

```java
package com.example.availability;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.concurrent.Semaphore;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;

@Component
public class WarehouseClient {

    private final RestClient client;
    private final Semaphore slots = new Semaphore(4);

    public WarehouseClient(
            RestClient.Builder builder,
            @Value("${warehouse.base-url}") String baseUrl) {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(500))
                .build();

        JdkClientHttpRequestFactory requests = new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofSeconds(5));

        this.client = builder.baseUrl(baseUrl).requestFactory(requests).build();
    }

    public String stock(String sku) {
        if (!slots.tryAcquire()) { // Reject excess calls instead of queuing them.
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Warehouse busy");
        }

        try {
            String body = client.get()
                    .uri("/stock/{sku}", sku)
                    .retrieve()
                    .body(String.class);

            if (body == null) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Warehouse returned no stock");
            }
            return body;
        } catch (RestClientException failure) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Warehouse request failed", failure);
        } finally {
            slots.release();
        }
    }
}
```

```mermaid
flowchart LR
    U["Caller"] --> A["AvailabilityController"]
    A --> G["WarehouseClient gate"]
    G -->|Permit available| R["RestClient"]
    R --> W["Warehouse"]
    G -->|All permits held| X["503 response"]
```
1. The **Caller** sends a SKU to **AvailabilityController**, which passes it unchanged to the **WarehouseClient gate**.
2. If a **Permit available** decision succeeds, **RestClient** makes a request to the **Warehouse**. On success, the stock count comes back through the controller. On either success or failure, the client returns the permit.
3. If **All permits held** is true, the gate produces a **503 response** without opening another outbound request.

The transport is an explicit choice: `JdkClientHttpRequestFactory` uses the JDK HTTP client, so the wait we trace is not dependent on what other HTTP client libraries happen to be on the classpath. The 500-millisecond connect timeout applies when establishing a new connection. The request factory’s read timeout bounds waiting in that client path; it is not a five-second deadline for everything that happens to the incoming request. This example maps upstream client failures to `502 Bad Gateway` and reserves `503` for the local admission decision.

**Key points**
- Enable virtual threads in Boot without changing the controller’s return type or introducing an executor hop.
- Share the configured client and hold each permit until the response read succeeds or fails.
- Use separate policies for dependency admission and dependency timeouts.

## Under the Hood

### What Spring builds at startup

Boot reads `spring.threads.virtual.enabled` as part of application configuration. For embedded Tomcat, Boot customizes `TomcatServletWebServerFactory` so that the connector’s `ProtocolHandler` uses a virtual-thread executor via `setExecutor`. An *executor* accepts work to run; this one starts a virtual thread for each submitted task instead of borrowing a worker from Tomcat’s usual bounded platform-thread pool, which can grow up to its configured maximum. It does not prebuild a pool of idle virtual threads.

Boot creates the embedded Tomcat server during `onRefresh()` but removes its connectors there. Only later, during `finishRefresh()`, does `WebServerStartStopLifecycle` start the server and open the port. By then normal singleton initialization is complete, including construction of `WarehouseClient` with its reusable `RestClient`, transport, and semaphore. The request threads do not need to recreate those objects.

The Tomcat executor is distinct from Boot’s application task executor. One runs connector work; the other is available for application tasks and supported Spring integrations. Setting up a virtual-thread connector does not require MVC to hand a synchronous controller call to a second executor.

### What runs for one HTTP request

```mermaid
sequenceDiagram
    participant P as Poller
    participant E as Executor
    participant T as Tomcat socket task
    participant M as MVC
    participant C as Client
    participant W as Warehouse
    P->>E: Submit socket task via processSocket
    E-)T: Start task on a virtual thread
    T->>M: Invoke MVC through the servlet pipeline
    M->>C: Look up stock
    C->>W: Start stock request
    Note over M,C: Caller can park during I/O
    W-->>C: Return status and body
    C-->>M: Return decoded stock
    M-->>T: Return to Tomcat after writing the response
    Note over T: Virtual thread terminates when the task finishes
```
1. The **Poller** observes that a socket is ready and submits a socket task to the **Executor** so that it can continue watching other connections.
2. The **Executor** starts a virtual thread for the task. Tomcat processes the HTTP request and reaches **MVC** on that thread.
3. **MVC** invokes `AvailabilityController.stock`. After it gets a permit, the **Client** starts the stock request to the **Warehouse**.
4. The caller in **MVC** can park inside the **Client** when the response is not ready. The carrier becomes available for other work while the outbound transport proceeds.
5. The **Warehouse** returns the status and body. The **Client** wakes as needed, reads the body, and returns the decoded stock to **MVC**.
6. **MVC** writes the response through Tomcat. The submitted task finishes, and its virtual thread terminates rather than returning to an idle thread pool in the **Executor**.

The servlet path starts in Tomcat’s `NioEndpoint.Poller`, which watches many sockets for readiness. `AbstractEndpoint.processSocket` submits the socket-processing task to the configured executor when dispatch is needed. For an ordinary HTTP/1.1 request, `Http11Processor` parses the request and `CoyoteAdapter.service` takes it into Tomcat’s servlet pipeline. After any applicable servlet filters, `DispatcherServlet.doDispatch` uses handler mappings to select the route, and `RequestMappingHandlerAdapter` invokes the controller. The unit submitted to the executor is a socket task; it is not a promise of one permanent virtual thread per connection.

The outbound path is synchronous from the controller’s point of view. Inside `RestClient`, `JdkClientHttpRequest` starts the exchange using `HttpClient.sendAsync` and waits for its `CompletableFuture` with `get()`. A future represents a result that may not be available yet. The JDK transport can make progress on socket readiness independently of the caller. The future can complete when response headers and a body stream are available; `StringHttpMessageConverter` still has to read the body to produce the `String`. Reading it may require another wait.

When the caller parks at a supported wait, the JVM can save the suspended call stack in heap-backed stack chunks. A stack chunk holds the method frames needed to resume from the wait. Runnable virtual threads are scheduled by the JDK’s virtual-thread scheduler, which uses a separate `ForkJoinPool` with platform threads as carriers. When a completion makes the virtual thread runnable again, an available carrier can mount it and continue from the parked call. Nothing reinvokes `stock`, and no other request takes ownership of its permit.

A *thread-local value* is state associated with a particular Java thread. It belongs to the virtual thread here, not its carrier. Switching carriers does not switch that thread’s state. Starting a different Java thread is a different operation with different context rules.

### See It Yourself

Set a breakpoint in `AvailabilityController.stock` and evaluate `Thread.currentThread().isVirtual()`. With the example’s embedded Tomcat configuration, it should be `true`. Restart with `--spring.threads.virtual.enabled=false` and repeat the same request; the ordinary Tomcat worker is a platform thread.

To see the wait without a debugger, use the slow warehouse stub from the last section. While requests are outstanding, run these commands from the same machine and user account as the application. Choose the application PID from `jcmd -l`, not the warehouse stub PID.

```bash
jcmd -l
printf 'Availability application PID: '
read -r pid
dump="$(mktemp -d)/availability-threads.json"
jcmd "$pid" Thread.dump_to_file -format=json "$dump"
less "$dump"
```

Look for `com.example.availability.WarehouseClient.stock` and client wait frames in the same stack. A dump is a snapshot: a request may be waiting for headers, reading the body, or finished before the dump is taken. Capture another during a new burst if you miss the wait. Seeing the request stack in a virtual-thread dump does not mean a carrier was occupied for the entire request.

**Key points**
- Boot installs the Tomcat executor at startup; virtual threads are created as socket work arrives.
- MVC, the controller, and the blocking client call run on the same request virtual thread.
- A virtual thread can resume on a different carrier without starting over or losing its own thread-local state.

## Bound Load Before It Binds You

The tempting version is to delete the semaphore. It looks simpler, and it will pass a single-request smoke test. Given the same configured `RestClient`, this alternative puts no application-level bound on simultaneous warehouse calls.

```java
package com.example.availability;

import org.springframework.web.client.RestClient;

public final class UngatedWarehouseClient {

    private final RestClient client;

    public UngatedWarehouseClient(RestClient client) {
        this.client = client;
    }

    public String stock(String sku) {
        return client.get() // Every caller can start another warehouse exchange.
                .uri("/stock/{sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

```mermaid
flowchart LR
    B["Request burst"] --> U["No dependency limit"]
    U --> W["More warehouse calls"]
    W -->|Arrivals outpace completions and excess calls queue| Q["Warehouse queue grows"]
    Q -->|Longer waits can cause| T["Timeouts and retained state"]
    B --> G["Four-call limit"]
    G --> C["At most four local lookups"]
    G --> R["Excess calls get 503"]
```
1. A **Request burst** reaching **No dependency limit** can turn into **More warehouse calls** even when the availability JVM has plenty of spare CPU.
2. If those calls arrive faster than the warehouse can finish them and it queues the excess, the **Warehouse queue grows**. Longer waits can produce **Timeouts and retained state**: callers keep request objects and other resources alive while the work waits or runs.
3. The same **Request burst** reaching the **Four-call limit** produces **At most four local lookups**. That count covers calls currently owned by the availability process, not all server-side work everywhere.
4. **Excess calls get 503** instead of waiting for a permit. A quick rejection preserves capacity for calls already admitted and makes overload visible to callers.

Choose a limit from what the dependency can handle, not from what the JVM can schedule. Four permits in each of ten replicas allow up to forty simultaneous local lookups across those replicas. Four permits also do not mean four requests per second. If calls finish quickly, each permit can be reused many times per second. If the warehouse continues processing after a client timeout, the local permit can be available again before that old work has stopped.

Immediate rejection suits this endpoint because it has no use for a long queue of stale availability checks. If a short wait is valuable, give that wait an explicit budget instead of replacing `tryAcquire()` with an unlimited `acquire()`. Account for retries too. Three callers retrying a failed lookup immediately can add new work just as the warehouse is trying to recover.

Distinguish ordinary waiting from *pinning*. A pinned virtual thread cannot unmount while blocked, so its carrier remains occupied. Java 25 includes the change introduced in Java 24 that removed ordinary `synchronized` monitor use as a general cause of pinning. An exclusive lock held around a network call can still serialize every caller, even if the carrier is free. Native code that calls back into Java and then blocks can still pin. Diagnose the wait before changing the locking primitive.

During a load test, watch completed requests, rejections, in-flight warehouse calls, timeouts, and CPU together. Track the 99th-percentile latency, the time within which 99 percent of measured requests finish, for successful requests as well as the overall stream. Fast rejections can make overall latency look better while fewer users get stock counts. If CPU is low but successful calls get slower and timeouts rise, inspect the downstream queues before changing thread settings.

**Key points**
- Limit work at the resource that can saturate, not at an unrelated thread pool.
- Include every replica and retry attempt when estimating pressure on a dependency.
- On Java 25, lock contention and carrier pinning are different problems; measure before rewriting locks.

## What Virtual Threads Are NOT

### Faster CPU Cores

A virtual thread changes how waiting work is scheduled. It does not reduce the cost of a running calculation. If response generation already uses all available CPU, adding runnable threads can increase the time requests spend waiting for execution. Keep CPU-heavy work explicitly bounded and test it separately from I/O-heavy work; a service can contain both.

### A Switch for Every Executor

Boot’s connector setting applies to the connector Boot configures. When Boot auto-configures its application task executor in virtual-thread mode, it uses a virtual-thread `SimpleAsyncTaskExecutor`. That is not Tomcat’s connector executor. A manually created `Executors.newFixedThreadPool(...)` stays a platform-thread pool, and pool-sizing properties do not turn a per-task executor into a pool. The property does not enable `@Async` by itself or override the executor you select for an asynchronous method.

### A New Request or Transaction Context

A request thread already running on a virtual thread does not need this extra dispatch. `CompletableFuture.supplyAsync` without an explicit executor does not select Boot’s virtual-thread executor. In the normal JDK configuration it uses the common fork-join pool, which serves unrelated work too.

```java
package com.example.availability;

import java.util.concurrent.CompletableFuture;

public final class OffloadedWarehouseCall {

    private final WarehouseClient warehouse;

    public OffloadedWarehouseCall(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    public String stock(String sku) {
        return CompletableFuture.supplyAsync(() -> warehouse.stock(sku))
                .join(); // Move the blocking call to another executor, then wait anyway.
    }
}
```

```mermaid
flowchart LR
    R["MVC request thread"] -->|Direct call| S["Lookup on same thread"]
    R -->|supplyAsync| A["Submit lookup"]
    A --> F["Lookup on another thread"]
    A --> J["Request thread calls join"]
    F -->|Completes future| D["join returns or throws"]
    J -->|Waits only if future is incomplete| D
```
1. The **MVC request thread** can make a **Direct call** and perform the **Lookup on same thread**, as `AvailabilityController` does. Parking and remounting do not change the Java thread that owns the call.
2. With **supplyAsync**, the **Lookup on another thread** runs on a different worker. Passing the SKU into the lambda sends the SKU, not the caller’s thread-bound state.
3. The **Request thread calls join** independently of when the worker starts. It waits only if the future is incomplete. You have added a handoff without making the response independent of the lookup.

A Spring-managed imperative transaction can bind resources to the calling thread. Moving work to another thread does not move that transaction with it. Prefer the direct call for work that belongs to the request. If work genuinely belongs on a separate executor, choose that executor deliberately, pass the input the work needs, and give it its own transaction boundary if it needs one.

**Key points**
- More virtual threads do not make CPU-bound work cheaper.
- A Boot-managed executor and an executor created in application code are separate choices.
- Remounting preserves thread ownership; submitting to another executor changes it.

## Putting It All Together

Run the service against a warehouse you can slow down on purpose. The following standalone JDK HTTP server lets multiple callers wait at the same time, so the test exercises the application’s four permits rather than an accidental single-thread limit in the stub. Save it as `demo/com/example/availability/WarehouseStub.java`.

```java
package com.example.availability;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

public final class WarehouseStub {

    public static void main(String[] args) throws IOException, InterruptedException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 9090), 0);
        server.createContext("/stock/", WarehouseStub::serve);

        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            server.setExecutor(executor);
            server.start();
            try {
                new CountDownLatch(1).await();
            } finally {
                server.stop(0);
            }
        }
    }

    private static void serve(HttpExchange exchange) throws IOException {
        try {
            try {
                Thread.sleep(Duration.ofSeconds(3)); // Keep each lookup in flight long enough to observe.
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                exchange.sendResponseHeaders(503, -1);
                return;
            }

            byte[] body = "17".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        } finally {
            exchange.close();
        }
    }
}
```

Start the stub in one terminal and the Boot application in another, using Java 25 for both:

```bash
java --add-modules jdk.httpserver demo/com/example/availability/WarehouseStub.java
```

```bash
mvn package
java -jar target/availability-0.0.1-SNAPSHOT.jar
```

Check one request first. It should return `17` after the stub’s deliberate wait. Then start a burst without client-side retries:

```bash
curl --silent --show-error http://127.0.0.1:8080/availability/sku-42
printf '\n'

for request in {1..12}; do
    curl --silent --show-error --output /dev/null \
        --write-out "request ${request}: %{http_code}\n" \
        http://127.0.0.1:8080/availability/sku-42 &
done
wait
```

```mermaid
flowchart LR
    B["Curl burst"] --> G["Four permits"]
    G -->|Permit acquired| W["Three-second warehouse"]
    W -->|Stock count read successfully| L["Permit released"]
    L --> S["200 response"]
    G -->|No permit| X["503 response"]
```
1. The **Curl burst** sends overlapping requests to the service, each of which tries to acquire one of the **Four permits**.
2. On **Permit acquired**, the request reaches the **Three-second warehouse**. Once `WarehouseClient` reads the count successfully, it releases the permit in `finally` before returning the count to the controller. MVC then writes the **200 response**.
3. On **No permit**, the request gets a **503 response** without waiting for the warehouse. The order and exact mix depend on arrival timing; a late request may acquire a permit after an earlier one finishes.

Now run the same burst with virtual threads disabled by passing `--spring.threads.virtual.enabled=false` to the same JAR. The four-call limit remains in force in both runs. The stub demonstrates the rejection policy and gives you time to inspect a waiting request; it does not establish a throughput improvement. For that, compare runs at representative traffic levels with the same dependency capacity and timeout policies. Look for more successful work without worse tail latency or new pressure on the warehouse.

**Key points**
- Verify the Java thread type and the downstream admission behavior separately.
- Keep dependency limits fixed when comparing platform and virtual threads.
- Judge the change by successful responses and downstream health, not by the number of threads you can create.
