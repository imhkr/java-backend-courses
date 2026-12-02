# Project Structure and Layering

A customer cancels order `42` just as a warehouse operator marks it as shipped. The cancellation controller reads the order through a database repository, sees that it has not shipped, and saves a cancellation. The warehouse request also succeeds. Both callers acted on a state that was already changing.

The team fixes the browser endpoint, then discovers that the support console has its own cancellation path. The problem is not just the race. The rule about when an order can be cancelled lives in code that one caller can bypass.

The team puts cancellation and shipping in an `orders` package. The HTTP controller translates requests, an application service runs each operation, and the order object decides which state changes are legal. The database checks that an update still applies to the version of the order the service read.

Now the support console can call the same cancellation operation without going through HTTP. You can find everything needed to change that operation under `orders`, and you know where to look when a request loses a race.

**A layer is a group of code with one kind of responsibility and an explicit rule about which other code it may depend on.**

## Organize Around a Business Capability

A *business capability* is something the application does for its users, such as managing orders or taking payments. In a package-by-layer layout, you might start with `controller`, `service`, and `repository` at the top level. That works for a small application: there are few files, and each directory tells you what kind of code it holds.

As the application grows, one cancellation change can touch three directories full of unrelated code. A class in `service` can also import any public repository, even one for payments. The directory names describe the code, but they do not tell you who owns a decision or which imports are allowed.

Start with **packages by capability and layers within each capability**. Put the Boot entry point in `com.example.shop` and the order code in `com.example.shop.orders`. This lesson keeps the order classes in one Java package so implementation types can be *package-private*: code in the same package can use them, but code outside it cannot. Java subpackages do not share that access. Split out `orders.web` or `orders.persistence` when the package gets crowded, but revisit visibility when you do.

A *dependency* here is a reference one piece of source code makes to another, such as a controller naming a service in its constructor. The diagram shows the dependencies used by the cancellation operation, not the sequence of method calls.

```mermaid
flowchart LR
    HTTP["OrderController"] --> UseCase["OrderLifecycle"]
    Caller["Support console"] --> UseCase
    UseCase --> Store["OrderStore"]
    UseCase --> Rules["PurchaseOrder"]
    Store --> Rules
```
1. `OrderController` depends on `OrderLifecycle` to cancel an order. It does not need to know how orders are stored or which states permit cancellation.
2. `Support console` also depends on `OrderLifecycle`. It represents an additional caller in the same application, not another HTTP hop.
3. `OrderLifecycle` depends on `OrderStore` to load the order. The service decides when the operation starts and ends; the repository supplies persistence access.
4. `OrderLifecycle` depends on `PurchaseOrder` to apply the business rule. The order checks its own state rather than trusting the caller to check it first.
5. `OrderStore` names `PurchaseOrder` as the type it loads. That relationship does not give `PurchaseOrder` a dependency on the repository.

This is a pragmatic design: the business object carries persistence annotations, but it does not call the database, start a transaction, or know about HTTP. You can exercise its state transitions with an ordinary Java object. A separate database representation can be worth the mapping cost when the database shape and business model change for different reasons. Do not pay that cost just to draw another box.

**Key points**
- Organize top-level application code around capabilities such as `orders`, not class stereotypes.
- Keep transport, operation coordination, business rules, and persistence responsibilities distinct.
- Use Java visibility where it helps; package names alone do not enforce dependencies.

## Build the Cancellation Path

The example uses the `spring-boot-starter-webmvc` and `spring-boot-starter-data-jpa` starters plus the PostgreSQL JDBC driver, `org.postgresql:postgresql`. The entry point sits above `orders` so Boot's default package searches include the order components, entities, and repositories. An *entity* is an object whose identity and state the persistence provider tracks.

`ShopApplication.java` is the entry point:

```java
package com.example.shop;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShopApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShopApplication.class, args);
    }
}
```

A *transaction* groups database work into one unit that commits or rolls back. Put that boundary around the whole operation, not just the final write. Cancellation and shipping both follow the same shape:

