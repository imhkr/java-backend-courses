# Proxy

Your warehouse service reserves two parts for a repair kit: two units of `AX-10` and two units of `BZ-20`. There are ten units of the first part and one of the second. The service reports that it cannot build the kit, but the next operator sees only eight units of `AX-10`. A failed request used up stock.

The code already has `@Transactional` on `reserveOne`. A database transaction groups writes so they can commit or roll back together. But the pair operation calls `reserveOne` on its own object, so neither call goes through Spring’s transaction advice. With JDBC auto-commit enabled, PostgreSQL commits the first statement independently before the second update finds that there is not enough stock.

You keep the caller’s method, `reservePair`, and move the transaction boundary to that operation. The caller now reaches an object that starts a transaction before forwarding the call to the stock service. The same request fails, but `AX-10` stays at ten.

The warehouse also needs to reject requests from callers who may view stock but not reserve it. You can put that check on the same call path, before a database connection is needed, without changing the stock service or the method its callers use.

**A proxy is a stand-in that exposes the same contract as a target and controls whether, when, or how a caller reaches it.**

## Keep the Contract, Change the Path

A contract is what callers can ask an object to do and what they can expect in return. In Java, an interface declares the operations; the behavior still needs to be clear. For `StockReservations`, a successful call reserves the requested units, and a failed pair reservation must not leave half a kit reserved.

The *target* does the stock work. A *protection proxy* checks whether a caller may perform that work before forwarding the call. Authorization is that permission check, not the earlier step of establishing the caller’s identity.

```mermaid
flowchart LR
    Caller["Caller"] --> Gate["Access proxy"]
    Gate --> Allowed{"Authorized?"}
    Allowed -->|Yes| Target["Stock service"]
    Allowed -->|No| Refusal["SecurityException"]
```
1. **Caller** invokes a reservation method on **Access proxy** using the same interface it would use for **Stock service**.
2. **Access proxy** evaluates **Authorized?** before it forwards the call, so a denied request does not start stock work.
3. On **Yes**, **Stock service** receives the original arguments and carries out the reservation.
4. On **No**, **Access proxy** throws **SecurityException**. **Stock service** is never called.

Declare the operations independently of how the caller gets access to them:

```java
package com.example.inventory;

public interface StockReservations {
    void reserveOne(String sku, int units);

    void reservePair(String firstSku, String secondSku, int units);
}
```

A hand-written proxy makes the forwarding rule visible. In this example, the permission applies to all reservations. The constructor accepts a `BooleanSupplier`, a JDK interface for a function that answers a yes-or-no question each time it is called.

```java
package com.example.inventory;

import java.util.function.BooleanSupplier;

public final class AccessCheckedReservations implements StockReservations {
    private final StockReservations target;
    private final BooleanSupplier mayReserve;

    public AccessCheckedReservations(
            StockReservations target, BooleanSupplier mayReserve) {
        this.target = target;
        this.mayReserve = mayReserve;
    }

    @Override
    public void reserveOne(String sku, int units) {
        requirePermission();
        target.reserveOne(sku, units);
    }

    @Override
    public void reservePair(String firstSku, String secondSku, int units) {
        requirePermission(); // Deny before forwarding to the stock service.
        target.reservePair(firstSku, secondSku, units);
    }

    private void requirePermission() {
        if (!mayReserve.getAsBoolean()) {
            throw new SecurityException("Stock reservation is not permitted");
        }
    }
}
```

In a real request path, the supplier must consult trusted authorization state, not a flag supplied by the caller. If the proxy is shared across requests, do not store the current caller in a mutable field. If permission varies by warehouse or SKU, the check must receive that information rather than answer a global yes or no.

The cost of the hand-written approach is explicit wiring and one forwarding method per operation. That is a good trade when a small contract needs a visible check. It is less attractive when dozens of services need the same transaction behavior. In that case, Spring can build the stand-in and apply the transaction rule wherever you declare a boundary.

**Key points**
- The caller depends on the contract; the proxy decides how the call reaches the target.
- A protection proxy should reject a denied call before the target does any work.
- A proxy governs only the call paths that actually go through it.

## Make the Boundary Executable

Start with `AX-10` at ten units and `BZ-20` at one. The requested quantity is two units of each. The SQL update subtracts stock only when the row has enough units. An affected-row count of zero means no row matched; in this example, the service treats an unknown SKU and insufficient stock as the same reservation failure.

