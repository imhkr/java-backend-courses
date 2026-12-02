# A Local Stack: App, Database, Cache and Broker

You’re building an order API. On Monday it starts against PostgreSQL on your laptop. On Tuesday you add a Redis cache and an Apache Kafka producer. By Friday, a teammate can start the API but can’t publish an event: Kafka accepts the first connection, then sends the API to an address it can’t reach.

The four programs work on their own. The problem is that nobody has written down how they work together: which addresses belong to the laptop, which belong to the containers, and which services need to be ready before the API starts.

Put those decisions in `compose.yaml`. Now `docker compose up --build --wait` brings up the same four services for everyone. The API uses names like `db` and `broker` from inside its container; you use `localhost:8080` from the laptop.

You still need to know what happens if Redis stops or Kafka rejects a write. Compose can put the services on the same network and order their startup. Your Java code decides whether to wait, continue without a service, or return an error.

**A local Compose stack is a set of services whose images, configuration, network, and persistent storage are declared together so you can run the application and its dependencies on one machine.**

## Draw the Boundary First

A *service* is a named recipe for running a program. In this stack, Compose starts one container for each service: `app`, `db`, `cache`, and `broker`. The *host* is the machine running Docker; the *project network* is the private container network Compose creates for this stack. Only `app` needs to accept connections from the host.

```mermaid
flowchart LR
    Host["Host terminal"] -->|"localhost:8080"| App["app: Order API"]
    App -->|"db:5432"| Db["db: PostgreSQL"]
    App -->|"cache:6379"| Cache["cache: Redis"]
    App -->|"broker:9092"| Broker["broker: Kafka"]
```
1. **Host terminal** calls **app: Order API** at `localhost:8080`. Docker publishes the container’s HTTP port on the host’s loopback address, so you don’t need the container’s IP.
2. **app: Order API** sends SQL to **db: PostgreSQL** at `db:5432`. PostgreSQL owns order data; the application must not fabricate an order when that data is unavailable.
3. **app: Order API** talks to **cache: Redis** at `cache:6379`. Redis holds copies of order data to save database reads, so a cache miss can go back to PostgreSQL.
4. **app: Order API** sends order events to **broker: Kafka** at `broker:9092`. A broker accepts records and stores them in named streams called *topics*. Another application can read the records without being part of the HTTP request.

Inside `app`, `localhost` means `app` itself. It does not mean your laptop and it does not mean “whichever service listens on this port.” The reverse is also true: your laptop does not normally resolve Compose service names. When you choose an address, start by asking **where the client process runs**, not where you ran `docker compose`.

A *named volume* is Docker-managed storage with a name independent of an individual container. Give PostgreSQL and Kafka separate named volumes so replacing a container does not erase order rows or topic records. Declare no named volume for Redis and turn off its persistence. Docker still mounts an anonymous volume at `/data` for the official image, but Redis does not persist the demo cache there. Rebuilding the cache from PostgreSQL should be a normal operation.

If the feature you’re developing doesn’t use caching or events, don’t make its smallest feedback loop start all four services. Run the full stack when you need to see those integrations work together. Each additional service consumes memory and adds another way for startup or a request to fail.

**Key points**
- Use service names and container ports for container-to-container connections.
- Publish a host port only when a host process needs it.
- Persist records you need to keep; practice rebuilding data you can afford to lose.

## Build and Run the Stack

Use a Maven project with `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, `spring-boot-starter-data-redis`, and `org.springframework.boot:spring-boot-starter-kafka`. Add `org.postgresql:postgresql` with runtime scope. Use the Spring Boot `4.2.0` parent or its dependency management, set the Java release to `25`, and configure `spring-boot-maven-plugin` to produce an executable jar. Set Maven’s build `finalName` to `orders` so the Dockerfile has one unambiguous artifact to copy.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/orders.jar /app/orders.jar
ENTRYPOINT ["java", "-jar", "/app/orders.jar"]
```