```mermaid
flowchart TD
    Request["Cancel or ship"] --> Read["Load the order"]
    Read -->|Missing| Missing["Roll back and report not found"]
    Read -->|Found| Rule["Ask the order to transition"]
    Rule -->|Rejected| Reject["Roll back and report rejection"]
    Rule -->|Returns normally| Commit["Flush pending changes and commit"]
    Commit -->|Stale update| Conflict["Report a conflict"]
    Commit -->|Other failure| Failure["Propagate the failure"]
    Commit -->|Commit succeeds| Done["Report success"]
```
1. `Cancel or ship` enters `OrderLifecycle` from a caller that does not own the transaction for this operation.
2. `Load the order` reads it through `OrderStore`. A missing ID throws `OrderNotFound`, triggering rollback before any state check.
3. `Ask the order to transition` calls the relevant method on `PurchaseOrder`. The check is based on the state that was read.
4. If the order rejects the transition, the exception triggers rollback and reaches the caller. No state change is written.
5. If the transition method returns normally, Hibernate flushes any pending change before the database commit. A changed order produces an update with a version predicate; an already-cancelled order produces no update and no version check.
6. A stale update fails with an optimistic locking conflict. Other flush or commit failures also reach the caller, but they are not necessarily conflicts.
7. `Report success` confirms that the transaction committed, whether or not the operation changed the order.

For this example, orders start in `PLACED`. Either cancellation or shipping can move an order out of that state, and neither can move it back. Cancelling an already cancelled order is a no-op, so repeating a cancellation after a lost response is safe if no other change is needed. Shipping is included to show the competing operation; this lesson does not expose a shipping endpoint.

`PurchaseOrder.java` owns these rules. `@Version` enables *optimistic locking*: the database update checks that another transaction has not changed the row since it was read.

```java
package com.example.shop.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {

    @Id
    private Long id;

    @Version
    private long version; // Reject an update based on a stale version.

    @Enumerated(EnumType.STRING)
    private Status status;

    protected PurchaseOrder() {
    }

    void cancel() {
        if (status == Status.CANCELLED) {
            return;
        }
        if (status != Status.PLACED) {
            throw new IllegalStateException("Only placed orders can be cancelled");
        }
        status = Status.CANCELLED;
    }

    void ship() {
        if (status != Status.PLACED) {
            throw new IllegalStateException("Only placed orders can be shipped");
        }
        status = Status.SHIPPED;
    }

    private enum Status {
        PLACED, CANCELLED, SHIPPED
    }
}
```

`OrderStore.java` is a Spring Data repository interface. A *repository* is the application's access point for loading and storing a set of objects. Declare only the operation this feature needs. Extending `Repository` and declaring `findById` lets Spring Data route the method to its standard implementation without exposing bulk deletes or general-purpose saves to this package.

```java
package com.example.shop.orders;

import java.util.Optional;

import org.springframework.data.repository.Repository;

interface OrderStore extends Repository<PurchaseOrder, Long> {

    Optional<PurchaseOrder> findById(Long orderId);
}
```

`OrderLifecycle.java` is the public application entry point for callers. An *application service* coordinates a use case: it loads the order, asks it to make a decision, and establishes the transaction. It does not decide how business errors should appear over HTTP.

```java
package com.example.shop.orders;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderLifecycle {

    private final OrderStore orders;

    OrderLifecycle(OrderStore orders) {
        this.orders = orders;
    }

    @Transactional
    public void cancel(long orderId) {
        load(orderId).cancel(); // The loaded entity is tracked in this transaction.
    }

    @Transactional
    public void ship(long orderId) {
        load(orderId).ship();
    }

    private PurchaseOrder load(long orderId) {
        return orders.findById(orderId)
                .orElseThrow(() -> new OrderNotFound(orderId));
    }

    public static final class OrderNotFound extends RuntimeException {

        public OrderNotFound(long orderId) {
            super("Order " + orderId + " does not exist");
        }
    }
}
```

There is no `save` after `cancel`. Hibernate compares the tracked state of the entity with its loaded state before writing changes. That comparison is called *dirty checking*. It works here because the lookup and mutation run in the same transaction. It does not work on a *detached* object, one that is no longer tracked by a persistence context.

`OrderController.java` is the HTTP adapter: code that translates a particular way of calling the application into a use case. This example chooses the response statuses at the HTTP boundary. The exception handler for `IllegalStateException` is local to the controller to keep the example short; in a larger feature, use a named business exception so you do not turn an unrelated programming error into a `409`.

