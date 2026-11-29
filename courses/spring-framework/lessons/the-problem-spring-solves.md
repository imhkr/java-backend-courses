# The Problem Spring Solves

A team builds an order service. Version one is three classes and a `main` method, and it works fine. Six months later it has a payment client, an email sender, a pricing engine with feature flags, two databases, and a retry policy that somebody copied into nine places.

Nobody decided to make it messy. Each change was small and reasonable. But every new collaborator meant editing constructors in several files, every test needed a real database, and switching the email provider for staging required a code change and a rebuild.

This is the problem Spring was built for. It is not "Java is hard". It is that object creation, configuration and cross-cutting behaviour quietly spread through business code until they dominate it.

In this lesson we will build that mess on purpose, name each pain precisely, and then see which Spring feature removes it.

## The problem, in code

Here is a realistic first draft of an order service with no framework.

```java
package com.example.orders.plain;

import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;

public class OrderService {

    private final PaymentClient payments = new PaymentClient("https://pay.example.com", "sk_live_123");
    private final EmailSender email = new SmtpEmailSender("smtp.example.com", 587);

    public void placeOrder(String customerId, BigDecimal amount) {
        Connection conn = null;
        try {
            conn = DriverManager.getConnection("jdbc:postgresql://db:5432/shop", "app", "secret");
            conn.setAutoCommit(false);

            long start = System.nanoTime();
            insertOrder(conn, customerId, amount);
            payments.charge(customerId, amount);
            conn.commit();
            System.out.println("placeOrder took " + (System.nanoTime() - start) / 1_000_000 + " ms");

            email.send(customerId, "Order confirmed");
        } catch (Exception e) {
            if (conn != null) {
                try { conn.rollback(); } catch (SQLException ignored) { }
            }
            throw new IllegalStateException("Order failed", e);
        } finally {
            if (conn != null) {
                try { conn.close(); } catch (SQLException ignored) { }
            }
        }
    }

    private void insertOrder(Connection conn, String customerId, BigDecimal amount) throws SQLException {
        try (var ps = conn.prepareStatement("insert into orders(customer_id, amount) values (?, ?)")) {
            ps.setString(1, customerId);
            ps.setBigDecimal(2, amount);
            ps.executeUpdate();
        }
    }
}
```

Assume `PaymentClient`, `EmailSender` and `SmtpEmailSender` are ordinary classes elsewhere in the package. The business rule here is two lines: insert an order, charge the customer. Everything else is plumbing.

## Naming the pains

Each pain below shows up in that one class.

**Hard-wired dependencies**
`OrderService` calls `new PaymentClient(...)` and `new SmtpEmailSender(...)` itself. It is coupled to concrete classes, and you cannot swap in a fake payment client for a test without editing the class.

**Configuration baked into code**
URLs, ports and credentials are string literals. Changing them per environment means a rebuild, and secrets end up in version control.

**Lifecycle with no owner**
Who creates the single shared `PaymentClient`? Who closes the connection pool on shutdown? With `new` scattered around, the answer is "every caller, slightly differently".

**Cross-cutting concerns mixed with logic**
Transactions, timing and error translation wrap the business code. Copy this pattern into thirty methods and you have thirty slightly different transaction blocks, some of which forget the rollback.

**Untestable without infrastructure**
To test `placeOrder` you need a running PostgreSQL, a payment endpoint and an SMTP server, because the class builds all three itself.

**Low-level API noise**
Raw JDBC forces checked `SQLException` handling, manual resource closing and vendor-specific error codes into every data access method.

> **Note:** None of these pains is specific to Java. Every language ecosystem eventually grows a way to separate "what objects exist and how they are configured" from "what the objects do". Spring is Java's most widely used answer.

## The core idea

**Spring solves this by moving object creation, wiring, configuration and cross-cutting behaviour out of your classes and into a container, leaving each class with only its own logic and an explicit list of what it needs.**

Mapped to the pains above:

