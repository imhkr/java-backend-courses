# Working with Multiple Databases

Checkout saves a $25.00 order in the Orders database. Finance wants a copy in Ledger, a separate database, so its reports do not compete with checkout queries. The first implementation saves the order and then calls a second repository to write the copy.

In staging, the order rolls back but the Ledger row survives. Each database made its own commit decision. The annotation on checkout controlled the Orders transaction, not the Ledger transaction.

Finance can wait for its copy, but it must never report an order that checkout rolled back. So checkout saves the order and a delivery record together in Orders. Either both survive or neither does.

A worker delivers that record to Ledger later. If the worker crashes after Ledger commits, another worker can try again without creating a second Ledger row.

**A multiple-database JPA setup gives each database its own connection source, entity mappings, and local transaction manager, and requires an explicit plan for work that crosses those boundaries.**

## Draw the Database Boundary

A `DataSource` supplies JDBC connections. Here each data source is a pool: it lends connections to callers and takes them back for reuse. Each pool has its own database address, credentials, and connection limit.

A *persistence unit* is a set of entity mappings and database settings. Its `EntityManagerFactory` creates entity managers, which track loaded and changed entities in memory. A `JpaTransactionManager` starts, commits, and rolls back transactions for one factory. *Local* means one database resource, not a database running on the same machine as Java.

```mermaid
flowchart LR
    OR["Orders repositories"] --> OF["Orders factory"]
    OF --> OP["Orders pool"]
    OP --> OD["Orders DB"]
    LR["Ledger repositories"] --> LF["Ledger factory"]
    LF --> LP["Ledger pool"]
    LP --> LD["Ledger DB"]
```
1. Orders repositories use Orders factory, which maps the checkout entities.
2. Orders factory uses Orders pool to get connections to Orders DB.
3. Ledger repositories use Ledger factory, which maps reporting entities.
4. Ledger factory uses Ledger pool to reach Ledger DB. Running both paths on one Java thread does not combine their transactions.

Use separate databases when you need independent ownership, credentials, or capacity. Two databases on one PostgreSQL server still share that server's resources and can go down together. If you only need to organize tables, consider two *schemas*, or namespaces within one database. One PostgreSQL connection can update both schemas in one transaction if its role has permission.

**Key points**
- Give each independent database a data source, an entity manager factory, and a local transaction manager.
- Separate databases change what can commit together, not just where tables live.
- Prefer schemas when you need namespaces but want one local commit.

## Wire Both Persistence Units

Use distinct packages for Orders and Ledger. The entity scan tells a factory what it can map. The repository scan tells Spring Data which interfaces to register and which factory and manager their proxies should use.

```mermaid
flowchart LR
    OS["Orders settings"] --> OC["Orders configuration"]
    OP["Orders package"] --> OC
    OC --> OW["Orders wiring"]
    LS["Ledger settings"] --> LC["Ledger configuration"]
    LP["Ledger package"] --> LC
    LC --> LW["Ledger wiring"]
```
1. Orders settings supply connection and pool properties to Orders configuration.
2. Orders package limits what Orders configuration scans. Orders wiring binds those repositories to the named Orders factory and manager.
3. Ledger settings supply independent connection and pool properties to Ledger configuration.
4. Ledger package limits the second scan. Ledger wiring binds those repositories to the named Ledger factory and manager.

### Application and Configuration

This non-web application uses a real PostgreSQL database for each unit. Put the dependencies in `build.gradle`:

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories { mavenCentral() }

java {
    toolchain { languageVersion = JavaLanguageVersion.of(25) }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-data-jpa'
    runtimeOnly 'org.postgresql:postgresql'
    testImplementation 'org.springframework.boot:spring-boot-starter-test'
    testRuntimeOnly 'org.junit.platform:junit-platform-launcher'
}

tasks.named('test') { useJUnitPlatform() }
```

```java
package com.example.multidb;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@SpringBootApplication
@EnableTransactionManagement
public class MultipleDatabasesApplication {
    public static void main(String[] arguments) {
        SpringApplication.run(MultipleDatabasesApplication.class, arguments);
    }
}
```

In `src/main/resources/application.yml`, use `jdbc-url`, not `url`, because these properties bind directly to `HikariDataSource`. The connection timeout is a pool wait in milliseconds, not a limit on how long SQL can run.

```yaml
app:
  datasource:
    orders:
      jdbc-url: "${ORDERS_JDBC_URL:jdbc:postgresql://localhost:5432/orders}"
      username: "${ORDERS_DB_USER}"
      password: "${ORDERS_DB_PASSWORD}"
      pool-name: OrdersPool
      maximum-pool-size: 8
      connection-timeout: 2000
    ledger:
      jdbc-url: "${LEDGER_JDBC_URL:jdbc:postgresql://localhost:5432/ledger}"
      username: "${LEDGER_DB_USER}"
      password: "${LEDGER_DB_PASSWORD}"
      pool-name: LedgerPool
      maximum-pool-size: 4
      connection-timeout: 2000
