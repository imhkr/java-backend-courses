# @DataJpaTest

The billing team lets an account reuse an invoice number once the original invoice is paid. Its first test saves an invoice, looks it up, and passes.

Then two requests create an open invoice with the same number for the same account. The test never tried a duplicate. It also never checked whether the lookup read a database row or returned the object it had just saved.

The team installs the uniqueness rule in PostgreSQL and runs the test against that same database engine. It gives the lookup several plausible matches so that leaving out any one filter makes the test fail.

Now the suite can tell the team three different things: whether the lookup finds the right row, whether PostgreSQL rejects a duplicate, and whether a later transaction can see a saved invoice. A transaction groups database operations so they can be committed or rolled back together.

**`@DataJpaTest` is a Spring Boot test slice that loads the parts needed to test JPA persistence and rolls back each test’s transaction by default.**

## Pick the Boundary You Need

A test slice loads one part of the application. Here, Jakarta Persistence (JPA) defines how Java objects are mapped to database rows. Hibernate implements that API, Spring Data JPA implements repository interfaces, and a data source supplies database connections. The slice normally leaves out controllers, ordinary services, and the HTTP server.

“Save worked” can mean three things. Hibernate accepted the object. PostgreSQL accepted the SQL. Or the transaction committed and a later transaction can see the row. A test can prove the first without proving either of the others.

```mermaid
flowchart TD
    Q["What must the test prove?"] --> R["Find the right row"]
    Q --> V["Reject an invalid write"]
    Q --> C["Observe a committed write"]
    R --> F["Flush clear and query"]
    V --> M["Apply the migration and assert at flush or commit"]
    C --> T["Commit and start a new transaction"]
```
1. **What must the test prove?** Pick the outcome before choosing where to make the assertion.
2. **Find the right row** leads to **Flush clear and query**. Flush sends pending writes to the database. Clear removes objects Hibernate is tracking so a lookup cannot just return one of them.
3. **Reject an invalid write** leads to **Apply the migration and assert at flush or commit**. For the invoice index, assert at the flush that sends the insert. For a constraint that remains deferred until commit, flush first and then assert on the commit attempt.
4. **Observe a committed write** leads to **Commit and start a new transaction**. Only a separate transaction can prove visibility beyond the writer’s own transaction.

An embedded database can be enough for a portable query. It cannot tell you whether PostgreSQL accepts your migration or enforces an index with a condition on its rows. Use PostgreSQL here. You pay to start a database process, but you test the rule where it runs.

**Key points**
- Choose separately whether to test mapping, database enforcement, or committed visibility.
- Use the production database engine when the rule depends on that engine.

## Build the Slice on PostgreSQL

You need JDK 25, Maven 3.9 or later, and a running Docker engine. The course targets Boot 4.2.0 and PostgreSQL 19. The standalone `pom.xml` below uses the released Boot 4.0.0 baseline and the `postgres:17` image so the exercise does not depend on those exact target releases. If your project already resolves the course versions, keep its dependency management and use `postgres:19`. The migration and tests do not rely on a PostgreSQL 19 feature.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.0.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>billing</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-flyway</artifactId>
        </dependency>
        <dependency>
            <groupId>org.flywaydb</groupId>
            <artifactId>flyway-database-postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-testcontainers</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.testcontainers</groupId>
            <artifactId>testcontainers-postgresql</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

**Boot 3 equivalents:** On Boot 3.4 or 3.5 with managed Testcontainers 1.x, use `spring-boot-starter-test` alongside the JPA starter, `flyway-core` alongside `flyway-database-postgresql`, and `org.testcontainers:postgresql`. Import `DataJpaTest` from `org.springframework.boot.test.autoconfigure.orm.jpa` and `AutoConfigureTestDatabase` from `org.springframework.boot.test.autoconfigure.jdbc`. Use `org.testcontainers.containers.PostgreSQLContainer<?>` and `new PostgreSQLContainer<>("postgres:17")`. Keep `spring-boot-testcontainers` for `@ServiceConnection` and use a JDK supported by your Boot version.

