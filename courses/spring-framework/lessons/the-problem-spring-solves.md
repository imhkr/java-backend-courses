# The Problem Spring Solves

The first version of your inventory endpoint answers one question: how many units of `BOOK-42` are available? A Java servlet reads the product code from the request, runs a SQL query, and writes the count to the response. It works. Everything you need to understand the feature fits in one file.

Then you add an endpoint that reserves a unit. You copy the code that opens a database connection and sends a response. You remember to close the connection on success, but one error path misses it. Under load, requests start waiting for connections even though the database is doing very little work.

Now you want to test the availability rule without a database. The class creates its own database helper, so the test can't supply a simpler replacement. You consider putting the common code in a parent class, but that would make every endpoint depend on how that parent opens connections and calls your code.

In the next version, the availability rule is an ordinary Java class. You give it a stock lookup when you construct it. Spring assembles the real lookup, and the test supplies one that returns a fixed count. Spring also handles the repeated mechanics of routing an HTTP request and executing SQL. Your code still decides what the endpoint means and what the query should do.

**Spring Framework is a Java framework that assembles application objects and provides reusable infrastructure for work such as handling HTTP requests and accessing a database.**

## The Work You Should Not Have to Repeat

Boilerplate is code you repeat to satisfy a technical protocol rather than to express a decision about your application. SQL that selects the available stock is not boilerplate: it says which data answers the question. Repeating the same sequence to open a connection, prepare a statement, read the result, and close everything is a good candidate for reuse.

JDBC is Java's standard API for talking to a relational database. A `DataSource` supplies connections. A `PreparedStatement` represents SQL with values bound separately from the query text, and a `ResultSet` lets you read the rows returned by the query. Those are useful building blocks. Using them directly means you own the sequence and must get it right on both success and failure.

A servlet is a Java component that a web server invokes to handle requests. In a plain servlet, you read values out of the request and set the response status, headers, and body yourself. That gives you control. It also means every endpoint author needs to know which responsibilities are already handled by the server and which are still theirs.

```mermaid
flowchart LR
    A["HTTP request"] --> B["Plain servlet"]
    B --> C["Read and check product code"]
    C --> D["Run JDBC query"]
    D --> E["Write HTTP response"]
```

1. **HTTP request** carries the product code from the caller to **Plain servlet**, the Java object the server invokes.
2. **Plain servlet** moves to **Read and check product code** because an HTTP parameter may be missing, blank, or padded with spaces.
3. **Read and check product code** passes valid input to **Run JDBC query**, which binds the product code as a value and reads the count. Invalid input skips the query.
4. **Run JDBC query** supplies the count to **Write HTTP response**. On the success path shown here, the servlet writes that count as text and sets the response's content type. The servlet must also decide what to send on failure.

Here is a plain implementation. The servlet would need to be registered with a server using a `DataSource` supplied by the application. It uses try-with-resources, the Java construct that closes resources when control leaves a block, including when an exception is thrown. This version does not leak connections; the point is how much each endpoint author has to remember to prevent a leak.

```java
package com.example.inventory;

import java.io.IOException;
import java.sql.SQLException;
import javax.sql.DataSource;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServlet;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

public final class PlainStockServlet extends HttpServlet {
    private final DataSource dataSource;

    public PlainStockServlet(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    @Override
    protected void doGet(HttpServletRequest request, HttpServletResponse response)
            throws IOException, ServletException {
        String productCode = request.getParameter("productCode");
        if (productCode == null || productCode.isBlank()) {
            response.sendError(HttpServletResponse.SC_BAD_REQUEST);
            return;
        }

        int availableUnits;
        String sql = "select available_units from stock where product_code = ?";
        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(sql)) {
            statement.setString(1, productCode.strip());
            try (var rows = statement.executeQuery()) {
                availableUnits = rows.next() ? rows.getInt("available_units") : 0;
            }
        } catch (SQLException failure) {
            throw new ServletException("Stock lookup failed", failure);
        }

        response.setContentType("text/plain;charset=UTF-8");
        response.getWriter().println(availableUnits);
    }
}
```

`javax.sql.DataSource` belongs to Java SE. The servlet API is Jakarta EE, which is why the servlet imports start with `jakarta.servlet`. There is no `jakarta.sql.DataSource`.

