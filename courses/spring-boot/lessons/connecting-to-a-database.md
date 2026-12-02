# Connecting to a Database

Your Spring Boot inventory app can tell a warehouse worker whether a USB cable is in stock. So far, the answer comes from a Java map. Restart the app after a delivery, and the new count disappears. Start a second copy, and the two copies can disagree about what is on the shelf.

You move the count to PostgreSQL, a separate database server. Now both copies can ask the same server for the same record. But the first attempt to connect fails: `localhost` worked when the app ran on your laptop, and points back to the app itself when you run it in a container.

Once the address is right, a different mistake surfaces. One copy has an old password. You fix the environment, restart that copy, and run a query against the actual inventory table. That last step matters: reaching the database server is not the same as being allowed to read the data your application needs.

For a classroom exercise, you can make the same Java code talk to H2, a database that can run inside the application process and hold its data in memory. That gives you a quick place to practice SQL, but it does not test the network, account, or PostgreSQL behavior your deployed app depends on.

**A `DataSource` is the standard Java interface through which application code obtains database connections without having to know how those connections are created or managed.**

## Choose What Your App Connects To

Start with one question: **where should the inventory count live?** If the answer is “in a disposable exercise,” in-memory H2 is enough. If the answer is “in a database shared by deployed copies of the app,” each copy needs to connect to the same PostgreSQL database. Both choices use JDBC, the Java API for running SQL and reading its results. The JDBC driver is the library that implements that API for a particular database.

A JDBC URL tells the driver what database to connect to. In `jdbc:postgresql://localhost:5432/warehouse`, `postgresql` selects the driver family, `localhost` is the host, `5432` is the port, and `warehouse` is the database name. In `jdbc:h2:mem:warehouse`, `mem` selects an in-memory database and `warehouse` names it within the running Java process. Those URLs look similar, but only the first describes a network destination.

```mermaid
flowchart TD
    App["Inventory app"] --> Source["DataSource"]
    Source --> Driver["JDBC driver"]
    Driver --> Pg["PostgreSQL server"]
    Driver --> H2["In-memory H2"]
```

1. **Inventory app** asks the **DataSource** for a connection. Its inventory code does not choose a database address or handle a password.
2. **DataSource** uses the configured **JDBC driver** when it needs to create a physical connection.
3. For a PostgreSQL URL, **JDBC driver** connects to the **PostgreSQL server**, which has its own process, account configuration, and data.
4. For an in-memory H2 URL, **JDBC driver** opens **In-memory H2** inside the app’s process. These are alternative configurations, not two destinations for each query.

A database name is not a table name. The app connects to `warehouse` and queries `inventory_item` inside it. An account can be allowed to connect to `warehouse` and still lack permission to read `inventory_item`. Diagnose connection and query failures separately.

You can learn this boundary without an object-relational mapper, which maps Java objects to database rows. Use Spring’s `JdbcTemplate`, a helper that runs SQL through the configured `DataSource` and handles JDBC resource cleanup. It gives you a direct view of the connection path that later lessons can build on with Spring Data JPA.

**Key points**
- The URL selects a database destination, the username names the login role, and the driver uses the password if the server requires password authentication.
- PostgreSQL runs outside the app; an in-memory H2 database lives inside it.
- A successful connection does not prove the app can query its tables.

## Wire a Real Connection

Create a Maven project with the following `pom.xml`. The JDBC starter brings in Spring’s JDBC support and HikariCP, a connection pool that opens physical connections and lends them to application callers. The PostgreSQL dependency supplies the driver. Neither dependency supplies a running PostgreSQL server.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>warehouse</artifactId>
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

Put this configuration in `src/main/resources/application.yml`. Each `${…}` is a placeholder: Spring resolves it from its configuration environment, which includes operating-system environment variables. There is no default password or fallback URL in this document. The same artifact can point at a developer database or a deployed database without changing the Java code.

```yaml
spring:
  datasource:
    url: "${DB_URL}"
    username: "${DB_USERNAME}"
    password: "${DB_PASSWORD}" # No checked-in credential or default.
```

`DB_URL`, `DB_USERNAME`, and `DB_PASSWORD` are names chosen by this app. Another valid approach is to omit these three YAML entries and supply `SPRING_DATASOURCE_URL`, `SPRING_DATASOURCE_USERNAME`, and `SPRING_DATASOURCE_PASSWORD` directly. Those names map to Boot’s `spring.datasource` properties. Pick one approach; two competing sets of variables make it harder to tell which destination the app actually uses. With the standard PostgreSQL URL and driver dependency, you do not need to set a driver class name.