```mermaid
flowchart TD
    Pair["Pair request"] --> Direct["Self-invoking service"]
    Pair --> Wrapped["Transactional entry point"]
    Direct --> First["First update commits alone"]
    First --> Partial["Out of stock: 8 and 1"]
    Wrapped --> Both["Both updates share a transaction"]
    Both --> Restored["Out of stock: 10 and 1"]
```
1. **Pair request** asks for two units of each part. The two branches show alternative implementations run against the same starting stock.
2. **Self-invoking service** calls its own single-item method. There is no surrounding transaction, so **First update commits alone** with auto-commit enabled.
3. The second update matches zero rows. The caller gets a failure, but **Out of stock: 8 and 1** is already the committed state.
4. **Transactional entry point** starts the transaction before calling the stock code. **Both updates share a transaction**, so the first change is not yet committed.
5. The second update again matches zero rows. The exception triggers rollback, leaving **Out of stock: 10 and 1** as the committed state.

Use a Maven project with the Spring Boot `4.2.0` parent and `java.version` set to `25`. Add `org.springframework.boot:spring-boot-starter-jdbc`, `org.postgresql:postgresql` with runtime scope, and `org.springframework.boot:spring-boot-starter-test` with test scope. Boot supplies a `DataSource`, which provides JDBC connections, and a `JdbcTemplate`, which executes SQL and manages JDBC resources. The application explicitly selects a JDBC transaction manager so the example has a known implementation. `javax.sql.DataSource` is a Java SE type, not a Jakarta EE API.

```java
package com.example.inventory;

import javax.sql.DataSource;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@SpringBootApplication
@EnableTransactionManagement(proxyTargetClass = false)
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }

    @Bean
    JdbcTransactionManager transactionManager(DataSource dataSource) {
        return new JdbcTransactionManager(dataSource);
    }
}
```

Point `src/main/resources/application.yml` at a disposable PostgreSQL database owned by `inventory_lab`, and set `INVENTORY_LAB_DB_PASSWORD` in the environment. The proxy setting selects interface-based proxying for this lab. The auto-commit setting makes the nontransactional case explicit: each successful statement on such a connection commits on its own.

```yaml
spring:
  aop:
    proxy-target-class: false
  datasource:
    url: jdbc:postgresql://localhost:5432/inventory_lab
    username: inventory_lab
    password: ${INVENTORY_LAB_DB_PASSWORD}
    hikari:
      auto-commit: true
  sql:
    init:
      mode: always
```

Put the table definition in `src/main/resources/schema.sql`. Boot runs it against the lab database at startup. Use your application’s migration process for a deployed database rather than relying on this lab initialization.

```sql
CREATE TABLE IF NOT EXISTS stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);
```

The stock helper contains no transaction policy. Its SQL runs on the connection available to the caller. The exception is unchecked because it extends `RuntimeException`, which makes Spring’s default rollback rule apply.

```java
package com.example.inventory;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
public class StockRows {
    private final JdbcTemplate jdbc;

    public StockRows(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public void decrement(String sku, int units) {
        if (units <= 0) {
            throw new IllegalArgumentException("Units must be positive");
        }

        int changed = jdbc.update("""
                UPDATE stock
                SET available = available - ?
                WHERE sku = ? AND available >= ?
                """, units, sku, units);

        if (changed == 0) {
            throw new InsufficientStockException(sku);
        }
    }
}

final class InsufficientStockException extends RuntimeException {
    InsufficientStockException(String sku) {
        super("Not enough stock for " + sku);
    }
}
```

**Wrong boundary:** both methods are on the interface, and a caller can reach the annotated `reserveOne` through the Spring bean. That does not make the pair operation transactional. A call from one method to another on the same object is *self-invocation*. Inside the target, `this` is the target, not the proxy. The test will register this implementation; the application does not.

```java
package com.example.inventory;

import org.springframework.transaction.annotation.Transactional;

public class SelfInvokingReservations implements StockReservations {
    private final StockRows rows;

    public SelfInvokingReservations(StockRows rows) {
        this.rows = rows;
    }

    @Override
    @Transactional
    public void reserveOne(String sku, int units) {
        rows.decrement(sku, units);
    }

    @Override
    public void reservePair(String firstSku, String secondSku, int units) {
        this.reserveOne(firstSku, units); // Calls the target directly.
        this.reserveOne(secondSku, units);
    }
}
```