Build the jar with Maven before invoking Compose. This Dockerfile packages the result; it does not compile source code. The JSON form of `ENTRYPOINT` runs Java directly, so Docker can signal the Java process when stopping the container.

```yaml
services:
  app:
    build:
      context: .
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      SPRING_DATASOURCE_URL: jdbc:postgresql://db:5432/orders
      SPRING_DATASOURCE_USERNAME: orders
      SPRING_DATASOURCE_PASSWORD: local-orders-password
      SPRING_DATA_REDIS_HOST: cache
      SPRING_KAFKA_BOOTSTRAP_SERVERS: broker:9092
    depends_on:
      db:
        condition: service_healthy
      cache:
        condition: service_healthy
      broker:
        condition: service_healthy

  db:
    image: postgres:19
    environment:
      POSTGRES_DB: orders
      POSTGRES_USER: orders
      POSTGRES_PASSWORD: local-orders-password
    volumes:
      - orders-db:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U orders -d orders"]
      interval: 5s
      timeout: 3s
      retries: 20

  cache:
    image: redis:8
    command: ["redis-server", "--save", "", "--appendonly", "no"]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 20

  broker:
    image: apache/kafka:4.4.0
    environment:
      CLUSTER_ID: MkU3OEVBNTcwNTJENDM2Qk
      KAFKA_NODE_ID: "1"
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://broker:9092
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_INTER_BROKER_LISTENER_NAME: PLAINTEXT
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@broker:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: "1"
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: "false"
      KAFKA_LOG_DIRS: /var/lib/kafka/data
    volumes:
      - orders-events:/var/lib/kafka/data
    healthcheck:
      test: ["CMD", "/opt/kafka/bin/kafka-broker-api-versions.sh", "--bootstrap-server", "broker:9092"]
      interval: 10s
      timeout: 8s
      retries: 20

volumes:
  orders-db:
  orders-events:
```

A *health check* is a command Docker runs inside a container to probe whether the service responds. Here PostgreSQL’s probe checks TCP readiness, Redis’s sends `PING`, and Kafka’s opens a Kafka protocol connection. None of those commands executes an order request. In particular, `pg_isready` does not prove the application’s password works or that the expected table exists.

Kafka runs in *KRaft* mode, where Kafka’s controllers manage the cluster’s metadata. Here the same process is both a broker and a controller. The `CONTROLLER` listener serves controller traffic; `PLAINTEXT` serves clients. A *listener* is a socket address the process binds to. An *advertised listener* is an address Kafka tells its clients to use. Binding to `0.0.0.0:9092` accepts traffic on the container’s interfaces; advertising `broker:9092` gives clients a specific name they can resolve. This is a one-node development broker, not a setup that survives a node loss.

Keep the settings that don’t depend on network location in `src/main/resources/application.yml`. The environment variables in Compose supply connection addresses and PostgreSQL credentials. The Kafka producer’s *serializers* turn its keys and values into bytes. Both are strings here; the message key is the order ID and the value is the SKU.

```yaml
spring:
  sql:
    init:
      mode: always
  data:
    redis:
      connect-timeout: 300ms
      timeout: 300ms
  kafka:
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      acks: all
      properties:
        "[max.block.ms]": 1000
        "[request.timeout.ms]": 1500
        "[delivery.timeout.ms]": 3000
```

Put the schema in `src/main/resources/schema.sql`. Boot runs this script at startup against the configured database. `IF NOT EXISTS` lets the same script run again after an ordinary restart; it does not modify an existing table to match a new definition. Use versioned schema migrations once you need to evolve data you intend to keep.

```sql
CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY,
    sku varchar(80) NOT NULL
);
```

The Java application uses `JdbcClient` to run SQL, `StringRedisTemplate` to read and write Redis strings, and `KafkaTemplate` to send Kafka records. The `NewTopic` bean declares one partition, meaning one ordered sequence of records for this topic, and one replica, meaning there is no second copy on another broker. With Boot’s Kafka administration configured, Spring uses that declaration to create the topic if it’s missing.

