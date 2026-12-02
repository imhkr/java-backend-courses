# Auto-Configuration Explained

The order service needs to look up a shipment by order ID. The SQL is simple, but before it can run, something has to supply database connections and give the application a convenient way to execute queries.

In plain Spring, you can write that setup yourself. You register a `DataSource`, which supplies database connections, and a `JdbcTemplate`, which uses those connections to run SQL and closes or releases the resources it acquires. That setup is useful when your application has unusual requirements. For one ordinary PostgreSQL database, it mostly repeats decisions other applications have already made.

With Spring Boot, you add the JDBC starter, a dependency that brings in the usual JDBC libraries, plus the PostgreSQL driver. You put the connection settings in `application.yml`. Your order lookup asks for `JdbcOperations` in its constructor; Boot’s default implementation is a `JdbcTemplate`.

The query works without your writing either infrastructure factory. Later, if you supply your own `JdbcTemplate`, Boot can keep providing the `DataSource` while leaving the template to you. The useful question is not “Who wrote this object?” but “Which rule registered it, and what would make that rule stop matching?”

**Auto-configuration is Spring Boot’s process of registering infrastructure beans—objects managed by Spring—when the available libraries, application settings, and bean definitions satisfy explicit conditions.**

## What Boot Decides for You

Spring manages beans in an *application context*. A *bean definition* is a recipe in that context: it describes how Spring can create an object, what type it exposes, and how it should be managed. Registering a definition is not the same as calling its factory method. That distinction explains why Boot can make configuration decisions before it has opened a database connection.

Your application contributes definitions through mechanisms such as component scanning, which finds annotated classes in your packages, and `@Bean` methods, which declare factories. Boot contributes more definitions through *auto-configuration classes*: configuration classes that declare infrastructure factories and the rules for using them. A *condition* is one of those rules. It can ask whether a library class is available, whether a setting has a particular value, or whether the application has already registered a bean of a given type.

The *classpath* is where the running application looks for its classes and resources. A Maven dependency can add classes to it, but a dependency is not itself a bean. The JDBC starter makes the usual libraries available. The configuration classes decide whether to register infrastructure that uses them. The PostgreSQL driver speaks PostgreSQL’s protocol; the connection pool keeps physical connections available for reuse. Those are different jobs.

For this service, there are two decisions worth separating. First, Boot can configure a `DataSource` and a pool if the required classes and settings are available and the application has not supplied its own `DataSource`. Second, Boot can configure JDBC helpers when it can identify a single `DataSource` candidate. On the configuration class that declares the template factory, Boot checks whether a `JdbcOperations` bean already exists. `JdbcOperations` is the interface implemented by `JdbcTemplate`. In the diagram, “Boot template” means the default `JdbcTemplate` bean, not every JDBC helper Boot could register.

```mermaid
flowchart TD
    Libraries["JDBC starter and driver"]
    Settings["Database settings"]
    Source["DataSource bean"]
    Candidate{"One DataSource candidate?"}
    Operations{"JdbcOperations bean already present?"}
    Default["Boot template"]
    Keep["Keep application operations"]
    Skip["Skip JDBC template auto-configuration"]

    Libraries --> Source
    Settings --> Source
    Source --> Candidate
    Candidate -->|Yes| Operations
    Candidate -->|No| Skip
    Operations -->|No| Default
    Operations -->|Yes| Keep
```

1. **JDBC starter and driver** make the JDBC infrastructure and PostgreSQL driver available. In this example, they make the default pooled **DataSource bean** possible.
2. **Database settings** supply the URL and credentials for that **DataSource bean**. If the application supplies its own `DataSource`, its factory controls which settings it uses.
3. **One DataSource candidate?** asks whether Boot can choose a source for its JDBC helpers. One bean is sufficient; with multiple beans, a unique primary candidate can also give Boot a choice.
4. If the answer is **No**, Boot reaches **Skip JDBC template auto-configuration** rather than choosing a database arbitrarily.
5. If the answer is **Yes**, **JdbcOperations bean already present?** checks whether the application has supplied the operations that Boot would otherwise provide through its default template.
6. With **No** existing operations, Boot can register **Boot template**. With **Yes**, it reaches **Keep application operations** and does not register that default.