**Right boundary:** annotate the externally called operation that owns the all-or-nothing rule. It calls the stock helper twice under one transaction. It also updates SKUs in a consistent order, which matters when two requests reserve the same pair in opposite orders.

```java
package com.example.inventory;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service("transactionalReservations")
public class JdbcStockReservations implements StockReservations {
    private final StockRows rows;

    public JdbcStockReservations(StockRows rows) {
        this.rows = rows;
    }

    @Override
    @Transactional
    public void reserveOne(String sku, int units) {
        rows.decrement(sku, units);
    }

    @Override
    @Transactional // The caller enters the transaction here.
    public void reservePair(String firstSku, String secondSku, int units) {
        boolean firstSortsEarlier = firstSku.compareTo(secondSku) <= 0;
        String earlierSku = firstSortsEarlier ? firstSku : secondSku;
        String laterSku = firstSortsEarlier ? secondSku : firstSku;

        rows.decrement(earlierSku, units);
        rows.decrement(laterSku, units);
    }
}
```

There is no need to put `@Transactional` on every helper. Helpers that run on the same thread and obtain connections through the same Spring-managed `DataSource` can participate in the transaction already in progress. The useful question is which operation should succeed or fail as a unit.

**Key points**
- Put the transaction boundary on the externally called operation that owns the complete change.
- Self-invocation does not enter the proxy, even when the called method is public and annotated.
- The same SQL helper can run with or without a transaction; the call path determines which.

## Under the Hood

Spring’s proxy support applies shared behavior at selected method boundaries. The behavior that surrounds a call is called *advice*. A *pointcut* decides which methods qualify; an *advisor* pairs that selection rule with advice. Here, transaction metadata from `@Transactional` selects the methods, and Spring’s `TransactionInterceptor` supplies the behavior.

### What Spring Builds at Startup

`@EnableTransactionManagement` imports `TransactionManagementConfigurationSelector`. In the default proxy mode, the selector brings in `AutoProxyRegistrar` and `ProxyTransactionManagementConfiguration`. The registrar enables automatic proxy creation. The transaction configuration installs a `BeanFactoryTransactionAttributeSourceAdvisor` and a `TransactionInterceptor`. `AnnotationTransactionAttributeSource` reads the transaction settings, including the annotation on the concrete implementation even when callers use an interface.

Spring constructs `JdbcStockReservations` and injects `StockRows` as usual. A *bean post-processor* is a container hook that can inspect a bean or replace the reference exposed to other beans. On this path, `AbstractAutoProxyCreator.postProcessAfterInitialization` checks whether an advisor applies and wraps the service. Spring does not edit the service’s method body or add transaction calls to its constructor.

`ProxyFactory` assembles the proxy configuration: the target, its exposed interfaces, and the applicable advisors. `DefaultAopProxyFactory` selects `JdkDynamicAopProxy` for this interface-based configuration. The JDK’s `Proxy.newProxyInstance` supplies an object implementing `StockReservations`. Its generated methods forward calls to an `InvocationHandler`, the JDK interface for receiving those calls. Spring’s handler is `JdkDynamicAopProxy`.

No reservation transaction has started at this point. Spring has constructed a callable path and the rules for executing it. It can cache transaction metadata and the method’s ordered list of interceptors, the objects that can run code around the target call. The transaction and its connection belong to a runtime transaction scope, not to the proxy. Multiple calls can participate in that scope and share the bound connection.

### What Happens on a Call

The sequence follows the failing `reservePair("AX-10", "BZ-20", 2)` call with no existing transaction. The test calls the Spring proxy directly, without the separate access proxy.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Proxy as JDK proxy
    participant Tx as Tx advice
    participant Target as Stock service
    participant DB as PostgreSQL
    Caller->>Proxy: reservePair
    Proxy->>Tx: Run transaction advice
    Tx->>DB: Set up transaction connection
    Tx->>Target: Proceed to target
    Target->>DB: UPDATE AX-10
    DB-->>Target: One row updated
    Target->>DB: UPDATE BZ-20
    DB-->>Target: Zero rows updated
    Target-->>Tx: InsufficientStockException
    Tx->>DB: Roll back on same connection
    Tx-->>Proxy: Rethrow
    Proxy-->>Caller: InsufficientStockException