```

`@Qualifier` narrows the candidates for a dependency. In this configuration, its value matches the bean name. `@Primary` prefers Orders when a caller asks for a single bean by type without a qualifier; it also makes Orders the fallback for an unqualified service transaction here. The repository references are separate: their defaults are the literal names `entityManagerFactory` and `transactionManager`. `@Primary` does not replace either name. Do not scan the common parent package twice: both scans would try to register the same repositories.

```java
package com.example.multidb.config;

import com.example.multidb.ledger.LedgerEntry;
import com.example.multidb.orders.PurchaseOrder;
import com.zaxxer.hikari.HikariDataSource;
import jakarta.persistence.EntityManagerFactory;
import java.util.Map;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;
import org.springframework.data.jpa.repository.config.EnableJpaRepositories;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.orm.jpa.JpaTransactionManager;
import org.springframework.orm.jpa.LocalContainerEntityManagerFactoryBean;
import org.springframework.orm.jpa.vendor.HibernateJpaVendorAdapter;

@Configuration(proxyBeanMethods = false)
@EnableJpaRepositories(
        basePackages = "com.example.multidb.orders",
        entityManagerFactoryRef = "ordersEntityManagerFactory",
        transactionManagerRef = "ordersTransactionManager")
class OrdersJpaConfiguration {
    @Bean
    @Primary
    @ConfigurationProperties("app.datasource.orders")
    HikariDataSource ordersDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @Primary
    LocalContainerEntityManagerFactoryBean ordersEntityManagerFactory(
            @Qualifier("ordersDataSource") DataSource source) {
        return JpaUnits.create(source, "orders", PurchaseOrder.class);
    }

    @Bean
    @Primary
    JpaTransactionManager ordersTransactionManager(
            @Qualifier("ordersEntityManagerFactory") EntityManagerFactory factory) {
        return new JpaTransactionManager(factory);
    }

    @Bean
    JdbcClient ordersJdbc(@Qualifier("ordersDataSource") DataSource source) {
        return JdbcClient.create(source);
    }
}

@Configuration(proxyBeanMethods = false)
@EnableJpaRepositories(
        basePackages = "com.example.multidb.ledger",
        entityManagerFactoryRef = "ledgerEntityManagerFactory",
        transactionManagerRef = "ledgerTransactionManager")
class LedgerJpaConfiguration {
    @Bean
    @ConfigurationProperties("app.datasource.ledger")
    HikariDataSource ledgerDataSource() {
        return new HikariDataSource();
    }

    @Bean
    LocalContainerEntityManagerFactoryBean ledgerEntityManagerFactory(
            @Qualifier("ledgerDataSource") DataSource source) {
        return JpaUnits.create(source, "ledger", LedgerEntry.class);
    }

    @Bean
    JpaTransactionManager ledgerTransactionManager(
            @Qualifier("ledgerEntityManagerFactory") EntityManagerFactory factory) {
        return new JpaTransactionManager(factory);
    }
}

final class JpaUnits {
    static LocalContainerEntityManagerFactoryBean create(
            DataSource source, String name, Class<?> entityType) {
        var factory = new LocalContainerEntityManagerFactoryBean();
        factory.setDataSource(source);
        factory.setPersistenceUnitName(name);
        factory.setPackagesToScan(entityType.getPackageName());
        factory.setJpaVendorAdapter(new HibernateJpaVendorAdapter());
        factory.setJpaPropertyMap(Map.of("hibernate.hbm2ddl.auto", "validate"));
        return factory;
    }
}
```

`javax.sql.DataSource` belongs to Java SE; persistence annotations come from `jakarta.persistence`. Set `validate` on both factories yourself. It checks mapped tables without changing them, and these manually built factories do not automatically inherit Boot's JPA properties.

### The Checkout Write

A *transactional outbox* is a table of work to deliver later, written in the same transaction as the business change. This one stores an order ID and an amount in cents. Use JPA for the order and JDBC for the outbox so the worker can use PostgreSQL's row-locking features directly.

```java
package com.example.multidb.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {
    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "amount_in_cents", nullable = false)
    private long amountInCents;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(long amountInCents) {
        if (amountInCents <= 0) {
            throw new IllegalArgumentException("Order amount must be positive");
        }
        this.amountInCents = amountInCents;
    }

    public UUID id() {
        return id;
    }
}

