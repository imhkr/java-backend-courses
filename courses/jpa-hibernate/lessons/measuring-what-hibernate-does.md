# Measuring What Hibernate Does

Your billing page shows the first 20 invoices and the customer name on each one. The Java code asks for one page, and the page feels fast when you open it yourself. When several people use it at once, it slows down. Is PostgreSQL struggling with the page query, or is the application asking it to do more work than you think?

The page query returns invoices, not customer names. Hibernate, the library that maps database rows to Java objects, can defer loading each customer until the code reads the name. That makes the line that builds an invoice row just as important to investigate as the line that runs the query.

In a controlled test, the first 20 invoices belong to 10 distinct customers. The original reader is expected to prepare 11 SQL statements: one for the page and one for each customer. A reader that requests the invoices and customers together is expected to prepare one statement and return the same 20 rows.

That gives you a change you can defend in review, but it does not settle the production question. You still need to know how much data the new statement returns, how long requests wait for a database connection, and whether the page gets faster when requests compete for those connections.

**Measuring what Hibernate does means tracing and counting the database work a Java operation triggers, then checking the result and the cost under conditions that match the question you are asking.**

## Start With a Measurement Question

Start with a question you can answer from evidence: *How many SQL statements does the invoice reader prepare to return the first 20 invoice IDs and customer names?* This is narrower than “Is the billing page slow?” Narrowing it lets you test a specific explanation for the slowdown without relying on a noisy time measurement.

Choose the **measurement boundary**, the point where observation starts and stops. Start just before calling the reader through Spring and stop when it returns the finished rows. Stopping when the initial query returns would miss the customer lookups triggered while building those rows. Starting before the test creates its data would include work that no real billing request performs.

A **persistence context** is the set of entities Hibernate manages for a unit of work. It lets Hibernate reuse the same customer when two invoices refer to the same ID. In this lesson, each reader call gets a fresh persistence context, so the second call does not benefit from customers the first call loaded.

```mermaid
flowchart LR
    Boundary["Reader call starts"] --> Page["Page query"]
    Page --> Next{"Another invoice?"}
    Next -->|Yes| Mapping["Name mapping"]
    Mapping --> Known{"Customer loaded?"}
    Known -->|No| Lookup["Customer lookup"]
    Lookup --> Row["Build invoice row"]
    Known -->|Yes| Row
    Row --> Next
    Next -->|No| Result["Reader returns rows"]
```

1. **Reader call starts** marks the start of the measurement, before Spring opens the transaction for the read.
2. **Page query** retrieves the first 20 invoices in ID order. The order makes “first 20” reproducible.
3. **Name mapping** reads a customer name for each invoice. This access, not just the page query, belongs inside the measurement.
4. **Customer loaded?** separates the two ways the mapper can get a name. A customer whose state is already available does not need another query.
5. On **No**, **Customer lookup** retrieves the missing customer, then **Build invoice row** puts its name beside the invoice ID. On **Yes**, **Build invoice row** uses the state Hibernate already has.
6. **Reader returns rows** marks the end of the measurement. The mapper has built all 20 rows, and Spring has finished the transaction.

This example exposes the **N+1 problem**: one query retrieves the main list, then additional queries retrieve related data as the code uses it. Here, the extra count follows the number of distinct customers that still need to be loaded, not the number of invoices. A test with 20 invoices for one customer would see two statements, not 21. Both numbers can describe the same code correctly.

The comparison uses a **fetch join**, a query instruction to load an association as part of the main query. Each invoice has exactly one customer, so including that customer does not multiply the invoice rows. This is a good candidate for a fetch join because every returned row needs the name and the page is bounded. It is not a reason to join every association on an invoice.

**Key points**
- Measure the whole read, including the code that turns entities into returned data.
- Fix the page size, ordering, and customer distribution before comparing implementations.
- In this example, additional lookups follow distinct unloaded customers, not the invoice count.

## Build a Repeatable Comparison

Use a small Spring Boot application and a disposable PostgreSQL database. The example needs the Boot Data JPA starter and the PostgreSQL JDBC driver. For tests, add the Boot test starter and the Testcontainers 2.0 modules `testcontainers-postgresql` and `testcontainers-junit-jupiter`. The test starts PostgreSQL 19 in Docker and gives Spring the connection details.

Place the application and its classes under `com.example.billing` so Spring Boot discovers the reader and the entity mappings.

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