```
1. **Caller** invokes `reservePair` on **JDK proxy**. The generated interface method hands the method and arguments to `JdkDynamicAopProxy.invoke`.
2. **JDK proxy** finds the interceptor chain for the method and begins it with `ReflectiveMethodInvocation.proceed`. **Tx advice**, implemented by `TransactionInterceptor`, runs before **Stock service**.
3. **Tx advice** resolves the transaction settings and asks the transaction manager for a transaction. The manager prepares a JDBC connection for **PostgreSQL**, disabling auto-commit for this transaction. The arrow represents connection setup; it does not require an immediate SQL `BEGIN` from Spring.
4. **Tx advice** proceeds down the chain to **Stock service**. At the end of the chain, Spring invokes the actual method on the target object.
5. **Stock service**, through `StockRows` and `JdbcTemplate`, sends `UPDATE AX-10` to **PostgreSQL**. **PostgreSQL** reports one row updated, but the change is not committed.
6. **Stock service** sends `UPDATE BZ-20` on the same connection. **PostgreSQL** reports zero rows updated because `BZ-20` has only one unit.
7. **Stock service** throws `InsufficientStockException` back through the invocation to **Tx advice**. The zero-row result was not itself a database error; the application made it a failed reservation.
8. **Tx advice** uses the manager to roll back on the same connection to **PostgreSQL**, undoing the first update. It rethrows to **JDK proxy**, which passes the original exception to **Caller**.

The connection is shared without passing it as a method argument. `JdbcTransactionManager` inherits the transaction-start logic in `DataSourceTransactionManager.doBegin`. That logic binds a `ConnectionHolder`, which holds the active connection, to the current thread through `TransactionSynchronizationManager`. The holder is keyed by the `DataSource`. Each `JdbcTemplate` operation obtains its connection through `DataSourceUtils`, which finds that holder rather than borrowing an unrelated connection. When the transaction ends, the manager unbinds the holder, restores connection settings as needed, and releases the connection.

`TransactionInterceptor.invoke` delegates the transaction work to `TransactionAspectSupport.invokeWithinTransaction`. With the default `REQUIRED` setting, the operation starts a transaction when none exists or participates in an existing transaction managed by the same manager. In this example it owns the transaction, so a normal return would commit before the caller sees success. If it joined an outer transaction, the outer boundary would control the final commit.

Compare that with `SelfInvokingReservations`. The bean is still a JDK proxy because `reserveOne` qualifies for advice. But `reservePair` has no transaction advice. The target’s `this.reserveOne` calls never return to `JdkDynamicAopProxy.invoke`. The proxy’s existence is not evidence that a particular method call was advised.

### See It Yourself

Add these logging levels at the top level of `application.yml` and run the test in the final section.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Compare the two pair calls. Both execute the update SQL. Only the correctly placed boundary starts a transaction for `reservePair` and rolls it back. In a debugger, break at `JdkDynamicAopProxy.invoke`, `TransactionInterceptor.invoke`, and `DataSourceTransactionManager.doBegin`. On the broken path, step into `this.reserveOne`: execution goes straight to the target’s method, not back to the proxy.

**Key points**
- Spring builds the proxy and selects eligible advice at startup; transactions start on calls.
- The JDK proxy routes eligible calls through an interceptor chain before invoking the target.
- In this JDBC setup, Spring binds the transaction connection to the calling thread and `DataSource`.
- An existing proxy does not imply that every method or call path is intercepted.

## Boundaries Under Load

A row lock keeps concurrent writers from changing the same row at the same time. When the first update changes `AX-10`, PostgreSQL holds the conflicting row lock until the transaction ends. A later request targeting that SKU can be waiting in PostgreSQL while still occupying a connection from the pool, the bounded set of connections the application reuses.

```mermaid
flowchart LR
    First["First pair request"] --> Holder["Connection holding the row lock"]
    Later["Later pair requests"] --> Waiters["Connections waiting on the row"]
    Waiters --> Holder
    Waiters --> Pool["Pool capacity tied up"]
    Pool -->|Pool exhausted| Queue["New requests wait for a connection"]
```
1. **First pair request** updates the hot SKU on the **Connection holding the row lock**. The lock remains while that request finishes its transaction.
2. **Later pair requests** borrow their own connections and try to update the same SKU. Those become **Connections waiting on the row**.
3. **Connections waiting on the row** cannot proceed until the **Connection holding the row lock** releases it.
4. Those waiting connections cannot serve other work, so the application has **Pool capacity tied up**.
5. When the pool has no connection available, **New requests wait for a connection**, even if they would update a different SKU.

Keep that transaction short. An HTTP callback between the two updates would extend the time the first lock is held, and rolling back PostgreSQL would not undo a callback that already succeeded. Moving the callback is a design decision, not a timeout adjustment. Also distinguish the time spent waiting to borrow a connection from the time spent waiting for a row lock after borrowing one. Measure them separately or you may increase the pool size while the real queue is at the database.

Atomicity alone does not make a read followed by a write safe against concurrent requests. Suppose two transactions both read ten units before either writes. Both compute eight. If both write eight, the database ends at eight even though two reservations of two units reported success.

```sql
SELECT available FROM stock WHERE sku = 'AX-10';

