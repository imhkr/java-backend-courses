# Load Balancers

At 9 a.m., a ticket shop opens sales for a concert. The Java application runs on one machine, and every request goes to that machine. Within minutes, even customers who only want to check the event details are waiting behind checkout requests.

The team starts two more copies of the application. Each copy is a **replica**: a separate running instance that can handle the same kinds of requests. But the shop still has one public address, and that address still sends every customer to the original replica. Starting more copies has added capacity without giving customers a way to use it.

The team puts HAProxy at the public address. HAProxy is a network component that accepts traffic and forwards it to other servers. Now the first request can go to `app1`, the next to `app2`, and the next to `app3`. Customers keep using the same URL.

During the next release, `app2` starts responding to network connections before it is ready to handle orders. The team adds a **readiness check**, a request that asks whether a replica should receive new traffic. HAProxy stops choosing `app2` when that check fails and puts it back into rotation after it recovers.

The shop can now add capacity and take a replica out of service without changing its public address. It still needs to decide what happens to requests already in progress, where customer state lives, and whether the public entry point itself can fail.

**A load balancer is a network component that presents one entry point and distributes incoming work across eligible destinations.**

## One Address, Several Destinations

The application replicas behind the entry point are called **backends**. The balancer's **selection policy** decides which eligible backend gets a new unit of work. For the shop, the simplest policy is **round robin**: rotate through the available backends. With three equally weighted replicas and a steady pool, the sequence is `app1`, `app2`, `app3`, then `app1` again.

The word *work* matters. One balancer might distribute network connections; another might distribute individual HTTP requests. A **Layer 4 balancer** routes transport connections, such as TCP connections, without needing to interpret HTTP. Once it picks a destination for a TCP connection, that connection stays with the destination. If a client sends a hundred HTTP requests through that one connection, the balancer does not get a hundred opportunities to choose again.

A **Layer 7 balancer** understands an application protocol such as HTTP. It can choose a backend for each request and use information like the host or path when making that choice. If the client uses HTTPS, the balancer must be able to read the decrypted HTTP to make those decisions. **TLS termination** means the encrypted client connection ends at the balancer; the connection from the balancer to the backend is separate and can also use TLS. The local lab uses plain HTTP on both sides.

```mermaid
flowchart LR
    C["Client"] --> E["Public entry"]
    E --> P["Selection policy"]
    P -->|first request| A["app1"]
    P -->|second request| B["app2"]
    P -->|third request| D["app3"]
```
1. **Client** sends each request to **Public entry**. It does not need the names or addresses of the replicas.
2. **Public entry** accepts the requests and passes each one to **Selection policy**. In this example, the work being assigned is an HTTP request.
3. **Selection policy** sends the first request to **app1**, the second to **app2**, and the third to **app3**, assuming all three are eligible and no other requests arrive between them.

Round robin evens out request counts, not work. A request that returns one event title and a request that generates a sales report each count as one turn. A **least-connections** policy instead favors backends with fewer active connections. That can help when connections have variable lifetimes and their count reflects backend load. It is less useful when the real work continues after a response or when one connection carries many requests at once.

Start with round robin for similar replicas handling similar work. Change the policy when you can name the imbalance you want to fix and measure whether the new policy fixes it. If one Java process spends its time waiting for the database, a different selection policy may change which process waits without improving checkout capacity.

**Key points**
- A public address stays stable while the backend pool changes.
- Layer 4 balances connections; an HTTP-aware Layer 7 balancer can balance requests.
- Round robin balances turns, not CPU time, response time, or database work.

## Build a Three-Replica Lab

The lab runs three copies of a Spring Boot application behind an HAProxy container. `GET /whoami` returns the replica's name so you can see where each request lands. `GET /health/ready` is a separate endpoint for the balancer. It reads a local marker so you can remove one replica from rotation without stopping its Java process.

Use this `pom.xml` to build the app with the course's Java and Spring Boot versions. The Boot plugin packages the application as an executable JAR, a Java archive that includes the dependencies needed to run it.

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
    <artifactId>ticket-shop</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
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

Put the application in `src/main/java/com/example/balancing/TicketShopApplication.java` and the controller in `src/main/java/com/example/balancing/ReplicaController.java`.

```java
package com.example.balancing;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class TicketShopApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(TicketShopApplication.class, arguments);
    }
}
```