| Pain | Spring feature |
|---|---|
| Hard-wired dependencies | Dependency injection through constructors |
| Configuration in code | `Environment`, property sources, `@Value`, Boot's `@ConfigurationProperties` |
| Lifecycle with no owner | IoC container with singleton scope, init and destroy callbacks |
| Cross-cutting concerns | AOP proxies: `@Transactional`, `@Cacheable`, `@Retryable` |
| Untestable code | Plain classes testable with `new`, plus the TestContext framework |
| Low-level API noise | Template and client abstractions: `JdbcClient`, `RestClient` |

```mermaid
flowchart TB
    subgraph Before["Without a container"]
        OS1["OrderService"] -->|new| PC1["PaymentClient"]
        OS1 -->|new| ES1["SmtpEmailSender"]
        OS1 -->|DriverManager| DB1[("Database")]
        OS1 -.->|"try/commit/rollback<br/>timing, logging"| OS1
    end
    subgraph After["With Spring"]
        C["ApplicationContext"] -->|creates + injects| OS2["OrderService"]
        C --> PC2["PaymentClient"]
        C --> ES2["EmailSender"]
        C --> DS["DataSource pool"]
        P["Transaction proxy"] --> OS2
        OS2 --> PC2
        OS2 --> ES2
        OS2 --> DS
    end
```

On the left the service builds and manages everything itself; on the right the container builds each object once, hands the service its collaborators, and wraps it in a proxy that handles transactions.

## The same service with Spring

Here is the order service rewritten for Spring Framework 7. First the collaborators, defined as interfaces so they can be swapped.

```java
package com.example.orders;

import java.math.BigDecimal;

public interface PaymentClient {
    void charge(String customerId, BigDecimal amount);
}
```

```java
package com.example.orders;

public interface EmailSender {
    void send(String to, String message);
}
```

The repository uses `JdbcClient`, which handles connections, statements and exception translation.

```java
package com.example.orders;

import java.math.BigDecimal;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderRepository {

    private final JdbcClient jdbc;

    public OrderRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void insert(String customerId, BigDecimal amount) {
        jdbc.sql("insert into orders(customer_id, amount) values (:customerId, :amount)")
            .param("customerId", customerId)
            .param("amount", amount)
            .update();
    }
}
```

And the service itself:

```java
package com.example.orders;

import java.math.BigDecimal;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {

    private final OrderRepository orders;
    private final PaymentClient payments;
    private final EmailSender email;

    public OrderService(OrderRepository orders, PaymentClient payments, EmailSender email) {
        this.orders = orders;
        this.payments = payments;
        this.email = email;
    }

    @Transactional
    public void placeOrder(String customerId, BigDecimal amount) {
        orders.insert(customerId, amount);
        payments.charge(customerId, amount);
        email.send(customerId, "Order confirmed");
    }
}
```

The method body is now the business rule and nothing else. If `charge` throws a runtime exception, the transaction proxy rolls back the insert. The constructor lists exactly three dependencies, which is honest documentation of what the class needs.

> **Warning:** In this version the email is sent inside the transaction. If the commit fails after the email goes out, the customer gets a confirmation for an order that does not exist. In production, publish an event and send the email after commit with `@TransactionalEventListener`. Spring makes the plumbing easier; it does not make design decisions for you.

## Configuration moves out of code

With Spring Boot on the classpath, connection details live in `application.yml` and can be overridden per environment with profiles or environment variables.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/shop
    username: app
    password: ${DB_PASSWORD}

payments:
  base-url: https://pay.example.com
  api-key: ${PAYMENTS_API_KEY}
```

A typed record binds the custom section:

```java
package com.example.orders;

import java.net.URI;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties(prefix = "payments")
public record PaymentProperties(URI baseUrl, String apiKey) { }
```

Register it with `@ConfigurationPropertiesScan` on the application class or `@EnableConfigurationProperties(PaymentProperties.class)` on a configuration class. Secrets now come from the environment (`DB_PASSWORD`, `PAYMENTS_API_KEY`), not from source. Boot also auto-configures the `DataSource` connection pool and a `JdbcClient` bean from those `spring.datasource.*` properties, which is why `OrderRepository` could simply ask for one.

## Testing becomes cheap

Because `OrderService` receives its collaborators, a unit test can pass in fakes. No Spring, no database.

```java
package com.example.orders;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;