UPDATE stock
SET available = 8 -- Writes a value computed from an earlier read.
WHERE sku = 'AX-10';
```

Use a conditional update that subtracts from the stored value. At PostgreSQL’s default `READ COMMITTED` isolation, a competing update that waits on a row rechecks its condition against the updated row before applying its change. The affected-row count tells you whether this request secured the units.

```sql
UPDATE stock
SET available = available - 2 -- Subtracts from the row being updated.
WHERE sku = 'AX-10' AND available >= 2;
```

A consistent SKU order reduces another failure mode: a *deadlock*, where two transactions each hold a lock the other needs. Without an ordering rule, one request can hold `AX-10` while another holds `BZ-20`, and each can wait for the other. Sorting the keys in `reservePair` removes that particular cycle if all writers follow the same rule. It does not prevent deadlocks involving other tables or writers.

Finally, keep the failure visible at the boundary. Spring rolls back by default for `RuntimeException` and `Error`, not for checked exceptions. Catching the stock exception inside `reservePair` and returning normally can make the interceptor treat a partial update as success. Nor does dispatching the second write to another thread carry the JDBC transaction along: that thread does not have the original connection binding.

**Key points**
- Waiting on a row lock can consume a connection and delay unrelated work.
- A transaction groups writes; conditional SQL protects the stock count from competing writers.
- Acquire locks in a consistent order and keep unrelated work outside the transaction.
- Rollback rules apply to what crosses the boundary, and this JDBC transaction does not follow work to another thread.

## What Proxy Is NOT

### An Adapter or a Facade

An adapter translates between contracts that do not match. A facade offers a simpler entry point to a subsystem. The access proxy does neither: it accepts `reservePair` with the same arguments as its target and preserves the meaning of a successful reservation. It changes who may reach the operation, not the operation the caller asks for.

### A Decorator by Default

A decorator layers an optional responsibility onto an object. Its Java shape can look identical to a hand-written proxy: both can implement the target interface and forward to another object. Name the design after its intent. `AccessCheckedReservations` governs access to the stock service. If you cannot explain what boundary the wrapper controls, the fact that it forwards to another object is not enough reason to call it a proxy.

### A Guarantee That Every Call Is Intercepted

The reference a caller holds matters. A Spring-managed caller holding `StockReservations` can enter through the proxy. Code that calls `new JdbcStockReservations(rows).reservePair("AX-10", "BZ-20", 2)` owns a raw object and does not get Spring’s transaction advice. The annotation is metadata, not executable transaction code.

```mermaid
flowchart LR
    Managed["Caller with the Spring bean"] --> Proxy["Transactional proxy"]
    Proxy --> Target["Managed target"]
    Target --> Helper["Method on the same target"]
    Built["Caller using new"] --> Raw["Unmanaged target"]
```
1. **Caller with the Spring bean** reaches **Transactional proxy** because Spring exposes the wrapped reference for an eligible bean.
2. **Transactional proxy** applies matching advice and then forwards the call to **Managed target**.
3. If **Managed target** calls a **Method on the same target** using `this`, the arrow does not go back through **Transactional proxy**. No new proxy advice runs for that internal call.
4. **Caller using new** reaches **Unmanaged target** directly. Spring has not wrapped the instance, so proxy advice does not run on that call either.

Switching proxy types does not repair either bypass. A JDK proxy exposes calls through interfaces. A class-based proxy uses a generated subclass, which can advise overridable methods without requiring an interface. A final method cannot be overridden and is not advised by that subclass; asking Spring to create a class-based proxy for a final class fails at startup. Neither mode turns `this` into a call through the proxy.

**Key points**
- A proxy preserves the contract instead of translating or simplifying it.
- Wrappers can share the same code shape while serving different design purposes.
- Proxy advice depends on the reference and the call path, not on the annotation alone.

## Putting It All Together

Test where the call enters and what state it leaves behind. An exception assertion alone would pass for both pair implementations: both say there is not enough stock. Reading the committed counts after the call distinguishes a failed reservation from a failed reservation that also lost inventory.

```mermaid
flowchart TD
    Seed["Reset stock to 10 and 1"] --> Denied["Denied through access proxy"]
    Seed --> Broken["Pair through self-invoking bean"]
    Seed --> Correct["Pair through transactional bean"]
    Denied --> NoWrite["SecurityException: 10 and 1"]
    Broken --> Partial["InsufficientStockException: 8 and 1"]
    Correct --> RolledBack["InsufficientStockException: 10 and 1"]