Notice the three different decisions in the method: reject unusable HTTP input, treat an unknown product as having no available stock, and report a database failure as an error. Only the first is specific to HTTP. The same stock rule could serve a scheduled job or a second endpoint. If it stays inside `doGet`, reusing it means pulling it out later or writing it twice.

**Key points**
- Keep the decisions that describe your application; reuse the mechanics that don't.
- Plain JDBC and servlets can be correct. The cost is maintaining their repeated protocols.
- Missing stock and a failed stock lookup are different outcomes.

## Separate Construction From Use

A dependency is an object that another object needs to do its work. A stock service depends on something that can look up a quantity. Coupling describes how much one piece of code must know about another. A service that knows only how to request a stock count is less coupled than one that also knows which database adapter to build and how to configure it.

Inheritance is an **is-a** relationship: `PlainStockServlet` is an `HttpServlet`, so the server can use it wherever it expects an `HttpServlet`. That is a legitimate use. The trouble starts when you extend a class only to borrow an implementation. If you put stock access in a hypothetical `JdbcStockBase` and make every endpoint extend it, every endpoint inherits the base class's database assumptions. In Java, a class can extend only one class; a plain servlet already uses that slot for `HttpServlet`. Turning the base into `JdbcStockServlet` gets around that restriction but ties every subclass to both the database design and the HTTP lifecycle.

Composition is a **has-a** relationship: a service holds a reference to a stock lookup and calls it. This avoids the subclass dependency, but it does not automatically make the lookup replaceable. If the service creates the concrete lookup inside its constructor, it still chooses the implementation itself.

```mermaid
flowchart LR
    A["Stock service"] --> B["Builds its own lookup"]
    B --> C["JDBC lookup only"]
    A --> D["Receives a stock lookup"]
    D --> E["JDBC lookup in the app"]
    D --> F["Fixed count in a test"]
```

1. **Stock service** can take either construction approach. **Builds its own lookup** means the service decides which implementation to instantiate.
2. **Builds its own lookup** leads to **JDBC lookup only**: changing the implementation requires changing the service or finding a way around its constructor.
3. **Receives a stock lookup** moves that decision outside **Stock service**. The service now needs to know only how to call the lookup.
4. **JDBC lookup in the app** uses a real database to answer the question. **Fixed count in a test** supplies a predictable answer without any database. Both satisfy the same contract.

Start with that contract. For this application, a missing product counts as zero. A failure to read the database is not zero, and the implementation must not pretend it is.

```java
package com.example.inventory;

@FunctionalInterface
public interface StockLookup {
    int availableUnits(String productCode);
}
```

The database adapter is the class that turns a call to `StockLookup` into a database operation. It uses Spring's `JdbcClient`, an API that accepts SQL and parameters, runs the query, and maps its result. `.optional()` fits a query that can return zero or one row. The table must enforce that limit.

```java
package com.example.inventory;

import org.springframework.jdbc.core.simple.JdbcClient;

public final class JdbcStockLookup implements StockLookup {
    private final JdbcClient jdbc;

    public JdbcStockLookup(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public int availableUnits(String productCode) {
        return jdbc.sql("""
                select available_units
                from stock
                where product_code = :productCode
                """)
                .param("productCode", productCode)
                .query(Integer.class)
                .optional()
                .orElse(0);
    }
}
```

Here is the coupling to avoid. Passing `JdbcClient` into the constructor helps with its own configuration, but it doesn't let the caller choose a different implementation of `StockLookup`.

```java
package com.example.inventory;

import org.springframework.jdbc.core.simple.JdbcClient;

public final class FixedJdbcStockService {
    private final StockLookup lookup;

    public FixedJdbcStockService(JdbcClient jdbc) {
        this.lookup = new JdbcStockLookup(jdbc); // The service chooses JDBC.
    }

    public int availableUnits(String productCode) {
        return lookup.availableUnits(productCode);
    }
}
```

The alternative is constructor injection: give an object the dependencies it needs as constructor arguments. This makes the service usable with either lookup in the diagram. It also makes the test boundary clear: test the product-code rule here, and test the SQL with a real database separately.