The last branch is called *backing off*: a particular default is skipped because its condition no longer matches. It does not mean Boot switches off all database configuration. You can own the template and let Boot own the pool. That boundary is what makes an incremental override possible.

**Key points**
- A starter supplies libraries; auto-configuration decides which Spring beans to register.
- Conditions check specific facts, not whether your application looks complete.
- A default can back off without disabling the infrastructure it depends on.

## Run the Order Lookup

Use a Maven project with Java 25 and Spring Boot 4.2.0. The parent configures the build and supplies dependency versions for the artifacts below. There is no web starter here: a command-line lookup is enough to follow the infrastructure from registration to use, without an HTTP server adding another startup path.

Put this in `pom.xml`:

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
    <artifactId>order-lookup</artifactId>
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

Put this in `src/main/resources/application.yml`. The local URL is a default for the exercise. For this exercise, set `ORDERS_DB_USER` and `ORDERS_DB_PASSWORD` in the environment. Neither placeholder has a fallback, and neither credential is written into the file.

```yaml
spring:
  datasource:
    url: "${ORDERS_DB_URL:jdbc:postgresql://localhost:5432/orders}"
    username: "${ORDERS_DB_USER}"
    password: "${ORDERS_DB_PASSWORD}"
```

In a local PostgreSQL database named `orders`, create the following table and row. Use a database account that can perform this setup, and make sure the account used by the Java application has permission to read the table. This SQL is executed by you, not by auto-configuration.

```sql
CREATE TABLE order_shipments (
    order_id bigint PRIMARY KEY,
    status text NOT NULL
);

INSERT INTO order_shipments (order_id, status)
VALUES (42, 'DISPATCHED');
```

Put the application entry point in `src/main/java/com/example/orders/OrdersApplication.java`. `@SpringBootApplication` marks the main configuration source, enables component scanning from its package, and enables auto-configuration. An `ApplicationRunner` is a callback Boot invokes after the application context has been refreshed. The callback triggers one lookup; it does not create a template or a connection pool.

```java
package com.example.orders;

import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    ApplicationRunner shipmentLookup(OrderLookup orderLookup) {
        return args -> System.out.println(
                "Order 42 shipment: " + orderLookup.shipmentStatus(42L));
    }
}
```

Put the query in `src/main/java/com/example/orders/OrderLookup.java`. `@Service` makes the class discoverable during scanning. Its constructor asks for `JdbcOperations` rather than the concrete template, so the service needs only the JDBC operations contract. A single constructor does not need `@Autowired`.

```java
package com.example.orders;

import org.springframework.jdbc.core.JdbcOperations;
import org.springframework.stereotype.Service;

@Service
public class OrderLookup {

    private final JdbcOperations jdbc;

    public OrderLookup(JdbcOperations jdbc) {
        this.jdbc = jdbc;
    }

    public String shipmentStatus(long orderId) {
        return jdbc.queryForObject(
                "select status from order_shipments where order_id = ?",
                String.class,
                orderId);
    }
}
```

With `ORDERS_DB_USER` and `ORDERS_DB_PASSWORD` set, run:

```bash
mvn spring-boot:run
```

With the fixture row in place, the application prints `Order 42 shipment: DISPATCHED` among its log lines. The `?` is a parameter marker: JDBC binds `42` separately from the SQL text. `queryForObject` expects one row, so a missing fixture is an error, not a `null` shipment status.

```mermaid
flowchart LR
    App["OrdersApplication"]
    Runner["Shipment lookup runner"]
    Lookup["OrderLookup"]
    Template["JdbcTemplate"]
    Pool["HikariDataSource"]
    Database["PostgreSQL"]

    App --> Runner
    Runner --> Lookup
    Lookup --> Template
    Template --> Pool
    Pool --> Database
```

1. **OrdersApplication** starts Boot. Boot refreshes the context, builds the beans needed by this example, then invokes the **Shipment lookup runner**.
2. **Shipment lookup runner** asks **OrderLookup** for the status of order `42`, then prints the returned value.
3. **OrderLookup** calls its injected `JdbcOperations`. The object implementing that interface here is **JdbcTemplate**.
4. **JdbcTemplate** obtains a connection through **HikariDataSource**, the data source that manages the Hikari connection pool.
5. **HikariDataSource** supplies a connection backed by a physical connection to **PostgreSQL**. The template uses it to execute SQL, reads `DISPATCHED` from the result, and releases the connection when the query finishes.