```java
package com.example.shop.orders;

import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
class OrderController {

    private final OrderLifecycle lifecycle;

    OrderController(OrderLifecycle lifecycle) {
        this.lifecycle = lifecycle;
    }

    @PostMapping("/{orderId}/cancellation")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void cancel(@PathVariable("orderId") long orderId) {
        lifecycle.cancel(orderId);
    }

    @ExceptionHandler(OrderLifecycle.OrderNotFound.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public void notFound() {
    }

    @ExceptionHandler({IllegalStateException.class, OptimisticLockingFailureException.class})
    @ResponseStatus(HttpStatus.CONFLICT)
    public void conflict() {
    }
}
```

Use `application.yml` to point the application at an existing PostgreSQL database. Set `ORDERS_DB_USER` and `ORDERS_DB_PASSWORD` in your environment. Schema validation checks the mappings at startup rather than altering the database. Disabling *Open EntityManager in View* keeps the JPA context from staying open for the whole request; the transaction owns it in this example.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

For a fresh local `orders` database, run this SQL before starting the application. It supplies the physical table and a placed order without adding a create-order use case.

```sql
CREATE TABLE purchase_orders (
    id bigint PRIMARY KEY,
    version bigint NOT NULL,
    status varchar(255) NOT NULL
);

INSERT INTO purchase_orders (id, version, status)
VALUES (42, 0, 'PLACED');
```

With the application running on its default port, invoke cancellation, then query the row. Expect `204 No Content`, `CANCELLED`, and version `1`. A second cancellation with no competing changes should return `204` without incrementing the version again.

```bash
curl -i -X POST http://localhost:8080/orders/42/cancellation
psql -d orders -c 'SELECT id, version, status FROM purchase_orders WHERE id = 42;'
```

**Key points**
- The controller translates HTTP, the service owns the transaction, and the entity owns the transition rule.
- Load and mutate the entity within one transaction so Hibernate can detect the change.
- Use a version column to reject stale writes; a Java state check alone cannot detect a concurrent commit.

## Under the Hood

Two boundaries matter here. At startup, Spring assembles the application: it discovers classes, registers recipes for creating objects, builds those objects, and connects them. At request time, the controller calls an already constructed service through a transaction proxy. A *proxy* is an object presented to the caller in place of the target object so it can add behavior around method calls.

**Startup.** `SpringApplication.run` creates the servlet application context for this application. The context is the runtime container that owns *beans*, the objects that Spring creates and manages. Its `DefaultListableBeanFactory` stores bean definitions, which describe how to build beans, and provides access to the created instances. The factory already exists when the context begins refreshing.

During refresh, `ConfigurationClassPostProcessor` processes the configuration around `@SpringBootApplication`. `ClassPathBeanDefinitionScanner` registers the discovered `OrderController` and `OrderLifecycle` component definitions. The repository and entity are found through different mechanisms: a Spring Data repository registrar registers the `OrderStore` repository definition, and JPA entity scanning supplies `PurchaseOrder` as a mapped class for Hibernate. An order instance is not a Spring bean created at startup.

When Spring creates the repository, `JpaRepositoryFactoryBean` produces a repository proxy using `JpaRepositoryFactory`. The proxy implements `OrderStore` and routes `findById` to `SimpleJpaRepository`. Spring wires that proxy into `OrderLifecycle` through its constructor. Transaction infrastructure identifies `@Transactional` on the service and makes a proxy available as the bean injected into `OrderController`. MVC's `RequestMappingHandlerMapping` records the controller method associated with `POST /orders/{orderId}/cancellation`.

**Request time.** Tomcat hands the request to a servlet request thread. The cancellation stays on that thread; neither the controller nor the service starts another thread. The diagram groups transaction and persistence work under `Data` to keep the call order readable.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Web as Controller
    participant Tx as Service proxy
    participant App as OrderLifecycle
    participant Data as Data
    MVC->>Web: Invoke cancel
    Web->>Tx: Cancel order 42
    Tx->>Data: Begin transaction
    Tx->>App: Run cancel
    App->>Data: Find order 42
    Data-->>App: Return tracked order
    App->>App: Apply order rule
    App-->>Tx: Return
    Tx->>Data: Flush and commit
    Data-->>Tx: Commit succeeds
    Tx-->>Web: Return
    Web-->>MVC: Complete with 204
