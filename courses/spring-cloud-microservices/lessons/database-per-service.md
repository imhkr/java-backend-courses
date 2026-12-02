# Database per Service

A customer buys a red mug for $12.99. The next morning, Catalog raises the price to $14.99. When the customer opens yesterday’s receipt, it says $14.99. Orders saved the product identifier, but the receipt query still reads the current price from Catalog’s product table.

You could fix that receipt by saving the price on the order. But there’s a second problem: Orders can still query a table that Catalog is supposed to control. If Catalog renames a column, changes how it stores prices, or moves to a different database, it has to coordinate the change with Orders.

Now give each service its own database credentials and prevent each login from connecting to the other service’s database. Orders asks for the price through Catalog’s HTTP API, the set of requests Catalog promises to answer. Orders then saves the price it accepted with the purchase.

The receipt no longer changes when Catalog changes its price. Catalog can also change its tables without redeploying Orders, as long as the HTTP response stays compatible. The trade-off is that if Catalog cannot answer at checkout, Orders now has to decide what to do.

**Database per service means each service owns its persistent data and is the only service that accesses it directly; other services get that data through interfaces the owner publishes.**

## Decide Who Owns Each Fact

The first question is not “How many databases should we deploy?” It is “Which service gets to decide what this value means?” Catalog decides what the red mug costs now. Orders decides what a particular buyer agreed to pay. Those are different facts even when both values are `1299`.

The example uses a *SKU*, a product identifier such as `MUG-RED`. It also uses whole US cents rather than decimal dollars. The SKU on an order records which product the buyer selected. The cents on the order record the accepted price. That saved value is a *snapshot*: a copy taken at a specific point for a specific purpose. It is not supposed to follow future price changes.

```mermaid
flowchart LR
    Legacy["Legacy Orders"] --> Product["Catalog product table"]
    Orders["Orders"] --> Price["Catalog price API"]
    Price --> Product
    Orders --> Purchase["Orders purchase table"]
```
1. Legacy Orders reads the Catalog product table directly. It depends on both Catalog’s table layout and the current value in the price column.
2. Orders calls the Catalog price API instead. It depends on the published request and response, not on how Catalog stores the price.
3. The Catalog price API reads the Catalog product table. Catalog can replace that query or table without changing what Orders calls.
4. Orders writes the accepted price to the Orders purchase table. Later receipt reads use that saved value, even if the product price changes or the SKU is retired.

Here is the legacy query. It works when both schemas are in the same database and Orders has access to both. A *schema* is a named grouping of tables and other database objects.

```sql
SELECT purchase.order_id,
       product.unit_price_cents  -- Wrong: this is the current catalog price.
FROM orders.purchase AS purchase
JOIN catalog.product AS product ON product.sku = purchase.sku
WHERE purchase.order_id = '502f73df-c6cc-4eed-a80f-5171ba0660ba';
```

A `JOIN` matches rows from two sources, here on the SKU. It is the right tool when the facts and the access belong together. In this case, it hides a business error: if Catalog deletes a SKU, the inner join can even make the receipt disappear from the query result. The ownership fix is to take Catalog’s table away from Orders. The receipt fix is to use the purchase’s own price. You need both fixes.

The database cannot enforce a cross-database foreign key, a constraint that makes one table’s value refer to an existing row in another table. Orders can store `MUG-RED`, but it cannot ask its own database to keep that SKU alive in Catalog. That suits this example: retiring a product should not invalidate old purchases. Inside either service’s database, foreign keys still make sense for relationships that service owns.

**Key points**
- Assign ownership to a business fact, not to a column name.
- Save the accepted price on the purchase; use Catalog for the current price.
- A reference to another service’s ID is not a local foreign key.

## Build the Boundary

Run two Spring Boot applications against two named PostgreSQL databases on one local server. A PostgreSQL *role* is an identity to which you grant permissions. Give each runtime application a different login role. If Orders accidentally uses Catalog’s database URL, the Orders login must fail rather than quietly gain access.