Put the next three Java types in separate files under `src/main/java/com/example/billing/`. An entity is a Java type JPA maps to database rows. `Invoice` uses an ID assigned in Java and maps to the `invoice` table.

```java
package com.example.billing;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class BillingApplication {
    public static void main(String[] args) {
        SpringApplication.run(BillingApplication.class, args);
    }
}
```

```java
package com.example.billing;

import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "invoice")
public class Invoice {
    @Id
    private UUID id;

    @Column(name = "account_id", nullable = false)
    private UUID accountId;

    @Column(name = "invoice_number", nullable = false)
    private String invoiceNumber;

    @Column(nullable = false)
    private boolean paid;

    protected Invoice() {
    }

    public Invoice(UUID id, UUID accountId, String invoiceNumber, boolean paid) {
        this.id = id;
        this.accountId = accountId;
        this.invoiceNumber = invoiceNumber;
        this.paid = paid;
    }

    public UUID getId() {
        return id;
    }

    public boolean isPaid() {
        return paid;
    }
}
```

```java
package com.example.billing;

import java.util.Optional;
import java.util.UUID;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface InvoiceRepository extends JpaRepository<Invoice, UUID> {
    Optional<Invoice> findByAccountIdAndInvoiceNumberAndPaidFalse(
            UUID accountId, String invoiceNumber);

    @Modifying
    @Query("update Invoice item set item.paid = true where item.id = :id")
    int markPaid(@Param("id") UUID invoiceId);
}
```

Spring Data derives the finder’s three filters from its name. `Optional<Invoice>` says the caller expects zero or one match; it cannot enforce uniqueness across writers. The second method is an explicit update that writes directly to matching rows rather than changing Java objects one by one. It needs an active transaction, which the slice supplies.

Flyway applies versioned schema changes. Put this one in `src/main/resources/db/migration/V1__create_invoice.sql`:

```sql
CREATE TABLE invoice (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL,
    invoice_number varchar(255) NOT NULL,
    paid boolean NOT NULL
);

CREATE UNIQUE INDEX invoice_one_open_per_number
    ON invoice (account_id, invoice_number)
    WHERE paid = false;
```

A partial index contains only rows that satisfy its condition. This unique index rules out duplicate open invoices without limiting paid ones. PostgreSQL maintains it on writes that change the indexed keys or move a row into or out of the open set. That write cost buys a guarantee that applies even to clients that never call your repository.

In `src/main/resources/application.yml`, ask Hibernate to validate the schema instead of creating it. Validation can catch incompatible mappings; it does not prove that the index has the right condition. Keep the optional shared entity cache disabled so the read tests can check database state explicitly.

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: validate
    properties:
      "hibernate.cache.use_second_level_cache": false
```

Testcontainers runs PostgreSQL in Docker. Put `InvoicePostgres` in `src/test/java/com/example/billing/`. The container is a Spring bean, so Boot manages its lifetime with the test context. `@ServiceConnection` lets Boot derive the database connection details from the container.

```java
package com.example.billing;

import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.context.annotation.Bean;
import org.testcontainers.postgresql.PostgreSQLContainer;

@TestConfiguration(proxyBeanMethods = false)
class InvoicePostgres {
    @Bean
    @ServiceConnection
    PostgreSQLContainer postgres() {
        return new PostgreSQLContainer("postgres:17");
    }
}
```

```mermaid
flowchart TD
    A["Boot starts PostgreSQL"] --> B["Boot configures connections"]
    B --> C["Flyway applies the migration"]
    C --> D["Hibernate validates the schema"]
    D --> E["Tests call the repository"]
