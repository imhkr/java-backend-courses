# Application Events

The order service inserts a row into PostgreSQL and logs “Order confirmed.” Both lines run inside a transaction: a unit of database work that either commits its changes or rolls them back. The log line looks like proof that the order exists.

Then another operation in the same transaction fails. PostgreSQL rolls back the insert, but the log line remains. An operator searching for the order finds a confirmation for a row that never committed.

You first move the log line into a listener, a method that reacts to a notification. The order service no longer knows who logs the order. But the listener still runs before the commit, so the move changes who owns the code without fixing the timing.

The finished design makes both decisions explicit. The service publishes an `OrderPlaced` notification. The listener asks Spring to call it only after a successful commit. The order service owns the write; the listener owns the reaction.

**An application event is a typed notification that one part of a Spring application publishes for listeners registered with its application context.**

## Separate the Write from the Reaction

The application context is the Spring container that manages your beans and their relationships. It also holds a registry of event listeners. The order service can publish an `OrderPlaced` record without importing or calling the class that observes it.

That separation is useful when the reaction can change independently. Today you log the order ID. Tomorrow a second listener might update an in-process counter. Neither change requires editing the order service. In contrast, the insert itself should stay in the service: if the insert does not happen, the operation has not placed an order.

```mermaid
flowchart LR
    Service["Order service"] --> Database["PostgreSQL insert"]
    Service --> Event["OrderPlaced"]
    Event --> Listener["Order observer"]
```

1. **Order service → PostgreSQL insert:** The service performs the write explicitly because the order cannot exist without it.
2. **Order service → OrderPlaced:** After the insert statement succeeds, the service publishes the order ID as a typed notification. The enclosing transaction can still roll back.
3. **OrderPlaced → Order observer:** Spring routes the notification to a listener interested in that type. The listener chooses whether to react on publication or after transaction completion.

The event carries an ID rather than the service, a database connection, or a mutable object. The ID gives listeners a stable reference without making them share the publisher’s working state. If a listener needs values exactly as they were when you published the event, include those immutable values in the event. Reading the order later is a different contract: it gives the listener the state visible at the time of the read.

There is an important cost to removing the direct call. You can no longer read one method and see every side effect. To understand what publishing `OrderPlaced` does, you must find its listeners and check when each runs. A small number of well-named events makes that search manageable. Publishing an event for every internal step makes the write path harder to trace.

The name `OrderPlaced` expresses a business fact, but publishing the record does not make that fact durable. In this design, the publisher announces the fact inside the transaction. A listener that needs proof of commitment must ask for committed delivery.

**Key points**
- Keep mandatory work explicit; use events for reactions that can change independently.
- Send IDs or immutable values, not live resources or mutable working state.
- An event’s name describes the business fact; the listener’s configuration determines when it can act on it.

## Publish and Listen in Java

A Java record is enough for this event. Spring accepts an ordinary object as an event payload, the value delivered to the listener. You do not need to inherit from a Spring class.

```java
package com.example.orderevents;

import java.util.UUID;

public record OrderPlaced(UUID orderId) {
}
```

Inject `ApplicationEventPublisher`, the Spring interface for publishing events. `JdbcClient` executes the SQL insert. `@Transactional` tells Spring to run the public service method in a transaction when another bean calls it through Spring’s wrapper, called a proxy. If the caller already has a transaction, the method joins it by default.

```java
package com.example.orderevents;

import java.util.UUID;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {

    private final JdbcClient jdbc;
    private final ApplicationEventPublisher events;

    public OrderService(JdbcClient jdbc, ApplicationEventPublisher events) {
        this.jdbc = jdbc;
        this.events = events;
    }

    @Transactional
    public void placeOrder(UUID orderId) {
        jdbc.sql("insert into purchase_orders (id) values (:id)")
                .param("id", orderId)
                .update();

        events.publishEvent(new OrderPlaced(orderId)); // The transaction is still open.
    }
}
```

### Wrong: Log a confirmation with a regular listener