```mermaid
flowchart LR
    Env["DB_URL, DB_USERNAME, DB_PASSWORD"] --> Yaml["application.yml"]
    Yaml --> Boot["Spring Boot"]
    Boot --> Pool["HikariDataSource"]
    Pool --> Template["JdbcTemplate"]
    Template --> Runner["Inventory startup check"]
```

1. **DB_URL, DB_USERNAME, DB_PASSWORD** supply the destination and account for this run.
2. **application.yml** maps those values to the `spring.datasource` settings read by **Spring Boot**.
3. **Spring Boot** constructs a **HikariDataSource**, the pool-backed implementation of `DataSource` selected with these dependencies.
4. **HikariDataSource** is supplied to **JdbcTemplate**, which uses it when a query needs a connection.
5. **JdbcTemplate** is injected into the **Inventory startup check**, which runs a query without constructing a driver or pool itself.

In a local practice PostgreSQL installation, create a login named `warehouse_app` and a database named `warehouse` owned by that login. For this exercise, connect to `warehouse` as `warehouse_app` and run the following SQL once. The exercise uses one account for setup and reads to keep the first run short; do not carry that ownership arrangement into production.

```sql
CREATE TABLE inventory_item (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

INSERT INTO inventory_item (sku, available)
VALUES ('USB-C-1M', 12);
```

Save this class as `src/main/java/com/example/warehouse/WarehouseApplication.java`. `ApplicationRunner` is a Boot callback that runs during startup after the application context has refreshed. The context is the container that creates and wires Spring-managed objects, called beans. Constructor injection means the context supplies `JdbcTemplate` through the application class’s constructor.

```java
package com.example.warehouse;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.jdbc.core.JdbcTemplate;

@SpringBootApplication
public class WarehouseApplication implements ApplicationRunner {

    private final JdbcTemplate jdbcTemplate;

    public WarehouseApplication(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public static void main(String[] args) {
        SpringApplication.run(WarehouseApplication.class, args);
    }

    @Override
    public void run(ApplicationArguments arguments) {
        Integer available = jdbcTemplate.queryForObject(
                "select available from inventory_item where sku = ?",
                Integer.class,
                "USB-C-1M"); // The driver binds the SKU as a value.
        System.out.printf("USB-C-1M available: %d%n", available);
    }
}
```

The `?` is a parameter marker, not a string substitution. The driver receives the SQL and the SKU value separately. `queryForObject` expects exactly one row here; the primary key rules out duplicates, and the seed row makes the check succeed. If you remove the row, the check fails even though the database connection works. That is useful in this exercise: it forces you to distinguish “connected” from “found the expected data.”

In your app terminal, set the non-secret values and read the password without putting it in the command line. The Bash example keeps the password out of shell history, but an exported variable is still visible to the launched process and may be accessible to sufficiently privileged tools. Use a local practice credential, and clear it when finished.

```bash
export DB_URL='jdbc:postgresql://localhost:5432/warehouse'
export DB_USERNAME='warehouse_app'
read -r -s -p 'Database password: ' DB_PASSWORD
printf '\n'
export DB_PASSWORD

mvn spring-boot:run
unset DB_PASSWORD
```

The application prints `USB-C-1M available: 12` with the seed data shown. There is no HTTP server in this build; it is a JDBC exercise that runs one startup query. The query is intentional: a pool bean can exist before the first connection attempt, so just seeing that Spring created the bean would not prove the setup works.

**Key points**
- Keep the database URL, username, and password outside the Java code and artifact.
- The starter configures JDBC support; the driver dependency lets it speak PostgreSQL.
- Prove the connection by querying a real table as the intended account.

## Under the Hood

Follow the line `jdbcTemplate.queryForObject(...)`. There are two separate events to track: startup creates objects that *can* connect, and a caller later requests a connection. In this sample, the caller is the startup runner, so the first query is still part of startup. In a service without an early database caller, the same work may happen on the first request.

### What Startup Builds