```java
package com.example.balancing;

import java.nio.file.Files;
import java.nio.file.Path;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ReplicaController {

    private final String replicaName;
    private final Path readinessFile;

    public ReplicaController(
            @Value("${lab.replica-name}") String replicaName,
            @Value("${lab.readiness-file}") String readinessFile) {
        this.replicaName = replicaName;
        this.readinessFile = Path.of(readinessFile);
    }

    @GetMapping("/whoami")
    public String whoAmI() {
        return replicaName + "\n";
    }

    @GetMapping("/health/ready")
    public ResponseEntity<Void> ready() {
        // Removing this marker withdraws the replica without stopping Java.
        if (!Files.isRegularFile(readinessFile)) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        }
        return ResponseEntity.ok().build();
    }
}
```

Set the port and the lab defaults in `src/main/resources/application.yml`. Compose supplies a different `REPLICA_NAME` to each container.

```yaml
server:
  port: 8080

lab:
  replica-name: "${REPLICA_NAME:local}"
  readiness-file: "/app/ready"
```

The `Dockerfile` copies the JAR built by Maven and creates the marker. The marker is a lab control, not a claim that an empty file can tell whether a real checkout system is ready.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/ticket-shop-1.0.0.jar app.jar
RUN touch /app/ready
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

In `haproxy.cfg`, the **frontend** named `public_http` accepts requests. The **backend** named `ticket_pool` groups the three destinations with their selection policy and readiness check. Each replica must return HTTP `200` from `/health/ready` to pass the check. The `fall` and `rise` settings determine how many consecutive failures or successes change a server's health status.

```text
global
    log stdout format raw local0

defaults
    mode http
    log global
    option httplog
    timeout connect 2s
    timeout client 15s
    timeout server 10s
    timeout check 1s

frontend public_http
    bind :8080
    default_backend ticket_pool

backend ticket_pool
    balance roundrobin
    option httpchk GET /health/ready
    http-check expect status 200
    default-server inter 2s fall 2 rise 2
    server app1 app1:8080 check
    server app2 app2:8080 check
    server app3 app3:8080 check
```

`compose.yaml` connects the four containers on a shared network, where service names such as `app1` resolve to container addresses. Only HAProxy gets a port published on the host. Binding the host side to `127.0.0.1` keeps this lab entry point local to your machine.

```yaml
services:
  app1:
    image: ticket-shop:lab
    build: .
    environment:
      REPLICA_NAME: "app1"

  app2:
    image: ticket-shop:lab
    environment:
      REPLICA_NAME: "app2"

  app3:
    image: ticket-shop:lab
    environment:
      REPLICA_NAME: "app3"

  balancer:
    image: haproxy:3.0
    depends_on:
      - app1
      - app2
      - app3
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - "./haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro"
```

Build the image before starting the stack so all three app services can use the same local tag. `depends_on` gives Compose a startup order here; it does not wait for Spring MVC to answer requests.

```bash
mvn clean package
docker compose build app1
docker compose up -d

curl -fsS --retry 10 --retry-delay 1 --retry-connrefused \
  http://127.0.0.1:8080/whoami
```

```mermaid
flowchart TD
    C["Host curl"] --> F["public_http"]
    F --> B["ticket_pool"]
    B --> A["Selected replica"]
    A --> W["whoami handler"]
    H["Health checker"] -->|probe each replica directly| R["Readiness handler"]
    R -->|HTTP status| H
    H -->|update eligibility after fall or rise threshold| B
```
1. **Host curl** connects to `127.0.0.1:8080`, which Compose publishes to **public_http** in the HAProxy container.
2. **public_http** sends the request to **ticket_pool**, the frontend's configured backend.
3. **ticket_pool** applies round robin and sends the request to **Selected replica**, one of the eligible Java containers.
4. **Selected replica** dispatches the request to **whoami handler**, which returns the replica name.
5. **Health checker** independently calls **Readiness handler** on each replica. It does not use the public frontend to choose which replica to check.
6. **Readiness handler** returns a status based on its local marker. The checker applies the failure and recovery thresholds before changing that replica's eligibility in **ticket_pool**.

**Key points**
- Publish the balancer's port; the replicas need only be reachable from it.
- Use a readiness endpoint to test admission to the pool, not just whether a socket accepts connections.
- Use `/whoami` to observe routing and `/health/ready` to change eligibility independently.

## Under the Hood

Follow this line: `curl http://127.0.0.1:8080/whoami`. The listening socket is the operating system's entry point for new connections. HAProxy sets up that listener, the backend list, and the selection policy at startup. At runtime, the current eligibility and round-robin state determine which replica gets the next request. Connection state also changes as traffic flows.

When HAProxy starts, it reads `haproxy.cfg` and builds an in-memory representation of `ticket_pool` and its three server entries before binding the `public_http` listening socket. For the static configuration in this lab, it resolves the backend names at startup. It also schedules a health check for each entry. It does not need to reread the file or start a new process for each request.