`@EventListener` marks a bean method as a listener. Spring uses the method parameter to determine which events to deliver. A regular listener is right for recording that an insert was *attempted* and reached the publication line. It is wrong for declaring that the order committed.

A profile is a named switch for including beans in the application context. The `premature-log` profile makes this deliberately incorrect listener easy to turn on for the demonstration.

```java
package com.example.orderevents;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Profile;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

@Component
@Profile("premature-log")
public class PrematureOrderLog {

    private static final Logger LOG =
            LoggerFactory.getLogger(PrematureOrderLog.class);

    @EventListener
    public void onOrderPlaced(OrderPlaced event) {
        LOG.info("Order confirmed early: {}", event.orderId()); // No commit yet.
    }
}
```

```mermaid
flowchart LR
    Insert["Insert succeeds"] --> Publish["Publish OrderPlaced"]
    Publish --> Log["Regular listener logs"]
    Log --> Return["Publish returns"]
    Return --> Outcome["Transaction can still roll back"]
```

1. **Insert succeeds → Publish OrderPlaced:** PostgreSQL accepts the statement, so the service reaches the publication line. The row is not committed yet.
2. **Publish OrderPlaced → Regular listener logs:** With Spring’s default configuration, the listener runs on the publishing thread before `publishEvent` returns.
3. **Regular listener logs → Publish returns:** The listener finishes writing its log message, and control returns to the service.
4. **Publish returns → Transaction can still roll back:** The owner of the transaction decides its outcome later. PostgreSQL can undo the row, but it cannot undo a log message.

### Right: Confirm only after commit

`@TransactionalEventListener` ties delivery to a transaction phase, a point in the transaction’s outcome. `AFTER_COMMIT` runs the listener only if the transaction associated with publication commits. If there is no active transaction, this listener does not run by default.

```java
package com.example.orderevents;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

@Component
@Profile("!async-order-log")
public class CommittedOrderLog {

    private static final Logger LOG =
            LoggerFactory.getLogger(CommittedOrderLog.class);

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void onOrderPlaced(OrderPlaced event) {
        LOG.info("Order confirmed: {}", event.orderId()); // The commit succeeded.
    }
}
```

`AFTER_COMMIT` means the transaction that owns the write has committed, not merely that `placeOrder` returned. That distinction matters when the service joins the caller’s transaction. The caller can do more work and request a rollback after `placeOrder` has finished.

Keep the default behavior for publication without a transaction when the listener’s promise is “this order committed.” Allowing delivery without a transaction would give that same log message two meanings. If this listener unexpectedly goes quiet, check whether the publishing call actually entered through the transactional proxy before relaxing the delivery rule.

**Key points**
- Publish an ordinary Java record with `ApplicationEventPublisher`.
- A regular `@EventListener` in the default setup runs before `publishEvent` returns.
- Use `AFTER_COMMIT` when a listener must react only to a successful commit.

## Under the Hood

### Startup builds the listener registry

During `AbstractApplicationContext.refresh()`, the context makes itself available for injection as an `ApplicationEventPublisher`. It also initializes an event multicaster, the object that finds matching listeners and invokes them. If you do not supply a bean named `applicationEventMulticaster`, Spring creates a `SimpleApplicationEventMulticaster`.

The context registers listeners that implement the `ApplicationListener` interface as part of refresh. Annotated methods take a different path. `EventListenerMethodProcessor` discovers them in `afterSingletonsInstantiated()`, a callback Spring invokes after creating the regular eager singleton beans. This is why an event published from a bean’s `@PostConstruct` method is not a safe way to notify annotated listeners: their registration may not have happened yet.

For each annotated method, the processor asks an `EventListenerFactory` that supports the method to create an adapter. An adapter presents a bean method as an `ApplicationListener` that the multicaster can call. `DefaultEventListenerFactory` creates an `ApplicationListenerMethodAdapter` for a regular listener. `TransactionalEventListenerFactory` creates a `TransactionalApplicationListenerMethodAdapter` for a transaction-bound one. The processor adds these adapters to the context. Spring does not rescan bean methods each time you publish.