```mermaid
flowchart LR
    Orders["Orders app"] -->|HTTP| Catalog["Catalog app"]
    Orders -->|orders_app| OrdersDb["orders_db"]
    Catalog -->|catalog_app| CatalogDb["catalog_db"]
```
1. Orders app calls Catalog app over HTTP to ask for a price. No database credentials travel with that request.
2. Orders app connects as `orders_app` to `orders_db`. Its grants cover the purchase table there.
3. Catalog app connects as `catalog_app` to `catalog_db`. Its grants cover the product table there. There is no connection from either application to the other application’s database.

### Create the Databases and Grants

Use a fresh local PostgreSQL setup that accepts password logins on `127.0.0.1:5432`. Run the setup scripts as a local administrator. The applications will not run with that identity.

`db/bootstrap.sql` creates the logins and databases. The `\password` commands prompt for passwords in `psql`, so the file contains no password literals. `PUBLIC` is the PostgreSQL group that includes all roles; revoke its default ability to connect before granting access to the two application roles individually.

```sql
CREATE ROLE catalog_app LOGIN;
CREATE ROLE orders_app LOGIN;

\password catalog_app
\password orders_app

CREATE DATABASE catalog_db;
CREATE DATABASE orders_db;

REVOKE CONNECT ON DATABASE catalog_db, orders_db FROM PUBLIC;
GRANT CONNECT ON DATABASE catalog_db TO catalog_app;
GRANT CONNECT ON DATABASE orders_db TO orders_app;
```

`db/catalog.sql` creates and seeds the table that Catalog reads. This example changes the price as an administrator so you can see the effect without building a product-management API.

```sql
CREATE SCHEMA catalog;

CREATE TABLE catalog.product (
    sku varchar(32) PRIMARY KEY,
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0)
);

INSERT INTO catalog.product (sku, unit_price_cents)
VALUES ('MUG-RED', 1299);

GRANT USAGE ON SCHEMA catalog TO catalog_app;
GRANT SELECT ON catalog.product TO catalog_app;
```

`db/orders.sql` creates the purchase table. The runtime role can insert and read purchases, but it cannot change the schema or update a saved price.

```sql
CREATE SCHEMA orders;

CREATE TABLE orders.purchase (
    order_id uuid PRIMARY KEY,
    sku varchar(32) NOT NULL,
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0)
);

GRANT USAGE ON SCHEMA orders TO orders_app;
GRANT SELECT, INSERT ON orders.purchase TO orders_app;
```

Run each script against the indicated database. `ON_ERROR_STOP` makes `psql` stop at the first error instead of continuing through a partially applied setup.

```bash
psql -X -v ON_ERROR_STOP=1 -d postgres -f db/bootstrap.sql
psql -X -v ON_ERROR_STOP=1 -d catalog_db -f db/catalog.sql
psql -X -v ON_ERROR_STOP=1 -d orders_db -f db/orders.sql
```

### Wire the Two Applications

Use two standalone Gradle projects, `catalog` and `orders`. Put this `settings.gradle` in each project so its name follows its directory.

```groovy
rootProject.name = settingsDir.name
```

Use the following `build.gradle` in both projects. Drop `spring-boot-starter-restclient` from Catalog, which answers HTTP requests but does not make them. The Spring Boot dependency list supplies compatible library versions; the PostgreSQL driver is needed at runtime.

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'org.springframework.boot:spring-boot-starter-jdbc'
    implementation 'org.springframework.boot:spring-boot-starter-restclient'
    runtimeOnly 'org.postgresql:postgresql'
}
```

Put each Java file under `src/main/java` in the project that matches its package. Put each `application.yml` under that project’s `src/main/resources`. The two applications bind to the local machine for this exercise; the example API does not authenticate its callers.

Catalog’s `application.yml`:

```yaml
server:
  address: 127.0.0.1
  port: 8081
