# Spring Modulith

On Monday, your checkout service does two things: it saves an order and creates a fulfillment request. Both happen inside one Spring Boot application. The code is short, and the fulfillment team can see new orders immediately.

By Friday, checkout imports the fulfillment repository, and fulfillment imports the order entity to read its shipping address. A repository is the code that reads and writes stored data. An entity is an object mapped to that data. Neither import looked expensive on its own. Together, they make it hard to change how either side stores data without breaking the other.

Then fulfillment starts taking three seconds when its database queries contend with the warehouse dashboard. Checkout callers wait those three seconds too. Splitting the application into two deployable services would change the failure modes, but it would not tell you who owns the shipping address or what checkout promises when it accepts an order.

Instead, keep one application and give each business area its own module: a set of packages with an explicit entry point and private implementation. Let `orders` own acceptance. Let `fulfillment` own the work it starts after acceptance. The two agree on a small event, an immutable record of something that already happened.

**Spring Modulith is a Spring library that models and verifies business modules inside one Spring Boot application and helps them communicate through events, with optional database-backed tracking of delivery.**

## Draw the Boundary Before You Move the Code

An application programming interface, or API, is what one module offers another. An API might be a Java method you call for an immediate answer or an event type another module can react to. For this checkout, the `orders` API offers a method called `place` and an event called `OrderPlaced`. The event carries an order ID and a shipping address. It does not carry an order entity or expose the order table.

By default, Spring Modulith treats each direct subpackage of the application's root package as an application module. With a Boot application in `com.example.shop`, the packages `com.example.shop.orders` and `com.example.shop.fulfillment` become modules. Public types in a module's base package form its default API. Nested packages are internal by default, even if their Java types are `public`. That distinction matters: Java's compiler may accept the import, but the architecture check can reject it.

```mermaid
flowchart LR
    Root["ShopApplication"]
    Orders["orders API"]
    Storage["orders.internal"]
    Fulfill["fulfillment listener"]
    Queue["fulfillment.internal"]
    Root --> Orders
    Root --> Fulfill
    Orders --> Storage
    Fulfill -->|"uses OrderPlaced"| Orders
    Fulfill --> Queue
```
1. `ShopApplication` sits above `orders API`, so Modulith discovers `orders` as a module.
2. `ShopApplication` also sits above `fulfillment listener`, so Modulith discovers `fulfillment` as a separate module.
3. `orders API` delegates storage to `orders.internal`; changing how orders are stored need not change the API.
4. `fulfillment listener` uses `OrderPlaced` from `orders API`; the source-code dependency points from `fulfillment` to `orders`.
5. `fulfillment listener` delegates writes to `fulfillment.internal`; `orders` does not need to know that package exists.

Notice the two directions. The signal travels from `orders` to `fulfillment` at runtime. The Java dependency points from `fulfillment` to `orders` because the listener imports an event defined by `orders`. The publisher imports no listener. Draw these two arrows separately when reviewing a design; otherwise a diagram can hide a source dependency cycle, where modules depend on each other in a loop.

You can declare which modules a module may depend on. Put this declaration in `src/main/java/com/example/shop/fulfillment/package-info.java`. It permits the `orders` dependency; it does not grant access to `orders.internal`.

```java
@org.springframework.modulith.ApplicationModule(allowedDependencies = "orders")
package com.example.shop.fulfillment;
```

Run the architecture check as part of your normal build. It builds a module model from compiled application classes and checks for cycles, references to other modules' internal types, and violations of declared dependency limits. Use this test to catch the first forbidden dependency, not to justify a cleanup after twenty of them.

```java
package com.example.shop;

import org.junit.jupiter.api.Test;
import org.springframework.modulith.core.ApplicationModules;

class ModuleBoundariesTest {

    @Test
    void respectsModuleBoundaries() {
        ApplicationModules.of(ShopApplication.class).verify();
    }
}
```

**Key points**
- Put business capabilities in direct subpackages, not all controllers or repositories in shared top-level packages.
- Keep cross-module types in the module API and storage types in internal packages.
- Run `ApplicationModules.verify()` in the build; Java visibility alone does not enforce module boundaries.

## Build One Checkout Flow

Use the Spring Modulith bill of materials, which supplies matching versions for its artifacts. In the Maven project, use Spring Boot `4.2.0` as the parent, set `java.version` to `25`, and import `org.springframework.modulith:spring-modulith-bom:2.2.0` in `dependencyManagement`. Add these dependencies to the same `pom.xml`:

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.modulith</groupId>
        <artifactId>spring-modulith-starter-jdbc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
    <dependency>
        <groupId>org.springframework.modulith</groupId>
        <artifactId>spring-modulith-starter-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