`@SpringBootApplication` enables auto-configuration: Boot selects and registers configuration based on the classes, properties, and beans present in the application. In this project, `DataSourceAutoConfiguration` supplies the data-source configuration, and `DataSourceProperties` binds the standard `spring.datasource` values. Because HikariCP is available and the app has not supplied its own `DataSource`, Boot creates a `HikariDataSource`. The class implements the JDBC `DataSource` interface. Its job is to hand out connections, not to represent one.

`JdbcTemplateAutoConfiguration` supplies the `JdbcTemplate` for the configured data source. The template holds a reference to the data source; the application class holds a reference to the template. Neither holds a database connection for each inventory item. Boot invokes `ApplicationRunner.run(...)` after refreshing the context, so the constructor dependencies are already in place when the startup query runs.

Binding settings and creating a data-source bean do not authenticate the database account. In this application, with no earlier component borrowing a connection, the first call to `HikariDataSource.getConnection()` initializes the pool. Other setups may borrow earlier, for example to initialize a schema. That difference explains why one app fails during context initialization while another appears to start and fails at its first SQL call.

### What One Query Does

```mermaid
sequenceDiagram
    participant App as Runner
    participant JDBC as JdbcTemplate
    participant Utils as DataSourceUtils
    participant Pool as HikariDataSource
    participant DB as PostgreSQL
    App->>JDBC: queryForObject
    JDBC->>Utils: getConnection
    Utils->>Pool: getConnection
    opt New physical connection needed
        Pool->>DB: Open session through the JDBC driver
        DB-->>Pool: Accept session through the JDBC driver
    end
    Pool-->>Utils: Pooled Connection handle
    Utils-->>JDBC: Connection handle
    JDBC->>DB: Execute SQL through driver
    DB-->>JDBC: Return result row
    JDBC->>Utils: releaseConnection
    Utils->>ProxyConnection: close()
    Note over ProxyConnection: HikariCP recycles the entry if it is reusable
    JDBC-->>App: Return inventory count
```

1. **Runner** calls **JdbcTemplate** with the SQL, the expected Java result type, and the SKU value.
2. **JdbcTemplate** calls `DataSourceUtils.getConnection(...)`. **DataSourceUtils** coordinates connection access with Spring’s transaction support.
3. There is no active Spring-managed transaction in this runner, so **DataSourceUtils** calls **HikariDataSource** for a connection rather than reusing one bound to the calling thread.
4. **HikariDataSource** uses the driver to open a physical link to **PostgreSQL** if a new connection is needed. If the pool can serve the borrow from an idle connection, no new authentication exchange is needed for that borrow.
5. **PostgreSQL** authenticates the connecting account and accepts the session if the credentials and server rules permit it. This arrow belongs to the new-connection path.
6. **HikariDataSource** returns **DataSourceUtils** a pooled `Connection` handle. The handle represents a borrow, not ownership of the underlying physical connection.
7. **DataSourceUtils** returns that handle to **JdbcTemplate**, which prepares the statement and binds `USB-C-1M` as a parameter.
8. **JdbcTemplate** executes the statement through the driver. The driver sends the database operation to **PostgreSQL**; the template does not implement the PostgreSQL protocol.
9. **PostgreSQL** executes the query and returns the row through the driver. **JdbcTemplate** reads the value from the JDBC `ResultSet`, the interface for reading rows returned by a statement, and obtains an `Integer`.
10. **JdbcTemplate** closes its result and statement resources and calls `DataSourceUtils.releaseConnection(...)`. Cleanup is also needed when execution or result conversion fails.
11. **DataSourceUtils** closes the borrowed handle because no transaction owns it. For a healthy pooled connection, closing the handle returns the physical connection to **HikariDataSource** for reuse rather than closing the network session.
12. **JdbcTemplate** returns the inventory count to **Runner**. If the query failed, the caller sees an exception instead of a count.

HikariCP tracks pool entries in a `ConcurrentBag`, a data structure that coordinates borrowing and returning entries across threads. Each entry represents a physical connection the pool manages. A borrower may take an available entry or wait if there is no usable entry yet. The pool can create additional physical connections up to its limit and runs background work to maintain the pool. This bookkeeping is why two overlapping queries do not simply receive the same physical connection to use at once.

The query itself is synchronous: the startup thread waits for a connection and for the database result. In a web application, this same JDBC call normally blocks the thread that runs the request handler. Moving connection creation into a pool does not make query execution asynchronous. It saves the cost of opening a fresh session for each query and puts a bound on how many sessions the application can open.