```
1. **Boot starts PostgreSQL** as part of starting the test context. Docker assigns a host port.
2. **Boot configures connections** from the running container’s address and credentials. `Replace.NONE` keeps the test slice from substituting a different data source.
3. **Flyway applies the migration** to create the table and the unique index.
4. **Hibernate validates the schema** once database initialization is complete. An incompatible mapping can fail startup before any test runs.
5. **Tests call the repository** with the application’s mapping and database rule in place.

Put `InvoiceRepositoryTest` alongside `InvoicePostgres`. `EntityManager` is the JPA interface for managing entities. The set of objects it tracks is called the persistence context. `persist()` makes a new fixture managed; `flush()` sends pending writes; `clear()` detaches the objects without undoing those writes.

```java
package com.example.billing;

import java.sql.SQLException;
import java.util.UUID;

import jakarta.persistence.EntityManager;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase.Replace;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.test.context.transaction.TestTransaction;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@DataJpaTest(showSql = false)
@AutoConfigureTestDatabase(replace = Replace.NONE)
@Import(InvoicePostgres.class)
class InvoiceRepositoryTest {
    private final InvoiceRepository invoices;
    private final EntityManager entityManager;

    @Autowired
    InvoiceRepositoryTest(InvoiceRepository invoices, EntityManager entityManager) {
        this.invoices = invoices;
        this.entityManager = entityManager;
    }

    @Test
    void findsOnlyTheRequestedOpenInvoice() {
        UUID accountId = UUID.randomUUID();
        UUID openId = UUID.randomUUID();
        entityManager.persist(new Invoice(openId, accountId, "APR-104", false));
        entityManager.persist(new Invoice(UUID.randomUUID(), accountId, "APR-104", true));
        entityManager.persist(new Invoice(UUID.randomUUID(), UUID.randomUUID(), "APR-104", false));
        entityManager.persist(new Invoice(UUID.randomUUID(), accountId, "APR-999", false));
        entityManager.flush();
        entityManager.clear();

        assertThat(invoices.findByAccountIdAndInvoiceNumberAndPaidFalse(accountId, "APR-104")
                .map(Invoice::getId)).contains(openId);
    }

    @Test
    void rejectsASecondOpenInvoiceForTheSameAccountAndNumber() {
        UUID accountId = UUID.randomUUID();
        entityManager.persist(new Invoice(UUID.randomUUID(), accountId, "APR-105", false));
        entityManager.flush();
        entityManager.persist(new Invoice(UUID.randomUUID(), accountId, "APR-105", false));

        assertThatThrownBy(invoices::flush) // Check the database write, not persist().
                .isInstanceOf(DataIntegrityViolationException.class)
                .rootCause()
                .isInstanceOfSatisfying(SQLException.class,
                        failure -> assertThat(failure.getSQLState()).isEqualTo("23505"));
    }
}
```

Each decoy differs from the target on one filter: paid status, account, or invoice number. In particular, the open `APR-999` on the requested account makes a missing number filter return multiple matches. If every row has `APR-104`, that bug can pass. The paid row also proves that a paid and an open invoice can coexist under the same account and number.

The duplicate test uses distinct primary keys and checks `23505`, PostgreSQL’s SQLSTATE for a unique violation. Calling `flush()` through the repository lets Spring translate the persistence exception into `DataIntegrityViolationException`. Once PostgreSQL rejects the statement, let the test roll back rather than trying another query in the failed transaction.

**Key points**
- Run the application migration and test the database behavior it promises.
- Give each query filter a decoy that only that filter excludes.
- Assert statement-time rejections at an explicit flush.

## Under the Hood

### What Spring Builds Once

`@DataJpaTest` selects `DataJpaTestContextBootstrapper`. Unless you supply primary configuration, Boot looks for `@SpringBootConfiguration` in the test’s package and then its parent packages. `@SpringBootApplication` includes that annotation. Boot does not search sideways into sibling packages. If the test moves outside that ancestry, specify `@ContextConfiguration(classes = BillingApplication.class)` to give it the application configuration explicitly.

Boot uses the application package as the default base for finding entities and repositories. But taking `BillingApplication` as the source does not enable the whole application: the slice disables unrestricted auto-configuration, imports selected persistence auto-configurations, and filters the default component scan. Explicit imports still apply.

That distinction explains several missing beans. `@EnableJpaAuditing` on an omitted configuration class never runs; the same annotation directly on the application class is processed. An ordinary Spring `Converter` bean is not automatically part of the slice. Neither is a class registered only through configuration-properties scanning. In contrast, a JPA `AttributeConverter` discovered as part of the persistence unit is a mapping component, not an ordinary Spring converter. If it is outside the mapping scan, register it in the JPA mapping, for example with `@Convert` on the field.

Import the smallest configuration the test actually needs. For example, `@Import({InvoicePostgres.class, InvoiceSliceExtras.class})` adds the following optional test configuration. It enables auditing and registers a typed configuration-properties bean and the converter used to bind its prefix. The invoice example itself has no audit fields and does not need this import.

```java
package com.example.billing;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.ConfigurationPropertiesBinding;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.core.convert.converter.Converter;
import org.springframework.data.jpa.repository.config.EnableJpaAuditing;