spring:
  datasource:
    url: jdbc:postgresql://127.0.0.1:5432/catalog_db
    username: catalog_app
    password: ${CATALOG_DB_PASSWORD}
```

Orders’ `application.yml`:

```yaml
server:
  address: 127.0.0.1
  port: 8082
spring:
  datasource:
    url: jdbc:postgresql://127.0.0.1:5432/orders_db
    username: orders_app
    password: ${ORDERS_DB_PASSWORD}
catalog:
  base-url: http://127.0.0.1:8081
```

`CatalogApplication.java` starts Catalog. `@SpringBootApplication` tells Boot to configure the application and discover components in its package and below.

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}
```

`CatalogPrices.java` publishes a narrow contract: given a SKU, return the price in cents or HTTP `404` if the SKU does not exist. `JdbcTemplate` is Spring’s helper for running SQL through JDBC, Java’s database access API. The `?` is a parameter placeholder: the SKU is passed as a value, not appended to the SQL text.

```java
package com.example.catalog;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class CatalogPrices {

    private final JdbcTemplate jdbc;

    public CatalogPrices(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @GetMapping("/products/{sku}/price")
    public PriceResponse price(@PathVariable("sku") String sku) {
        long cents = jdbc.query("""
                SELECT unit_price_cents
                FROM catalog.product
                WHERE sku = ?
                """, (resultSet, rowIndex) -> resultSet.getLong("unit_price_cents"), sku)
                .stream()
                .findFirst()
                .orElseThrow(() ->
                        new ResponseStatusException(HttpStatus.NOT_FOUND, "Unknown SKU"));
        return new PriceResponse(cents);
    }

    public record PriceResponse(long unitPriceCents) {
    }
}
```

`OrdersApplication.java` configures the HTTP client. `RestClient` is Spring’s synchronous client: the caller waits for the response. The example sets connection and read timeouts in milliseconds. Those settings limit particular waits; they do not give the whole checkout a single deadline.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    RestClient catalogRestClient(
            RestClient.Builder builder,
            @Value("${catalog.base-url}") String baseUrl) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(200);
        requests.setReadTimeout(500);
        return builder.baseUrl(baseUrl).requestFactory(requests).build();
    }
}
```

`CatalogClient.java` translates Catalog’s response into a decision Orders understands. An unknown SKU makes this purchase request invalid. A failed call or unusable response leaves Orders without a price, so it declines to create a purchase. Orders declares its own JSON response type; it does not import Catalog’s Java code.

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;

@Component
public class CatalogClient {

    private final RestClient http;

    public CatalogClient(RestClient http) {
        this.http = http;
    }

    public long readUnitPrice(String sku) {
        try {
            CatalogPrice price = http.get()
                    .uri("/products/{sku}/price", sku)
                    .retrieve()
                    .body(CatalogPrice.class);
            if (price == null || price.unitPriceCents() == null
                    || price.unitPriceCents() < 0) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE, "Catalog did not provide a valid price");
            }
            return price.unitPriceCents();
        } catch (HttpClientErrorException.NotFound failure) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Unknown SKU", failure);
        } catch (RestClientException failure) {
            throw new ResponseStatusException(
                    HttpStatus.SERVICE_UNAVAILABLE, "Catalog price unavailable", failure);
        }
    }

    public record CatalogPrice(Long unitPriceCents) {
    }
}
```