There are two different waits to reason about. The first is waiting to borrow from the pool. The second begins once you have a connection: a query can wait for a database lock, execution, or a network response. A setting that limits the first wait does not limit the second. When a query slows down, it holds the borrowed connection longer; callers that have not yet executed any SQL can then start failing while waiting for one.

### See It Yourself

Temporarily add this to `application.yml` in your local exercise. The pool logger lets you see pool startup activity. The template logger shows the SQL the application is about to attempt. That log can appear even if borrowing a connection fails and PostgreSQL never receives the statement. Remove the extra logging afterward, and avoid logging bound values or secrets in shared environments.

```yaml
logging:
  level:
    com.zaxxer.hikari: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

To see the order without depending on exact log wording, put breakpoints on `WarehouseApplication.run`, `DataSourceUtils.doGetConnection`, `HikariDataSource.getConnection`, and `DataSourceUtils.doReleaseConnection`. Use a local PostgreSQL endpoint whose matching authentication rule requires a password. Start the app once with the correct practice password, then start a fresh run with a wrong one. On the second run, authentication fails before the runner can execute its inventory SQL. Restore the password and rename the table in the query: now the connection succeeds and SQL execution fails. The two failures occur at different points in the same path.

**Key points**
- Boot builds the data source and template; borrowing a connection is a separate event.
- `JdbcTemplate` obtains and releases connections through `DataSourceUtils`.
- Closing a healthy pooled connection handle normally returns it to the pool.
- Waiting for a connection and waiting for SQL are separate delays.

## Practice Safely, Deploy Deliberately

Use H2 when the learning goal is writing SQL or seeing a JDBC query succeed without running a separate server. For a local practice variant, add these dependencies inside the existing `pom.xml` dependencies section. The Web MVC starter gives the app a servlet web server for the browser console; the H2 console module supplies Boot’s console support. Do not ship these practice additions as part of the PostgreSQL deployment.

```xml
<dependency>
    <groupId>com.h2database</groupId>
    <artifactId>h2</artifactId>
    <scope>runtime</scope>
</dependency>
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-h2console</artifactId>
</dependency>
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-webmvc</artifactId>
</dependency>
```

Append the following document to `application.yml`, including the `---` separator. A profile is a named configuration switch. With `practice` active, this document replaces the data-source settings from the first document and enables the console. The server binds to loopback so the browser UI is reachable from your own machine, not from another machine on the network.

```yaml
---
spring:
  config:
    activate:
      on-profile: practice
  datasource:
    url: "jdbc:h2:mem:warehouse;DB_CLOSE_DELAY=-1"
    username: sa
    password: ""
  sql:
    init:
      mode: embedded
  h2:
    console:
      enabled: true # Browser SQL access is for local practice only.
server:
  address: "127.0.0.1"