The service has no knowledge of how Boot discovered the template. That is deliberate. Constructor injection keeps the application’s dependency visible while leaving the choice of implementation in configuration.

**Key points**
- `application.yml` supplies values; it does not create the database or seed the table.
- `OrderLookup` receives an existing bean through its constructor.
- The runner calls the query after context refresh, so successful bean creation and successful SQL execution are separate milestones.

## Under the Hood

Start at `SpringApplication.run(OrdersApplication.class, args)`. Boot prepares an `Environment`, which is Spring’s view of configuration inputs, including the values loaded from `application.yml` and the process environment. This example has no web stack, so Boot uses an `AnnotationConfigApplicationContext`. Its `DefaultListableBeanFactory`, the registry and factory for bean definitions, is created with the context. Refresh uses that existing factory; it does not build a second registry.

During refresh, `ConfigurationClassPostProcessor` processes configuration metadata. Spring’s configuration parser encounters the component scan associated with `@SpringBootApplication`, and `ClassPathBeanDefinitionScanner` registers the discovered `OrderLookup` definition. The scan begins at `com.example.orders`. It is not a scan of every dependency jar for classes whose names end in `AutoConfiguration`.

The auto-configuration path starts with `@EnableAutoConfiguration`, which is part of `@SpringBootApplication`. It imports `AutoConfigurationImportSelector`. The selector is a `DeferredImportSelector`, meaning its imports are processed after the parser has processed ordinary configuration classes. That ordering gives application configuration a chance to establish the definitions that defaults are supposed to respect. It does not mean that every application bean has already been instantiated.

```mermaid
sequenceDiagram
    participant Boot as Boot
    participant Config as Config processor
    participant Selector as Import selector
    participant Factory as Bean factory
    participant Runner as Runner

    Boot->>Config: Process configuration
    Config->>Factory: Register scanned service
    Config->>Selector: Process deferred imports
    Selector-->>Config: Return candidate imports
    Config->>Factory: Register eligible definitions
    Boot->>Factory: Finish singleton creation
    Boot->>Runner: Invoke after refresh
```

1. **Boot** starts context refresh, which invokes **Config processor**, `ConfigurationClassPostProcessor`, to process the main configuration source.
2. **Config processor** drives parsing and scanning. The scanner registers the scanned `OrderLookup` definition in **Bean factory**; it does not call the service constructor yet.
3. **Config processor** reaches the deferred import phase and delegates auto-configuration selection to **Import selector**, `AutoConfigurationImportSelector`.
4. **Import selector** discovers candidate names, applies exclusions and import filtering, and returns candidate imports to **Config processor**. Being imported still does not guarantee that every factory in a configuration class will be registered.
5. **Config processor** uses the parsed configuration model and its reader to register eligible definitions in **Bean factory**, including definitions contributed by application `@Bean` methods and by matching auto-configuration.
6. As **Boot** continues refresh, the context asks **Bean factory** to finish creating non-lazy singletons. A singleton here is one shared bean instance for a definition in the factory.
7. After refresh, **Boot** invokes **Runner**. That is when the application code calls `shipmentStatus`, not when the selector reads the candidate list.

**Where the candidate names come from.** `AutoConfigurationImportSelector` uses `ImportCandidates` to load class names from `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` resources on the classpath. A contributing jar lists its candidates by fully qualified name, one per line. Boot starts with lists of names, not a registry full of instantiated configuration objects. The selector removes duplicate candidates, applies exclusions, and uses filters to rule out some candidates before they need full configuration processing. Auto-configuration ordering helps definitions that provide prerequisites become visible before definitions that depend on them. That is definition ordering, not a promise about the order in which unrelated singleton objects are created.

**Where the conditions run.** Different checks can occur at different stages. A class-availability check can rule out a configuration without creating any beans. A missing-bean check needs the definitions registered so far, so its timing matters. In the JDBC case, `DataSourceAutoConfiguration` governs the data source path. `JdbcTemplateAutoConfiguration` is ordered after it and checks for a single `DataSource` candidate. Its imported `JdbcTemplateConfiguration` contributes the default template only if a `JdbcOperations` bean is missing. The context’s `ConditionEvaluationReport` records condition outcomes that Boot can present in a diagnostic report.