The JDBC starter provides a database-backed event publication registry. A publication is a record that links one event to one intended listener. PostgreSQL stores those records as well as the application's rows. This lesson uses one database and one transaction manager so the order write and its publication records can commit together.

Start with the Boot entry point. `@EnableAsync` allows methods marked for asynchronous execution to run through an executor, a component that accepts work for another thread to run. We will configure its capacity later.

```java
package com.example.shop;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableAsync;

@EnableAsync
@SpringBootApplication
public class ShopApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShopApplication.class, args);
    }
}
```

Use a record for the event and name it in the past tense. A listener may process it later, after the order has been edited. By including the shipping address, you explicitly choose the address accepted at checkout. If your rule is to use the latest address at dispatch, do not give this snapshot that meaning.

```java
package com.example.shop.orders;

import java.util.UUID;

public record OrderPlaced(UUID orderId, String shippingAddress) {}
```

The order store is public so the service in the parent package can call it. It is still internal to the module. The example takes a stable order ID from the caller; the table rejects duplicate IDs. That is not a full request-retry contract: a caller that wants the same successful response after a timeout needs an explicit policy for duplicate requests.

```java
package com.example.shop.orders.internal;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderStore {

    private final JdbcClient jdbc;

    public OrderStore(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void insert(UUID orderId, String shippingAddress) {
        jdbc.sql("""
                insert into shop_order (id, shipping_address)
                values (:id, :address)
                """)
                .param("id", orderId)
                .param("address", shippingAddress)
                .update();
    }
}
```

`@Transactional` makes the database work in `place` one unit: it commits together or rolls back together. Call `place` through the Spring-managed `OrderService` bean. The transaction needs to be active when you call `publishEvent`, not just when you write the order.

```java
package com.example.shop.orders;

import java.util.Objects;
import java.util.UUID;

import com.example.shop.orders.internal.OrderStore;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {

    private final OrderStore orders;
    private final ApplicationEventPublisher events;

    public OrderService(OrderStore orders, ApplicationEventPublisher events) {
        this.orders = orders;
        this.events = events;
    }

    @Transactional
    public void place(UUID orderId, String shippingAddress) {
        Objects.requireNonNull(orderId, "orderId");
        if (shippingAddress == null || shippingAddress.isBlank()) {
            throw new IllegalArgumentException("shippingAddress is required");
        }

        orders.insert(orderId, shippingAddress);
        events.publishEvent(new OrderPlaced(orderId, shippingAddress));
    }
}
```

The listener turns the event into a local fulfillment request. `@TransactionalEventListener` waits for a successful commit by default, `@Async` hands the work to the executor, and `@Transactional(propagation = Propagation.REQUIRES_NEW)` starts a new transaction for the listener's work. Spring Modulith's `@ApplicationModuleListener` is a shortcut for this combination. A new transaction matters because the one that accepted the order has already finished. Keep the listener small: accept the event, translate it, and delegate to the module's own code.

```java
package com.example.shop.fulfillment.internal;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class FulfillmentRequests {

    private final JdbcClient jdbc;

    public FulfillmentRequests(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void enqueue(UUID orderId, String shippingAddress) {
        jdbc.sql("""
                insert into fulfillment_request (order_id, shipping_address)
                values (:id, :address)
                on conflict (order_id) do nothing
                """)
                .param("id", orderId)
                .param("address", shippingAddress)
                .update();
    }
}
```

```java
package com.example.shop.fulfillment;

import com.example.shop.fulfillment.internal.FulfillmentRequests;
import com.example.shop.orders.OrderPlaced;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.event.TransactionalEventListener;

@Component
class OrderPlacedListener {

    private final FulfillmentRequests requests;

    OrderPlacedListener(FulfillmentRequests requests) {
        this.requests = requests;
    }

    @Async
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    @TransactionalEventListener
    public void on(OrderPlaced event) {
        requests.enqueue(event.orderId(), event.shippingAddress());
    }
}
```

Use the following `src/main/resources/schema.sql` for the local exercise. There is deliberately no foreign key from the fulfillment table to the order table: the example uses the event as the handoff, not a database constraint that makes fulfillment depend on order storage.

```sql
create table if not exists shop_order (
    id uuid primary key,
    shipping_address text not null
);

create table if not exists fulfillment_request (
    order_id uuid primary key,
    shipping_address text not null
);
```