@TestConfiguration(proxyBeanMethods = false)
@EnableJpaAuditing
@EnableConfigurationProperties(InvoiceSliceExtras.InvoiceSettings.class)
class InvoiceSliceExtras {
    @Bean
    @ConfigurationPropertiesBinding
    static PrefixConverter invoicePrefixConverter() {
        return new PrefixConverter();
    }

    @ConfigurationProperties("billing.invoice")
    record InvoiceSettings(InvoicePrefix prefix) {
    }

    record InvoicePrefix(String value) {
    }

    static final class PrefixConverter implements Converter<String, InvoicePrefix> {
        @Override
        public InvoicePrefix convert(String source) {
            return new InvoicePrefix(source.trim());
        }
    }
}
```

After Flyway runs, `LocalContainerEntityManagerFactoryBean` builds the `EntityManagerFactory`. Hibernate validates the schema and builds reusable mapping information, such as the mapping from `accountId` to `invoice.account_id`.

`JpaRepositoryFactory` builds a proxy, an object that implements your repository interface and routes method calls. Standard methods such as `flush()` go to `SimpleJpaRepository`. For the finder, Spring Data resolves an executable `PartTreeJpaQuery`. It parses the method name into a `PartTree`, which describes the filter structure. The tree describes the query; `PartTreeJpaQuery` executes it with the account and number supplied on each call.

### What Runs for Each Test

```mermaid
sequenceDiagram
    participant T as Test thread
    participant S as Spring tx
    participant R as Repo proxy
    participant H as Hibernate
    participant P as PostgreSQL
    T->>S: Before test
    S->>H: Begin transaction
    T->>H: Persist fixtures
    T->>H: Flush
    H->>P: Send inserts
    P-->>H: Accept rows
    T->>H: Clear
    T->>R: Find open invoice
    R->>H: Execute query
    H->>P: Send select
    P-->>H: Return matching row
    H-->>R: Return managed invoice
    R-->>T: Return optional
    T->>S: After test
    S->>H: Roll back
    H->>P: Roll back writes