interface OrderRepository extends JpaRepository<PurchaseOrder, UUID> {
}
```

```java
package com.example.multidb.orders;

import java.util.UUID;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {
    private final OrderRepository orders;
    private final JdbcClient jdbc;

    public OrderService(OrderRepository orders, @Qualifier("ordersJdbc") JdbcClient jdbc) {
        this.orders = orders;
        this.jdbc = jdbc;
    }

    @Transactional(transactionManager = "ordersTransactionManager")
    public UUID place(long amountInCents) {
        var order = orders.save(new PurchaseOrder(amountInCents));
        jdbc.sql("""
                insert into ledger_work (order_id, amount_in_cents)
                values (:id, :amount)
                """).param("id", order.id()).param("amount", amountInCents)
                .update(); // Uses the JDBC connection of the Orders JPA transaction.
        return order.id();
    }
}
```

Ledger delivery is *idempotent*: repeating it has the same intended effect as doing it once. The order ID is the primary key because there is one immutable Ledger entry per order. `ON CONFLICT` lets PostgreSQL settle concurrent duplicates inside the insert. Checking for a row before inserting would leave a race.

```java
package com.example.multidb.ledger;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.util.UUID;

@Entity
@Table(name = "ledger_entry")
public class LedgerEntry {
    @Id
    @Column(name = "order_id")
    private UUID orderId;

    @Column(name = "amount_in_cents", nullable = false)
    private long amountInCents;

    protected LedgerEntry() {
    }
}
```

```java
package com.example.multidb.ledger;

import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.transaction.annotation.Transactional;

public interface LedgerRepository extends JpaRepository<LedgerEntry, UUID> {
    @Modifying
    @Transactional(transactionManager = "ledgerTransactionManager")
    @Query(value = """
            insert into ledger_entry (order_id, amount_in_cents)
            values (:id, :amount)
            on conflict (order_id) do nothing
            """, nativeQuery = true)
    int insertOnce(@Param("id") UUID orderId, @Param("amount") long amountInCents);

    @Override
    @Transactional(transactionManager = "ledgerTransactionManager", readOnly = true)
    boolean existsById(UUID orderId);
}
```

### Migrate Each Database

Give Flyway two targets and two script locations. Orders and Ledger each get their own `flyway_schema_history`, so both can have a version `1`. Run migrations before application startup, using migration credentials separate from the application's runtime credentials in production. With Liquibase, the equivalent is one run per database URL and changelog, each with its own `DATABASECHANGELOG`.

`db/orders/V1__orders.sql`:

```sql
create table purchase_order (
    id uuid primary key,
    amount_in_cents bigint not null check (amount_in_cents > 0)
);

create table ledger_work (
    order_id uuid primary key,
    amount_in_cents bigint not null check (amount_in_cents > 0),
    state text not null default 'PENDING'
        check (state in ('PENDING', 'IN_FLIGHT', 'DONE', 'DEAD')),
    ready_at timestamptz not null default now(),
    lease_token uuid,
    attempts integer not null default 0,
    finished_at timestamptz
);

create index ledger_work_due on ledger_work (ready_at, order_id)
    where state in ('PENDING', 'IN_FLIGHT');