```
1. `MVC` receives the request in `DispatcherServlet`. It uses the registered mapping to select `Controller`; `RequestMappingHandlerAdapter` resolves the path variable to a `long` and invokes `cancel`.
2. `Controller` calls `cancel(42)` on `Service proxy`, the bean it received through constructor injection. It does not call the target directly.
3. `Service proxy` runs `TransactionInterceptor`. With no transaction to join, it asks `Data`, through `JpaTransactionManager`, to begin one. The manager binds a JPA `EntityManager` to this thread for the transaction.
4. `Service proxy` invokes the target `OrderLifecycle` after the transaction is in place.
5. `OrderLifecycle` asks `Data` for order `42`. The repository proxy dispatches `findById` to `SimpleJpaRepository`, which calls `EntityManager.find`.
6. `Data` returns a tracked order. Hibernate reads the row when it is not already in the *persistence context*, the data structure that tracks entity instances by type and identifier and holds the state needed to detect changes.
7. `OrderLifecycle` calls `PurchaseOrder.cancel()` in the same thread. A placed order changes its status to `CANCELLED`; an already-cancelled order returns without changing it. The method does not execute an SQL update.
8. `OrderLifecycle` returns to `Service proxy`. Returning from the target method is not yet returning to the controller.
9. `Service proxy` asks `Data` to commit. Hibernate *flushes* the persistence context, sending any pending SQL to the database. If dirty checking finds a changed status, the update sets the new status and version and includes the old version in its predicate. A no-op cancellation issues no update.
10. `Data` reports success if the commit succeeds, including any required update. When the versioned update matches no rows because the stored version changed, Hibernate treats that as an optimistic locking failure. Spring's JPA transaction integration translates that failure to an `OptimisticLockingFailureException` subtype for this path.
11. `Service proxy` returns to `Controller` only after successful commit. On a failure it throws instead. When the target throws an unchecked exception, the transaction rolls back by default rather than taking the success path in the diagram.
12. `Controller` finishes, and `MVC` applies the declared `204` status. If the proxy threw a handled exception instead, MVC invokes the matching exception handler.

The essential SQL shape is an update on `purchase_orders` with `id = ? AND version = ?` in the `WHERE` clause. Hibernate supplies the version it loaded, not a version the controller guessed. If cancellation commits first, a shipping write based on the old version cannot overwrite it. The transaction boundary keeps the read and decision together; the version check resolves the write race. Those are separate jobs.

The bean factory does not build a new controller for each request. By default the controller and service are *singletons*, meaning there is one managed instance of each per application context. Their fields hold collaborators, not request data. Requests can run concurrently through those same instances. The transaction manager binds the persistence context to the current thread for the operation and cleans up that binding afterward; the singleton service does not store it in a field.

### See It Yourself

Merge these settings into `application.yml` locally. The transaction log lets you line up the begin and commit with Hibernate's SQL. Keep verbose SQL and transaction logging scoped to short diagnostics in production; the volume can matter under load.

```yaml
logging:
  level:
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
```

Put one breakpoint on `lifecycle.cancel(orderId)` in the controller and another on `PurchaseOrder.cancel()`. Step into the service call to see the transaction interceptor on the stack. Continue from the entity breakpoint and watch the update appear as the service proxy commits, before the controller returns. Repeat the cancellation: Hibernate still loads the order, but there is no new update for the no-op transition.

**Key points**
- Spring builds and wires the controller, service proxy, and repository proxy at startup.
- The call through the service proxy starts the transaction before the target loads the order.
- Hibernate flushes changes before commit; a target method returning does not mean the write succeeded.
- Keep request data in method-local variables, not in singleton bean fields.

## Protect the Boundaries Under Load

The easy mistake is to give every class a sensible name while leaving callers free to bypass the path above. If a support adapter can reach `OrderStore`, it can load an order without the transaction that covers the transition. If a service puts `@Transactional` on a helper and calls it directly, the annotation does not create the expected boundary. And if an operation keeps its database transaction open while waiting on a slow network call, the rest of the application pays for the wait.

```mermaid
flowchart TD
    Entry["Another caller arrives"] --> Check["Calls the public use case?"]
    Check -->|No| Bypass["Rules or transaction can be skipped"]
    Check -->|Yes| Work["Transaction covers database work"]
    Work --> Wait["Waits on a remote call?"]
    Wait -->|Yes| Pressure["Connection stays checked out"]
    Wait -->|No| Release["Commit and release connection"]