The mapping has two entity types. `Customer` supplies the name, and `Invoice` holds the foreign key, the database column that identifies its customer. The invoice mapping asks for **lazy loading**: Hibernate can represent the customer by its identity without loading the name yet.

```java
package com.example.billing;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "customer")
public class Customer {
    @Id
    private Long id;

    @Column(name = "display_name", nullable = false)
    private String displayName;

    protected Customer() {
    }

    public String getDisplayName() {
        return displayName;
    }
}
```

```java
package com.example.billing;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "invoice")
public class Invoice {
    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    protected Invoice() {
    }

    public long getId() {
        return id;
    }

    public Customer getCustomer() {
        return customer;
    }
}
```

The two paths differ only in what they ask the query to fetch. Both use JPQL, a query language that refers to entity types and attributes rather than tables and columns. Both use the same limit and mapper, and both return records containing values rather than live entities. Calling `getDisplayName()` matters: the name is state Hibernate needs to load, whereas an identifier can already be available without loading the customer.

```java
package com.example.billing;

import java.util.List;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;

import org.springframework.orm.jpa.SharedEntityManagerCreator;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly = true)
public class InvoiceReader {
    private final EntityManager entityManager;

    public InvoiceReader(EntityManagerFactory entityManagerFactory) {
        this.entityManager =
                SharedEntityManagerCreator.createSharedEntityManager(entityManagerFactory);
    }

    public List<InvoiceRow> readWithLazyCustomers() {
        return read("select invoice from Invoice invoice order by invoice.id"); // Leaves names to the mapper.
    }

    public List<InvoiceRow> readWithCustomerJoin() {
        return read("""
                select invoice from Invoice invoice
                join fetch invoice.customer
                order by invoice.id
                """); // Loads customers in the page query.
    }

    private List<InvoiceRow> read(String jpql) {
        return entityManager.createQuery(jpql, Invoice.class)
                .setMaxResults(20)
                .getResultList()
                .stream()
                .map(invoice -> new InvoiceRow(
                        invoice.getId(), invoice.getCustomer().getDisplayName()))
                .toList();
    }

    public record InvoiceRow(long invoiceId, String customerName) {
    }
}
```

Put this configuration in `src/test/resources/application.yml` for the example. Hibernate statistics are measurements collected by one Hibernate factory across the sessions it creates. The test enables them and turns off cross-session caches and automatic batch fetching, which can combine multiple pending loads. These settings define the experiment; they are not recommendations for production. In particular, `create-drop` creates and drops the schema and belongs only against a disposable database.

```yaml
spring:
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: create-drop
    properties:
      hibernate.generate_statistics: true
      hibernate.default_batch_fetch_size: 0
      hibernate.cache.use_second_level_cache: false
      hibernate.cache.use_query_cache: false
```

This is the **fixture**, the data chosen to make the expected behavior reproducible. Save it as `src/test/resources/invoice-fixture.sql`. There are more than 20 invoices, so an accidentally removed limit can change the result. The first 20 invoices refer to each customer twice, so the test also shows reuse within one read.

```sql
insert into customer (id, display_name)
select customer_id, 'Customer ' || customer_id
from generate_series(1, 10) as seed(customer_id);

insert into invoice (id, customer_id)
select invoice_id, ((invoice_id - 1) % 10) + 1
from generate_series(1, 40) as seed(invoice_id);
```

The test runs the fixture before taking a snapshot of the prepared-statement counter. It does not start a test-wide transaction. Each call therefore crosses the Spring transaction boundary separately and gets a fresh persistence context. The test checks the actual rows as well as the statement counts: a faster reader that drops names or returns fewer invoices is a failed comparison.