```
1. **Test thread** enters Spring’s before-test phase. In **Spring tx**, `TransactionalTestExecutionListener` detects the slice’s transactional test and asks `JpaTransactionManager` to begin it through **Hibernate**.
2. **Spring tx** binds the actual entity manager to **Test thread** through `TransactionSynchronizationManager`. The injected shared `EntityManager` delegates to that thread-bound instance.
3. **Test thread** persists the fixtures. **Hibernate** tracks them by entity type and identifier and queues the inserts. The assigned UUIDs mean it does not need an insert to obtain their IDs.
4. **Test thread** flushes. **Hibernate** sends the inserts through JDBC, Java’s database API. **PostgreSQL** checks the table and index rules and accepts the rows. They are still uncommitted.
5. **Test thread** clears. **Hibernate** drops its managed references, but the transaction can still read its own rows from **PostgreSQL**.
6. **Test thread** calls **Repo proxy**. The repository binds the finder arguments and asks **Hibernate** to execute the query. **Hibernate** sends the select, and **PostgreSQL** applies the filters and returns the match.
7. **Hibernate** builds a managed invoice from the result. **Repo proxy** wraps it in an `Optional` and returns it to **Test thread**.
8. In the after-test phase, **Spring tx** tells **Hibernate** to roll back in **PostgreSQL**, then unbinds and closes the transaction’s entity manager. Spring can keep the context, factory, and repository proxy for another test.

Hibernate can also flush automatically before a query that needs to see pending changes. Relying on that behavior can make a test fail at an unrelated query. An explicit flush puts the assertion where the database first has to accept or reject the write.

### See It Yourself

Add this to `application.yml` temporarily:

```yaml
logging:
  level:
    org.springframework.test.context.cache: DEBUG
    org.springframework.test.context.transaction: DEBUG
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

```bash
mvn -Dtest=InvoiceRepositoryTest test
```

Look for the inserts at flush, the select at the finder, and the rollback after the method. For the duplicate test, break at `SimpleJpaRepository.flush()` and `JpaTransactionManager.doRollback()`. The former sends the rejected write; the latter cleans up. Remove parameter tracing when done: it can expose fixture or application values.

**Key points**
- The slice filters scanning; it does not discard configuration you explicitly import.
- `PartTree` describes the derived filters; `PartTreeJpaQuery` executes the query.
- Spring can reuse the factory and proxy, but each test gets its own thread-bound transaction and persistence context.

## Catch False Greens Before Production

### Old Objects After New SQL

The persistence context is also called the first-level cache. A lookup by ID can return an already-managed object without a select. The surprise is that it can do this even after a bulk update, an update that runs directly against database rows. Bulk JPQL does not rewrite managed objects to match the rows it changed.

Add this method inside `InvoiceRepositoryTest`:

```java
@Test
void bulkUpdateDoesNotRefreshTheManagedInvoice() {
    UUID invoiceId = UUID.randomUUID();
    Invoice managed = invoices.saveAndFlush(
            new Invoice(invoiceId, UUID.randomUUID(), "APR-106", false));

    assertThat(invoices.markPaid(invoiceId)).isEqualTo(1);
    entityManager.flush(); // Wrong fix: flush does not reload old state.
    assertThat(invoices.findById(invoiceId).orElseThrow()).isSameAs(managed);
    assertThat(managed.isPaid()).isFalse();

    entityManager.clear(); // Detach, then load the updated row.
    assertThat(invoices.findById(invoiceId).orElseThrow().isPaid()).isTrue();
}
```

`saveAndFlush()` performs a save and then flushes pending changes for the persistence context, not just this invoice. With the assigned ID and no version field, Spring Data treats this object as existing and calls `merge()`. Use the returned managed instance, not the object passed in. `flush()` alone does not perform a save. Neither operation commits the enclosing test transaction or refreshes a managed object.

For one managed object, `entityManager.refresh(managed)` is another option. To make the repository enforce the boundary, use `@Modifying(flushAutomatically = true, clearAutomatically = true)`: flush before the update, clear after. Both flags default to `false`. This can flush unrelated changes and detach unrelated objects. If you clear manually, flush changes you need to keep first.

The optional second-level cache is shared across persistence contexts created by the same factory. `clear()` does not empty it. Hibernate can invalidate cache entries for bulk writes it knows about; a write through another client may leave cached state stale. When you must prove a database read, disable that cache as this lesson does, or verify the row through JDBC rather than inferring a select from a new Java instance.

### A Live Context With a Dead Database