**Where the definitions go.** `ConfigurationClassBeanDefinitionReader` turns eligible configuration classes and their `@Bean` methods into definitions in `DefaultListableBeanFactory`. The factory maintains a name-to-definition map and a separate cache for shared singleton objects. A definition for the template can therefore exist while the template object does not. The application’s factory method for the runner is also a definition at this stage; it is not a scheduled query.

**Where the objects come from.** During singleton initialization, `DefaultListableBeanFactory` resolves dependencies, and bean creation proceeds through `AbstractAutowireCapableBeanFactory`. In this example, `OrderLookup` needs a `JdbcOperations` implementation, and the default `JdbcTemplate` needs a `DataSource`. If those dependencies have not been created already, Spring creates them before completing the dependent object. The configured source is a `HikariDataSource` when Boot selects Hikari from the starter’s libraries. The application’s constructor receives the actual template instance, not the condition that selected it.

**Where PostgreSQL enters the picture.** The refresh and runner invocation here run on the thread that calls `SpringApplication.run`, normally the `main` thread. There is no request-handling thread in this application. `JdbcTemplate` uses `DataSourceUtils` to acquire the connection; with no surrounding transaction in this example, it obtains one from the data source for the operation. Getting a connection can start the pool if it has not started yet. The caller executes a JDBC `PreparedStatement`, reads the resulting `ResultSet`, and releases the connection. Hikari can use background workers for pool maintenance, but that does not move the application’s query off the calling thread. A definition matching at startup says nothing about whether the query can borrow a connection or whether PostgreSQL accepts the credentials.

### See It Yourself

Run the same application with Boot’s debug flag:

```bash
mvn spring-boot:run -Dspring-boot.run.arguments=--debug
```

Look for the condition evaluation report. Search for `DataSourceAutoConfiguration`, `JdbcTemplateAutoConfiguration`, and `JdbcTemplateConfiguration`. Read the outer and imported configuration entries separately. `JdbcTemplateAutoConfiguration` can match while the imported `JdbcTemplateConfiguration` does not, because the latter carries the missing-`JdbcOperations` condition.

With a debugger attached, put a breakpoint in `AutoConfigurationImportSelector.getCandidateConfigurations` to stop at candidate discovery. Then put one in `OrderLookup.shipmentStatus` to stop at actual use. At the first breakpoint, you are inspecting names. At the second, inspect the `jdbc` field: the service has a real template, and your next step can take you into connection acquisition. You do not need to guess where configuration ends and execution begins.

**Key points**
- Auto-configuration candidates come from imports resources, not application component scanning.
- Deferred imports and condition evaluation operate on configuration metadata and registered definitions before normal singleton creation.
- Bean definitions, singleton objects, and usable database connections are three different things.

## Override Defaults Without Losing the Pool

Suppose the order lookup should ask JDBC to apply a two-second query timeout. The query timeout is a setting on the JDBC statement; it is not the same as the time a request can spend waiting to borrow a pooled connection. For the default template in this lesson, the smallest change is to add the following setting under the existing `spring` mapping in `application.yml`:

```yaml
spring:
  jdbc:
    template:
      query-timeout: 2s
```

Keep the `spring.datasource` settings under that same `spring` key; do not add a second `spring` mapping to the file. Boot binds this setting to the properties used by its default template factory. It is a better fit than replacing a bean when the default already exposes the setting you need. If you construct your own template, you own its settings; do not assume the default factory will configure an instance it never created.

A common wrong turn is to exclude the entire data source auto-configuration because you want a different template. An *exclusion* tells Boot not to import a particular auto-configuration candidate. It does not automatically install a replacement. The next block is an alternate entry point, not an additional configuration to leave in the main example’s scan path. Use it in place of `OrdersApplication` when demonstrating the failure, then restore the original.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;