```java
package com.example.orders;

import org.apache.kafka.clients.admin.NewTopic;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.config.TopicBuilder;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    NewTopic orderCreatedTopic() {
        return TopicBuilder.name("orders.created")
                .partitions(1)
                .replicas(1)
                .build();
    }
}
```

The create endpoint inserts the row and then sends a record. It waits for Kafka before returning `201 Created`. If the send fails or the wait expires, it returns `503 Service Unavailable` with the ID of the row it already inserted. This is deliberately **not** an atomic write across PostgreSQL and Kafka. Keeping that gap visible gives you a failure you can reproduce and a design decision you can discuss.

The read endpoint checks Redis first. It queries PostgreSQL on a miss, then attempts to cache the result for 30 seconds. That expiry is the *time to live*: Redis discards the entry after that interval. Nothing updates order rows in this lesson. If you later add an update endpoint, decide how it will invalidate or refresh the cached copy.

```java
package com.example.orders;

import java.net.URI;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.KafkaException;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/orders")
public class OrderController {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(OrderController.class);

    private final JdbcClient jdbc;
    private final StringRedisTemplate cache;
    private final KafkaTemplate<String, String> events;

    public OrderController(
            JdbcClient jdbc,
            StringRedisTemplate cache,
            KafkaTemplate<String, String> events) {
        this.jdbc = jdbc;
        this.cache = cache;
        this.events = events;
    }

    @PostMapping("/{sku}")
    public ResponseEntity<OrderView> create(@PathVariable("sku") String sku) {
        if (sku.isBlank() || sku.length() > 80) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid SKU");
        }

        UUID orderId = UUID.randomUUID();
        jdbc.sql("INSERT INTO orders (id, sku) VALUES (:id, :sku)")
                .param("id", orderId)
                .param("sku", sku)
                .update();

        OrderView order = new OrderView(orderId, sku);
        try {
            events.send("orders.created", orderId.toString(), sku)
                    .get(4, TimeUnit.SECONDS);
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            return eventUnconfirmed(order, failure);
        } catch (ExecutionException | TimeoutException | KafkaException
                | org.apache.kafka.common.KafkaException failure) {
            return eventUnconfirmed(order, failure);
        }

        return ResponseEntity.created(URI.create("/orders/" + orderId)).body(order);
    }

    @GetMapping("/{id}")
    public OrderView find(@PathVariable("id") UUID orderId) {
        String cacheKey = "orders:sku:" + orderId;
        String cachedSku = null;
        try {
            cachedSku = cache.opsForValue().get(cacheKey);
        } catch (DataAccessException failure) {
            LOGGER.debug("Cache read failed for order {}", orderId, failure);
        }
        if (cachedSku != null) {
            return new OrderView(orderId, cachedSku);
        }

        String sku = jdbc.sql("SELECT sku FROM orders WHERE id = :id")
                .param("id", orderId)
                .query(String.class)
                .optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));

        try {
            cache.opsForValue().set(cacheKey, sku, Duration.ofSeconds(30));
        } catch (DataAccessException failure) {
            LOGGER.debug("Cache fill failed for order {}", orderId, failure);
        }
        return new OrderView(orderId, sku);
    }

    private ResponseEntity<OrderView> eventUnconfirmed(
            OrderView order, Exception failure) {
        LOGGER.warn("Order {} saved, but event was not confirmed", order.id(), failure);
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(order);
    }

    public record OrderView(UUID id, String sku) {
    }
}
```