`OrdersApi.java` takes only the SKU from the buyer. The buyer cannot supply the price. The order of the two calls matters: get the price first, then open an Orders transaction. A *transaction* groups database work so it commits as a unit or is rolled back.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class OrdersApi {

    private final CatalogClient catalog;
    private final OrderWriter orders;

    public OrdersApi(CatalogClient catalog, OrderWriter orders) {
        this.catalog = catalog;
        this.orders = orders;
    }

    @PostMapping("/orders")
    @ResponseStatus(HttpStatus.CREATED)
    public OrderReceipt create(@RequestBody CreateOrder request) {
        String sku = request.sku();
        if (sku == null || !sku.matches("[A-Z0-9-]{1,32}")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid SKU");
        }
        long cents = catalog.readUnitPrice(sku); // No Orders transaction is open yet.
        UUID orderId = orders.save(sku, cents);
        return new OrderReceipt(orderId, sku, cents);
    }

    public record CreateOrder(String sku) {
    }

    public record OrderReceipt(UUID orderId, String sku, long unitPriceCents) {
    }
}
```

`OrderWriter.java` owns the local write. A single `INSERT` is already atomic in PostgreSQL. The explicit boundary makes it clear where additional writes owned by Orders would go if they needed to commit with the purchase. It is not a place to add a remote call.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderWriter {

    private final JdbcTemplate jdbc;

    public OrderWriter(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public UUID save(String sku, long unitPriceCents) {
        UUID orderId = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO orders.purchase (order_id, sku, unit_price_cents)
                VALUES (?, ?, ?)
                """, orderId, sku, unitPriceCents);
        return orderId;
    }
}
```

**Key points**
- Use different runtime logins and verify that neither can connect to the other database.
- Publish the smallest useful response, not a description of your tables.
- Get the remote price before opening the local write transaction.

## Under the Hood

At startup, Boot configures a `DataSource` in each application. A `DataSource` provides JDBC connections; this setup uses a HikariCP connection pool, which keeps connections available for reuse. Each application also gets a `JdbcTemplate` using its own `DataSource`. In Orders, Boot configures a `JdbcTransactionManager` for that same source. None of this gives Orders a connection to Catalog’s database.

Spring also prepares the transaction boundary at startup. It recognizes `@Transactional` on `OrderWriter.save` and creates a *proxy*, a wrapper that intercepts calls to the managed writer. `OrdersApi` receives that wrapper through its constructor. The annotation describes what to do at invocation time; building the proxy does not start a purchase transaction. That distinction is why the call must go through the injected writer, not through `this.save(...)` from another method on the writer itself.

```mermaid
sequenceDiagram
    participant Buyer
    participant Orders
    participant Catalog
    participant CatalogDb as Catalog DB
    participant Tx as Tx proxy
    participant Manager as JdbcTransactionManager
    participant Writer as OrderWriter target
    participant DB as Orders DB
    Buyer->>Orders: POST /orders
    Orders->>Catalog: GET /products/MUG-RED/price
    Catalog->>CatalogDb: SELECT price for MUG-RED via JdbcTemplate
    CatalogDb-->>Catalog: Return matching row
    Catalog-->>Orders: Return JSON with 1299 cents
    Orders->>Tx: Call OrderWriter.save
    Tx->>Manager: Begin Orders transaction
    Manager->>Manager: Borrow and bind Orders connection
    Manager-->>Tx: Transaction started
    Tx->>Writer: Invoke save
    Writer->>DB: Insert purchase at 1299 via JdbcTemplate
    DB-->>Writer: Return update count
    Writer-->>Tx: Return order ID
    Tx->>Manager: Commit transaction
    Manager->>DB: Commit on Orders connection
    DB-->>Manager: Acknowledge commit
    Manager->>Manager: Unbind and release Orders connection
    Manager-->>Tx: Transaction completed
    Tx-->>Orders: Return order ID
    Orders-->>Buyer: Return HTTP 201 and receipt
```
1. **Buyer → Orders:** Spring MVC reads the JSON into `CreateOrder` before invoking `OrdersApi.create`. The handler checks the SKU before this purchase accesses either database.
2. **Orders → Catalog:** The `RestClient` call sends a `GET` using the configured request factory. The Orders request thread waits for the call. It has not borrowed an Orders database connection for this purchase.
3. **Catalog → Catalog DB:** A separate request thread handles the `GET` in Catalog. Its `JdbcTemplate` obtains a connection from Catalog’s `DataSource`, binds the SKU to a JDBC `PreparedStatement`, reads the matching row, and releases the connection. A prepared statement keeps SQL structure separate from parameter values. The primary key limits the lookup to at most one row.
4. **Catalog → Orders:** Catalog serializes `PriceResponse` as JSON. Orders decodes it into `CatalogPrice` and checks that the decoded cents value is present and nonnegative. The HTTP response does not transfer a database session or a transaction.
5. **Orders → Tx proxy:** `orders.save(...)` enters Spring’s `TransactionInterceptor`. The interceptor looks up the method’s transaction settings and asks the transaction manager for a transaction before invoking the actual writer.
6. **Tx proxy → Transaction manager:** `JdbcTransactionManager`, through its `DataSourceTransactionManager` base class, borrows an Orders connection and turns off auto-commit if needed. Auto-commit would otherwise commit each completed SQL statement individually. Spring binds a `ConnectionHolder` to the current thread through `TransactionSynchronizationManager`, keyed by the Orders `DataSource`.
7. **Writer → Orders DB:** Once the transaction has started, the interceptor invokes the writer, which calls `JdbcTemplate.update`. The template uses `DataSourceUtils.getConnection` to find the connection already bound to this thread and data source. It prepares the insert and binds the UUID, SKU, and cents. This reuse puts the statement in the existing transaction rather than on a second connection.
8. **Writer → Tx proxy → Transaction manager → Orders DB:** The writer returns a UUID to the interceptor. The interceptor asks the transaction manager to commit, and the manager calls `Connection.commit()`. If the insert instead raises an unchecked database access exception, the default rule calls for rollback. The default also rolls back on `Error`, but not on a checked exception merely because it escaped.
9. **Tx proxy → Orders:** After a successful commit, the transaction manager unbinds the connection and returns it to the pool. Only after the manager completes does the proxy return the UUID to the controller.
10. **Orders → Buyer:** Spring MVC writes the receipt and HTTP `201`. A broken connection to the buyer at this point does not undo the insert. The database commit and the delivery of the HTTP response are separate operations.