```
1. `Another caller arrives` when a second way to cancel an order is added, such as a support tool.
2. `Calls the public use case?` asks whether that caller enters the same managed operation as the HTTP controller.
3. On the `No` path, `Rules or transaction can be skipped`. A direct repository call does not automatically run the transition and commit it as a unit.
4. On the `Yes` path, the service joins an existing transaction or starts one if there is none. All callers reuse the operation without copying its rule.
5. The next decision asks whether the operation waits on a remote call while holding a database connection.
6. On the `Yes` path, the connection stays checked out during the wait. Other requests can stall waiting for a connection even when PostgreSQL itself is responding quickly.
7. On the `No` path, there is no such network wait. The transaction owner still decides when to commit or roll back; a service that joined an outer transaction does not release that transaction’s connection when the service method returns.

**Wrong: call the annotated method from the same object.** This alternative is a counterexample, not a second bean to register. Even if you register it as a Spring bean and call `cancelFromSupport` from outside, the call it makes to `persistCancellation` goes straight to the target object. This is *self-invocation*, and it misses the proxy in the default transaction mode.

```java
package com.example.shop.orders;

import org.springframework.transaction.annotation.Transactional;

public class MisplacedTransactionBoundary {

    private final OrderStore orders;

    MisplacedTransactionBoundary(OrderStore orders) {
        this.orders = orders;
    }

    public void cancelFromSupport(long orderId) {
        persistCancellation(orderId); // Direct call does not cross the proxy.
    }

    @Transactional
    public void persistCancellation(long orderId) {
        orders.findById(orderId).orElseThrow().cancel();
    }
}
```

With no surrounding transaction and Open EntityManager in View disabled, the repository's own read transaction can finish before the mutation. The call may change an in-memory object but persist nothing. A test that starts its own transaction can hide that mistake by keeping the entity tracked.

**Right: enter the use case through the injected bean.** Put the helper outside `orders` if it is a separate caller. The helper needs neither a repository nor another `@Transactional` annotation. If you register it as a bean, Spring supplies the same managed service used by the controller.

```java
package com.example.shop.support;

import com.example.shop.orders.OrderLifecycle;

public class SupportCancellation {

    private final OrderLifecycle lifecycle;

    public SupportCancellation(OrderLifecycle lifecycle) {
        this.lifecycle = lifecycle;
    }

    public void cancel(long orderId) {
        lifecycle.cancel(orderId); // Calls the injected service proxy.
    }
}
```

Keep the public transactional service method non-final. With class-based proxies, a final method cannot be overridden and is silently not intercepted; making the proxied class final prevents startup. Also decide which operation should own the transaction. If another transactional method calls `OrderLifecycle`, the default behavior is to join that transaction, so the real commit moves to the outer caller. The HTTP example avoids that ambiguity by keeping the controller nontransactional.

Do not make a warehouse API call from inside the cancellation transaction to check whether shipping succeeded elsewhere. Once the service has read a row, a slow remote call can hold a pooled connection. If the transaction already wrote rows, it can also hold locks that other writers need. Moving the network call after commit shortens the database transaction, but introduces another failure: the order can commit and the process can die before sending the notification. If delivery must survive a crash, record the work to send in the same transaction and deliver it separately.

Under contention, optimistic locking rejects writes; it does not queue them in a fair order. Treat a `409` as a signal to read the latest state and decide again. Do not blindly retry the same write: if order `42` is now `SHIPPED`, another cancellation attempt cannot make it `PLACED`. Monitor database connection wait time separately from optimistic locking failures. The former tells you callers are waiting for database access; the latter tells you overlapping writes are colliding.

**Key points**
- Cross the managed service proxy to enter a transactional operation.
- Keep network waits out of transactions that already hold database resources.
- Re-read current state after a write conflict rather than repeating a stale decision.
- Test the public entry point without a test-managed transaction when verifying the real commit boundary.

## What Layering Is NOT

A layer describes a responsibility and a dependency rule. It does not, by itself, determine how many processes you deploy, how many interfaces you write, or who can import a public class.

```mermaid
flowchart LR
    Choice["A layering choice"] --> Runtime["Same process is fine"]
    Choice --> Types["Concrete services are fine"]
    Choice --> Access["Enforce access separately"]