```mermaid
flowchart TD
    Read["GET order"] --> Cache["Read Redis"]
    Cache -->|"hit"| Reply["Return order"]
    Cache -->|"miss or DataAccessException"| Query["Query PostgreSQL"]
    Query -->|"found"| Fill["Try cache fill"]
    Fill -->|"success or DataAccessException"| Reply
    Query -->|"no row"| Missing["Return 404"]
    Query -->|"database error"| Failed["Return server error"]
```
1. **GET order** takes an order ID and goes to **Read Redis** with a key derived from that ID.
2. On a hit, **Read Redis** goes straight to **Return order**, avoiding SQL.
3. On a miss or a `DataAccessException` from Redis, **Read Redis** goes to **Query PostgreSQL**. Only PostgreSQL can tell you whether an uncached order exists.
4. When **Query PostgreSQL** finds the row, **Try cache fill** attempts to store a copy. If the fill succeeds or throws a `DataAccessException`, **Return order** uses the row you already read.
5. If **Query PostgreSQL** finds no row, **Return 404** tells the caller the order was not found. A database access error instead goes to **Return server error**; an unavailable database is not evidence that the order is absent.

```bash
mvn -DskipTests package
docker compose config
docker compose up --build --wait
curl -i -X POST http://localhost:8080/orders/CHAIR-042
```

`docker compose config` renders the configuration Compose will use, including local credential values, so don’t paste its output into a public report. For a successful `POST`, copy the `Location` path from the response and fetch it twice. The first `GET` can populate the cache; the second can reuse the entry if you beat the expiry.

**Key points**
- `--build` rebuilds the container image, not the Maven jar it copies.
- Give Kafka clients an advertised address they can resolve from their own network.
- A cache hit saves a SQL query; a cache failure does not mean the order is missing.

## Under the Hood

Start with the line `condition: service_healthy`. It creates a startup dependency in Compose’s service graph, which is the set of services and the links describing which must start before others. Compose asks Docker Engine to create the project network and required volumes. Engine attaches each container to the network, where its embedded DNS service resolves names such as `db`. The service name is the stable address you configure; the backing container IP can change when Compose recreates a container.

Docker Engine runs each configured probe in its target container. Engine records the results as container health state. Compose waits for `db`, `cache`, and `broker` to report healthy before starting `app`. The checks are separate processes from the database, cache, and broker, and their CPU time still comes from the same machine. Once `app` is running, an unhealthy broker does not make Compose replay the startup sequence.

The container starts Java, and `SpringApplication.run` builds the application context, the registry of Spring-managed objects. Boot configures a JDBC `DataSource`, usually a HikariCP connection pool with these dependencies, and a `JdbcClient` that uses it. Boot’s SQL initializer acquires a database connection to execute `schema.sql`. Spring creates the Redis template and the Kafka template; creating a template is not proof that every later network operation will work. The Kafka administration client handles the declared topic independently of the producer used for requests.

Boot creates embedded Tomcat during context refresh. It removes the connectors at that stage and starts the web server through `WebServerStartStopLifecycle` during `finishRefresh()`, after singleton initialization. A connector is Tomcat’s endpoint for receiving network traffic. Only when the connector starts does the application accept HTTP connections on the container’s port. Because `app` has no health check here, `docker compose up --wait` treats a running app container as sufficient; it can return before Spring has opened the port. `curl` is a separate check that the endpoint actually works.