class OrderServiceTest {

    @Test
    void doesNotEmailWhenPaymentFails() {
        List<String> sent = new ArrayList<>();
        PaymentClient failing = (id, amount) -> { throw new IllegalStateException("card declined"); };
        EmailSender recording = (to, msg) -> sent.add(to);
        var repo = new OrderRepository(null) {
            @Override
            public void insert(String customerId, BigDecimal amount) { }
        };

        var service = new OrderService(repo, failing, recording);

        assertThrows(IllegalStateException.class,
                () -> service.placeOrder("c-42", new BigDecimal("19.99")));
        assertEquals(0, sent.size());
    }
}
```

Run it and JUnit reports a pass:

```text
OrderServiceTest > doesNotEmailWhenPaymentFails() PASSED
```

The test runs in milliseconds. Compare that with the plain version, where the same check would need a live database, a payment sandbox and an SMTP server, and would still be flaky whenever any of them was slow. Integration tests that check the real transaction and SQL are still worth having, and Spring's TestContext framework plus Testcontainers covers those, but they are no longer the only option.

> **Tip:** If a class is hard to unit test, look at its constructor. A long parameter list means it does too much. A short list with `new` calls inside the body means it hides dependencies. Both are design signals, and constructor injection makes them visible.

## What Spring does not solve

Spring removes infrastructure noise. It does not fix design.

**Too many responsibilities**
A service with twelve injected dependencies is still a service doing twelve things. Spring will happily wire it.

**Wrong transaction boundaries**
`@Transactional` makes transactions easy to declare, which also makes it easy to declare them in the wrong place, such as around a slow remote HTTP call that holds a database connection open.

**Hidden behaviour you do not understand**
Proxies add behaviour at runtime. If you do not know that a call from one method to another inside the same class bypasses the proxy, you will eventually ship a `@Transactional` method that is not transactional. Later chapters explain exactly why.

**Problems a container is overkill for**
A small script, a single-purpose function, or a library meant to be used outside Spring may be better as plain Java. Libraries in particular should avoid depending on Spring unless they are explicitly Spring integrations.

> **Interview:** "Why use dependency injection instead of just calling `new`?" Strong answers mention three concrete effects: classes depend on abstractions rather than concrete types, dependencies become visible in the constructor, and tests can supply fakes without touching production code. Bonus points for noting that the container also gives you a single owner for object lifecycle.

## Why this approach won

Several alternatives existed. Service locators (a global registry you call to fetch dependencies) solve creation but hide what a class needs and couple every class to the locator. Hand-written factories work for small apps but grow into a parallel codebase that must be maintained alongside the real one. Early EJB containers solved lifecycle and transactions but forced framework interfaces and deployment descriptors into business code.

Spring's combination was the one that stuck: non-invasive plain objects, constructor-visible dependencies, declarative cross-cutting behaviour through proxies, and consistent abstractions over JDBC, JMS, HTTP and transactions. Later frameworks such as Micronaut and Quarkus use similar ideas with more work moved to build time, and Spring itself moved in that direction with AOT processing in version 6.

## Summary

The pain Spring targets is specific: object creation, configuration, lifecycle and cross-cutting concerns leaking into business classes until the business logic is hard to find and harder to test. Spring moves those jobs into a container, so each class declares its dependencies in a constructor, receives them from outside, and gets transactions or retries added by proxies.

The result is shorter business methods, configuration that changes per environment without rebuilding, and unit tests that run without infrastructure. The container does not make design choices for you, though, and the proxy model has rules you need to learn. The next lesson maps the wider Spring ecosystem, so you know which project to reach for once the core is in place.