The transaction’s thread binding is local to Orders. A request thread in Catalog cannot see it, and starting another thread in Orders would not carry it there automatically. The wire carries HTTP on one side and PostgreSQL protocol messages on the other; `@Transactional` coordinates JDBC work on the Orders connection, not both calls.

### See It Yourself

Add this top-level logging configuration to the Orders `application.yml` for a local run. In Catalog, enable the `JdbcTemplate` logger to see its separate `SELECT`.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
```

Send the purchase request from the final section. In Orders, look for transaction creation, the `INSERT`, and the commit in that order. To see where the boundary starts, set a breakpoint in `TransactionInterceptor.invoke` and another in `OrderWriter.save`. For the purchase, the interceptor runs first; the handler’s earlier call to `catalog.readUnitPrice` has already finished.

**Key points**
- Spring builds a transaction proxy at startup and opens the transaction when the proxy is called.
- The transaction manager and `JdbcTemplate` share the same thread-bound connection.
- Orders commits before returning the receipt; a failed HTTP response cannot roll back that commit.

## Plan for Failure and Load

The remote lookup introduces a choice the old join did not expose to the caller: can Orders accept a purchase if it cannot establish a price? This implementation says no. It does not substitute `0`, reuse an arbitrary cached value, or record a purchase that someone must fix later.

```mermaid
flowchart TD
    Read["Read Catalog price"] -->|Valid price| Save["Try local commit"]
    Read -->|Unknown SKU| Invalid["Reply 400"]
    Read -->|Price unavailable| Busy["Reply 503"]
    Save -->|Commit and delivery succeed| Confirm["Buyer sees order ID"]
    Save -->|Commit succeeds and response is lost| Unknown["Buyer cannot tell"]
    Save -->|Insert or commit throws| WriteError["No 201; normally HTTP 500"]