```mermaid
sequenceDiagram
    participant H as curl
    participant A as Tomcat and Spring
    participant D as PostgreSQL
    participant P as Kafka producer
    participant B as Kafka broker
    H->>A: POST order
    A->>D: INSERT row
    D-->>A: Commit complete
    A->>P: send order record
    opt Required metadata is missing
        P->>B: Fetch topic metadata
        B-->>P: Partition leaders and advertised broker addresses
    end
    Note over P: Serialize and buffer the record
    P->>B: Produce record
    B-->>P: Acknowledge produce
    P-->>A: Invoke KafkaTemplate send callback
    Note over A: KafkaTemplate completes the send future
    A-->>H: 201 Created
```
1. **curl** sends `POST order` through the published host port to **Tomcat and Spring**. Tomcat assigns the request to a worker, and Spring MVC’s `DispatcherServlet` routes it to `OrderController.create`.
2. **Tomcat and Spring** sends `INSERT row` through `JdbcClient` and the PostgreSQL JDBC driver. The pool lends the request a connection. The driver binds the UUID and SKU separately from the SQL text, so the values aren’t parsed as SQL.
3. **PostgreSQL** finishes the statement and returns success. With this endpoint’s default auto-commit connection and no enclosing Spring transaction, successful completion of the insert means the row has committed. The application does not hold that JDBC connection while waiting for the Kafka acknowledgment.
4. **Tomcat and Spring** calls `KafkaTemplate.send`, which delegates to the **Kafka producer**. Before serializing or buffering the record, the producer checks whether it has the required topic and partition metadata. The call can block if that metadata is missing.
5. If needed, the **Kafka producer** fetches metadata from a **Kafka broker**. A bootstrap address gets the client to a broker. The metadata identifies the topic partitions, their leaders, and the brokers’ advertised addresses. Here the leader’s advertised address is `broker:9092`, reachable from `app`.
6. With the required metadata available, the **Kafka producer** serializes the strings, selects the partition, and buffers the record. `KafkaTemplate.send` returns a `CompletableFuture` that the request worker can wait on.
7. The **Kafka producer** uses its sender thread to transmit a produce request to the **Kafka broker**. The Java request worker waits on the future instead of doing the Kafka socket work itself.
8. The **Kafka broker** appends the record and acknowledges the produce request. `acks: all` requests acknowledgment from all replicas currently in sync; this stack has only one replica, so the acknowledgment does not establish a second copy.
9. The **Kafka producer** reports success, and `KafkaTemplate` completes the future for **Tomcat and Spring**. The request worker can now return from `get`.
10. **Tomcat and Spring** responds to **curl** with `201 Created`. This means the row was inserted and the produce was acknowledged. It says nothing about whether another program has read the record.

On the read path, `StringRedisTemplate` uses Spring Data Redis and the default Lettuce client. Lettuce does network I/O on its client threads; the synchronous `get` in the controller still makes the Tomcat request worker wait for a value or an error. If the lookup misses, the same worker borrows a JDBC connection. Moving socket work onto client threads does not eliminate the cost of blocking the request worker.

### See It Yourself

Inspect the containers from the host, then use Kafka’s own command-line consumer inside `broker`. Running the consumer there lets it use the same advertised address as the application. The consumer prints records and keeps waiting for new ones; stop it with `Ctrl+C` once you’ve seen your test record.

```bash
docker compose ps
docker compose logs --tail=80 app broker
docker compose exec db psql -U orders -d orders \
  -c 'SELECT id, sku FROM orders;'
docker compose exec broker /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server broker:9092 \
  --topic orders.created \
  --from-beginning \
  --property print.key=true
```

Compare the ID in PostgreSQL with the key in Kafka. If you want to see the handoff in Java, put one breakpoint on `events.send` and another on `ResponseEntity.created`. At the first breakpoint the row already exists; at the second the producer future has completed successfully.

**Key points**
- Compose orders startup; Docker Engine runs probes and provides network name resolution.
- A running container, a listening socket, and a working order endpoint are different states.
- Kafka uses bootstrap addresses to discover brokers, then follows the addresses returned in metadata.
- The database commit and the broker acknowledgment happen separately.

## Break It Before You Trust It

First try the classic address mistake. This is a valid Compose override, but its values are wrong for an application running inside `app`. Both addresses point back into the application container.

```yaml
services:
  app:
    environment:
      SPRING_DATASOURCE_URL: jdbc:postgresql://localhost:5432/orders # Wrong: app itself.
      SPRING_KAFKA_BOOTSTRAP_SERVERS: localhost:9092 # Wrong: still app itself.
```

The correct values name the services that own those sockets. Changing the Kafka bootstrap address alone won’t help if Kafka advertises `localhost:9092`; that second address must also work from inside `app`.