```

Create `src/main/resources/schema.sql` for the practice variant. Boot’s SQL initialization runs the script for this embedded database before the startup runner queries it. `mode: embedded` does not ask Boot to run the script against the PostgreSQL endpoint in the main configuration. In a deployed app, use a separate, versioned schema setup rather than assuming that adding a driver will create your tables.

```sql
CREATE TABLE inventory_item (
    sku varchar(40) PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

INSERT INTO inventory_item (sku, available)
VALUES ('USB-C-1M', 12);
```

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=practice
```

Open `/h2-console` on `localhost:8080`. In the console login form, use `jdbc:h2:mem:warehouse;DB_CLOSE_DELAY=-1`, username `sa`, and a blank password. Run `select sku, available from inventory_item;` to see the seed row. A different in-memory database name can connect successfully but show no inventory table. The console runs in this application process so it can open the same named database. `DB_CLOSE_DELAY=-1` keeps that database open when the last connection closes; it does not preserve data across an application restart.

For PostgreSQL, diagnose one boundary at a time and from the app’s actual environment. A laptop check does not prove a container can resolve or reach the same hostname. A successful `psql` session as an administrator does not prove `warehouse_app` has permission. In production, use a restricted runtime account and a separate account for schema changes. Have the deployment platform supply the credentials, and configure the driver to verify the server’s identity using trusted certificates when connecting over TLS.

```mermaid
flowchart TD
    Try["Run the inventory query"] --> Reach{"Host and port reachable?"}
    Reach -->|No| Network["Check name, port, and routing"]
    Reach -->|Yes| Login{"Database login accepted?"}
    Login -->|No| Account["Check database, account, and TLS"]
    Login -->|Yes| Read{"Inventory query succeeds and returns one row?"}
    Read -->|No| Schema["Check schema, grants, and row"]
    Read -->|Yes| Ready["Inventory read verified"]
```

1. **Run the inventory query** from the app’s environment and first ask **Host and port reachable?** This separates transport failures from database responses.
2. If the answer is **No**, **Check name, port, and routing**. With the usual Compose setup, the app and database containers have separate network namespaces, so `localhost` in the app container does not reach the database container.
3. If the answer is **Yes**, ask **Database login accepted?** An open port does not prove the server trusts the client or accepts its account.
4. If the answer is **No**, **Check database, account, and TLS**. Inspect the driver error and authentication rules without printing passwords or disabling certificate verification to make the error disappear.
5. If the answer is **Yes**, ask **Inventory query succeeds and returns one row?** Run the same SQL under the same role the app uses.
6. If the answer is **No**, **Check schema, grants, and row**. An SQL error can indicate a missing table or a missing `SELECT` grant. If the SQL succeeds but returns no rows, check whether the expected seed row exists.
7. If the answer is **Yes**, **Inventory read verified** means this query worked with this setup. It does not prove that all application queries work or that the database will stay available.

Under load, watch for a reachable, authenticated database that still cannot serve requests fast enough. If a query holds a connection while waiting on a lock, other callers may exhaust the idle connections and wait to borrow. Raising every app copy’s pool limit can move the queue to PostgreSQL and compete with other workloads. For example, eight copies capped at ten connections each can account for up to eighty sessions, before any schema jobs, operator sessions, or copies temporarily added during a deployment.

One small configuration makes the two pool controls visible. Merge it into the existing `spring.datasource` section for PostgreSQL. The values are examples, not sizing advice. HikariCP’s `connection-timeout` is the wait in milliseconds for a connection from the pool; it is not a SQL execution deadline.

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 10
      connection-timeout: 2000 # Bounds the wait to borrow, not the query.
```

**Key points**
- H2 and its browser console are practice tools, not substitutes for PostgreSQL verification.
- Check reachability, authentication, and application SQL in that order.
- Budget pool capacity across deployed copies, not just within one Java process.
- Protect the runtime credential and give it only the data permissions it needs.

## What Connecting to a Database Is NOT

```mermaid
flowchart TD
    Start["App needs database access"] --> Config["Configure a DataSource"]
    Config --> Schema["Verify the required schema"]
    Config --> Capacity["Budget concurrent queries"]
    Config --> Engine["Verify on PostgreSQL"]
```

1. **App needs database access** means the inventory code needs a way to connect to its data source.
2. **Configure a DataSource** gives that code a connection mechanism. It does not complete the other tasks in the picture.
3. **Verify the required schema** checks that the tables and permissions exist. A connection configuration cannot prove either one.
4. **Budget concurrent queries** treats connections as a limited resource. Correct credentials cannot tell you what the database can handle under load.
5. **Verify on PostgreSQL** checks the environment and engine you actually deploy. A different engine is useful for practice, not as the final check.

### It Is Not Creating Your Schema

The wrong configuration below puts the inventory table name in the database part of the URL and assumes the starter will create it. Even if a database named `inventory_item` happens to exist, that would not make a table of the same name appear in it.

```bash
export DB_URL='jdbc:postgresql://localhost:5432/inventory_item' # Wrong: a table is not a database.
```

Point to the database, then verify its schema separately. A quick local check uses the app account; `psql` prompts for the password if the server requires one and the client has not already obtained it.

```bash
export DB_URL='jdbc:postgresql://localhost:5432/warehouse' # Right: name the database.
psql -h localhost -p 5432 -U warehouse_app -d warehouse \
  -c "select available from inventory_item where sku = 'USB-C-1M';"
```

The PostgreSQL schema must already be installed for that query to work. In a real deployment, keep a record of schema changes and apply them through a controlled process. A JDBC driver provides a way to send SQL; it does not decide what tables your application should have.

### It Is Not Holding One Connection for the Life of the App

This class borrows a connection at construction time and never returns it. It ties up a pool entry even when no query is running. Passing that same handle to simultaneous callers would also let otherwise unrelated operations interfere through shared connection state.

```java
package com.example.warehouse;

import java.sql.Connection;
import java.sql.SQLException;
import javax.sql.DataSource;

public class PinnedInventoryConnection {

    private final Connection connection;

    public PinnedInventoryConnection(DataSource dataSource) throws SQLException {
        this.connection = dataSource.getConnection(); // Wrong: no owner returns the borrow.
    }

    public Connection connection() {
        return connection;
    }
}
```

`javax.sql.DataSource` comes from Java SE; it is not a legacy Java EE API with a `jakarta.sql` replacement. Inject the template instead, as the runner does. If you deliberately use raw JDBC outside a Spring-managed transaction, narrow the borrow to the operation with try-with-resources. The resource declaration order also gives you cleanup in reverse order: result, statement, then connection handle.

```java
package com.example.warehouse;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.OptionalInt;
import javax.sql.DataSource;

public class ScopedInventoryQuery {

    private final DataSource dataSource;

    public ScopedInventoryQuery(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public OptionalInt availableFor(String sku) throws SQLException {
        try (Connection connection = dataSource.getConnection(); // Right: one scoped borrow.
             PreparedStatement statement = connection.prepareStatement(
                     "select available from inventory_item where sku = ?")) {
            statement.setString(1, sku);
            try (ResultSet results = statement.executeQuery()) {
                return results.next()
                        ? OptionalInt.of(results.getInt("available"))
                        : OptionalInt.empty();
            }
        }
    }
}
```

### It Is Not Proving PostgreSQL Works by Running H2

The wrong deployment shortcut is to launch the `practice` profile when the real database is unavailable. The app can appear healthy while every copy reads its own private inventory. Those copies will disagree as soon as they receive different writes, and a restart discards their data.

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=practice # Wrong as a deployment check.
```

For a PostgreSQL check, leave the practice profile off and supply PostgreSQL settings from the environment. Run the inventory query against a PostgreSQL database prepared for verification. H2 can check that you understand basic SQL and the JDBC call sequence; it cannot validate PostgreSQL authentication, role grants, or server-specific behavior.

**Key points**
- In the PostgreSQL URL, name an existing database, not a table. Create and verify the required schema separately.
- Share the `DataSource` or `JdbcTemplate`, not a borrowed `Connection`.
- Verify the production database path on the production database engine.

## Putting It All Together

The inventory app now has a clear boundary. Java code asks for the stock count by SKU. Configuration selects the database and account. The driver speaks to that database, the pool manages connections, and the template handles each query’s resource lifetime. You can change the endpoint without editing the inventory query, and you can diagnose a broken endpoint without rewriting the query.

```mermaid
flowchart LR
    Vars["Provide environment settings"] --> Boot["Create DataSource and JdbcTemplate beans"]
    Boot --> Borrow{"Borrow succeeds?"}
    Borrow -->|No| Failed["Report connection failure"]
    Borrow -->|Yes| Query["Read inventory by SKU"]
    Query --> Return["Release the borrowed connection"]
    Return --> Result["Report count or query failure"]
```

1. **Provide environment settings** supplies the PostgreSQL URL, username, and password for the process.
2. **Create DataSource and JdbcTemplate beans** wires JDBC access without authenticating the database account.
3. **Borrow succeeds?** is checked when the runner requests a connection. The first request initializes the pool in this PostgreSQL example. If the borrow fails, **Report connection failure** without executing SQL or releasing a handle that was never acquired.
4. **Read inventory by SKU** binds the SKU and runs a query against the table using the app’s permissions.
5. **Release the borrowed connection** cleans up after the SQL work, including after a statement or result error.
6. **Report count or query failure** makes the outcome visible. A successful run prints the seeded count of `12`.

Keep the startup check in this exercise because it gives you a short, repeatable way to verify the connection. In a real inventory service, choose startup behavior deliberately. If the app cannot serve useful traffic without the database, make that dependency visible in how the service admits traffic. Do not turn a one-time seed-row query into a guarantee of ongoing availability: the network can break, credentials can change, and a pool can saturate after startup.

Use the smallest check that answers the question you actually have. To practice SQL, use the local H2 profile and console. To verify deployment configuration, run the PostgreSQL inventory query as the app’s account from the app’s environment. To investigate failures under load, find out first whether callers are waiting to borrow a connection or are already holding one while waiting for the database.

**Key points**
- Keep database settings outside the artifact and choose the target explicitly.
- Verify access with application SQL, not just a startup message or an open port.
- Borrow for the work at hand, return promptly, and diagnose each wait separately.