In `src/main/resources/application.yml`, point Boot at a local PostgreSQL database you have already created. Enable both Boot's SQL initialization for the example tables and Modulith's JDBC schema initialization for the publication registry. Use managed schema migrations instead of startup initialization in a deployed application.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/shop
    username: shop
    password: ${SHOP_DB_PASSWORD}
  sql:
    init:
      mode: always
  modulith:
    events:
      jdbc:
        schema-initialization:
          enabled: true
```

```mermaid
flowchart LR
    Place["OrderService.place"]
    Commit["Order and publication commit"]
    Listener["OrderPlacedListener"]
    Request["Fulfillment request"]
    Place --> Commit
    Commit --> Listener
    Listener --> Request
```
1. `OrderService.place` writes the order and publishes `OrderPlaced` while the order transaction is active.
2. `Order and publication commit` makes the accepted order and the intended delivery records durable together.
3. `OrderPlacedListener` runs after that commit; it can fail without undoing order acceptance.
4. `Fulfillment request` is the row the listener writes in its own transaction. It represents work to do, not a shipment that has already happened.

The customer-facing contract is now precise: acceptance means the order is stored, not that fulfillment has started. If checkout must refuse an order when a warehouse cannot serve an address, obtain that answer before accepting the order. An event published after acceptance arrives too late to make that decision.

**Key points**
- Publish a past-tense event while the transaction that makes it true is active.
- Use `@TransactionalEventListener` with `@Async` for work that can run asynchronously after the publisher commits.
- Give event fields a business meaning: here the address is the one accepted at checkout.

## Under the Hood

Separate three moments: startup, the publisher's transaction, and listener execution. The application does not rescan packages for every order. It does not start another process to run a listener. And the asynchronous handoff does not transfer the publisher's JDBC connection to the worker.

At startup, Boot builds an application context, which creates and connects Spring-managed objects called beans. `EventListenerMethodProcessor` finds listener methods. `TransactionalEventListenerFactory` supplies a `TransactionalApplicationListenerMethodAdapter` for each transaction-bound listener method, including `OrderPlacedListener.on`. The adapter lets the event system address a listener without the publisher knowing its bean name or method. Spring also creates proxy objects where needed. A proxy wraps calls so transaction and asynchronous behavior can run around the actual method.

The JDBC starter configures the event publication registry and its JDBC persistence. Separately, `ApplicationModules.of(ShopApplication.class)` builds the module model when the architecture test calls it. These mechanisms answer different questions: the module model checks who is allowed to depend on whom; the event infrastructure decides which registered listeners receive a particular event. Neither requires running the other on every checkout.

```mermaid
sequenceDiagram
    participant Order as Order
    participant Events as Events
    participant DB as DB
    participant Tx as Tx
    participant Worker as Worker
    Order->>Tx: Begin order transaction
    Order->>DB: Insert order
    Order->>Events: Publish OrderPlaced
    Events->>DB: Store target publication
    Events->>Tx: Register listener callback
    Order->>Tx: Commit
    Tx->>DB: Commit order and publication
    Tx->>Worker: Submit listener
    Worker->>DB: Commit fulfillment request
    Worker->>DB: Record publication completion