Each Java process starts separately. Spring Boot creates embedded Tomcat during the application context's `onRefresh()` but removes its connectors at that stage. A **connector** accepts network traffic and passes requests into Tomcat. Boot starts the web server through `WebServerStartStopLifecycle` during `finishRefresh()`, after the application's eager singletons have been created. That is when the HTTP port opens. The balancer still has to make its own decision about readiness: a listening port does not prove every condition the application cares about has been met.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as HAProxy
    participant T as Tomcat
    participant M as Spring MVC
    participant R as Controller
    C->>H: Connect and send GET
    H->>H: Select eligible server
    H->>T: Open backend TCP connection and forward GET
    T->>M: Dispatch servlet request
    M->>R: Call whoAmI
    R-->>M: Return replica name
    M-->>T: Write HTTP response
    T-->>H: Send status and body
    H-->>C: Forward status and body
```
1. **Client** opens a TCP connection to **HAProxy** and sends `GET /whoami`. The operating system makes the incoming connection and bytes available to HAProxy.
2. **HAProxy** parses the HTTP request, uses **public_http**'s configured default backend **ticket_pool**, and selects a server using the pool's runtime health state and round-robin policy.
3. **HAProxy** opens a separate TCP connection to the selected replica's **Tomcat** and forwards the request. With the default `http-reuse safe` policy, the first request of this fresh HTTP/1.1 session gets its own backend connection. Later requests on a persistent client connection can reuse a suitable one.
4. **Tomcat** reads the HTTP request and dispatches it to **Spring MVC** on a request-processing thread. The client's connection to HAProxy is not the connection Tomcat reads from.
5. **Spring MVC** uses `DispatcherServlet` and the mapping registered for `/whoami` to call `whoAmI()` on **Controller**. That mapping was registered during startup; MVC is not scanning annotations for every request.
6. **Controller** returns the configured replica name as a Java `String`. It does not select a backend, query HAProxy, or discover which other replicas are running.
7. **Spring MVC** writes the response through the servlet response that **Tomcat** supplies. For this method, the string becomes the HTTP response body.
8. **Tomcat** sends the status and body to **HAProxy** on the backend connection.
9. **HAProxy** sends the response to **Client** on the original frontend connection. The client sees one exchange with the public address, even though two connections carry it.

HAProxy uses **event loops**: threads that react when sockets are ready to read or write and when timers expire. A slow backend does not require HAProxy to dedicate a thread to waiting for that one request, though it still holds connection state and may hold buffered data. Inside the Java app, the controller runs synchronously. For a real checkout handler, waiting on a database connection or query delays that request and consumes capacity. Efficient waiting at the balancer does not free capacity in Tomcat or PostgreSQL.

The health checks are separate HTTP exchanges on HAProxy's timers. If `app2` returns `503 Service Unavailable` twice in a row, HAProxy marks the server down for ordinary selection. This changes future assignments; it is not a command to cancel the requests already sent there. The periodic checks continue, and two consecutive successful checks make `app2` eligible again. There is a period between the application becoming unready and the balancer observing enough failures to act.

Connection state and health state can also disagree. A replica might pass a check and fail before the next customer request reaches it. A backend connection that was usable a moment ago might close just as HAProxy tries to send another request. A health check is a recent observation, not a guarantee about the next packet or the outcome of the next order.

### See It Yourself

First, call the public endpoint repeatedly and look at the `public_http` request logs. HAProxy's HTTP log identifies the backend and server that handled a request. Wait until all three replicas are responding successfully to readiness probes and are in rotation. This configuration can initially treat a replica as eligible before its first successful probe. With the lab otherwise idle, expect all three names to appear; don't depend on which name appears first.

```bash
for request in 1 2 3 4 5 6; do
  curl -fsS http://127.0.0.1:8080/whoami
done