```
1. **Reset stock to 10 and 1** gives each test its own starting state for `AX-10` and `BZ-20`. The branches are separate tests, not successive requests.
2. **Denied through access proxy** attempts a reservation that the stock service could fulfill if called. **SecurityException: 10 and 1** shows that the guard rejected it without spending stock.
3. **Pair through self-invoking bean** enters a Spring proxy but not a transaction for `reservePair`. **InsufficientStockException: 8 and 1** exposes the first update’s independent commit.
4. **Pair through transactional bean** enters the transaction at `reservePair`. **InsufficientStockException: 10 and 1** shows that the second failure undid the first update.

The test deliberately has no `@Transactional` annotation. A test-managed transaction would give both implementations an existing connection and could hide the very difference this test is intended to catch. The broken service is registered only in the test configuration. Explicit qualifiers tell Spring which implementation belongs in each test path.

```java
package com.example.inventory;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringBootTest(classes = {
        InventoryApplication.class, ReservationProxyTest.BrokenPath.class
})
class ReservationProxyTest {
    private final JdbcTemplate jdbc;
    private final StockReservations transactional;
    private final StockReservations selfInvoking;

    @Autowired
    ReservationProxyTest(
            JdbcTemplate jdbc,
            @Qualifier("transactionalReservations") StockReservations transactional,
            @Qualifier("selfInvokingReservations") StockReservations selfInvoking) {
        this.jdbc = jdbc;
        this.transactional = transactional;
        this.selfInvoking = selfInvoking;
    }

    @BeforeEach
    void resetStock() {
        jdbc.update("DELETE FROM stock");
        jdbc.update("""
                INSERT INTO stock (sku, available)
                VALUES ('AX-10', 10), ('BZ-20', 1)
                """);
    }

    @Test
    void deniedCallLeavesStockUntouched() {
        StockReservations denied =
                new AccessCheckedReservations(transactional, () -> false);

        assertThrows(SecurityException.class, () -> denied.reserveOne("AX-10", 2));
        assertStock(10, 1);
    }

    @Test
    void selfInvocationLeavesTheFirstUpdateCommitted() {
        assertTrue(AopUtils.isJdkDynamicProxy(selfInvoking));
        assertThrows(InsufficientStockException.class,
                () -> selfInvoking.reservePair("AX-10", "BZ-20", 2));
        assertStock(8, 1);
    }

    @Test
    void transactionalEntryPointRollsBackTheFirstUpdate() {
        assertTrue(AopUtils.isJdkDynamicProxy(transactional));
        assertThrows(InsufficientStockException.class,
                () -> transactional.reservePair("AX-10", "BZ-20", 2));
        assertStock(10, 1);
    }

    private void assertStock(int expectedFirst, int expectedSecond) {
        assertEquals(expectedFirst, available("AX-10"));
        assertEquals(expectedSecond, available("BZ-20"));
    }

    private int available(String sku) {
        return jdbc.queryForObject(
                "SELECT available FROM stock WHERE sku = ?", Integer.class, sku);
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class BrokenPath {
        @Bean
        StockReservations selfInvokingReservations(StockRows rows) {
            return new SelfInvokingReservations(rows);
        }
    }
}
```

Run the test against the disposable database; the fixture deletes the contents of `stock` before each case.

```bash
mvn -Dtest=ReservationProxyTest test
```

For the combined design, give the caller the access proxy and give that proxy the Spring-managed `StockReservations` bean as its target. A denied call stops before it needs a connection. An allowed call enters the transaction before either stock update. If a single update is the whole operation and you have no access or other boundary to enforce, do not add a proxy just to get atomicity that the database statement already provides.

**Key points**
- Compose the access check outside the transaction when the check does not need that transaction.
- Test the caller-visible result and the committed state through the actual proxy reference.
- Use a proxy when you can name the boundary it controls and show that calls cross it.