```
1. `Order` is the `OrderService` call. Its Spring proxy starts the order transaction through `Tx`, the transaction infrastructure, before the method body runs.
2. `Order` inserts the order in `DB`, PostgreSQL, using the connection associated with that transaction.
3. `Order` calls `Events`, Spring's event publishing and dispatch infrastructure, with the `OrderPlaced` record.
4. `Events` stores a target publication in `DB` for the matching listener. The same transaction protects this write and the order insert.
5. `Events` registers a listener callback with `Tx` so that the listener is invoked only after a successful commit.
6. After the method body returns, `Order` reaches the transaction proxy again and `Tx` begins committing.
7. `Tx` commits both the order and the publication in `DB`. If it rolls back instead, neither is durable and the after-commit listener is not submitted.
8. `Tx` invokes the listener callback on the publishing thread. The asynchronous proxy submits the listener invocation to `Worker`, the executor and the thread that runs the task.
9. `Worker` runs the listener in a new transaction and commits the fulfillment request in `DB`.
10. After successful listener execution, publication tracking records completion in `DB`. If execution fails, the publication is not recorded as successfully completed.

The transaction proxy uses Spring's `TransactionInterceptor` around `place`. With the single configured data source, Spring's JDBC transaction management associates a connection with the current thread. Both the `JdbcClient` insert and the publication write participate. This is why using an entirely separate database for the registry without coordinating the transactions would change the guarantee.

On `publishEvent`, the application context wraps the record in a `PayloadApplicationEvent`, since `OrderPlaced` is not itself a subclass of Spring's `ApplicationEvent`. Modulith's `PersistentApplicationEventMulticaster` uses the event type to identify matching registered listeners. It records publications for the matching transaction-bound listeners before dispatching. With two such listeners, think two delivery records, not a single flag on the order. One listener can succeed while the other still needs attention.

When the `TransactionalApplicationListenerMethodAdapter` receives the event, it registers a transaction synchronization, a callback associated with the current transaction. This registration is not delivery. By default, the transactional listener needs an active transaction. If you publish without one, don't expect that listener to run later just because the database statement preceding publication succeeded.

After the successful commit, Spring invokes the callback on the publisher's thread. The asynchronous proxy hands the call to the executor. The worker obtains its own transaction and uses its own connection as needed; the original transaction context does not travel with the task. Completion tracking follows successful processing of the listener, not just successful submission to the executor.

There is a gap between durable publication and successful processing. A process can stop after the order commits but before the worker starts. Recovery can also encounter a publication whose effect already happened but whose completion was not recorded. The registry lets you find and retry unfinished work. It does not prove the handler never ran.

### See It Yourself

Set breakpoints in `OrderService.place`, `PersistentApplicationEventMulticaster.multicastEvent`, `TransactionalApplicationListenerMethodAdapter.onApplicationEvent`, and `OrderPlacedListener.on`. Run the integration test in the last section. Watch the order insert and listener registration occur on the test thread; the listener body runs on an executor thread. Suspend only the worker thread at the listener if you want to inspect the database from another session before letting it continue.

With the JDBC registry's default completion mode, you can compare the order, the fulfillment row, and the publication's completion timestamp. Use a fresh test ID or filter down to the order you just placed when the database contains earlier runs.

```sql
select id from shop_order;
select order_id from fulfillment_request;

select listener_id, publication_date, completion_date
from event_publication
order by publication_date desc
limit 10;
```

While the worker is stopped at listener entry, the order is visible and its fulfillment request is not. The publication has no completion timestamp yet. Resume the worker and wait for successful completion before querying again. The request row and completion timestamp answer two different questions: whether the business write happened and whether delivery was recorded as complete.

**Key points**
- Spring registers listener adapters at startup and matches events to them at runtime.
- One publisher transaction can commit both the business write and the intended deliveries.
- After-commit invocation, worker execution, and completion tracking are distinct steps.

## Plan for Delay, Failure, and Replay

An asynchronous listener moves work off the request thread. It does not remove the work. If several replicas of the application accept orders while PostgreSQL slows down, the request threads, listener workers, and registry all compete for database connections. A connection pool is the finite set of connections the application reuses. Increasing the number of workers without reserving capacity for checkout can make checkout slower even though the listener runs on another thread.

Bound the executor. A queue is the set of tasks waiting for a worker. An unbounded queue turns excess work into growing memory use and delays you may not notice until customers complain. For an application with this one asynchronous workload, the following `Executor` bean supplies a fixed four-worker pool with room for 32 queued tasks. These values are starting limits for the example, not sizing advice.

```java
package com.example.shop;

import java.util.concurrent.Executor;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

@Configuration(proxyBeanMethods = false)
class ListenerExecutionConfiguration {

    @Bean
    Executor taskExecutor() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(4);
        executor.setQueueCapacity(32);
        executor.setThreadNamePrefix("shop-events-");
        return executor;
    }
}
```

When all workers are busy and the queue fills, the executor rejects further submissions. Rejection is not a way to undo an order that PostgreSQL has already committed. Make it visible and arrange recovery for the unfinished publication. In an application with unrelated asynchronous work, do not assume the one shared executor in this example provides isolation.

A replay is a new attempt to deliver an earlier event. Make a handler idempotent: applying the same event again has the same business effect as applying it once. Checking for a row and then inserting it is not enough. Two attempts can both see no row before either inserts. Put the decision in the database, where the unique key arbitrates concurrent inserts.

```sql
-- Wrong: a separate existence check does not protect this insert.
insert into fulfillment_request (order_id, shipping_address)
values ('11111111-1111-4111-8111-111111111111', '12 Market Street');