```java
package com.example.inventory;

import java.util.Objects;

public final class StockService {
    private final StockLookup lookup;

    public StockService(StockLookup lookup) {
        this.lookup = Objects.requireNonNull(lookup); // The caller chooses.
    }

    public int availableUnits(String productCode) {
        String normalized = Objects.requireNonNull(productCode).strip();
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("Product code must not be blank");
        }
        return lookup.availableUnits(normalized);
    }
}
```

Manual construction is perfectly good for this small chain. In a unit test, which checks one unit of behavior without starting the whole application, you can write `new StockService(code -> code.equals("BOOK-42") ? 7 : 0)`. No Spring object is needed. In a running service, the database client, configuration, HTTP routes, and other features also need to be assembled. At that point, a central place to describe construction and manage the resulting objects pays for itself.

**Key points**
- Use inheritance when the subtype genuinely satisfies the parent type's contract.
- A class can hold an interface field and still be coupled to a specific implementation through `new`.
- Use constructor injection where the caller should choose a dependency; keep `new` for values and objects you intentionally own.

## Under the Hood

A Spring-managed object is called a bean. A bean definition is the recipe Spring uses to create one. The Spring application context is the object that loads those recipes, creates the managed objects, and makes them available to the application. Moving the job of assembly from the service to the context is one example of inversion of control: application code no longer initiates a step that the framework now coordinates.

To see what assembly means, use an explicit configuration class. `@Configuration` marks a class that supplies bean definitions. Each `@Bean` method is a factory method: its return value becomes a bean, and its parameters tell Spring what other beans it needs first. `proxyBeanMethods = false` makes these ordinary factory methods; they receive their dependencies as parameters rather than calling one another to obtain beans.

```java
package com.example.inventory;

import javax.sql.DataSource;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.simple.JdbcClient;

@Configuration(proxyBeanMethods = false)
public class InventoryConfiguration {
    @Bean
    StockLookup stockLookup(DataSource dataSource) {
        return new JdbcStockLookup(JdbcClient.create(dataSource));
    }

    @Bean
    StockService stockService(StockLookup lookup) {
        return new StockService(lookup);
    }
}
```

Read `new StockService(lookup)` literally: it is the same constructor call you would write in a unit test. The difference is who finds `lookup` and when. Spring Boot, which supplies defaults for common Spring applications, can configure the `DataSource` from the database settings when the appropriate dependencies are present. Spring Framework consumes that bean to invoke `stockLookup`, then uses the resulting `StockLookup` when it invokes `stockService`.

```mermaid
sequenceDiagram
    participant Boot
    participant Ctx as Context
    participant Reg as Parser
    participant BF as Factory
    participant Cfg as Config
    Boot->>Ctx: refresh
    Ctx->>Reg: Read config classes
    Reg->>BF: Register bean definitions
    Ctx->>BF: Create eager singletons
    BF->>Cfg: stockLookup with data source
    Cfg-->>BF: JDBC lookup
    BF->>Cfg: stockService with lookup
    Cfg-->>BF: Stock service
    BF-->>Ctx: Singletons ready
```

1. **Boot** calls `refresh()` on **Context** to start the application. The servlet context used by Boot extends `GenericApplicationContext`, which creates its `DefaultListableBeanFactory` in its constructor. When refresh calls `obtainFreshBeanFactory()`, it gets that existing factory, not a newly allocated one.
2. **Context** runs factory post-processors before creating the ordinary application beans. **Parser** represents the configuration machinery coordinated by `ConfigurationClassPostProcessor`, which inspects configuration metadata and processes configuration classes.
3. **Parser** uses `ConfigurationClassBeanDefinitionReader` to turn the `@Bean` methods into definitions registered with **Factory**, the `DefaultListableBeanFactory`. The factory keeps bean definitions in a name-keyed map. Scanning is a related but distinct path: `ClassPathBeanDefinitionScanner` registers the components it discovers itself.
4. **Context** asks **Factory** to create eager singletons during `finishBeanFactoryInitialization()`. An eager singleton is a shared bean created at startup rather than on its first use. `preInstantiateSingletons()` on the factory starts this work. The diagram shows the dependency order for these two beans, not an ordering guarantee for all unrelated beans.
5. **Factory** resolves `DataSource` by type for `stockLookup` and invokes that method on **Config**, the `InventoryConfiguration` instance. If the data source hasn't been created yet, resolving the argument causes Spring to obtain it first. The recipe for a required bean must be present; the parameter is not silently filled with `null`.
6. **Config** returns the **JDBC lookup** to **Factory**. The factory runs the applicable bean initialization steps and retains the resulting singleton. Creating `JdbcClient` does not execute the stock query.
7. **Factory** resolves the `StockLookup` argument and invokes `stockService` on **Config**. Whether the lookup was created as part of normal startup or while resolving the argument, the service receives the same managed lookup.
8. **Config** returns the **Stock service** to **Factory**. The factory retains it in its singleton registry, separately from the recipe it used to create it.
9. **Factory** returns control to **Context** once eager singleton creation finishes. Later, when `WebServerStartStopLifecycle` starts during `finishRefresh()`, the embedded server starts accepting requests. With the default embedded Tomcat, Boot creates the server during `onRefresh()` but removes its connectors at that point; creating the server is not the same as opening its listening port.