```java
package com.example.billing;

import java.util.List;
import java.util.stream.IntStream;

import com.example.billing.InvoiceReader.InvoiceRow;
import jakarta.persistence.EntityManagerFactory;
import org.hibernate.SessionFactory;
import org.hibernate.stat.Statistics;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.jdbc.Sql;
import org.springframework.test.context.jdbc.SqlConfig;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;
import org.testcontainers.utility.DockerImageName;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

@Testcontainers
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.NONE)
@Sql(
        scripts = "/invoice-fixture.sql",
        config = @SqlConfig(transactionMode = SqlConfig.TransactionMode.ISOLATED))
class InvoiceReadCostTest {
    @Container
    static final PostgreSQLContainer DATABASE =
            new PostgreSQLContainer(DockerImageName.parse("postgres:19"));

    private final InvoiceReader reader;
    private final Statistics statistics;

    @Autowired
    InvoiceReadCostTest(InvoiceReader reader, EntityManagerFactory entityManagerFactory) {
        this.reader = reader;
        this.statistics =
                entityManagerFactory.unwrap(SessionFactory.class).getStatistics();
    }

    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", DATABASE::getJdbcUrl);
        registry.add("spring.datasource.username", DATABASE::getUsername);
        registry.add("spring.datasource.password", DATABASE::getPassword);
    }

    @Test
    void fetchJoinReturnsTheSameRowsWithOnePreparedStatement() {
        assertTrue(statistics.isStatisticsEnabled());

        long beforeBaseline = statistics.getPrepareStatementCount(); // Excludes fixture setup.
        List<InvoiceRow> baseline = reader.readWithLazyCustomers();
        long baselineStatements = statistics.getPrepareStatementCount() - beforeBaseline;

        long beforeJoin = statistics.getPrepareStatementCount();
        List<InvoiceRow> joined = reader.readWithCustomerJoin();
        long joinedStatements = statistics.getPrepareStatementCount() - beforeJoin;

        List<InvoiceRow> expected = IntStream.rangeClosed(1, 20)
                .mapToObj(invoiceId -> new InvoiceRow(
                        invoiceId, "Customer " + (((invoiceId - 1) % 10) + 1)))
                .toList();

        assertEquals(expected, baseline);
        assertEquals(baseline, joined);
        assertEquals(11L, baselineStatements);
        assertEquals(1L, joinedStatements);
    }
}
```

Run the test from the example application with Docker running:

```bash
mvn -Dtest=InvoiceReadCostTest test
```

```mermaid
flowchart TD
    Fixture["PostgreSQL fixture"] --> Baseline["Baseline call"]
    Fixture --> Joined["Fetch join call"]
    Baseline --> Equality["Same rows"]
    Joined --> Equality
    Equality --> Counts["Statement checks"]
```

1. **PostgreSQL fixture** supplies the same committed data to both paths. It runs before the test starts measuring.
2. **Baseline call** reads the page and accesses the names using lazy loading. It runs in its own transaction, so there are no preloaded customers.
3. **Fetch join call** reads the same page and names together in a separate transaction. It cannot reuse the baseline call’s persistence context.
4. **Same rows** checks both paths against each other and checks the baseline against all 20 expected ID and name pairs in order.
5. **Statement checks** compare the factory counter before and after each call. In this isolated test, the expected increases are 11 and one.

**Key points**
- Seed enough rows to expose a missing limit and enough distinct customers to expose repeated loads.
- Keep result construction identical so the comparison isolates the fetch change.
- Use exact statement assertions for isolated tests, not for intervals that include unrelated work.

## Under the Hood

### What exists before you call the reader

Spring Boot creates a JPA `EntityManagerFactory` using Hibernate. The underlying Hibernate `SessionFactory` holds the mapping metadata for `Invoice` and `Customer`, query interpretation infrastructure, and the factory-wide `Statistics` object. Boot also supplies a `DataSource`, which is how Hibernate obtains JDBC connections. JDBC is Java’s database access API.

Spring creates the `InvoiceReader` and wraps it in a transaction proxy, an object that intercepts calls before forwarding them to the reader. The `EntityManager` stored in the reader is also a proxy, created by `SharedEntityManagerCreator`. It is safe to keep that reference in the service because it looks up the current transaction’s entity manager when used; it is not one mutable Hibernate session shared by every caller.

### What happens on one call

The sequence shows both paths. The optional section is the part the baseline takes when it reaches a customer whose name has not yet been loaded.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Tx as Spring Tx
    participant Reader as InvoiceReader
    participant ORM as Hibernate
    participant DB as PostgreSQL
    Caller->>Tx: Call read method
    Tx->>ORM: Open session and begin
    Tx->>Reader: Invoke read method
    Reader->>ORM: createQuery() resolves the JPQL interpretation
    ORM-->>Reader: Return query
    Reader->>ORM: Set max results to 20 and call getResultList()
    ORM->>DB: Run paged select
    DB-->>ORM: Return page rows
    ORM-->>Reader: Return invoice entities
    loop For each invoice
        Reader->>Reader: Call the customer's getDisplayName()
        opt Customer proxy needs loading
            Reader->>ORM: Getter triggers proxy initialization
            ORM->>DB: Select customer by ID
            DB-->>ORM: Return customer row
            ORM-->>Reader: Resume getter with loaded customer state
        end
        Reader->>Reader: Build invoice row
    end
    Reader-->>Tx: Return mapped rows
    Tx->>ORM: Finish transaction
    Tx-->>Caller: Return mapped rows