### Publication matches a type and calls the listener

```mermaid
sequenceDiagram
    participant Orders as Orders
    participant Context as Context
    participant Bus as Multicaster
    participant Adapter as Adapter
    participant Listener as Listener
    Orders->>Context: Publish OrderPlaced
    Context->>Bus: Dispatch payload event
    Bus->>Adapter: Invoke matching adapter
    Adapter->>Listener: Call with OrderPlaced
    Listener-->>Adapter: Return
    Adapter-->>Bus: Return
    Bus-->>Context: Dispatch completes
    Context-->>Orders: Publish returns
```

1. **Orders → Context:** `OrderService` calls `publishEvent` on the injected interface. The implementation is the application context, so the context receives the record.
2. **Context → Multicaster:** `AbstractApplicationContext` wraps the record in a `PayloadApplicationEvent`, preserving its payload type, and hands it to the multicaster.
3. **Multicaster → Adapter:** `SimpleApplicationEventMulticaster` asks `AbstractApplicationEventMulticaster` for matching listeners and calls the selected adapter. A method accepting `OrderPlaced` matches the payload type.
4. **Adapter → Listener:** `ApplicationListenerMethodAdapter` extracts the record, looks up the listener bean by name, and invokes the registered method with the record, not the wrapper.
5. **Listener → Adapter → Multicaster:** The method returns to its adapter, which returns to the multicaster. The default multicaster has not switched threads or submitted a task.
6. **Multicaster → Context → Orders:** After the matching listeners finish, control returns through the context to `OrderService`. This completes publication, not the database transaction.

The multicaster registry holds listener instances and listener bean names. Spring can cache matching results by event type and source class to avoid repeating the selection work. The cache holds listener information, not a history of events. Registering a listener later does not replay earlier publications.

The default synchronous call path also explains failure behavior. An unchecked exception from a regular listener can stop dispatch and escape `publishEvent`. If it escapes the transactional service method, Spring’s default rollback rules apply. An optional listener can therefore cause the order write to fail even though the service never calls it by name.

### Transaction-bound delivery registers work for later

For the JDBC transaction in this lesson, Spring binds the transaction’s resources to the current thread. The transaction-bound adapter first looks for that active transaction. It registers a completion callback, a function Spring will invoke when the outcome is known, instead of running the logging method immediately.

```mermaid
sequenceDiagram
    participant Bus as Multicaster
    participant Adapter as Tx adapter
    participant Hook as Completion hook
    participant Manager as Tx manager
    participant Database as PostgreSQL
    Bus->>Adapter: Deliver OrderPlaced
    Adapter->>Hook: Create and register hook
    Adapter-->>Bus: Return without logging
    alt Commit
        Manager->>Database: Commit connection
        Database-->>Manager: Commit succeeds
        Manager->>Hook: Report committed
        Hook->>Adapter: Process saved event
    else Rollback
        Manager->>Database: Roll back connection
        Database-->>Manager: Rollback completes
        Manager->>Hook: Report rolled back
    end
```

1. **Multicaster → Tx adapter:** The same type-based dispatch reaches `TransactionalApplicationListenerMethodAdapter` on the publishing thread.
2. **Tx adapter → Completion hook:** The adapter uses `TransactionalApplicationListenerSynchronization` to create a hook carrying the event. `TransactionSynchronizationManager` registers the hook with the transaction on the current thread.
3. **Tx adapter → Multicaster:** The adapter returns without calling `CommittedOrderLog`. The event is retained by the hook until completion, not written to storage.
4. **Tx manager → PostgreSQL → Tx manager, on commit:** The JDBC transaction manager commits the connection. PostgreSQL reports success before Spring delivers the committed outcome.
5. **Tx manager → Completion hook → Tx adapter, on commit:** `AbstractPlatformTransactionManager` triggers completion with `STATUS_COMMITTED`. The hook sees that the phase matches `AFTER_COMMIT` and calls the adapter to process the saved event. The adapter now invokes the listener method.
6. **Tx manager → PostgreSQL → Tx manager, on rollback:** The manager rolls back the connection instead of committing it. PostgreSQL finishes undoing the transaction’s changes.
7. **Tx manager → Completion hook, on rollback:** The hook receives `STATUS_ROLLED_BACK`. It does not call the adapter again because the configured phase is `AFTER_COMMIT`.