@SpringBootApplication(exclude = DataSourceAutoConfiguration.class) // Wrong: removes the source the template needs.
public class OrdersWithoutDataSourceApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersWithoutDataSourceApplication.class, args);
    }
}
```

In that variant, there is still a JDBC library and a PostgreSQL URL, but nothing else defines a `DataSource`. The JDBC template auto-configuration cannot find a candidate. The context fails to create `OrderLookup` because no `JdbcOperations` bean can satisfy its constructor. This is a missing-bean failure before the sample query runs, not a rejected connection from PostgreSQL.

If the application really needs to own template construction, restore `OrdersApplication` and add the following class in `src/main/java/com/example/orders/OrdersJdbcConfiguration.java`. Use this alternative to the YAML timeout change, not both. The example intentionally builds a simple custom template to show the boundary; for a timeout alone, prefer the setting.

```java
package com.example.orders;

import javax.sql.DataSource;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

@Configuration(proxyBeanMethods = false)
public class OrdersJdbcConfiguration {

    @Bean
    JdbcTemplate ordersJdbcTemplate(DataSource dataSource) {
        var template = new JdbcTemplate(dataSource); // Right: reuse the existing source.
        template.setQueryTimeout(2);
        return template;
    }
}
```

`javax.sql.DataSource` is part of Java SE’s JDBC API, not a legacy Jakarta EE namespace. The method exposes a concrete `JdbcTemplate` return type, which also tells Spring that the definition provides `JdbcOperations`. Boot backs off its default template factory. Spring still resolves the method’s `DataSource` parameter from the application context, so the default pool remains in use and `OrderLookup` needs no changes.

```mermaid
flowchart TD
    Need["Need a different JDBC setup"]
    Setting{"Does a setting cover it?"}
    Configure["Configure Boot's template"]
    Source{"Keep the existing DataSource?"}
    Replace["Declare a template bean"]
    Own["Provide database wiring explicitly"]

    Need --> Setting
    Setting -->|Yes| Configure
    Setting -->|No| Source
    Source -->|Yes| Replace
    Source -->|No| Own
```

1. **Need a different JDBC setup** starts with the requirement, such as setting statement timeouts or connecting different lookups to different databases.
2. **Does a setting cover it?** asks whether the existing default factory can make the required change. If **Yes**, **Configure Boot's template** preserves Boot’s factory and changes only its input.
3. If **No**, **Keep the existing DataSource?** separates changing query infrastructure from changing where connections come from.
4. If **Yes**, **Declare a template bean** makes the application own template construction while continuing to inject the existing `DataSource`.
5. If **No**, **Provide database wiring explicitly** means defining the sources and the consumers that use each one. Exclude a candidate only when its behavior is unwanted and you understand what will replace it.

In production, having one more `DataSource` can change the outcome even though no JDBC dependency changed. For example, two equally eligible sources called `ordersDataSource` and `reportingDataSource`, with neither marked primary, leave Boot without a single candidate for its default JDBC template. If they are genuinely distinct, explicit wiring is usually clearer than marking one primary just to make startup pass. A default lookup hitting the reporting database is worse than a startup failure that tells you to make a choice.

An application can also start correctly and fail under load. If concurrent operations hold every connection in the pool, further callers wait to borrow one until a connection is released or their acquisition times out. A JDBC statement timeout does not end a wait that occurs before the statement exists. Investigate whether queries are slow, transactions hold connections too long, or traffic exceeds the capacity of the database and pool together. Increasing the pool size can increase pressure on the database; a matched condition is not a sizing recommendation.

**Key points**
- Prefer supported properties to replacing a default bean.
- Replace the narrowest bean that needs different behavior and keep its dependencies when they still fit.
- Check missing or ambiguous beans at startup separately from pool contention and query failures at run time.

## What Auto-Configuration Is NOT

```mermaid
flowchart TD
    Expect["Something should happen automatically"]
    Scan["Find my service"]
    Default["Choose a default template"]
    Database["Prove the database is ready"]

    Expect --> Scan
    Expect --> Default
    Expect --> Database