Spring’s test context cache reuses an application context when another class requests the same configuration. JUnit’s Testcontainers extension has a different boundary: a static `@Container` belongs to the test class, not to Spring’s cache.

```mermaid
flowchart TD
    A["Class A builds a context"] --> B["Pool keeps the assigned port"]
    B --> C["Class A stops PostgreSQL"]
    C --> D["Class B reuses the context"]
    D --> E["Pool calls the old address"]
    A --> F["Context owns PostgreSQL instead"]
    F --> G["Pool and database stay live together"]
```
1. **Class A builds a context** against its JUnit-managed container. **Pool keeps the assigned port** because the data source is configured at startup.
2. **Class A stops PostgreSQL** when the extension finishes the class. Spring does not evict a cached context just because JUnit stopped a resource.
3. **Class B reuses the context** if its configuration matches, for example through an inherited `@DynamicPropertySource` method. **Pool calls the old address**. Even if the extension restarts the container, Docker can assign a new port. The old address can give you `connection refused`.
4. In the alternative, **Context owns PostgreSQL instead** through the imported container bean. **Pool and database stay live together** while the context is cached. Boot stops the container when the context closes, after dependent beans are destroyed.

`@ServiceConnection` supplies typed connection details. `@DynamicPropertySource` supplies named properties through callbacks. Neither annotation by itself determines who stops the database. Adding `@ServiceConnection` to a JUnit-managed `@Container` field does not transfer ownership. And an inherited dynamic-property method can have the same cache identity even when its suppliers now return different values; an existing pool is not rebuilt on that basis.

The context-owned bean is the default here. A manually started static singleton is an alternative when several contexts need the same database. For that approach, remove `@Import(InvoicePostgres.class)`, extend this test support class, and keep `Replace.NONE`. Do not add `@Container` or `@Testcontainers` to this arrangement.

```java
package com.example.billing;

import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.postgresql.PostgreSQLContainer;

abstract class SharedPostgresTestSupport {
    private static final PostgreSQLContainer POSTGRES = new PostgreSQLContainer("postgres:17");

    static {
        POSTGRES.start(); // Start once, not once per test class.
    }

    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
    }
}
```

Keep a singleton running until all its test contexts are done; do not stop it in `@AfterAll`. Sharing the database means sharing any committed data, even between different contexts. If you deliberately want a container per class, use `@DirtiesContext` with `AFTER_CLASS` to discard the context after that class instead of reusing it. That trades reuse for isolation; do not share that class-owned resource between concurrent classes.

### One Writer Is Not Two

The duplicate test exercises index enforcement, not contention. With two concurrent inserts for the same open key, PostgreSQL can make the second writer wait. If the first commits, the second can fail with a unique violation. If the first rolls back, the second can proceed. Under load, those waits hold connections and can leave unrelated requests waiting for the pool.

Test contention only if you need that guarantee. Use two independent transactions, enough connections for both, explicit coordination rather than sleeps, and bounded waits. Avoid a preemptive test timeout that moves the body to another thread. That thread does not inherit the test transaction, so its writes may escape rollback.

**Key points**
- A database update does not refresh managed objects, and clearing them does not clear a shared cache.
- Keep the container alive at least as long as every cached context that uses it.
- Test concurrent writers with distinct transactions, not two writes in one transaction.

## What @DataJpaTest Is NOT

```mermaid
flowchart TD
    A["Repository test passes"] --> B["Service wiring remains untested"]
    A --> C["Deferred checks can remain untested"]
    A --> D["Committed rows survive rollback"]
```
1. **Repository test passes** means the persistence-layer assertions held for the configuration and data the test exercised.
2. **Service wiring remains untested** because the slice does not normally build the components that call the repository.
3. **Deferred checks can remain untested** because some database rules are checked at commit rather than at flush.
4. **Committed rows survive rollback** because rolling back one transaction cannot undo another transaction’s commit.

### Not a Full Application Test

