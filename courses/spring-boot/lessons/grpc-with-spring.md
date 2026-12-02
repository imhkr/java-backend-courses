# gRPC with Spring

Checkout needs to know how many blue mugs are available before it shows a delivery estimate. It calls Inventory over HTTP and reads a JSON field called `availableUnits`. When Inventory renames that field, both applications still compile. Checkout discovers the mismatch only after deployment.

You could keep the HTTP API and add a contract test. But these two services are maintained together, and their developers want the Java compiler to catch a caller that still uses the old field name. They also want the same contract to work when a service is written in another language.

The teams move the request and reply definitions into a shared schema. Their builds generate Java types from it. Checkout now calls a generated client method, and Inventory implements the corresponding server method. A field rename can break a Java build even when the old and new messages remain compatible on the network.

The new contract solves only part of the problem. Checkout still needs to know how long to wait, whether zero means out of stock, and whether a failed call means Inventory never saw it. Those decisions belong to the API and its callers, not to the code generator.

**gRPC is a framework for remote procedure calls that uses a service contract to generate client and server bindings and carries calls and their outcomes over HTTP/2.**

## Start with the Contract

A remote procedure call, or RPC, asks another process to run an operation. A *unary* RPC takes one request and returns one response on success. `GetAvailability` is unary: Checkout sends one stock-keeping unit, or SKU, and Inventory returns an advisory stock count. It does not hold those units for Checkout.

Protocol Buffers, or Protobuf, is the schema language and binary message format used in this example. A `.proto` file describes the service, its operations, and the fields in each message. The build generates message classes and *bindings*: the Java code that connects those classes to the gRPC runtime. The client binding is called a *stub*.

```mermaid
flowchart LR
    P["inventory.proto"] --> G["Generated Java"]
    G --> C["Checkout stub"]
    G --> S["Inventory service base"]
    C --> W["gRPC call"]
    W --> S
```
1. `inventory.proto` produces `Generated Java` so both applications use the same message and operation definitions.
2. `Generated Java` gives Checkout a `Checkout stub`, which turns a Java method invocation into a remote call.
3. `Generated Java` gives Inventory an `Inventory service base`, which connects incoming calls to its Java implementation.
4. The `Checkout stub` starts a `gRPC call` using the operation and request types in the contract.
5. The `gRPC call` reaches the implementation attached to the `Inventory service base`. The generated binding handles dispatch, not stock lookup.

Save the contract as `src/main/proto/inventory.proto`:

```proto
syntax = "proto3";

package inventory.v1;

option java_package = "com.example.inventory.proto";
option java_multiple_files = true;

service Inventory {
  rpc GetAvailability(GetAvailabilityRequest) returns (GetAvailabilityResponse);
}

message GetAvailabilityRequest {
  string sku = 1;
}

message GetAvailabilityResponse {
  int32 available_units = 1;
}
```

`inventory.v1` is the Protobuf namespace. Together with the service and operation names, it gives the RPC its network path: `/inventory.v1.Inventory/GetAvailability`. `java_package` controls where the generated Java types live; it does not change that path.

The number after each field is its *tag*, the numeric identifier carried in the binary message. `sku` and `available_units` can both use tag `1` because they belong to different messages. Keep tags stable when you evolve a message. If you remove a field, reserve its old number and name so a later edit cannot accidentally reuse them. Renaming a field without changing its number or type can preserve binary compatibility while breaking generated Java callers or clients that use the JSON mapping. Check those kinds of compatibility separately.

Define the outcomes before writing the handler. A known SKU with no stock returns a successful response with `available_units` equal to zero. A blank SKU gets `INVALID_ARGUMENT`. A well-formed SKU that Inventory does not know gets `NOT_FOUND`. These are gRPC *statuses*: standardized outcomes that a caller can inspect without parsing an error message.

**Key points**
- A unary RPC returns one response on success; failure is a status, not a substitute response.
- Protobuf tags identify fields on the network; generated names identify them in Java.
- Zero available units, an unknown SKU, and an invalid request are three distinct outcomes.