```

`db/ledger/V1__ledger.sql`:

```sql
create table ledger_entry (
    order_id uuid primary key,
    amount_in_cents bigint not null check (amount_in_cents > 0)
);
```

**Key points**
- Set both repository references explicitly; qualify transaction boundaries that matter.
- JPA and JDBC can share a local transaction when both use the same configured data source.
- Migrate each database independently, then validate its mapped tables at startup.

## Under the Hood

### What Spring Builds at Startup

`@EnableJpaRepositories` imports `JpaRepositoriesRegistrar`. Each scan registers a `JpaRepositoryFactoryBean` for each repository it finds. Each definition references a shared `EntityManager` proxy created for the named factory and identifies the transaction manager by bean name for repository transaction advice. That name governs repository transaction defaults; it does not qualify a separate service method.

Spring binds each Hikari instance before Hibernate builds its unit. `LocalContainerEntityManagerFactoryBean` supplies the unit name, managed classes, and data source to `HibernatePersistenceProvider`. Hibernate builds a `SessionFactory`, its implementation of `EntityManagerFactory`, and validates the mapped tables. That validation requests connections from **both** pools during startup; neither pool waits for the first checkout to be used.

`JpaRepositoryFactory` builds repository proxies. Standard operations such as `save` go to `SimpleJpaRepository`. It uses an entity manager proxy from `SharedEntityManagerCreator`, not one Hibernate session shared by all callers. The proxy looks up the entity manager bound to the current thread for its factory.

### What Happens on `place(2500)`

This trace assumes the caller enters through the service proxy with no existing Orders transaction.

```mermaid
sequenceDiagram
    participant P as Service proxy
    participant T as Orders TM
    participant S as OrderService target
    participant R as Orders repository
    participant H as Hibernate
    participant J as Orders JDBC
    participant D as Orders DB
    P->>T: Begin Orders transaction
    T->>H: Open entity manager and begin JPA transaction
    T->>T: Bind JDBC connection holder and entity manager holder
    T-->>P: Return transaction status
    P->>S: Invoke place(2500)
    S->>R: Save new order
    R->>H: Persist through shared entity manager
    H->>H: Assign UUID and queue insert
    H-->>R: Return from persist
    R-->>S: Return saved order
    S->>J: Enqueue work
    J->>D: Insert work on bound connection
    D-->>J: Return update result
    J-->>S: Return update count
    S-->>P: Return ID from method body
    P->>T: Commit Orders transaction
    T->>H: Commit JPA transaction
    H->>D: Flush order insert
    H->>D: Commit both writes
    D-->>H: Confirm commit
    H-->>T: Return from JPA commit
    T->>T: Unbind and close resources
    T-->>P: Return after commit
```
1. Service proxy runs `TransactionInterceptor`, which selects Orders TM, the `ordersTransactionManager` bean.
2. Orders TM creates a Hibernate session through the Orders factory and begins its JPA transaction. `TransactionSynchronizationManager` binds an `EntityManagerHolder` keyed by factory and a JDBC connection holder keyed by data source to the current thread. Ledger looks up different keys.
3. Service proxy invokes the target, which calls `save`. `SimpleJpaRepository` sees a new entity and calls `persist`. The shared entity manager delegates to Hibernate, which assigns the UUID and queues the order insert.
4. The target then calls Orders JDBC. `JdbcClient` uses Spring JDBC, which obtains the bound connection through `DataSourceUtils`. Orders DB executes the work insert, but it is not committed yet.
5. The method body returns the ID to Service proxy. Orders TM calls `EntityTransaction.commit()`. Hibernate *flushes*, meaning it sends the queued order insert to Orders DB. The database then commits both writes together.
6. Orders DB confirms the commit. Orders TM unbinds the resources and closes the session; Service proxy can now return the ID. If the flush fails, this caller gets an exception rather than an ID.

If `place` joins an existing Orders transaction, it can return an ID before that outer transaction commits. Do not use that ID as proof of success. A call from one method to another on the same service instance also does not cross the proxy, and handing work to a new thread does not carry the original transaction with it.

### See It Yourself

Merge these levels into `application.yml` and run the tests below with `gradle test --info`. Look for the JDBC outbox insert before Hibernate's order insert. A SQL log shows execution, not commit.

```yaml
logging:
  level:
    org.springframework.orm.jpa: DEBUG
    org.springframework.jdbc.core: DEBUG
    org.hibernate.SQL: DEBUG
```

Set breakpoints in `JpaTransactionManager.doBegin` and `JpaTransactionManager.doCommit`. In the rollback test, inspect each manager's factory and watch Ledger commit while the outer Orders transaction remains open.

**Key points**
- Spring builds factories at startup and opens sessions for transactions at runtime.
- The thread-bound resources are keyed by factory and data source, not by the last repository called.
- An ID can exist before flush, and a flush can succeed before commit.

## Plan for Partial Failure

The direct-write version below does not meet checkout's requirement. Ledger can commit before Orders does. Adding an Orders qualifier to the service annotation clarifies which transaction it controls but does not close that gap. Keep this class in test sources to demonstrate the failure.

```java
package com.example.multidb.orders;