```yaml
services:
  app:
    environment:
      SPRING_DATASOURCE_URL: jdbc:postgresql://db:5432/orders # PostgreSQL container.
      SPRING_KAFKA_BOOTSTRAP_SERVERS: broker:9092 # Kafka client listener.
```

Next, test what happens after successful startup. Stop the broker, try creating another order, and look for the row. Use `start` to bring the existing broker container back without replacing it. Wait until its health check passes before testing another successful publish.

```bash
docker compose stop broker
curl -i -X POST http://localhost:8080/orders/DESK-007
docker compose exec db psql -U orders -d orders \
  -c "SELECT id, sku FROM orders WHERE sku = 'DESK-007';"
docker compose start broker
docker compose ps
```

```mermaid
flowchart TD
    Saved["Order row committed"] --> Send["Send event"]
    Send -->|"future returns success to the request"| Created["Return 201"]
    Send -->|"send failure, interruption, or wait timeout"| Unconfirmed["Return 503 with order ID"]
    Unconfirmed -->|"blind retry that inserts successfully"| Duplicate["Another order row"]
```
1. **Order row committed** comes before **Send event**. There is no transaction spanning the two services.
2. If the future’s `get` returns successfully, **Send event** goes to **Return 201**. The caller gets the order and its location.
3. If the send reports a failure or the worker is interrupted or times out, **Send event** goes to **Return 503 with order ID**. The row remains, and a timeout alone does not tell you whether Kafka accepted the event or might still accept it.
4. A blind retry from **Return 503 with order ID** can produce **Another order row**, because this endpoint creates a fresh UUID for every request. A producer retry and a repeated HTTP request are different operations.

For real order creation, use a client-supplied *idempotency key*, an identifier that lets the server recognize repeated attempts at the same operation. Record it with the order under a database uniqueness constraint. If losing an event is unacceptable, use a *transactional outbox*: insert an event record into an outbox table in the same PostgreSQL transaction as the order. A separate publisher sends pending outbox records to Kafka. That closes the gap between accepting the order and recording the intent to publish, but a publisher can still crash after sending and before marking a record sent. Consumers that cannot tolerate duplicate effects should deduplicate by event ID or make their processing idempotent. Adding `@Transactional` to the demo endpoint does not create that design.

Broker trouble also consumes request capacity. The producer can block inside `send` waiting for metadata or buffer space before `get(4, TimeUnit.SECONDS)` starts its own wait. The producer’s `max.block.ms`, its delivery budget, and the HTTP thread’s wait are distinct limits, not one end-to-end deadline. Abort the wait and Kafka may still finish the send. Under load, requests waiting on Kafka can occupy workers that would otherwise serve reads; increasing every timeout can make that worse.

Try stopping `cache` after startup, too. A read can still succeed because the controller falls back to PostgreSQL, but each request may now pay for a failed cache lookup, a SQL query, and a failed cache fill. At higher traffic, the new SQL load can exhaust the database connection pool. In a production service, measure cache errors, database pool wait time, and request latency together. If the cache stays unavailable, temporarily bypass it instead of paying for a failing lookup and fill on every request. In this local stack, waiting for Redis at startup is useful because the goal is to exercise all four services; it need not be the production readiness rule.

If the database password suddenly fails after editing `compose.yaml`, check the volume before changing credentials again. The PostgreSQL image’s initialization variables apply when initializing an empty data directory. They don’t change the password of an existing database role. Change that role explicitly if you need to keep the data, or reset the volume only if you mean to discard it.

**Key points**
- Exercise failures after startup; dependency ordering cannot prevent them.
- A timeout means you lack confirmation, not necessarily that the operation did not happen.
- Cache fallback protects correctness but can move enough load to overwhelm PostgreSQL.
- Use an outbox and request idempotency when the application must account for every accepted order.

## What a Local Compose Stack Is NOT