docker compose logs --tail=30 balancer
```

Now remove `app2`'s marker without stopping the container. Watch the health transition, then repeat the request loop. After the balancer marks `app2` down, new requests should go only to `app1` and `app3`. Restore the marker, watch for the recovery transition, and repeat the loop again.

```bash
docker compose exec -T app2 rm /app/ready
docker compose logs --tail=20 -f balancer
```

Stop following the logs with Ctrl+C before restoring readiness.

```bash
docker compose exec -T app2 touch /app/ready
docker compose logs --tail=20 -f balancer
```

**Key points**
- HAProxy builds the pool and binds the listener at startup; it updates health and connection state at runtime.
- One proxied HTTP exchange uses separate frontend and backend connections.
- Readiness transitions change new assignments after a delay; they say nothing about whether earlier work finished.

## Design for Failure and Load

A readiness check should answer a narrow question: *Would routing a new request here help?* A local startup step that has not completed is a good reason to say no. Checking only that the process can return a response is too weak; checking every dependency on every probe can be too expensive. **Liveness** asks a different question: whether the process should be restarted. A brief outage in a shared database generally is not fixed by restarting every Java process that depends on it.

This tempting implementation tests only whether the controller can run. If the replica should stop taking traffic, the method still tells HAProxy to keep sending it requests. Do not compile it alongside `ReplicaController` in the lab: both declare the same route.

```java
package com.example.balancing;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AlwaysReadyController {

    @GetMapping("/health/ready")
    public ResponseEntity<Void> ready() {
        return ResponseEntity.ok().build(); // Ignores whether this replica can serve.
    }
}
```

Use the lab's `ReplicaController` instead. It returns `503` when the local admission condition is false, even while `/whoami` works. In production, tie that condition to something that changes whether this replica can serve, such as successful initialization or an explicit decision to stop admitting work. Be careful with shared dependencies: if a slow database makes every readiness probe fail, the entire pool can disappear, taking down routes that don't need the database. Keep checks cheap, and decide explicitly whether a dependency failure should close the whole replica to traffic or affect only the routes that need it.

For a release, prefer **draining**: stop assigning new work to a replica and give requests already accepted time to finish. Stopping the process first reverses that order. HAProxy may still select a server before the checks notice its absence, and a request already executing may lose its response.

```mermaid
flowchart TD
    A["Withdraw replica"] --> B["Confirm no new assignments"]
    B --> C["Wait for in-flight work"]
    C -->|finished| D["Stop process"]
    C -->|deadline reached| E["Record still-in-flight requests"]
    E --> D
```
1. **Withdraw replica** by changing readiness or using the balancer's administrative controls. Keep the process alive for work it has already accepted.
2. **Confirm no new assignments** by checking the balancer's server state. The withdrawal request alone is not proof that the balancer has acted on it.
3. **Wait for in-flight work**, meaning requests the replica has accepted but not finished. Apply a deadline so one slow client or long-lived connection cannot block a release indefinitely.
4. If the work is **finished**, **Stop process**. The ordinary request path has already moved elsewhere.
5. If the **deadline is reached**, **Record still-in-flight requests** and **Stop process** as planned. Use request identifiers and application records to determine which operations completed, especially when a client lost its response.

Here are the two shutdown orders in the lab. Use the second after observing pool state and allowing any accepted work to finish. This sample has no checkout handler or in-flight counter; a production deployment needs an application or balancer signal for that step.

```bash
# Wrong: closes the process before the balancer withdraws it.
# docker compose stop app2

docker compose exec -T app2 rm /app/ready
docker compose logs --tail=20 -f balancer
```

```bash
# Right: run after confirming withdrawal and allowing accepted work to finish.
docker compose stop app2
```

A **timeout** limits how long a participant waits for a particular event. In the sample, `timeout connect` bounds a backend connection attempt. `timeout client` and `timeout server` govern inactivity on their respective sides; they are not a single end-to-end deadline. A response that sends occasional bytes can run longer than a server inactivity timeout. Choose waiting limits together with application and database deadlines. Otherwise, customers can give up while their Java handlers keep executing work that nobody is waiting to receive.

A **retry** sends an operation again after a failure. Retrying a read-only `/whoami` is suitable for the startup command. Retrying `POST /orders` after a lost response is not safe by default: a database commit can succeed before the connection breaks. An **idempotency key** identifies the same logical order attempt across retries. The app needs to store that key and its outcome durably and prevent two replicas from creating orders for the same key. Until that contract exists, don't make a broad proxy retry rule resend checkout requests after an ambiguous failure.

Finally, test loss of capacity, not just loss of reachability. If three replicas share traffic evenly, losing one while demand stays constant moves each survivor from about one third of the traffic to one half. That is 50% more traffic per surviving replica even before retries. Watch request queues, connection errors, backend response times, and per-replica request rates alongside Java request and database-pool usage. If every replica is waiting on the same database, adding more replicas can add database connections without making orders complete faster.

**Key points**
- Readiness governs traffic admission; liveness governs whether a process should be restarted.
- Drain before stopping, and put a deadline on how long you wait.
- Inactivity timeouts are not end-to-end deadlines, and a lost response does not prove a write failed.
- Leave enough spare capacity for survivors to carry traffic during a release or failure.

## What Load Balancing Is NOT

```mermaid
flowchart LR
    E["Public endpoint"] --> B["Balancer"]
    B --> A["app1 with local state"]
    B --> C["app2 with local state"]
    A --> D["Shared orders database"]
    C --> D