import com.example.multidb.ledger.LedgerRepository;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class DirectLedgerOrderService {
    private final OrderRepository orders;
    private final LedgerRepository ledger;

    public DirectLedgerOrderService(OrderRepository orders, LedgerRepository ledger) {
        this.orders = orders;
        this.ledger = ledger;
    }

    @Transactional // Defaults to Orders, not both databases.
    public UUID place(long amountInCents) {
        var order = orders.save(new PurchaseOrder(amountInCents));
        ledger.insertOnce(order.id(), amountInCents); // Ledger can commit here.
        return order.id();
    }
}
```

### Claim, Deliver, Acknowledge

A *claim* reserves work for one worker for a limited time, called a *lease*. The worker commits the claim in Orders, writes to Ledger in a separate transaction, then opens a new Orders transaction to record the outcome. No Orders transaction stays open while Ledger is slow.

```mermaid
stateDiagram-v2
    [*] --> PENDING: Checkout commits
    PENDING --> IN_FLIGHT: Worker claims due work
    IN_FLIGHT --> PENDING: Worker records failure with attempts left
    IN_FLIGHT --> IN_FLIGHT: Worker reclaims expired lease with attempts left
    IN_FLIGHT --> DONE: Worker acknowledges delivery with matching token
    IN_FLIGHT --> DEAD: Worker records final failure or poll selects expired capped claim
    DONE --> [*]: Pruning deletes row after retention
```
1. Checkout commits the order and a `PENDING` row together.
2. A worker moves a due `PENDING` row to `IN_FLIGHT`, gives it a lease token, and commits the claim.
3. With attempts left, the worker records failure using the matching token and returns the row to `PENDING` with a later eligibility time.
4. An expired `IN_FLIGHT` lease with attempts left can be claimed again. The new token prevents the old worker from changing Orders after reassignment.
5. After Ledger commits, the worker can move the row to `DONE` as long as the state and token still match, even if its lease has expired. An insert that finds the same order already present counts as success.
6. At the attempt cap, the worker can record a final failure with the matching token, or a later poll can select the expired claim and mark it `DEAD` for investigation.
7. After the retention period, pruning removes `DONE` rows. It does not remove unresolved work.

`SELECT … FOR UPDATE SKIP LOCKED` locks the selected row and skips rows another worker already holds. The claim updates that row before releasing the lock at commit. It sorts by `ready_at`, which holds the next eligible time for `PENDING` work or the lease expiry for `IN_FLIGHT` work. Each worker claims one record at a time so a batch does not sit idle while its leases expire.

```java
package com.example.multidb.orders;

import com.example.multidb.ledger.LedgerRepository;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

@Component
public class LedgerRelay {
    private static final Logger LOG = LoggerFactory.getLogger(LedgerRelay.class);
    private static final int MAX_ATTEMPTS = 5;

    private static final String CLAIM = """
            with candidate as (
                select order_id from ledger_work
                where state in ('PENDING', 'IN_FLIGHT')
                  and ready_at <= statement_timestamp()
                order by ready_at, order_id
                limit 1 for update skip locked
            ), changed as (
                update ledger_work work
                set state = case when attempts >= :cap then 'DEAD' else 'IN_FLIGHT' end,
                    lease_token = case when attempts >= :cap then null else :token end,
                    ready_at = statement_timestamp() + interval '30 seconds',
                    attempts = least(attempts + 1, :cap),
                    finished_at = case when attempts >= :cap then statement_timestamp() end
                from candidate
                where work.order_id = candidate.order_id
                returning work.order_id, work.amount_in_cents, work.attempts, work.state
            )
            select order_id, amount_in_cents, attempts
            from changed where state = 'IN_FLIGHT'
            """;

    private static final String FINISH = """
            update ledger_work
            set state = :nextState,
                lease_token = null,
                ready_at = statement_timestamp() + (:delay * interval '1 second'),
                finished_at = case when :nextState <> 'PENDING' then statement_timestamp() end
            where order_id = :id and state = 'IN_FLIGHT' and lease_token = :token
            """;

    private final JdbcClient jdbc;
    private final LedgerRepository ledger;
    private final TransactionTemplate ordersTransaction;