```mermaid
flowchart LR
    Stack["Local Compose stack"] -->|"runs on one host"| Host["One failure domain"]
    Stack -->|"gates initial startup"| Gate["Initial dependency health"]
    Stack -->|"stores files locally"| Disk["Named volumes"]
```
1. **Local Compose stack** runs on **One failure domain**: a failure domain is everything one fault can take down. If the Docker host goes away, this API, database, cache, and broker all go with it.
2. **Local Compose stack** checks **Initial dependency health** before starting the API. It cannot promise that a particular SQL statement or Kafka publish will work later.
3. **Local Compose stack** stores PostgreSQL and Kafka data in **Named volumes**. Those files survive routine container replacement, but they are still on the storage managed by that Docker installation.

### Not a Production Deployment

One Kafka replica, literal development credentials, and unencrypted connections are intentional here. They make it possible to run the integration on one machine without setting up certificates and a separate credential store. Binding the API to `127.0.0.1` limits host access; it does not add authentication or make other containers on the network trustworthy. Don’t copy this setup to a shared or internet-facing host as a deployment plan.

### Not an Order-Level Readiness Test

A health probe establishes only what its command checks. The Kafka probe does not produce to `orders.created`; PostgreSQL’s probe does not execute your `INSERT`. Keep the probes cheap and use a separate request that checks the path you care about. When only the write path fails, inspect topic administration, SQL permissions, and producer errors before treating a green probe as a contradiction.

### Not a Backup

A volume is the working copy, not a second recoverable copy. An accidental delete can affect the working data immediately. `docker compose down` normally leaves the named volumes in place; `docker compose down --volumes` removes this project’s declared named volumes along with its containers. If you care about the rows or records, make a separate backup and prove you can restore it.

**Key points**
- Local defaults minimize setup work; they do not provide production isolation or redundancy.
- Use probes for startup gating and an order request for end-to-end verification.
- Keep a recoverable copy separate from the volume that holds the live data.

## Putting It All Together

A useful local stack answers three questions quickly: Can I start from a clean checkout? Can I prove the integrations work? Can I reproduce a partial failure without losing my data? Make the normal path boring, then rehearse the failure path before a teammate has to debug it while working on something else.

```mermaid
flowchart LR
    Build["Package jar"] --> Start["Start stack"]
    Start --> Check["Verify one order"]
    Check --> Break["Stop one dependency"]
    Break --> Restore["Restore dependency"]
    Restore --> Close["Stop stack and keep data"]
```
1. **Package jar** generates `target/orders.jar` from the current source. Without that step, you can rebuild an image containing yesterday’s code.
2. **Start stack** builds the image and waits for dependency health. If the first HTTP connection is refused, inspect the app logs and check whether Tomcat has started.
3. **Verify one order** means creating an order, reading it, and matching its ID to the Kafka record. That checks more than four running containers.
4. **Stop one dependency** lets you observe one failure at a time. Stop Redis to test the SQL fallback; stop Kafka to test the gap between a saved row and a confirmed event.
5. **Restore dependency** starts the stopped container and rechecks the relevant operation. Restarting Kafka does not arrange publication of any event that the demo application failed to send.
6. **Stop stack and keep data** removes the project containers and network without deleting the database or topic volumes. The next run can inspect what survived.

```bash
# Normal shutdown: keep PostgreSQL and Kafka data.
docker compose down

# Intentional clean slate: discard PostgreSQL and Kafka data.
docker compose down --volumes
```

When troubleshooting, follow the boundary that failed. Start with `docker compose ps` for container state. Use the API response and app logs to see whether a request reached Spring. Then check PostgreSQL for the row, Redis for the cached copy if applicable, and Kafka for the record. This separates a request that never reached the application from one that exposed a partial write, even if both look like “the stack is broken” from the caller’s terminal.

**Key points**
- Verify the row, the read path, and the event; don’t stop at `docker compose ps`.
- Rehearse a Redis outage and a Kafka outage separately because the application promises different behavior for each.
- Preserve volumes during normal shutdown and remove them only for an intentional reset.