```

1. **Something should happen automatically** is an expectation, not a diagnosis. First name the result you expect.
2. **Find my service** is a component scanning question: is `OrderLookup` in a scanned package and marked for discovery?
3. **Choose a default template** is an auto-configuration question: did the candidate import and did its conditions match?
4. **Prove the database is ready** is a run-time question: can the application obtain a connection and execute the required query against the right schema?

### It Is Not Component Scanning

Both mechanisms can register bean definitions, but they discover different inputs. The component scan in this example walks the application package for annotated types. The auto-configuration selector reads candidate names from explicitly named resources. Moving `OrderLookup` outside `com.example.orders` can stop the scan from registering it without changing the JDBC auto-configuration result. Conversely, adding `@Service` to more classes cannot fix a missing `DataSource` candidate.

This difference gives you a practical debugging rule. If a bean you wrote is missing, first look at package boundaries and how it is registered. If a Boot default is missing, first inspect the condition evaluation report. Do not widen the component scan to find Boot infrastructure that was meant to be imported conditionally.

### It Is Not a Global Override Switch

Declaring `ordersJdbcTemplate` does not give all your beans higher priority than all Boot beans. The default backs off because that specific factory checks for a missing `JdbcOperations` bean. Other factories have their own conditions and can still run. In particular, the data source setup does not disappear merely because you chose to customize how SQL is executed.

Nor does backing off require your bean to use Boot’s default bean name. In this example, `ordersJdbcTemplate` has a different name and is enough because the condition is based on type. Reusing a bean name to try to force replacement is a different operation and is not needed here.

### It Is Not a Database Readiness Check

A matching JDBC configuration does not prove that the server is reachable, the password works, or `order_shipments` exists. The configuration explains why a template is available. The lookup demonstrates that one real operation can execute. A missing database table will not appear in the condition report as an unmatched auto-configuration rule.

The distinction is particularly useful when your application does not query during startup. Such an application can finish refreshing the context and still fail on its first database-backed request. Our runner exposes that failure early because it actually executes the query, not because Boot verified the query while selecting configuration.

**Key points**
- Component scanning discovers your components; auto-configuration imports are a separate path.
- Backoff is local to a condition, not a blanket priority rule.
- A registered bean is not evidence that a remote system is reachable or ready.

## Putting It All Together

When a default works, you should not have to memorize every factory method that built it. You should be able to reconstruct why it exists. In the order service, Maven supplies the JDBC libraries and driver, the environment supplies connection settings, Boot registers matching infrastructure definitions, Spring injects the created template, and PostgreSQL answers the query. Each step has a different failure mode and a different place to look.

```mermaid
flowchart TD
    Symptom["Lookup is not working"]
    Definition{"Expected bean registered?"}
    Report["Read conditions and app definitions"]
    Wiring{"Required beans created and injected?"}
    Creation["Inspect bean creation failure"]
    Query{"Can the lookup execute?"}
    Runtime["Check connection, schema, and pool"]
    Tune["Keep the default or tune it"]

    Symptom --> Definition
    Definition -->|No| Report
    Definition -->|Yes| Wiring
    Wiring -->|No| Creation
    Wiring -->|Yes| Query
    Query -->|No| Runtime
    Query -->|Yes| Tune
```

1. **Lookup is not working** begins with the observed failure: a startup exception, a connection error, a SQL error, or a lookup that waits too long.
2. **Expected bean registered?** asks whether Spring has the definition needed to satisfy `OrderLookup`, rather than assuming the presence of a starter settles it.
3. If **No**, **Read conditions and app definitions** means looking at the report for the default and checking whether your own source or template definitions caused it to back off.
4. If the definition is registered, **Required beans created and injected?** checks whether Spring successfully built and wired the lookup. If **No**, **Inspect bean creation failure** means following the startup exception to the failing dependency or factory.
5. If wiring succeeded, **Can the lookup execute?** tests the real operation against the configured database. If **No**, **Check connection, schema, and pool** means investigating connection acquisition, SQL execution, or pool capacity.
6. If the lookup succeeds, **Keep the default or tune it** means sticking with the working factory unless you have a concrete requirement. Try an existing setting before taking ownership of bean construction.

Try the lookup once with the default setup and once with `OrdersJdbcConfiguration`, passing `--debug` both times. With the same database and fixture, the order status should not change. What should change is the report for the default template factory: the application now provides `JdbcOperations`, while Boot can still supply the data source. That is the same behavior at the SQL boundary with a different ownership decision at the configuration boundary.

Once you can tell those boundaries apart, you know when to trust the default, when to replace it, and which evidence to collect when the service fails.

**Key points**
- Diagnose in order: available libraries and settings, eligible bean definitions, injected objects, then actual I/O.
- Use the condition report to explain ownership and a real operation to verify behavior.
- Keep Boot’s defaults where they fit; take ownership only where the application needs a different decision.