The factory gets to the bean creation code through `AbstractAutowireCapableBeanFactory.createBean()` and `doCreateBean()`. In this example it uses the factory method recorded in the definition. That is different from scanning the constructors of `StockService` for an injection point: Spring supplies arguments to `stockService(...)`, and the method calls the constructor itself. The result is the same Java object either way, but the location of the assembly decision is explicit here.

The next time a request asks for `BOOK-42`, Spring does not repeat startup. Spring MVC is the web part of Spring Framework; it routes a request to a controller, a class whose methods define HTTP endpoints. Its central servlet, `DispatcherServlet`, consults registered mappings to select a handler. For an annotated controller method, `RequestMappingHandlerMapping` finds the registration, and `RequestMappingHandlerAdapter` makes the call after resolving the arguments. The controller then calls the shared `StockService` with a value local to that request.

The JDBC work also happens at request time. For the named parameter in the example, `JdbcClient` uses `NamedParameterJdbcTemplate`, which converts `:productCode` into a JDBC placeholder and supplies the bound value. Execution goes through `JdbcTemplate`, which obtains a connection through `DataSourceUtils`, executes the prepared statement, and maps the returned column to `Integer`. The data source supplies the connection; Spring does not create a connection pool simply by creating a `JdbcClient`.

Each request runs the query on its request-handling thread in this synchronous example. When the operation finishes, Spring closes the statement and result set and releases the connection through `DataSourceUtils`. If the connection belongs to an enclosing Spring-managed transaction, it stays available to that transaction instead of being returned immediately. A `SQLException` is translated into Spring's unchecked `DataAccessException` hierarchy, which lets callers distinguish a database problem from a valid empty result without handling JDBC exceptions at every call site.

### See It Yourself

Put one breakpoint on `return new StockService(lookup)` and another on `.optional()` in `JdbcStockLookup`. On startup, the first breakpoint shows the lookup already supplied as an argument. Resume startup, send one HTTP request, and the second breakpoint shows the query on the request's call stack. Send another request and only the query breakpoint fires again. To inspect the bean creation path, step through `AbstractAutowireCapableBeanFactory.doCreateBean()` on startup and look for the `stockService` bean name.

**Key points**
- A bean definition is a recipe; a bean is the object created from it.
- The context assembles eager singletons before Boot opens the embedded HTTP port.
- The request reuses those objects, but gets its own input and executes its own query.

## What Breaks Under Load

A shared object is not a serialized object. A Spring singleton is normally one object for a bean definition in that context, not one object per request or one object for the whole JVM. Multiple request threads can call the same singleton concurrently. Fields that hold collaborators are fine here because the collaborators are built for shared use. Fields that hold the current request's data are not.

```mermaid
sequenceDiagram
    participant First as Request A
    participant Second as Request B
    participant Svc as Shared service
    First->>Svc: Store BOOK-42 in field
    Second->>Svc: Overwrite field with BOOK-99
    First->>Svc: Read field for lookup
    Svc-->>First: Return count for BOOK-99
```

1. **Request A** enters **Shared service** with `BOOK-42`. A flawed implementation copies that product code into a field on the singleton.
2. **Request B** enters **Shared service** with `BOOK-99` before **Request A** reads the field. It can overwrite the field because it is calling the same object.
3. **Request A** resumes and reads the field for its database lookup. This is the wrong source: the method already had the correct value in its own parameter.
4. **Shared service** can now return the count for `BOOK-99` to **Request A**. The SQL can run correctly while the application returns the wrong product's data.