## Run the Service in Spring

For this lesson, Spring Boot creates the application beans and controls startup and shutdown. gRPC Java owns a separate Netty network listener. This explicit wiring makes it easy to see where Spring stops and gRPC starts. No servlet container or MVC controller is needed.

```mermaid
flowchart LR
    B["Spring beans"] --> S["Lifecycle start"]
    S --> R["Service registry"]
    R --> L["Loopback listener"]
    L --> D["Call dispatch"]
```
1. `Spring beans` include the stock catalog, the Inventory handler, and the lifecycle bean. Spring resolves their constructor dependencies before starting the listener.
2. `Lifecycle start` builds the gRPC server using the Inventory service implementation Spring supplied.
3. The `Service registry` gives gRPC a way to find the handler for each operation before the server accepts traffic.
4. The `Loopback listener` accepts connections on `127.0.0.1`, so this plaintext example is reachable only from the same host.
5. `Call dispatch` uses the registered handler when a request arrives. Starting the listener does not run a stock lookup.

The `pom.xml` uses two generators. `protoc`, the Protobuf compiler, generates message classes. `protoc-gen-grpc-java` generates the stub and service base. The operating-system extension selects the native generator binaries for the build machine. The example pins the gRPC and Protobuf versions so the compiler, generated sources, and runtime dependencies are reproducible.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>inventory-grpc</artifactId>
  <version>0.0.1-SNAPSHOT</version>

  <properties>
    <spring-boot.version>4.2.0</spring-boot.version>
    <grpc.version>1.77.0</grpc.version>
    <protobuf.version>3.25.8</protobuf.version>
    <maven.compiler.release>25</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>

  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>io.grpc</groupId>
        <artifactId>grpc-bom</artifactId>
        <version>${grpc.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
      <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-dependencies</artifactId>
        <version>${spring-boot.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>

  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter</artifactId>
    </dependency>
    <dependency>
      <groupId>io.grpc</groupId>
      <artifactId>grpc-netty-shaded</artifactId>
    </dependency>
    <dependency>
      <groupId>io.grpc</groupId>
      <artifactId>grpc-protobuf</artifactId>
    </dependency>
    <dependency>
      <groupId>io.grpc</groupId>
      <artifactId>grpc-stub</artifactId>
    </dependency>
    <dependency>
      <groupId>com.google.protobuf</groupId>
      <artifactId>protobuf-java</artifactId>
      <version>${protobuf.version}</version>
    </dependency>
  </dependencies>

  <build>
    <extensions>
      <extension>
        <groupId>kr.motd.maven</groupId>
        <artifactId>os-maven-plugin</artifactId>
        <version>1.7.1</version>
      </extension>
    </extensions>
    <plugins>
      <plugin>
        <groupId>org.xolstice.maven.plugins</groupId>
        <artifactId>protobuf-maven-plugin</artifactId>
        <version>0.6.1</version>
        <configuration>
          <protocArtifact>com.google.protobuf:protoc:${protobuf.version}:exe:${os.detected.classifier}</protocArtifact>
          <pluginId>grpc-java</pluginId>
          <pluginArtifact>io.grpc:protoc-gen-grpc-java:${grpc.version}:exe:${os.detected.classifier}</pluginArtifact>
          <pluginParameter>@generated=omit</pluginParameter>
        </configuration>
        <executions>
          <execution>
            <goals>
              <goal>compile</goal>
              <goal>compile-custom</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <version>${spring-boot.version}</version>
        <configuration>
          <mainClass>com.example.inventory.InventoryApplication</mainClass>
        </configuration>
        <executions>
          <execution>
            <goals>
              <goal>repackage</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
```

Put the handwritten Java files in `src/main/java/com/example/inventory`. Listings that refer directly to generated classes omit the package declaration; add `package com.example.inventory;` above their imports when assembling the project. The generator option `@generated=omit` leaves the legacy generated annotation out of the service binding.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

Save this configuration in `src/main/resources/application.yml`. `keep-alive` keeps the non-web application running after the main method returns. `inventory.grpc.port` is an application property consumed by the lifecycle bean, not a Boot gRPC setting.

```yaml
spring:
  main:
    web-application-type: none
    keep-alive: true

inventory:
  grpc:
    port: 9090
```

The catalog owns the stock data. It uses a fixed map for the example, so concurrent reads do not need application-level locking. It returns an `OptionalInt` to distinguish a missing entry from a count of zero.

```java
package com.example.inventory;

import java.util.Map;
import java.util.OptionalInt;
import org.springframework.stereotype.Component;

@Component
public final class StockCatalog {
    private final Map<String, Integer> stock = Map.of("MUG-BLUE", 12, "MUG-RED", 0);

    public OptionalInt availableUnits(String sku) {
        Integer units = stock.get(sku);
        return units == null ? OptionalInt.empty() : OptionalInt.of(units);
    }
}
```

The generated base implements `BindableService`, the gRPC interface for a service that can be registered with a server. The handler overrides `getAvailability`. Its `StreamObserver` is the callback interface for sending a response or ending the call. On success, send one value and then complete. On failure, report the error and return; do not complete the call again.

```java
import com.example.inventory.proto.GetAvailabilityRequest;
import com.example.inventory.proto.GetAvailabilityResponse;
import com.example.inventory.proto.InventoryGrpc;
import io.grpc.Status;
import io.grpc.stub.StreamObserver;
import java.util.OptionalInt;
import org.springframework.stereotype.Component;

@Component
public final class InventoryGrpcService extends InventoryGrpc.InventoryImplBase {
    private final StockCatalog catalog;

    public InventoryGrpcService(StockCatalog catalog) {
        this.catalog = catalog;
    }

    @Override
    public void getAvailability(
            GetAvailabilityRequest request,
            StreamObserver<GetAvailabilityResponse> response) {
        if (request.getSku().isBlank()) {
            response.onError(Status.INVALID_ARGUMENT
                    .withDescription("sku must not be blank").asRuntimeException());
            return;
        }

        OptionalInt units = catalog.availableUnits(request.getSku());
        if (units.isEmpty()) {
            response.onError(Status.NOT_FOUND
                    .withDescription("unknown sku").asRuntimeException());
            return;
        }

        response.onNext(GetAvailabilityResponse.newBuilder()
                .setAvailableUnits(units.getAsInt())
                .build());
        response.onCompleted();
    }
}
```

`SmartLifecycle` is Spring’s interface for beans that start and stop with the application context. The lifecycle bean declares its dependency on the generated `InventoryGrpc.InventoryImplBase` type. Spring injects the `InventoryGrpcService` bean that extends it, and the lifecycle bean registers that service before starting the listener. At shutdown, it first allows active calls to finish. After five seconds it requests cancellation of any calls still running. That limit bounds the graceful wait; it does not make application code that ignores cancellation stop instantly.

```java
import com.example.inventory.proto.InventoryGrpc;
import io.grpc.Server;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.concurrent.TimeUnit;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

@Component
public final class GrpcServerLifecycle implements SmartLifecycle {
    private final int port;
    private final InventoryGrpc.InventoryImplBase service;
    private volatile Server server;

    public GrpcServerLifecycle(
            @Value("${inventory.grpc.port}") int port,
            InventoryGrpc.InventoryImplBase service) {
        this.port = port;
        this.service = service;
    }

    @Override
    public synchronized void start() {
        if (server != null) {
            return;
        }

        NettyServerBuilder builder = NettyServerBuilder
                .forAddress(new InetSocketAddress("127.0.0.1", port))
                .maxInboundMessageSize(64 * 1024);
        builder.addService(service);

        Server candidate = builder.build();
        try {
            server = candidate.start(); // Bind the listener after bean construction.
        } catch (IOException failure) {
            candidate.shutdownNow();
            throw new IllegalStateException("Cannot bind gRPC port " + port, failure);
        }
    }

    @Override
    public synchronized void stop() {
        Server running = server;
        if (running == null) {
            return;
        }

        running.shutdown();
        try {
            if (!running.awaitTermination(5, TimeUnit.SECONDS)) {
                running.shutdownNow();
            }
        } catch (InterruptedException interrupted) {
            running.shutdownNow();
            Thread.currentThread().interrupt();
        } finally {
            server = null;
        }
    }

    @Override
    public boolean isRunning() {
        return server != null;
    }
}
```

**Key points**
- Generate messages and service bindings before Java compilation.
- Keep business lookup logic separate from the code that translates it into gRPC outcomes.
- Build and register services before binding the port; give in-flight calls a bounded shutdown window.

## Under the Hood

At startup, Boot’s non-web application context creates the singleton beans. During `AbstractApplicationContext.finishRefresh()`, Spring’s `DefaultLifecycleProcessor` starts the automatically started `SmartLifecycle` bean. This is where the sample crosses from Spring into gRPC. Registering a `BindableService` calls its generated `bindService()` method, which supplies the method descriptors and handlers. A `MethodDescriptor` identifies one RPC and supplies the code that converts its request and response between Java objects and bytes.

When `builder.build()` creates the server, gRPC has the information it needs to build a registry keyed by full method name. There is no per-request scan of Spring beans. `Server.start()` binds the listener; only then can a client connect. A failure to bind the port is a startup failure, not a request failure.

```mermaid
sequenceDiagram
    participant Co as Checkout
    participant St as Stub
    participant Ch as Channel
    participant Sv as Server
    participant In as Inventory
    participant Cl as Blocking unary helper
    Co->>St: Call getAvailability
    St->>Cl: Delegate to ClientCalls.blockingUnaryCall
    Cl->>Ch: Create ClientCall, start it, send request, and half-close
    alt Request reaches the handler
        Ch->>Sv: Send HTTP/2 headers and request DATA
        Sv->>In: Dispatch decoded request after client half-close
        alt Successful lookup
            In-->>Sv: Supply reply and complete
            Sv-->>Ch: Send reply and final gRPC OK status
        else Application error
            In-->>Sv: Report error
            Sv-->>Ch: Send final gRPC error status without a reply
        end
    else Call fails before dispatch
        Note over Cl,Sv: The call can fail without reaching Inventory
    end
    Ch-->>Cl: Deliver message if present and final client status
    Cl-->>St: Return response or throw
    St-->>Co: Return response or propagate exception
```
1. `Checkout` invokes `getAvailability` on the generated blocking `Stub`. The blocking API keeps the calling thread waiting until the call completes or fails. It does not turn the remote method into a local one.
2. The `Stub` passes the method descriptor, request, and call options to `ClientCalls.blockingUnaryCall`. This starts a `ClientCall` through the `Channel`, the client’s reusable abstraction for reaching Inventory. If there is no usable connection yet, the first call can pay for establishing one.
3. If the call is sent, it uses its own HTTP/2 stream on the selected connection. Headers identify it as a gRPC request and carry the method path. If the client set a deadline, gRPC can send the remaining time as `grpc-timeout`. The serialized request is prefixed with a one-byte compression flag and a four-byte message length. HTTP/2 DATA frames carry those bytes; their boundaries need not match the gRPC message boundary.
4. The `Server` receives the stream through Netty. Netty’s *event loops*, threads that handle network events for many connections, move bytes. gRPC’s `ServerImpl` dispatches call processing on an application executor in this configuration. It looks up the full method name, and the registered binding decodes the message. The unary handler invokes `Inventory` once it has the request and the client has finished sending it.
5. `Inventory` reads the catalog and calls its `StreamObserver`. `onNext` supplies the reply and `onCompleted` ends the call successfully. `onError` ends it with a failure status and no stock reply.
6. The `Server` serializes a successful reply and sends the final gRPC status in HTTP/2 *trailers*, headers that close the stream. An early failure can send the status without a response message. Checking the HTTP status alone does not tell you whether the RPC succeeded.
7. The `Channel` delivers the decoded message, if present, and final status to the call logic used by the `Stub`. Multiple calls can share an HTTP/2 connection because each stream has its own identifier and outcome.
8. The `Stub` returns the response to `Checkout` on success or throws `StatusRuntimeException` on a failed call. Checkout can inspect the status code without depending on the server’s description text.

Thread ownership matters when you replace the map with a database. A slow query occupies a server application thread while the blocking stub also keeps a Checkout thread waiting. Netty can still handle sockets, but moving bytes faster does not free either thread or create database capacity.

### See It Yourself

After starting Inventory, use `grpcurl`, a command-line gRPC client. Providing the `.proto` file lets the client encode the request without *server reflection*, an optional service for discovering contracts at runtime.

```bash
grpcurl -plaintext -max-time 5 \
  -import-path src/main/proto -proto inventory.proto \
  -d '{"sku":"MUG-BLUE"}' \
  127.0.0.1:9090 inventory.v1.Inventory/GetAvailability
```

Set one breakpoint in `GrpcServerLifecycle.start()` and another in `InventoryGrpcService.getAvailability()`. The first runs during context refresh, before you issue the command. At the second, inspect `request.getSku()`, the current thread, and `io.grpc.Context.current().getDeadline()`. If you leave execution paused longer than the caller’s budget, the caller can time out even though the handler is still paused.

**Key points**
- Spring starts the listener; gRPC selects a generated handler for each call.
- Netty handles network I/O, while an application executor runs the service handler.
- The final gRPC status, not the HTTP status alone, determines success.

## Make Calls Safe Under Load

The two easiest mistakes are creating a channel for each lookup and sending calls without a deadline. A channel can reuse connections across calls. A *deadline* limits how long a call may run from the caller’s point of view. You need both: reuse avoids repeated connection setup, and the deadline bounds how long Checkout waits when Inventory gets slow.

```mermaid
flowchart LR
    C["Checkout lookup"] --> D["Per-call deadline"]
    D --> H["Shared channel"]
    H --> I["Inventory call"]
    D --> E["Deadline expires"]
    E --> S["Caller stops waiting"]
```
1. A `Checkout lookup` starts with the time remaining in the caller’s own request budget.
2. The `Per-call deadline` puts a limit on this RPC before the `Shared channel` sends it, so waiting for a connection can consume the same budget.
3. The `Shared channel` starts the `Inventory call`, reusing a connection when one is available.
4. If the `Deadline expires` before completion, the call fails from Checkout’s perspective.
5. The `Caller stops waiting`, and gRPC signals cancellation. Inventory code may still be unwinding or waiting on a dependency that does not observe cancellation.

This client closes its channel, but it closes it at the wrong scope. A burst of lookups can create a burst of connections. Worse, an open connection to a stalled server does not give this call a useful upper bound.

```java
import com.example.inventory.proto.GetAvailabilityRequest;
import com.example.inventory.proto.InventoryGrpc;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;

public final class PerLookupInventoryClient {
    public int availableUnits(String sku) {
        ManagedChannel channel = ManagedChannelBuilder.forAddress("127.0.0.1", 9090)
                .usePlaintext()
                .build(); // A new channel for every lookup.
        try {
            return InventoryGrpc.newBlockingStub(channel)
                    .getAvailability(GetAvailabilityRequest.newBuilder().setSku(sku).build())
                    .getAvailableUnits(); // No per-call deadline.
        } finally {
            channel.shutdownNow();
        }
    }
}
```

Instead, give the calling process ownership of a long-lived channel. Inject it into the client and derive a fresh stub with a deadline immediately before each call. The base stub is reusable; `withDeadlineAfter` returns a new stub with the call option. Do not store that derived stub in a singleton: future calls would inherit a deadline that is already counting down.

```java
import com.example.inventory.proto.GetAvailabilityRequest;
import com.example.inventory.proto.InventoryGrpc;
import io.grpc.Channel;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import java.util.concurrent.TimeUnit;

public final class InventoryClient {
    private final InventoryGrpc.InventoryBlockingStub stub;

    public InventoryClient(Channel channel) {
        this.stub = InventoryGrpc.newBlockingStub(channel);
    }

    public int availableUnits(String sku) {
        GetAvailabilityRequest request = GetAvailabilityRequest.newBuilder()
                .setSku(sku)
                .build();

        return stub.withDeadlineAfter(250, TimeUnit.MILLISECONDS) // Fresh call budget.
                .getAvailability(request)
                .getAvailableUnits();
    }

    public static void main(String[] args) throws InterruptedException {
        ManagedChannel channel = ManagedChannelBuilder.forAddress("127.0.0.1", 9090)
                .usePlaintext()
                .build();

        try {
            InventoryClient inventory = new InventoryClient(channel);
            System.out.println(inventory.availableUnits("MUG-BLUE"));
            System.out.println(inventory.availableUnits("MUG-RED"));
        } finally {
            channel.shutdown();
            try {
                if (!channel.awaitTermination(5, TimeUnit.SECONDS)) {
                    channel.shutdownNow();
                }
            } catch (InterruptedException interrupted) {
                channel.shutdownNow();
                throw interrupted;
            }
        }
    }
}
```

The `250` milliseconds are an example budget, not a service target. If Checkout has 300 milliseconds left before it must answer, spending at most 250 on Inventory leaves 50 for its own work. If Checkout has only 80 milliseconds left, the Inventory call must get less than 80. A deadline is not permission to start work that cannot plausibly finish in the remaining time.

Treat `DEADLINE_EXCEEDED` as “no successful reply in time,” not “the server did nothing.” Retrying a stock read can be reasonable when time remains, but it creates more work precisely when Inventory may already be overloaded. A retry must share the original budget. Never turn `UNAVAILABLE` or `DEADLINE_EXCEEDED` into zero stock: that converts an operational failure into a false business answer.

The example caps each inbound message at 64 KiB. That bounds one message, not the number of calls, the executor’s backlog, or the number of database queries your process can support. If Inventory has a 20-connection database pool, a burst of 200 lookups cannot all query at once. Set an admission limit based on what the service and database can finish within the budget. Watch active calls, latency, and status counts together; a growing deadline-failure rate can be a sign of queueing rather than slower queries.

Plaintext is for the loopback demonstration. Across hosts, use TLS and verify that the route supports gRPC over HTTP/2, including trailers. Exercise the route through the real proxy or load balancer: a successful connection to a developer’s loopback port does not prove that production forwards the final status correctly.

**Key points**
- Reuse the channel, but set a fresh deadline for each call.
- A timed-out caller cannot infer whether the server executed the operation.
- Limit concurrent work as well as message size; they protect different resources.
- Verify gRPC status delivery through the production network path.

## What gRPC Is NOT

```mermaid
flowchart LR
    Q["Caller needs"] --> S["Stock snapshot"]
    S --> G["GetAvailability"]
    Q --> B["Browser-facing API"]
    Q --> D["Durable handoff"]
    Q --> R["Stock reservation"]
```
1. Start with `Caller needs`. If the caller wants a `Stock snapshot`, it needs a count that describes one lookup, not a guarantee about the next order.
2. `GetAvailability` returns that snapshot. Its successful status tells the caller the lookup completed.
3. A `Browser-facing API` may need ordinary HTTP and JSON or an explicit gRPC-compatible bridge. The sample listener is not automatically that API.
4. A `Durable handoff` needs a system that persists work independently of the caller’s connection. The sample RPC does not do that.
5. A `Stock reservation` needs a different operation that changes Inventory’s state and defines what happens if the caller repeats the request.

### Not a REST controller

The `InventoryGrpcService` is a Spring bean, but Spring MVC does not dispatch its calls. A servlet `SecurityFilterChain` therefore does not protect this separate Netty listener. If Inventory needs authentication, configure it on the gRPC path, for example with a *server interceptor*: gRPC code that runs around the handler.

If most callers are browsers or outside teams that already work comfortably with JSON, an HTTP API may cost less to adopt. The generated bindings are valuable when caller and server can share a contract and the network path supports the protocol. They are not a reason to replace every HTTP endpoint.

### Not a durable queue

gRPC can also carry *streams*, sequences of messages sent during a single call. A stream can deliver stock updates while a connection is open, but it does not persist them for a disconnected consumer. If fulfillment must pick up an order after either process restarts, use a durable handoff rather than relying on a long-lived connection.

A stream also retains state on both ends for longer than a unary call. If the application buffers updates faster than the peer consumes them, network flow control does not bound the application’s own queue for it.

### Not a stock reservation

Two callers can each read `12` available units and both decide to buy eight. Both reads can be correct; the decision to reserve stock still needs its own state change with concurrency rules.

For a reservation RPC, define what happens if the server commits the reservation but the response is lost. One common contract uses a caller-supplied operation identifier and returns the recorded result if the same operation is repeated. A generated stub alone cannot prevent duplicate reservations.

**Key points**
- Calls to this separately bound Netty gRPC listener do not pass through the servlet filter chain, even though its service is a Spring bean.
- A live stream is not persistent work storage.
- A successful read is not a promise that a later write will succeed.

## Putting It All Together

Verify the path in the same order that failures become visible: generation, startup, successful calls, application errors, and transport errors. If you test only `MUG-BLUE`, you prove that a response crossed the wire, but not that Checkout can tell an empty shelf from an unreachable service.

```mermaid
flowchart LR
    C["Compile contract"] --> S["Start Inventory"]
    S --> K["Check known SKUs"]
    K --> E["Check request errors"]
    E --> F["Check stopped server"]
```
1. `Compile contract` generates the Protobuf messages and gRPC bindings, then compiles the handwritten Java against them.
2. `Start Inventory` verifies that Spring supplies the service beans and that gRPC can bind the configured listener.
3. `Check known SKUs` exercises both a positive count and a valid count of zero.
4. `Check request errors` verifies that blank input and missing stock records produce different statuses.
5. `Check stopped server` verifies that a connectivity failure is not interpreted as a business answer.

With Java 25 and Maven installed, build and start Inventory:

```bash
mvn package
java -jar target/inventory-grpc-0.0.1-SNAPSHOT.jar
```

From another terminal, run the Java caller. Both lookups use the same channel. The application prints `12` for `MUG-BLUE` and `0` for `MUG-RED`.

```bash
mvn compile org.codehaus.mojo:exec-maven-plugin:3.5.0:java \
  -Dexec.mainClass=com.example.inventory.InventoryClient
```

Use `grpcurl` to verify the two request failures. `{}` leaves `sku` at its Protobuf default, an empty string, so it should yield `INVALID_ARGUMENT`. `MUG-GREEN` is nonblank but absent from the catalog, so it should yield `NOT_FOUND`.

```bash
grpcurl -plaintext -max-time 5 \
  -import-path src/main/proto -proto inventory.proto \
  -d '{}' \
  127.0.0.1:9090 inventory.v1.Inventory/GetAvailability

grpcurl -plaintext -max-time 5 \
  -import-path src/main/proto -proto inventory.proto \
  -d '{"sku":"MUG-GREEN"}' \
  127.0.0.1:9090 inventory.v1.Inventory/GetAvailability
```

Stop Inventory and rerun the Java caller. It should fail the call, not return a count. That is the distinction to preserve when Checkout adds a fallback: “availability temporarily unknown” and “out of stock” tell the customer different things.

**Key points**
- Verify the generated contract and bound listener before debugging business logic.
- Test a positive count, a zero count, invalid input, a missing SKU, and a stopped server.
- Preserve the difference between a business outcome and a failed remote call.