```

1. **Caller** invokes a public reader method on **Spring Tx**, the transaction proxy. Spring’s `TransactionInterceptor` sees the transaction metadata before the reader method body runs.
2. **Spring Tx** uses `JpaTransactionManager` to open a JPA entity manager, backed here by Hibernate’s `SessionImpl`, and begin a transaction. Spring binds an `EntityManagerHolder` to the current thread through `TransactionSynchronizationManager`. This gives later calls a way to find the same session.
3. **Spring Tx** invokes **InvoiceReader**. The call to `entityManager.createQuery(...)` now goes through the shared entity manager proxy to the Hibernate session bound to that thread.
4. **InvoiceReader** gives **Hibernate** the JPQL through `createQuery(...)`, then sets the limit and calls `getResultList()`. During `createQuery(...)`, on an interpretation cache miss, `StandardHqlTranslator` translates the query into Hibernate’s Semantic Query Model, a representation of entity attributes, joins, and other query operations. Reusing that interpretation avoids parsing work; it does not reuse any invoice rows.
5. **Hibernate** executes the selection. `ConcreteSqmSelectQueryPlan` is the plan for this kind of selection, and `JdbcSelectExecutor` is the interface used to execute the resulting SQL selection. Hibernate renders SQL for PostgreSQL from its SQL representation and applies the page limit. At the JDBC boundary, `StatementPreparerImpl` prepares the statement; Hibernate binds the values and the driver executes it against **PostgreSQL**.
6. **PostgreSQL** returns the page rows to **Hibernate** through a JDBC `ResultSet`, the driver’s interface for reading query results. Hibernate reads column values into entity state. Its `StatefulPersistenceContext` tracks entities and references by `EntityKey`, which identifies an entity by its type and ID. On the fetch join path, the rows contain customer state as well as invoice state.
7. **Hibernate** returns the invoice entities to **InvoiceReader**. On the lazy path, the customer reference can be a `HibernateProxy`, an object that knows the customer’s identity but does not yet have its state.
8. In **Customer proxy needs loading**, **InvoiceReader** reads the display name, and Hibernate’s `AbstractLazyInitializer.initialize()` initializes the proxy. The session loads the customer by ID. With the test’s settings and no already-loaded customer state, **Hibernate** issues a select to **PostgreSQL**, receives the customer row, and supplies the name to **InvoiceReader**. A later invoice with the same customer can reuse that state. The fetch join path has no reason to take this branch because the page rows already supplied the customer state.
9. **InvoiceReader** finishes mapping the records and returns them to **Spring Tx**. Spring finishes the transaction and releases the transaction-bound entity manager before returning the records to **Caller**. There is no remaining entity access needed to get the names.

In this blocking example, the transaction setup, JDBC calls, result mapping, and lazy getter all run on the thread that called the reader. PostgreSQL does its work outside the JVM. Hibernate does not send the lazy lookups to a background worker: the caller waits for a lookup before that getter can return. This is why repeated small selects can matter even when no single select looks slow.

### Where the counters move

`Statistics.getPrepareStatementCount()` counts JDBC statement preparations that Hibernate records. The baseline prepares the page select and the selects for the 10 customers it needs to load. The join path prepares the page select with the customer columns included. Preparing the same lookup SQL for two different customer IDs counts as two preparations in this example, even though the SQL text has the same shape.

A preparation is not a measure of returned rows, server execution time, or network round trips. It is also not the same as `Statistics.getQueryExecutionCount()`, which counts query executions recorded by Hibernate, not every JDBC statement triggered by your code. That distinction matters when the extra selects come from entity loading rather than from additional JPQL calls you wrote.

### See It Yourself

Turn on Hibernate’s SQL logger for the test. If you need to tell which IDs went into the repeated lookups, turn on the bind logger too. A **bind value** is a value passed separately for a placeholder in a prepared statement.

```bash
mvn -Dtest=InvoiceReadCostTest \
  -Dlogging.level.org.hibernate.SQL=DEBUG \
  -Dlogging.level.org.hibernate.orm.jdbc.bind=TRACE \
  test