This wrong version may pass a test that makes requests one at a time. Making the field `volatile` would change visibility guarantees, not make the two steps belong to one request. The right version is `StockService`: `normalized` is local to the invocation, and only the dependency lives in a field.

```java
package com.example.inventory;

public final class SharedStateStockService {
    private final StockLookup lookup;
    private String currentProductCode;

    public SharedStateStockService(StockLookup lookup) {
        this.lookup = lookup;
    }

    public int availableUnits(String productCode) {
        currentProductCode = productCode.strip(); // A concurrent call can overwrite this.
        return lookup.availableUnits(currentProductCode);
    }
}
```

Closing JDBC resources is necessary, but it does not make the database infinitely available. A connection pool is a bounded set of database connections that requests borrow and return. If a pool has ten connections and ten queries are still running, the next borrowing request must wait or fail. Increasing the number of HTTP workers doesn't make a slow query finish sooner. It can leave more requests waiting and make the service feel less responsive even while CPU usage looks normal.

Diagnose that problem by separating time waiting to borrow a connection from time executing the query. Size the pool against the database's capacity and take the number of application instances into account: six instances with ten connections each can open up to sixty connections. Before enlarging the pool, check what holds those connections. If a transaction keeps a connection while it waits for another service to respond, pool usage can stay high even when individual SQL statements are fast.

Resist the temptation to catch a database exception and return zero. Zero is a legitimate answer for this API; turning an outage into zero tells customers that available products are gone and hides the failure from monitoring that tracks server errors. Let unexpected failures surface as errors. If you define a deliberate response for a known dependency failure, make it distinguishable from a successful lookup.

**Key points**
- Keep request-specific data in method parameters and local variables, not singleton fields.
- A pool limits active database connections; it cannot shorten a slow query or transaction.
- A successful empty result and a failed query must stay distinguishable.

## What Spring Is NOT

```mermaid
flowchart LR
    A["Spring Framework"] --> B["Object assembly and infrastructure"]
    B --> C["Your stock decisions"]
    B --> D["SQL and database constraints"]
    E["Optional Boot setup"] --> B
```

1. **Spring Framework** provides **Object assembly and infrastructure**: it constructs and connects managed objects and supplies helpers for protocols such as HTTP and JDBC.
2. **Object assembly and infrastructure** calls into **Your stock decisions**. The framework decides when to invoke your code; you decide whether an unknown product should count as zero.
3. **Object assembly and infrastructure** sends commands to **SQL and database constraints**. Spring can bind the parameters and manage resources, but your schema and query still determine which rows qualify and which data is allowed.
4. **Optional Boot setup** supplies defaults for **Object assembly and infrastructure** in the form of application startup and configuration. It is not a prerequisite for using Spring Framework's container or JDBC support.

### Not a Replacement for Java Design

Spring can supply a dependency, but it cannot choose a good boundary for your code. If an HTTP controller builds SQL strings, enforces stock policy, and decides what status code to return, annotating it as a bean won't separate those jobs. Conversely, you don't need an interface for every class. `StockService` has no interface because this example has no reason to replace the service itself. The point of `StockLookup` is to let the service and its test choose different implementations of database access.

### Not a Database or an SQL Generator

`JdbcClient` executes the SQL you write. It won't add a uniqueness constraint or know whether inventory can go negative. A primary key identifies a row uniquely; it ensures the lookup by `product_code` cannot match multiple rows. A check constraint rejects values that violate a rule even when writes come from outside this Java application.

```sql
create table stock (
    product_code text primary key,
    available_units integer not null check (available_units >= 0)
);

insert into stock (product_code, available_units)
values ('BOOK-42', 7);
```

This protects the data shape but does not make a read followed by a write safe for reservations. Two requests could each read one remaining unit before either writes. A reservation needs a database operation that coordinates those competing writes. Putting a service in the Spring context does not provide that guarantee.

### Not the Same Thing as Spring Boot

Spring Framework provides the application context, MVC, and JDBC support you used here. Spring Boot starts the application and auto-configures common components based on the libraries and settings it finds. A starter is a dependency that brings in the libraries for a common use case. For this small service, a starter saves you from selecting web-server and MVC dependencies one by one; it doesn't decide what your application does. For a program with only a couple of objects and no shared infrastructure, manual assembly may still be the clearer choice.