Despite the annotation’s phase name, Spring implements this delivery on the transaction’s *after-completion* path, by checking the completion status. At that point the original JDBC commit is over, even though Spring may not yet have finished cleaning up the connection. A new write in the listener is not part of the already committed transaction.

### See It Yourself

Run the demonstration in the last section with `premature-log` enabled. In your debugger, set startup breakpoints at `EventListenerMethodProcessor.afterSingletonsInstantiated()` and runtime breakpoints at `SimpleApplicationEventMulticaster.multicastEvent()` and `TransactionalApplicationListenerMethodAdapter.onApplicationEvent()`. The multicaster also handles framework events, so continue until the payload is an `OrderPlaced`.

Set a breakpoint in each log method. For the rolled-back order, the early method is reached during `publishEvent`; the committed method is never reached. For the successful order, inspect the stack at `CommittedOrderLog.onOrderPlaced()`. The path now comes through transaction completion, not through the service’s `publishEvent` call.

**Key points**
- Startup creates listener adapters; publication selects and calls them.
- Default dispatch uses the publishing thread and can propagate regular listener failures.
- `AFTER_COMMIT` registers a transaction hook; it does not use a worker queue or a durable store.

## Bound the Work in Production

A synchronous listener spends time on the caller’s thread. A slow regular listener can extend the time the transaction holds locks or uses a connection. A slow `AFTER_COMMIT` listener runs too late to extend the database transaction itself, but it can delay the caller’s return and the cleanup of transaction resources. For a log or a cheap counter update, keeping the work synchronous is usually the simpler choice.

If a nonessential observer does slow work, you can move that listener to a worker thread. An executor manages those threads and the queue of tasks waiting for them. Configure the bounds explicitly: a queue absorbs a short burst, but it does not increase the pace at which workers complete tasks.

```java
package com.example.orderevents;

import java.util.concurrent.ThreadPoolExecutor;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.scheduling.annotation.EnableAsync;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

@Configuration(proxyBeanMethods = false)
@EnableAsync
@Profile("async-order-log")
public class OrderObserverAsyncConfig {

    @Bean("orderObserverExecutor")
    public ThreadPoolTaskExecutor orderObserverExecutor() {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(2);
        executor.setMaxPoolSize(2);
        executor.setQueueCapacity(32); // Bound the waiting work.
        executor.setThreadNamePrefix("order-observer-");
        executor.setRejectedExecutionHandler(new ThreadPoolExecutor.AbortPolicy());
        return executor;
    }
}
```

```java
package com.example.orderevents;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Profile;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

@Component
@Profile("async-order-log")
public class AsyncCommittedOrderLog {

    private static final Logger LOG =
            LoggerFactory.getLogger(AsyncCommittedOrderLog.class);

    @Async("orderObserverExecutor") // Submit the method body after commit.
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void onOrderPlaced(OrderPlaced event) {
        LOG.info("Order confirmed on worker: {}", event.orderId());
    }
}
```

`@EnableAsync` enables proxies that submit invocations of `@Async` methods to an executor. Here the transaction hook is still registered on the publishing thread. After commit, the listener adapter calls the proxied bean, and that proxy submits the method body. Moving the method body does not move the transaction to the worker.

```mermaid
flowchart LR
    Commit["Commit callback"] --> Capacity{"Executor has room?"}
    Capacity -->|Yes| Accepted["Accepted task"]
    Accepted --> Worker["Observer worker"]
    Capacity -->|No| Rejected["Rejected submission"]
```