```
1. `A layering choice` starts with deciding where a responsibility belongs and who may call it.
2. `Same process is fine` means the HTTP adapter, service, and persistence access can ship together. A source boundary is not a network boundary.
3. `Concrete services are fine` means a service does not need a matching interface merely to receive constructor injection or transaction interception.
4. `Enforce access separately` means the folder layout should be backed by visibility, dependency checks, or both when it matters.

### Not a deployment boundary

The controller, service, and repository run in one Boot process. Java calls between them are cheap and can participate in the same local transaction. Putting each layer in a separate service would add network timeouts, independent failures, and a different consistency problem. If you later split deployment units, look first at business ownership and independent operational needs, not at the technical layers.

### Not an interface for every class

`OrderLifecycle` has one implementation and does not need an `OrderLifecycleImpl`. Its boundary is the small public API it offers. `OrderStore` is an interface for a concrete reason: Spring Data supplies the implementation at runtime. Introduce another interface when it buys you a useful boundary, such as keeping application code independent of a payment provider, not to make each directory look symmetrical.

### Not a folder convention

Nothing about a directory named `service` prevents an import from `repository`. Here, package-private `OrderStore` makes the compiler reject imports from outside `com.example.shop.orders`. That does not stop code inside `orders` from misusing the repository, and it does not hide public types such as `PurchaseOrder`. If you split the package or need stricter rules, add an automated dependency check for the imports you want to forbid. Do not mistake a tidy file tree for an enforced boundary.

**Key points**
- Layers can share one deployment and one local database transaction.
- Introduce interfaces for useful contracts, not as naming conventions.
- Verify dependency rules with compiler visibility or automated checks.

## Putting It All Together

When a new change comes in, start with who owns the decision. “Support agents may cancel placed orders” belongs in `orders`; “support agents submit cancellation requests through a console” describes how a caller reaches it. The first statement can change the use case or business rule. The second should not require another copy of either.

```mermaid
flowchart TD
    Change["Cancellation change"] --> Owner["Find the owner in orders"]
    Owner --> Boundary["Keep one public operation"]
    Boundary --> Rule["Test the transition"]
    Boundary --> Wiring["Test commit and conflict"]
    Boundary --> HTTP["Test the HTTP contract"]
```
1. `Cancellation change` starts with a concrete behavior you want to add or fix, such as rejecting a cancellation once shipping wins.
2. `Find the owner in orders` puts the decision with the capability that owns the state. It does not move the rule to whichever caller reported the bug.
3. `Keep one public operation` preserves `OrderLifecycle.cancel` as the entry point. The HTTP controller and support caller use the same operation.
4. `Test the transition` exercises allowed, repeated, and rejected state changes on the business object. These checks do not need a running server.
5. `Test commit and conflict` calls the managed service and checks persisted state. For the race, make two independent transactions read the same version before allowing one to commit and the other to attempt its update. Assert that the loser fails and the winning state remains.
6. `Test the HTTP contract` checks that the controller turns success, missing IDs, and conflicts into `204`, `404`, and `409`. It does not need to retest the database's version comparison.

You do not need four new packages every time you add an endpoint. A small capability can keep related files together until it has distinct enough concerns to justify another boundary. Conversely, a growing capability that exports half its classes may need a smaller public API more urgently than it needs more directories.

The practical check is what happens when you add another caller or receive two requests at once. A new caller should not have to learn where orders are saved. A racing caller should not be able to undo a committed transition. If both are true, the structure is doing work you can observe, not just making the project tree easier to scan.

**Key points**
- Put each decision with the capability that owns the state it changes.
- Add callers by adapting them to the existing operation, not by duplicating it.
- Verify business rules, database outcomes, and HTTP responses at their respective boundaries.