```

Look for the paged invoice select and the customer selects by ID during the baseline call, then for the single select with a join during the second call. To see who asked for the first customer select, set a breakpoint in `AbstractLazyInitializer.initialize()` and inspect the call stack when the mapper reads the name. Compare that stack with the joined read, where the name is already available. Keep bind logging local to the disposable example: real bind values can contain sensitive data.

**Key points**
- Spring binds a Hibernate session to the transaction; both the page query and lazy loads use it.
- Creating a JPQL query and executing SQL are separate steps, and cached query interpretation is not cached data.
- The SQL log shows statement shapes; the preparation counter measures events at the JDBC preparation boundary.

## Measure Under Production Conditions

The test answers whether this read generates extra statements. It does not answer whether removing those statements helps at peak demand. For that, measure the same request under representative traffic, including the distribution of customers across pages. A page with 20 different customers can trigger up to 20 secondary selects in the same lazy path; a page for one customer does much less work.

A **connection pool** holds a limited number of database connections for requests to borrow. If the application holds connections longer, other requests can spend more time waiting to borrow one. That wait can be a larger part of the user’s experience than any individual select. Compare request latency at the same load, including the **95th percentile**, the time at or below which 95 percent of the observed requests finished.

```mermaid
flowchart TD
    Request["Request latency"] --> Pool["Pool wait"]
    Request --> Calls["JDBC calls"]
    Request --> Java["Java work"]
    Calls --> Plan["PostgreSQL plan"]
```

1. **Request latency** is what the caller experiences. Use it to decide whether the change helps the billing page, rather than assuming a lower statement count must help.
2. **Pool wait** is time spent trying to borrow a connection. If it grows as concurrent requests increase, look at how long connections are being held as well as how many are available.
3. **JDBC calls** show how many database operations a request issues and how long those calls take from the application’s side. Look for repeated calls with the same SQL shape, not just the single longest call.
4. **Java work** includes reading values into objects and mapping the result. A request can spend time here even if PostgreSQL executes quickly.
5. **PostgreSQL plan** shows how the server runs a statement. Inspect it when the JDBC evidence points to expensive SQL, not as a replacement for measuring the request.

A **query plan** is the set of operations PostgreSQL chooses to produce the result, such as scanning an index or joining two tables. In a safe environment with representative data, `EXPLAIN (ANALYZE, BUFFERS)` runs the statement and reports actual row counts, execution timing, and buffer activity for the plan. Start with the SQL your application sent and representative values. This is a runnable equivalent of the joined selection for the sample schema:

```sql
explain (analyze, buffers)
select inv.id, inv.customer_id, cust.id, cust.display_name
from invoice as inv
join customer as cust on cust.id = inv.customer_id
order by inv.id
limit 20;
```

Check actual row counts and how the server reaches those rows. The plan does not tell you the application’s connection wait or Java mapping cost. Also, `ANALYZE` really executes the statement. Do not use a busy primary as a scratch environment to investigate a query you suspect is expensive.

The joined read trades multiple statements for a wider result. It sends the customer columns on every matching invoice row, including when two invoices share a customer. That is a reasonable trade to test for 20 short names. A query that repeats large values or joins a collection can do much more work in one statement. Do not carry the result from this to-one join over to a paged collection join; test that shape separately, with alternatives such as paging invoice IDs first or batch fetching.

For production attribution, use a **trace**, a record that links timed operations to the request that caused them. Use request-scoped JDBC observations to connect repeated selects to the billing operation. Compare the same page size, data distribution, and concurrency before and after. Keep customer names and bind values out of telemetry, and turn off diagnostic SQL logging during the timing comparison so logging work does not distort it.

**Key points**
- Compare request latency, connection wait, and JDBC activity at the same load.
- Check actual rows and server work, not just the number of statements.
- A fetch join can reduce statements while increasing the bytes returned per row.

## What Measuring Hibernate Is NOT

Each of these shortcuts starts with a useful signal and asks it to answer more than it can.

```mermaid
flowchart TD
    Shortcuts["Measurement shortcuts"] --> Logs["SQL text only"]
    Shortcuts --> Counts["Shared counter only"]
    Shortcuts --> Time["One elapsed sample"]