    public LedgerRelay(@Qualifier("ordersJdbc") JdbcClient jdbc, LedgerRepository ledger,
            @Qualifier("ordersTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.ledger = ledger;
        this.ordersTransaction = new TransactionTemplate(manager);
    }

    public void runOnce() {
        if (TransactionSynchronizationManager.isActualTransactionActive()
                || TransactionSynchronizationManager.isSynchronizationActive()) {
            throw new IllegalStateException("Poll with no surrounding Spring transaction");
        }

        UUID token = UUID.randomUUID();
        Claim claim = ordersTransaction.execute(status -> jdbc.sql(CLAIM)
                .param("cap", MAX_ATTEMPTS).param("token", token)
                .query((row, rowNumber) -> new Claim(row.getObject("order_id", UUID.class),
                        row.getLong("amount_in_cents"), row.getInt("attempts")))
                .optional().orElse(null)); // Claim transaction commits before delivery.
        if (claim == null) {
            return;
        }

        String nextState = "DONE";
        long delay = 0;
        try {
            ledger.insertOnce(claim.orderId(), claim.amount());
        } catch (RuntimeException failure) {
            LOG.warn("Ledger delivery failed for {}", claim.orderId(), failure);
            nextState = claim.attempts() >= MAX_ATTEMPTS ? "DEAD" : "PENDING";
            if ("PENDING".equals(nextState)) {
                delay = (1L << claim.attempts()) + ThreadLocalRandom.current().nextInt(3);
            }
        }

        finish(claim.orderId(), token, nextState, delay);
    }

    private void finish(UUID orderId, UUID token, String nextState, long delay) {
        ordersTransaction.executeWithoutResult(status -> {
            int updated = jdbc.sql(FINISH).param("nextState", nextState).param("delay", delay)
                    .param("id", orderId).param("token", token).update();
            if (updated == 0) {
                LOG.info("Claim has changed for {}", orderId);
            }
        });
    }

    private record Claim(UUID orderId, long amount, int attempts) {
    }
}
```

Call `runOnce` on a dedicated scheduler or worker thread. Each poll handles at most one claim; if it finds no due work or marks an expired final claim `DEAD`, poll again on the next tick. The claim returns scalar values, not entities whose usefulness depends on an open persistence context.

The cap is five attempts, including the first claim and any claim lost to a crash. *Backoff* delays a retry; the first failure here waits two to four seconds, including random variation called *jitter*. Because the worker records a future `ready_at` instead of sleeping or throwing out of the delivery loop, later due work can proceed. Repeatedly failing records stop consuming worker time when they become `DEAD`. Alert on that state, inspect Ledger by order ID, and requeue with the same ID only after addressing the failure. `DEAD` does not prove Ledger never committed.

If a worker pauses longer than its lease, two workers can attempt the same insert. The token protects Orders from a stale acknowledgment; the unique key protects Ledger from duplicate rows. If acknowledgment itself fails, leave recovery to lease expiry. This design allows repeated delivery attempts, not exactly-once execution.

Bound worker concurrency and Ledger SQL and network waits. A lease is not a cancellation mechanism. Six application instances with the sample pool sizes can open up to 48 Orders and 24 Ledger connections; budget both against the actual database servers. Monitor pool waits, oldest undelivered work, expired claims, and `DEAD` rows. Use a single pruning job to delete old `DONE` rows in short transactions:

```sql
delete from ledger_work
where order_id in (
    select order_id from ledger_work
    where state = 'DONE' and finished_at < now() - interval '7 days'
    order by finished_at, order_id
    limit 1000
);
```

**Key points**
- Commit the claim before contacting Ledger, then acknowledge in a new Orders transaction.
- Use lease expiry for crash recovery, a token for stale workers, and a stable key for duplicate delivery.
- Back off retries, investigate `DEAD` records, and prune completed work in bounded batches.

## What Working with Multiple Databases Is NOT

```mermaid
flowchart LR
    A["Two fixed units"] --> B["Replica selection needs a rule"]
    A --> C["Cross-unit links use IDs"]
    A --> D["Atomic commit needs a coordinator"]
```
1. Two fixed units bind repositories at startup. Replica selection needs a rule that picks a connection target at runtime.
2. Cross-unit links use IDs because a factory only manages the entities mapped in its own unit.
3. Atomic commit needs a coordinator when independent databases must follow one commit decision.

### Automatic Tenant or Replica Routing

A tenant is a customer or organization whose data must be isolated. A replica is a copy of a database that can serve queries. Choosing a connection target at runtime is *routing*. Neither `@Primary` nor `@Transactional(readOnly = true)` routes connections by itself.

For a primary and replica serving the **same** Orders mappings, keep one Orders factory. Replace its effective data source with this wrapper and give the Orders JDBC client the same wrapper. Use a replica pool configured as read-only and match its default isolation and auto-commit settings to the writer's.

```java
package com.example.multidb.config;

import javax.sql.DataSource;
import org.springframework.jdbc.datasource.LazyConnectionDataSourceProxy;

public final class ReplicaConnections {
    public static DataSource create(DataSource writer, DataSource replica) {
        var lazy = new LazyConnectionDataSourceProxy(writer);
        lazy.setReadOnlyDataSource(replica);
        return lazy;
    }
}
```

The order matters: Spring and Hibernate prepare the transaction on a lazy JDBC handle, setting the read-only flag before the first statement acquires the physical connection. For this Hibernate setup, keep `HibernateJpaDialect` connection preparation enabled and use `hibernate.connection.handling_mode=DELAYED_ACQUISITION_AND_HOLD`. Do not force early acquisition by unwrapping the connection. Once a transaction has a physical connection, it does not change targets. Check both paths with `select pg_is_in_recovery();`.

For *read-your-writes*, the guarantee that your next read includes your committed change, the simplest policy is to start a fresh writer-routed transaction after the write commits. With this wrapper, leave `readOnly` false for that read. If the read must go to a PostgreSQL replica, call `pg_current_wal_insert_lsn()` on the same writer after commit returns. The insert position includes the commit record even if asynchronous commit let checkout return before that record was written to disk. WAL is PostgreSQL's write-ahead log. Wait until `pg_last_wal_replay_lsn()` on the **specific replica** reaches that position on the same replication timeline, then start the read with a fresh snapshot there. Use a bounded wait and fall back to the writer if replay is late or the replica's lineage is uncertain. A fixed sleep proves nothing about replay.

### A Cross-Database Object Graph

`@ManyToOne` points to an entity mapped by the same factory. It cannot link `LedgerEntry` to `PurchaseOrder` in another unit, and JPQL cannot join the two units. Store the order ID and load the related data explicitly. Two reads from independent databases do not provide a common point-in-time snapshot.

### A Distributed Transaction

If both writes must commit atomically, first ask whether they can live in one database. If they cannot, Jakarta Transactions (JTA) provides the transaction interfaces, and XA lets participating resources *prepare*: each durably promises it can follow the coordinator's eventual commit or rollback decision. That protocol is called *two-phase commit*.

For an alternative XA deployment, use a Jakarta-compatible Narayana release (`org.jboss.narayana.jta:narayana-jta`) and expose that coordinator's `UserTransaction` and `TransactionManager` as Spring beans. This configuration connects Spring to the coordinator through the Jakarta Transactions interfaces; it does not turn the local Hikari pools into XA resources.

```java
package com.example.xa;

import jakarta.transaction.TransactionManager;
import jakarta.transaction.UserTransaction;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.transaction.jta.JtaTransactionManager;

@Configuration(proxyBeanMethods = false)
public class XaCoordinatorConfiguration {
    @Bean
    JtaTransactionManager globalTransactionManager(
            UserTransaction userTransaction, TransactionManager transactionManager) {
        return new JtaTransactionManager(userTransaction, transactionManager);
    }
}
```

Replace the local transaction wiring for the synchronous writes. Give each JTA persistence unit a JTA-managed data source backed by a PostgreSQL `PGXADataSource`; the managed pools must enlist their connections with Narayana. Configure both factories with `setJtaDataSource` and Hibernate's JTA integration for the same coordinator. Point both repository manager references and the service transaction annotation at `globalTransactionManager`. Set `max_prepared_transactions` to a suitable nonzero value on each PostgreSQL server instance hosting an enlisted database, once if both databases share an instance. Persist Narayana's decision log across restarts and configure recovery access to both XA resources. Test a restart between prepare and commit; `pg_prepared_xacts` shows transactions still awaiting resolution. They can hold locks until recovery finishes.

*Best-effort one-phase commit* means committing local transactions in a chosen order without a prepare step. The direct-write example effectively commits Ledger first. If Orders then fails, reconciliation or compensation must repair a commit you cannot undo. The old Spring Data Commons `ChainedTransactionManager` implemented ordered local commits and was deprecated in 2.5. It was not a Spring Boot API removed in Boot 3; Boot 3 removed its built-in Atomikos integration. A chained manager is not a substitute for XA.

**Key points**
- For read-your-writes, route to the writer or verify replay on the replica that will serve the read.
- Cross-unit references are IDs, not JPA associations.
- XA coordinates a durable decision; ordered local commits and an outbox do not.

## Putting It All Together

Use two disposable PostgreSQL databases. Run each Flyway command against its own database before starting the application or tests. The tests run with no test-wide transaction or background scheduler, so their commit points are visible and the relay runs only when called.

```mermaid
flowchart LR
    A["Two migrated databases"] --> B["Roll back direct checkout"]
    B --> C["Only Ledger row survives"]
    A --> D["Replay expired claim"]
    D --> E["Ledger row remains and work is done"]
```
1. Two migrated databases provide real connection and transaction boundaries for both tests.
2. Roll back direct checkout after its Ledger commit. Only Ledger row survives, proving the Orders rollback cannot reach it.
3. Replay expired claim after Ledger has already committed. Ledger row remains and work is done, proving that recovery can acknowledge a duplicate delivery.

```bash
FLYWAY_URL="$ORDERS_JDBC_URL" FLYWAY_USER="$ORDERS_MIGRATION_USER" \
  FLYWAY_PASSWORD="$ORDERS_MIGRATION_PASSWORD" \
  flyway -locations=filesystem:db/orders migrate

FLYWAY_URL="$LEDGER_JDBC_URL" FLYWAY_USER="$LEDGER_MIGRATION_USER" \
  FLYWAY_PASSWORD="$LEDGER_MIGRATION_PASSWORD" \
  flyway -locations=filesystem:db/ledger migrate

gradle test
```

The Orders `TransactionTemplate` gives the first test an explicit rollback boundary. The Ledger assertion calls the repository method declared with `ledgerTransactionManager`; it does not rely on an unqualified service transaction. The second test sets the lease into the past instead of waiting 30 seconds.

```java
package com.example.multidb;

import static org.assertj.core.api.Assertions.assertThat;

import com.example.multidb.ledger.LedgerRepository;
import com.example.multidb.orders.DirectLedgerOrderService;
import com.example.multidb.orders.LedgerRelay;
import com.example.multidb.orders.OrderService;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@SpringBootTest
class DatabaseBoundariesTest {
    private final DirectLedgerOrderService direct;
    private final OrderService checkout;
    private final LedgerRelay relay;
    private final LedgerRepository ledger;
    private final JdbcClient jdbc;
    private final TransactionTemplate ordersTransaction;