1. **Commit callback → Executor has room?:** After the row commits, the asynchronous proxy tries to submit the observer task to the configured executor.
2. **Executor has room? → Accepted task:** If the executor can start the task or put it in the bounded queue, it accepts the submission. Acceptance is not execution.
3. **Accepted task → Observer worker:** A worker runs the listener body, immediately or after older queued tasks. The publisher’s JDBC transaction does not follow it.
4. **Executor has room? → Rejected submission:** If both workers are busy and all 32 queue slots are occupied, the executor rejects the task. The database commit still stands.

Two workers and 32 waiting slots are demonstration values, not sizing advice. Under sustained load, slow observers fill the queue, waiting time rises, and new work is rejected. Track execution failures, rejection counts, and queue wait time. A successful order count does not tell you how many observers ran.

A failure to submit this task occurs in transaction completion, where Spring’s JDBC transaction synchronization path logs callback failures. An exception after a `void` async listener starts on the worker goes to Spring’s async exception handling, not back to the caller. Neither failure rolls back the order. If a lost reaction is unacceptable, adding threads is the wrong fix.

**Key points**
- Synchronous reactions add latency to the caller; regular listeners can also extend the open transaction.
- Bound worker count and queue capacity, and decide what rejection means before shipping.
- `@Async` changes where the method runs, not whether the reaction is durable.

## What Application Events Are NOT

Choose the mechanism by naming the guarantee you need. A direct call makes mandatory work explicit. A transactional outbox is a database table where you record a notification in the same transaction as the business write, so a separate process can pick it up later. A Spring application event fits when an in-process reaction is enough.

```mermaid
flowchart TD
    Mandatory{"Must succeed before commit?"}
    Mandatory -->|Yes| Direct["Direct call in transaction"]
    Mandatory -->|No| Durable{"Must survive process exit?"}
    Durable -->|Yes| Outbox["Transactional outbox"]
    Durable -->|No| Event["Local application event"]
```

1. **Must succeed before commit? → Direct call in transaction:** If the decision or write must succeed for the order to commit, put it on the explicit service path.
2. **Must succeed before commit? → Must survive process exit?:** If the reaction need not finish before commit, ask whether losing it after a crash is acceptable.
3. **Must survive process exit? → Transactional outbox:** If loss is unacceptable, commit a durable record of the work alongside the order.
4. **Must survive process exit? → Local application event:** If the reaction can be missed, keep it local and choose the delivery phase that matches the meaning of the reaction.

### Not a command or a response

A command asks a specific component to do work. An event reports something that occurred. The order service must not publish `OrderPlaced` to ask whether an order ID is available. The primary key on `purchase_orders` and the explicit insert already enforce that requirement. A listener is not a substitute for a result the service needs to make its next decision.

### Not a durable message

The JVM can exit after the order commits but before `CommittedOrderLog` runs. With the async version, it can also exit with accepted tasks still in memory. Neither implementation can replay an event it lost. For a receipt that must eventually be sent, record the work atomically with the order instead. This SQL illustrates the two writes; it is an alternative to the lesson’s logging design:

```sql
create table order_outbox (
    event_id uuid primary key,
    order_id uuid not null references purchase_orders (id)
);

begin;

insert into purchase_orders (id)
values ('eb870f1b-0ed4-4509-b790-33abe4019dae');

insert into order_outbox (event_id, order_id)
values (
    '5c0647a6-f812-404c-bc5b-e0b995d2e4e1',
    'eb870f1b-0ed4-4509-b790-33abe4019dae'
); -- Commit the order and the work record together.

commit;
```

The outbox preserves the work to be done, not proof that it was delivered. If a separate sender crashes after sending but before recording success, it can send again. Use the stable `event_id` so the recipient can recognize a duplicate when the delivery protocol allows it.

### Not a transaction boundary

`publishEvent` does not begin or commit a transaction. The service’s transaction and any surrounding caller transaction determine the outcome. A regular listener may execute inside that transaction; an `AFTER_COMMIT` listener sees its successful outcome but cannot undo it. If two database writes must succeed together, make both writes in the original transaction instead of putting the second in an after-commit listener.

**Key points**
- Use direct calls for work the service depends on.
- Use a durable work record for reactions that must survive a crash.
- Choose an event delivery phase to observe a transaction outcome, not to create one.