**Key points**
- Spring can connect classes; it cannot decide which responsibilities belong in each class.
- SQL, constraints, and concurrency rules still belong to your application and database design.
- Spring Framework provides the building blocks; Boot helps configure and start an application that uses them.

## Putting It All Together

The last step is to expose the service over HTTP. `@RestController` marks a controller whose return values are written to the response body. `@GetMapping` maps an HTTP GET to a method. `@RequestParam` binds a named query parameter to a method argument; by default it is required. We handle blank input explicitly so the caller gets a client error rather than an unexpected server error from the service.

```java
package com.example.inventory;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class StockController {
    private final StockService stockService;

    public StockController(StockService stockService) {
        this.stockService = stockService;
    }

    @GetMapping(path = "/availability", produces = "text/plain")
    public String availability(@RequestParam("productCode") String productCode) {
        if (productCode.isBlank()) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST, "Product code must not be blank");
        }
        return Integer.toString(stockService.availableUnits(productCode));
    }
}
```

Keep the transport check and the service check for different callers. The controller turns bad HTTP input into a `400` response. The service guards its own input so that a scheduled job or a future command-line client can't send a blank product code to the database. A database failure is not assigned that `400` response; the caller didn't cause it by formatting the request incorrectly.

```mermaid
flowchart LR
    A["GET availability"] --> B["StockController"]
    B -->|"missing or blank"| C["400 response"]
    B -->|"valid code"| D["StockService"]
    D --> E["JdbcStockLookup"]
    E --> F["PostgreSQL stock table"]
    F -->|"row or no row"| G["Count response"]
    F -->|"query failure"| H["Server error"]
```

1. **GET availability** supplies the product code as a query parameter to the endpoint mapped to **StockController**.
2. For **missing or blank** input, the outcome is **400 response**. In the missing case MVC rejects the request during argument resolution, before it calls the controller method. In the blank case the method explicitly rejects it.
3. A **valid code** reaches **StockService**, which strips surrounding whitespace, checks the value again for its own contract, and calls its supplied lookup.
4. **JdbcStockLookup** binds that code as a parameter in the query it runs against the **PostgreSQL stock table**.
5. A **row or no row** leads to **Count response**. The lookup returns either the stored quantity or zero; the service passes it back and the controller turns it into text.
6. A **query failure** leads to **Server error**. The lookup doesn't replace the failure with a count, so MVC and Boot's error handling can report it as a failed request.

Here is the Boot entry point. `@SpringBootApplication` enables Boot's auto-configuration and component scanning. Put it in the same package as the configuration class and controller so scanning discovers them without needing to scan unrelated packages.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

In a Maven project using the Spring Boot 4.2.0 parent, include `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and the `org.postgresql:postgresql` driver at runtime. Put each class in its own file named after the public type. You don't need `PlainStockServlet`, `FixedJdbcStockService`, or `SharedStateStockService` to run the Spring version. Use an existing local PostgreSQL database named `inventory`, apply the example SQL there, and put the following settings in `src/main/resources/application.yml`.

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://localhost:5432/inventory"
    username: "${INVENTORY_DB_USER}"
    password: "${INVENTORY_DB_PASSWORD}"
```

Set the two environment variables to the credentials for that database. With the Spring Boot Maven plugin configured and Java 25 selected, run `mvn spring-boot:run`. In a second terminal, make these requests:

```bash
curl -sS 'http://localhost:8080/availability?productCode=BOOK-42'
curl -sS 'http://localhost:8080/availability?productCode=UNKNOWN'
curl -sS -o /dev/null -w '%{http_code}\n' 'http://localhost:8080/availability'
```

With the sample row and no other rows, the first response body is `7`, the second is `0`, and the last command prints `400`. The SQL didn't get shorter because the database became less important. The HTTP code and the SQL are now in different places because they change for different reasons. Between them is an ordinary Java service you can construct and test without either one.

**Key points**
- Let the controller handle HTTP, the service handle the rule, and the lookup handle SQL.
- Put implementation choices in configuration so a test can build the same service with a different dependency.
- Adopt Spring where shared assembly and infrastructure remove repeated work, not just to put annotations on classes.