```

1. **Measurement shortcuts** are conclusions drawn from only one kind of evidence. Decide what the signal measures before you use it to support a claim.
2. **SQL text only** identifies statement shapes and repetition, but it does not report the cost of producing or consuming the result.
3. **Shared counter only** gives a factory-wide total. It does not tell you which request caused an increase while other requests were active.
4. **One elapsed sample** is a real duration for one run, not evidence of repeatable behavior or performance under contention.

### Not SQL Logging Alone

A SQL log is useful for spotting the customer lookup and identifying the access that triggers it. It does not tell you whether the result contained 20 rows or 20,000, how long a request waited to get a connection, or how much work Java did after JDBC returned. Use the log to locate work, a focused test to guard the known statement count, and production measurements to decide what matters to users.

### Not Request Counting From a Shared Total

This is the wrong way to attribute statements to a live request. Clearing the statistics resets shared evidence for other observers and still leaves other sessions free to increment the counter during `work.run()`. Taking a delta instead avoids the reset, but the delta describes one invocation only if the factory is isolated, as in the test.

```java
package com.example.billing;

import org.hibernate.stat.Statistics;

public final class StatementCountingExamples {
    private StatementCountingExamples() {
    }

    public static long wrongOnLiveFactory(Statistics statistics, Runnable work) {
        statistics.clear(); // Resets statistics for the whole factory.
        work.run();
        return statistics.getPrepareStatementCount();
    }

    public static long measureInIsolatedTest(Statistics statistics, Runnable work) {
        long before = statistics.getPrepareStatementCount(); // Leaves shared state intact.
        work.run();
        return statistics.getPrepareStatementCount() - before;
    }
}
```

If the factory is shared and you need a per-request count, measure at the JDBC boundary with request attribution. Do not label a delta from the shared factory counter with a request ID and assume that makes it request-local.

### Not One Stopwatch Reading

The second call in the integration test runs after the first. By then, some Java code has already run, a connection may be ready in the pool, and PostgreSQL may have the relevant table or index pages in memory. The persistence contexts are fresh, but the rest of the system is not. Timing the two calls once and declaring a winner would confuse execution order with the effect of the fetch change. Use the integration test for the deterministic count; use repeated measurements under comparable conditions for time.

**Key points**
- SQL logging answers what Hibernate asked for, not what the request cost.
- Factory statistics are shared; an isolated delta and a request trace answer different questions.
- Keep elapsed-time assertions out of a test meant to guard deterministic statement counts.

## Putting It All Together

For this invoice page, start with the output contract: return the first 20 invoices in ID order, each with the correct customer name. Then put a measurement boundary around the operation that fulfills that contract. The controlled comparison predicts 11 statement preparations for the lazy path and one for the fetch join. Those numbers are useful because you know exactly what they include and why they differ.

```mermaid
flowchart LR
    Inputs["Fixed input"] --> Before["Baseline count"]
    Before --> Change["Fetch change"]
    Change --> Result["Same rows"]
    Result --> Load["Load comparison"]
    Load --> Guard["Regression test"]
```

1. **Fixed input** is the known page order, page size, and customer distribution. It makes each path do the same business operation.
2. **Baseline count** records the preparations across the complete original read. It includes customer-name access, not just the page query.
3. **Fetch change** brings the required customer state into the page query. It leaves the limit, the mapping, and the return type alone.
4. **Same rows** verifies the result before any performance claim. A cheaper query that returns the wrong page is not an improvement.
5. **Load comparison** checks whether the new query improves request latency under representative traffic. It also shows whether the cost moved to larger results, database work, or Java mapping.
6. **Regression test** keeps the result and preparation budget visible after the change ships. It gives a future developer a concrete failure if another lookup slips into the mapper.

Once you select the joined reader, you do not need to keep the slower path in production to preserve the lesson. Keep the expected rows and the one-statement check for the chosen path in the isolated test. If production latency stays high, follow the measurements instead of adding fetch instructions: the remaining delay might be connection wait, server work inside the one statement, or work elsewhere in the request.

**Key points**
- Prove equivalent results before comparing cost.
- Use the isolated test to detect extra statements and the load comparison to judge the user-visible result.
- Stop tuning Hibernate when the evidence points to a different bottleneck.