-- Right: the primary key and conflict rule make the retry safe.
insert into fulfillment_request (order_id, shipping_address)
values ('11111111-1111-4111-8111-111111111111', '12 Market Street')
on conflict (order_id) do nothing;
```

```mermaid
flowchart TD
    Pending["Unfinished publication"]
    Retry["Retry delivery"]
    Write["Insert by order ID"]
    Fresh["New request stored"]
    Exists["Existing request kept"]
    Done["Completion recorded"]
    Pending --> Retry --> Write
    Write -->|"no matching key"| Fresh
    Write -->|"key already present"| Exists
    Fresh --> Done
    Exists --> Done
```
1. An `Unfinished publication` is a durable delivery record without a recorded success. It does not tell you whether the business write already happened.
2. `Retry delivery` makes another attempt after the application or an operator has addressed the reason for the failure.
3. `Insert by order ID` uses the unique key and `on conflict` rule in one database statement.
4. With `no matching key`, `New request stored` means the insert creates the fulfillment row.
5. With `key already present`, `Existing request kept` means the statement leaves the prior row unchanged.
6. Both successful paths lead to `Completion recorded` after the listener succeeds; neither path creates a second request.

Do not infer that using a publication registry starts an endless retry loop. Configure a recovery policy. Spring Modulith exposes `IncompleteEventPublications` for resubmitting incomplete publications. Decide which attempts are old enough to retry, how aggressively to retry them, and who handles a publication that repeatedly fails because of invalid data. Before running recovery from multiple replicas, decide how you will coordinate it; a filter on publication age is not, by itself, ownership of a retry.

Watch the age of the oldest unfinished publication as well as the count. A short burst of pending records may be normal. A growing age tells you work is not catching up, even if checkout latency looks fine. Budget storage for completed records and set a retention policy. Also treat the serialized shipping address as customer data: copies in the registry need the same access and retention decisions as copies in the order table.

A unique local row protects a local database effect. It cannot make a carrier's HTTP API idempotent. If the listener calls a carrier, the carrier may accept the request just before the connection drops. Use a stable idempotency key supported by that API, or reconcile with the carrier before retrying. Otherwise a replay can buy a second shipping label even if your database contains one fulfillment row.

**Key points**
- Bound worker concurrency against database capacity and make rejected work visible.
- Use a database constraint to make retries safe for local writes.
- Set explicit policies for recovery, repeated failures, retention, and customer data.

## What Spring Modulith Is NOT

```mermaid
flowchart LR
    Need["Design need"]
    Isolation["Independent deployment"]
    Decision["Immediate decision"]
    Delivery["Reliable effect"]
    Need --> Isolation
    Need --> Decision
    Need --> Delivery
```
1. Start with `Design need`: identify the guarantee you need rather than picking an annotation first.
2. `Independent deployment` means shipping and operating a capability separately; a module boundary does not provide that.
3. `Immediate decision` means the caller needs an answer before it can proceed; an after-commit event cannot provide that.
4. `Reliable effect` means unfinished work can be recovered without repeating an unwanted effect; a publication record helps, but the handler must still make retries safe.

### Not a Deployment Boundary

A module boundary is a rule about dependencies. An operational boundary limits how failures and resource usage spread. In this application, `orders` and `fulfillment` still share a JVM, a deployment, and database capacity. A process restart stops both. A badly behaved query can still make the other module slow. Choose separate services when you need separate release schedules, resource limits, or failure isolation strongly enough to pay for network failures and distributed operations.

### Not a Replacement for a Method Call

Use a direct call through a module API when the caller must act on the result. A shipping eligibility decision belongs before order acceptance if a negative answer should prevent the order. Use an event when the publisher states a fact and does not require an immediate response from every consumer.

There is also a concrete wrong way to wire this particular event. An ordinary `@EventListener` does not mean “after commit.” In this setup, an ordinary listener runs synchronously during publication, so its write can join the order transaction and its failure can fail checkout. This example is an alternative to `OrderPlacedListener`, not a second bean to add alongside it:

```java
package com.example.shop.fulfillment;

import com.example.shop.fulfillment.internal.FulfillmentRequests;
import com.example.shop.orders.OrderPlaced;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

@Component
class SynchronousOrderPlacedListener {

    private final FulfillmentRequests requests;

    SynchronousOrderPlacedListener(FulfillmentRequests requests) {
        this.requests = requests;
    }