## Putting It All Together

Run two order placements: one where the caller rolls back after the service returns, and one where the service’s own transaction commits. Comparing the database row count with the log for each ID tells you which guarantee each listener actually provides.

```mermaid
flowchart LR
    Demo["Demo runner"] --> Rollback["Place then roll back"]
    Demo --> Commit["Place and commit"]
    Rollback --> Missing["Zero rows and no committed log"]
    Commit --> Present["One row and a committed log"]
```

1. **Demo runner → Place then roll back:** The runner starts a transaction, calls the service, and marks the surrounding transaction for rollback after the service returns.
2. **Demo runner → Place and commit:** The runner calls the service again with a different ID and no surrounding transaction. The service’s transaction commits before the proxy returns control.
3. **Place then roll back → Zero rows and no committed log:** The insert disappears and the `AFTER_COMMIT` listener skips that ID. If `premature-log` is enabled, its early message still exists.
4. **Place and commit → One row and a committed log:** The row remains and the synchronous committed listener logs the matching ID. Use the default synchronous observer for this comparison so its log is visible before the call returns.

Put the Java classes in `src/main/java/com/example/orderevents/`. Use Java 25 and Spring Boot 4.2.0. The Maven project needs the JDBC starter, the PostgreSQL driver, and the Boot plugin to run the application:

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
    <artifactId>order-events</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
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

Create a local PostgreSQL database named `order_events` owned by the login `orders`. The credentials in `src/main/resources/application.yml` are for this local experiment. The SQL initialization setting tells Boot to run `schema.sql` for this external database.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/order_events
    username: orders
    password: orders
  sql:
    init:
      mode: always
```

Put the order table in `src/main/resources/schema.sql`. You do not need the outbox table for the demonstration.

```sql
create table if not exists purchase_orders (
    id uuid primary key
);
```

The application starts a Spring context without an HTTP server. An `ApplicationRunner` runs after the context has refreshed, so the annotated listeners have already been registered when the demo calls the service.

```java
package com.example.orderevents;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderEventsApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderEventsApplication.class, args);
    }
}
```

```java
package com.example.orderevents;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Component
public class OrderEventDemo implements ApplicationRunner {

    private static final Logger LOG = LoggerFactory.getLogger(OrderEventDemo.class);

    private final OrderService orders;
    private final JdbcClient jdbc;
    private final TransactionTemplate transactions;

    public OrderEventDemo(
            OrderService orders, JdbcClient jdbc, PlatformTransactionManager manager) {
        this.orders = orders;
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
    }

    @Override
    public void run(ApplicationArguments arguments) {
        UUID rolledBackId = UUID.randomUUID();
        transactions.executeWithoutResult(status -> {
            orders.placeOrder(rolledBackId);
            status.setRollbackOnly(); // The service returned, but the caller owns the transaction.
        });
        LOG.info("Rollback case {}: {} rows", rolledBackId, countOrder(rolledBackId));

        UUID committedId = UUID.randomUUID();
        orders.placeOrder(committedId);
        LOG.info("Commit case {}: {} rows", committedId, countOrder(committedId));
    }

    private long countOrder(UUID orderId) {
        return jdbc.sql("select count(*) from purchase_orders where id = :id")
                .param("id", orderId)
                .query(Long.class)
                .single();
    }
}
```

Run both logging approaches against the same two transactions:

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=premature-log
```

Read the logs by order ID. The rollback case has zero rows and an early confirmation, but no committed confirmation. The commit case has one row and both confirmations. Run `mvn spring-boot:run` without the profile to remove the incorrect observer. Now only the committed order produces a confirmation.

The useful result is not fewer lines in `OrderService`. It is a clear division of responsibility you can verify: the service writes the order, the transaction decides whether it survives, and the listener reports only the outcome it was configured to observe.

**Key points**
- Test both commit and rollback, including a transaction owned by the caller.
- Compare listener effects with persisted state for the same event ID.
- Keep work local and synchronous unless you can name the timing or reliability guarantee that calls for a different design.