```
1. **Public endpoint** directs traffic to **Balancer**. If this is the only balancer and it fails, healthy Java replicas cannot receive traffic through that entry point.
2. **Balancer** can choose **app1 with local state** for one request and **app2 with local state** for another. It does not copy memory between them.
3. **app1 with local state** and **app2 with local state** both use **Shared orders database** for durable order records. Both sets of requests still compete for resources in that database.

### Not a Shared Session Store

A **session** is application state associated with a customer's sequence of requests. If `app1` keeps a shopping cart only in its own memory, the next request can reach `app2` and see an empty cart. The balancer delivered both requests correctly; the application assumed they would arrive at the same process.

**Session affinity**, also called stickiness, biases requests from the same client or session toward one backend. It can be a useful migration aid for a legacy application, but it concentrates traffic when some sessions are much busier than others. If the selected replica dies, affinity cannot recover its memory. For a cart customers expect to keep, put the cart in a shared store that every eligible replica can read.

### Not Automatic Scaling

**Autoscaling** adds or removes capacity based on a policy. The lab balancer distributes work over `app1`, `app2`, and `app3`; it does not start `app4` when a queue grows. A real scaling system needs a signal, such as sustained request queueing, and a way to register the new replica once it is ready.

Scaling the Java tier also does not scale everything it calls. If PostgreSQL is the limiting resource, more Java replicas might make checkout slower by increasing competition for connections, locks, or storage. Identify which resource is saturated before deciding what to scale.

### Not High Availability by Itself

**High availability** is the ability to keep serving through the failures you have designed for. The lab has redundant app processes, but one HAProxy container on one Docker host. Stop that container or lose the host and the lab's public endpoint is gone.

A production design needs a redundant entry point and replicas spread across **failure domains**, groups of resources that can fail together, such as one host or one availability zone. A managed load-balancing service can supply redundancy at the entry point, but that does not make a single-zone app pool or a shared database redundant. Trace the complete path a checkout request must take and name which resource failures the design actually tolerates.

**Key points**
- Routing does not synchronize session state or preserve a dead replica's memory.
- Load balancing shifts work among existing destinations; scaling changes how much capacity exists.
- A redundant app pool does not make a single balancer or shared database highly available.

## Putting It All Together

For the ticket shop, use HTTP-aware balancing because the application serves independent HTTP requests that can each be assigned to a replica. Keep an HTTP readiness check on every replica so the operator controls admission to the pool. Start with round robin. Keep cart state and order outcomes outside any one Java process. Then verify that taking a replica out of rotation keeps the public endpoint usable without assuming that an abrupt failure is invisible to a customer.

```mermaid
flowchart LR
    A["Confirm three replicas serve; establish baseline"] --> B["Withdraw app2"]
    B --> C["app1 and app3 serve"]
    C --> D["Return app2 to readiness"]
    D --> E["Three replicas serve"]
```
1. **Confirm three replicas serve; establish baseline.** If you stopped `app2` in the drain example, run `docker compose start app2` and `docker compose exec -T app2 touch /app/ready`. If its container address changed, restart HAProxy so it resolves the new address. Wait for all three replicas to be ready and in rotation, then confirm that all three names appear in repeated calls to the public URL.
2. **Withdraw app2** by removing the readiness marker. Keep Java running and wait for HAProxy to mark it down.
3. **app1 and app3 serve** new calls after withdrawal. Compare their request rates and response times with the baseline rather than checking only whether the URL still returns `200`.
4. **Return app2 to readiness** by restoring the marker. Wait for HAProxy's consecutive successful checks before expecting new assignments.
5. **Three replicas serve** again through the same public URL. Recovery changes the pool, not the client configuration.

Once the stack passes that test, try losing the balancer itself. Use a single request without retries and a short client-side limit so the failure is visible. Then restart the balancer and retry the read endpoint while the listener becomes available.

```bash
docker compose stop balancer
curl -fsS --max-time 3 http://127.0.0.1:8080/whoami

docker compose start balancer
curl -fsS --retry 10 --retry-delay 1 --retry-connrefused \
  http://127.0.0.1:8080/whoami

docker compose down
```

That last test marks the boundary of the design. Removing an application replica changes who serves the traffic; removing the only entry point prevents traffic from reaching any replica. If the shop's availability target includes surviving an entry-point failure, the next investment is redundancy there, not a fourth Java container.

**Key points**
- Verify distribution, withdrawal, and recovery through the public endpoint.
- Measure surviving capacity as well as whether requests still succeed.
- Test the entry point and shared dependencies separately from backend health.