    @EventListener // Runs inside publication, not after a successful commit.
    public void on(OrderPlaced event) {
        requests.enqueue(event.orderId(), event.shippingAddress());
    }
}
```

The right choice for this contract is the earlier `OrderPlacedListener`, which runs asynchronously after commit: an order can commit while fulfillment is delayed. A synchronous call can still be right if the business requires both writes to commit together. Make that requirement explicit instead of relying on a listener annotation to conceal the coupling.

### Not an Exactly-Once Promise

The publication registry remembers which listener was meant to handle an event and whether completion was recorded. It cannot guarantee that the listener's effects happen exactly once. In this example, the primary key on `fulfillment_request` makes a repeated local insert harmless. It does not make a repeated email, payment, or carrier request harmless. Each effect needs its own retry contract.

**Key points**
- Verified package boundaries do not isolate processes, deployments, or resources.
- Use a direct API for a required decision and an event for a fact that other modules can react to.
- A durable delivery record supports recovery; it does not eliminate duplicates.

## Putting It All Together

Test the boundary and the business effect separately. `ModuleBoundariesTest` checks the dependency graph without starting PostgreSQL. An integration test starts the application, calls `OrderService` through its Spring proxy, and waits for a real fulfillment row. This catches a different class of mistake: an architecture can be valid while the listener never runs.

```mermaid
flowchart LR
    Verify["Verify module boundaries"]
    Place["Place an order"]
    Accepted["Order row committed"]
    Observe["Wait for fulfillment row"]
    Confirm["Check accepted address"]
    Verify
    Place --> Accepted --> Observe --> Confirm
```
1. `Verify module boundaries` checks compiled classes for forbidden dependencies before you rely on the runtime behavior.
2. `Place an order` calls the Spring-managed service with a fresh ID and a known address.
3. `Order row committed` is the state the test checks immediately after `place` returns.
4. `Wait for fulfillment row` polls until the worker's committed write is visible or the test deadline expires; the two transactions need not finish at the same time.
5. `Check accepted address` verifies that fulfillment received the address captured by the event, not just that some row appeared.

Run the following test against the local PostgreSQL database configured earlier. Poll with a deadline rather than sleeping once and assuming the worker is done. Do not put `@Transactional` on this test: if an outer test transaction never commits, the after-commit listener will not get the signal the test is waiting for.

```java
package com.example.shop;

import java.time.Duration;
import java.util.Optional;
import java.util.UUID;

import com.example.shop.orders.OrderService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;

import static org.junit.jupiter.api.Assertions.assertEquals;

@SpringBootTest
class CheckoutFlowTest {

    private final OrderService orders;
    private final JdbcClient jdbc;

    @Autowired
    CheckoutFlowTest(OrderService orders, JdbcClient jdbc) {
        this.orders = orders;
        this.jdbc = jdbc;
    }

    @Test
    void acceptedOrderCreatesFulfillmentRequest() throws InterruptedException {
        UUID orderId = UUID.randomUUID();
        String acceptedAddress = "12 Market Street";

        orders.place(orderId, acceptedAddress);

        String storedAddress = jdbc.sql("""
                select shipping_address from shop_order where id = :id
                """)
                .param("id", orderId)
                .query(String.class)
                .single();
        assertEquals(acceptedAddress, storedAddress);

        assertEquals(Optional.of(acceptedAddress), awaitFulfillmentAddress(orderId));
    }

    private Optional<String> awaitFulfillmentAddress(UUID orderId)
            throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        do {
            Optional<String> address = jdbc.sql("""
                    select shipping_address from fulfillment_request where order_id = :id
                    """)
                    .param("id", orderId)
                    .query(String.class)
                    .optional();
            if (address.isPresent()) {
                return address;
            }
            Thread.sleep(Duration.ofMillis(50));
        } while (System.nanoTime() - deadline < 0);
        return Optional.empty();
    }
}
```

Once the database is available and `SHOP_DB_PASSWORD` is set, run the checks independently so a failure points you toward either the dependency rules or the runtime flow:

```bash
mvn -Dtest=ModuleBoundariesTest test
mvn -Dtest=CheckoutFlowTest test
```

This integration test proves that a committed order can become a fulfillment request. It does not prove recovery after a crash. Before relying on recovery in production, also test a failed listener attempt followed by resubmission, and verify that a repeated delivery leaves exactly one fulfillment row. That is where the business guarantee lives: checkout can truthfully say “accepted,” and fulfillment can catch up without creating duplicate work.

**Key points**
- Verify package boundaries without starting the application, then test the business handoff with a real commit.
- Assert immediate and eventual effects separately.
- Prove recovery and duplicate handling before promising them to callers.