```
1. **Read Catalog price → Try local commit:** A valid price lets Orders attempt the local write. A database error can still prevent an acknowledged commit; a valid price is not a successful order.
2. **Read Catalog price → Reply 400:** Catalog reports an unknown SKU. Orders rejects the input without attempting an insert.
3. **Read Catalog price → Reply 503:** Orders cannot get a usable price. It reports temporary unavailability rather than making a pricing decision it does not own.
4. **Try local commit → Buyer sees order ID:** The commit succeeds and the response arrives. The buyer has the UUID of the saved purchase.
5. **Try local commit → Buyer cannot tell:** The commit succeeds but the response is lost. The buyer cannot distinguish that from a failed purchase by looking at the missing response alone.

A common mistake is to put one transaction around the whole checkout. This alternative is compilable, but do not add it to the running example. It moves the network wait into the Orders transaction without gaining any control over Catalog.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class TransactionAroundHttp {

    private final CatalogClient catalog;
    private final OrderWriter orders;

    public TransactionAroundHttp(CatalogClient catalog, OrderWriter orders) {
        this.catalog = catalog;
        this.orders = orders;
    }

    @Transactional
    public UUID create(String sku) {
        long cents = catalog.readUnitPrice(sku); // Wrong: holds an Orders connection during HTTP.
        return orders.save(sku, cents);
    }
}
```

With the ordinary pooled `DataSource` in this example, the outer transaction borrows a connection before `create` runs. The inner `save` joins that transaction by default. Suppose the Orders pool has ten connections. Ten requests waiting on a slow Catalog can occupy all ten before any of them reaches the insert. The eleventh request then waits for a database connection even if PostgreSQL is idle. Increasing the pool gives slow requests more connections to hold; it does not make Catalog answer faster.

The correct order in `OrdersApi` avoids that particular failure. It does not make the synchronous wait free: slow Catalog calls can still occupy request threads and accumulate waiting buyers. In production, measure Catalog request latency and timeouts separately from Orders connection-pool waits. Give checkout a caller-visible time budget that leaves time for the local write and response; do not treat two socket settings as that budget.

There is another limit: Catalog can change the price after sending `1299` and before Orders commits. The business rule here is to accept the price Orders received for this attempt. If the rule is instead “honor a price the buyer saw five minutes ago,” Catalog needs to publish a quote with explicit terms. If the rule is “the price must still be current at commit,” a timestamp or a second `GET` does not close the gap between the check and the write.

Finally, do not automatically retry this purchase `POST` after a lost response. Each attempt generates a new UUID, so two successful attempts create two purchases. Before enabling retries, define how Orders recognizes the same purchase intent on a later request. That is a separate decision from database ownership.

**Key points**
- Keep remote waits outside local transactions to protect scarce database connections.
- State which price Orders promises to honor; an HTTP lookup does not reserve it.
- A missing response does not prove the purchase failed, and a retry can create a duplicate.

## What Database per Service Is NOT

### One Database Server per Service

The example uses one PostgreSQL server. The separate databases and login grants enforce access, but they still share server resources and a failure domain: an incident on that server can affect both services. Separate servers can isolate maintenance, capacity, or failures further, at the cost of more systems to operate.

A *migration* is a versioned change to database structure or data. In production, give each service control of its own migrations, with a deployment identity that can make those changes without giving the running application the same privileges. Plan how to back up and restore each service’s data. Restoring Orders in isolation does not restore Catalog to the same point in time.

### One Transaction Across Services

Orders can commit a purchase in `orders_db`; it cannot include Catalog’s HTTP handler in that transaction. If you later add a Catalog operation that reserves stock, rolling back Orders will not undo an already successful reservation. The owner of each write still has to handle its own failures.

If a business rule really requires two changes to succeed or fail together and you cannot tolerate any intermediate state, revisit the boundary first. Keeping both changes with one owner can be cheaper and easier to reason about than splitting them and then trying to reconstruct the original guarantee.

### A Ban on Copying Data

Orders already copies the price, and that is the correct choice. What matters is which service is allowed to define or change each fact. Orders owns the saved purchase price; it does not become a second authority for Catalog’s current price.