    @Autowired
    DatabaseBoundariesTest(DirectLedgerOrderService direct, OrderService checkout,
            LedgerRelay relay, LedgerRepository ledger, @Qualifier("ordersJdbc") JdbcClient jdbc,
            @Qualifier("ordersTransactionManager") PlatformTransactionManager manager) {
        this.direct = direct;
        this.checkout = checkout;
        this.relay = relay;
        this.ledger = ledger;
        this.jdbc = jdbc;
        this.ordersTransaction = new TransactionTemplate(manager);
    }

    @Test
    void ordersRollbackDoesNotUndoLedgerCommit() {
        UUID orderId = ordersTransaction.execute(status -> {
            UUID id = direct.place(2_500);
            status.setRollbackOnly();
            return id;
        });

        assertThat(jdbc.sql("select count(*) from purchase_order where id = :id")
                .param("id", orderId).query(Long.class).single()).isZero();
        assertThat(ledger.existsById(orderId)).isTrue();
    }

    @Test
    void expiredClaimRecoversAfterLedgerCommit() {
        UUID orderId = checkout.place(2_500);
        assertThat(ledger.insertOnce(orderId, 2_500)).isEqualTo(1);

        assertThat(jdbc.sql("""
                update ledger_work
                set state = 'IN_FLIGHT', attempts = 1, lease_token = :token,
                    ready_at = now() - interval '1 second'
                where order_id = :id
                """).param("token", UUID.randomUUID()).param("id", orderId).update())
                .isEqualTo(1); // Durable state left by a worker that never acknowledged.

        relay.runOnce();

        assertThat(ledger.existsById(orderId)).isTrue();
        assertThat(jdbc.sql("select state from ledger_work where order_id = :id")
                .param("id", orderId).query(String.class).single()).isEqualTo("DONE");
    }
}
```

**Key points**
- Test independent commits against two real databases, with transaction managers named explicitly.
- Verify recovery from a committed Ledger write with no recorded acknowledgment.
- Keep checkout's invariant local and make reporting lag measurable.