The duplicate test does not prove that the billing service catches the exception at the right transaction boundary or returns the intended HTTP response. Use an application test for those promises. Importing the service into the slice does not automatically reproduce the rest of its production wiring.

### Not Proof That Every Check Ran

The invoice index checks the insert when it executes. A deferred constraint, by contrast, can wait until commit. This example foreign key is explicitly deferred:

```sql
CREATE TABLE invoice_note (
    id uuid PRIMARY KEY,
    invoice_id uuid NOT NULL REFERENCES invoice (id)
        DEFERRABLE INITIALLY DEFERRED
);
```

A test can insert a note for a missing invoice, flush, then roll back without seeing an error. To test the deferred rule, assert on the commit, not on the flush.

### Not a Database Reset

Rollback only discards work in that transaction. A separate transaction, a background worker, or an explicit test commit can leave rows behind. Use unique fixture IDs and delete exactly the committed rows you added, or give committing tests an isolated database.

**Key points**
- Use an application test for behavior that crosses layers.
- Assert a database rule at the point the database checks it.
- Treat committed fixtures as shared state until you remove them.

## Putting It All Together

Keep the rollback-only tests as the default. Add a commit test when the promise is that a later transaction can read the invoice. Add this method to `InvoiceRepositoryTest`. `TestTransaction` is Spring Test’s API for ending and starting the transaction that the test framework normally manages for you.

```java
@Test
void committedInvoiceIsVisibleToANewTransaction() {
    UUID invoiceId = UUID.randomUUID();
    entityManager.persist(new Invoice(invoiceId, UUID.randomUUID(), "APR-108", false));
    TestTransaction.flagForCommit();
    TestTransaction.end(); // Commit before starting the reader.

    try {
        TestTransaction.start();
        assertThat(invoices.findById(invoiceId)).isPresent();
    } finally {
        if (TestTransaction.isActive()) {
            TestTransaction.flagForRollback();
            TestTransaction.end();
        }
        TestTransaction.start();
        invoices.deleteById(invoiceId);
        TestTransaction.flagForCommit();
        TestTransaction.end(); // Cleanup must commit too.
    }
}
```

```mermaid
sequenceDiagram
    participant T as Test
    participant W as Writer tx
    participant R as Reader tx
    participant C as Cleanup tx
    participant P as PostgreSQL
    T->>W: Persist and commit
    W->>P: Insert and commit
    T->>R: Start and find by ID
    R->>P: Select invoice
    P-->>R: Return row
    R-->>T: Return optional
    T->>R: Roll back reader
    T->>C: Start and delete by ID
    C->>P: Delete and commit
```
1. **Test** persists the invoice in **Writer tx**, the transaction that Spring began before the method. Ending it with the commit flag makes **Writer tx** flush the insert and commit it in **PostgreSQL**.
2. **Test** starts **Reader tx** and looks up the ID. Its persistence context cannot reuse the writer’s object, and the shared cache is disabled, so **Reader tx** selects from **PostgreSQL**.
3. **PostgreSQL** returns the row to **Reader tx**, and the repository returns an `Optional` to **Test**. The test proves visibility in a later transaction, not that the reader used a different physical connection.
4. **Test** rolls back **Reader tx** in the `finally` block, even if the assertion fails. That rollback does not remove the writer’s committed row.
5. **Test** starts **Cleanup tx** and deletes that exact ID. **Cleanup tx** commits the deletion in **PostgreSQL** so later tests do not inherit the fixture.

Run `mvn -Dtest=InvoiceRepositoryTest test` from the project root. When it fails, start with the boundary: startup points to wiring, migration, or schema validation; flush points to SQL execution; the finder points to the query or mapping; and commit points to transaction completion. Separate assertions make those failures easier to diagnose than a single save-and-read test.

**Key points**
- Commit only when the assertion depends on committed state.
- Use a new transaction for the visibility check and commit cleanup separately.
- Give each test one boundary to prove so its failure tells you where to look.