A report that combines purchases and product names can keep a *reporting store*, a separate set of tables organized for reporting. It receives data published by the owners, rather than acquiring direct access to both operational databases. The diagram shows the ownership model, not a requirement to add a reporting system to this checkout.

```mermaid
flowchart LR
    Orders["Orders published purchases"] -->|Accepted prices| Store["Reporting store"]
    Catalog["Catalog published products"] -->|Product names| Store
    Store --> Report["Daily sales report"]
```
1. Orders published purchases supply accepted prices to the Reporting store. The report can sum the accepted amounts on recorded purchases without substituting current list prices. A report of actual payments would also need authoritative payment data.
2. Catalog published products supply product names to the Reporting store. A name arriving late can leave a label stale without changing historical revenue.
3. The Daily sales report reads the Reporting store. Its query can join its own tables without depending on either service’s internal schema; the report must make any lag in the copied data clear to its readers.

**Key points**
- Separate data access does not require separate servers; separate failure isolation might.
- A local transaction cannot roll back a remote HTTP operation.
- Copy data for a stated purpose without creating a second authority for the same fact.

## Putting It All Together

Run the applications against the databases you initialized. In one terminal, export `CATALOG_DB_PASSWORD` with the value you entered for `catalog_app`. In another, export `ORDERS_DB_PASSWORD` with the value for `orders_app`. From the parent directory, start Catalog and Orders in their respective terminals.

```bash
# Catalog terminal
gradle -p catalog bootRun
```

```bash
# Orders terminal
gradle -p orders bootRun
```

Test the business rule before testing failure. Place one order, change the list price, then place another. You are checking that Catalog owns the next price and Orders owns the previous purchase.

```mermaid
flowchart LR
    First["First purchase at 1299"] --> Change["Catalog raises price to 1499"]
    Change --> Second["Second purchase at 1499"]
    Second --> Check["Orders retains both prices"]
```
1. **First purchase at 1299 → Catalog raises price to 1499:** Wait for the first receipt and record its order ID before changing the product price. The purchase has already committed at `1299`.
2. **Catalog raises price to 1499 → Second purchase at 1499:** The next request reads Catalog again. Its receipt should contain `1499` and a different order ID.
3. **Second purchase at 1499 → Orders retains both prices:** Query Orders’ own table and match both prices to the receipt IDs. The original purchase still records `1299`.

With both services running, use the local administrator to make the price change between requests.

```bash
place_order() {
  curl -sS -i -X POST http://127.0.0.1:8082/orders \
    -H 'Content-Type: application/json' \
    --data '{"sku":"MUG-RED"}'
}

place_order

psql -X -v ON_ERROR_STOP=1 -d catalog_db \
  -c "UPDATE catalog.product SET unit_price_cents = 1499 WHERE sku = 'MUG-RED';"

place_order
```

Use the Orders role for this local check. The correct read needs only the purchase table. Ordering by price makes the two example values easy to compare; it is not a way to infer when purchases were placed.

```bash
psql -X -h 127.0.0.1 -U orders_app -d orders_db <<'SQL'
SELECT order_id, sku, unit_price_cents  -- Right: read the price saved on the purchase.
FROM orders.purchase
WHERE sku = 'MUG-RED'
ORDER BY unit_price_cents;
SQL
```

Now check that the boundary is enforced, not just documented. Try the Orders login against `catalog_db`. With the grants from the exercise, PostgreSQL should deny the connection before executing even this trivial query.

```bash
psql -X -h 127.0.0.1 -U orders_app -d catalog_db -c 'SELECT 1;'
```

Finally, stop Catalog and call `place_order` once more. It should return `503`. In this isolated run, the purchase query should still show the same two rows. That is the trade you made: Orders keeps its history and can read it without Catalog, but it refuses a new purchase when the authority for the current price is unavailable.

**Key points**
- Verify ownership by trying a forbidden database connection, not just by inspecting configuration.
- Change Catalog’s price and prove that an old purchase keeps its accepted price.
- Stop Catalog and prove that checkout fails without adding a purchase.
