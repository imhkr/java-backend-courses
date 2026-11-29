# The Problem Spring Solves

A small order service starts with a few classes and a method that inserts an order. It works, so the team adds a payment client and an email sender.

Over time, connection details, credentials, retries, and transaction handling find their way into the same code. Tests become awkward because the service creates the objects it needs instead of receiving them.

No single change caused the trouble. Each one made sense at the time, but together they made it harder to see the business rule, change an integration, or test the service without external systems.

Spring gives an application a place to define how objects are created, connected, and configured, apart from the code that uses them.

**Spring is a framework for managing application objects and shared infrastructure so business classes can focus on their own responsibilities.**

## The problem in plain Java

Here is a deliberately troublesome first version. The service creates its collaborators and manages a database connection itself.

```java
package com.example.orders.plain;

import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;

public class OrderService {

    private final PaymentClient payments =
            new PaymentClient("https://pay.example.com", "sk_live_123");
    private final EmailSender email =
            new SmtpEmailSender("smtp.example.com", 587);

    public void placeOrder(String customerId, BigDecimal amount) {
        Connection connection = null;
        try {
            connection = DriverManager.getConnection(
                    "jdbc:postgresql://db:5432/shop", "app", "secret");
            connection.setAutoCommit(false);

            insertOrder(connection, customerId, amount);
            payments.charge(customerId, amount);
            connection.commit();

            email.send(customerId, "Order confirmed");
        } catch (Exception exception) {
            if (connection != null) {
                try {
                    connection.rollback();
                } catch (SQLException rollbackFailure) {
                    exception.addSuppressed(rollbackFailure);
                }
            }
            throw new IllegalStateException("Order failed", exception);
        } finally {
            if (connection != null) {
                try {
                    connection.close();
                } catch (SQLException closeFailure) {
                    // A production application should record this failure.
                }
            }
        }
    }

    private void insertOrder(
            Connection connection, String customerId, BigDecimal amount)
            throws SQLException {
        try (var statement = connection.prepareStatement(
                "insert into orders(customer_id, amount) values (?, ?)")) {
            statement.setString(1, customerId);
            statement.setBigDecimal(2, amount);
            statement.executeUpdate();
        }
    }
}

final class PaymentClient {
    private final String baseUrl;
    private final String apiKey;

    PaymentClient(String baseUrl, String apiKey) {
        this.baseUrl = baseUrl;
        this.apiKey = apiKey;
    }

    void charge(String customerId, BigDecimal amount) {
        // A real implementation would call a payment provider.
    }
}

interface EmailSender {
    void send(String recipient, String message);
}

final class SmtpEmailSender implements EmailSender {
    private final String host;
    private final int port;

    SmtpEmailSender(String host, int port) {
        this.host = host;
        this.port = port;
    }

    @Override
    public void send(String recipient, String message) {
        // A real implementation would send an email.
    }
}
```

The code compiles with the JDK; a PostgreSQL JDBC driver and running database are needed to execute its database path. Its structure shows several costs:

- **Hard-wired dependencies:** the service chooses concrete collaborators with `new`, making replacement difficult.
- **Configuration in code:** URLs and credentials are tied to the compiled application.
- **Unclear ownership:** callers and classes must each decide how to create and clean up resources.
- **Infrastructure mixed with rules:** SQL, transaction handling, and error handling obscure the order workflow.
- **Tests tied to infrastructure:** the service cannot substitute a fake payment client or store without changing its design.

These problems are not unique to Java. They arise when application behavior and the machinery around it grow together.

## The core idea

Spring’s central move is to separate the description of an object’s work from the decision about how to create and connect it. An application context manages objects, often called *beans*, and supplies their dependencies. The class still declares what it needs; the container provides those dependencies.

This is a form of inversion of control: application code no longer decides every detail of object creation. Constructor injection makes the dependencies visible, while the container takes responsibility for assembling the objects. Spring can also provide shared infrastructure, such as transaction handling, around calls to managed objects.

```mermaid
flowchart LR
    A["OrderService creates collaborators and opens connection"] --> B["Business rules mixed with infrastructure"]
    C["ApplicationContext creates and connects objects"] --> D["OrderService receives collaborators"]
    D --> E["Shared infrastructure can wrap managed calls"]
```

The diagram contrasts a service that owns its infrastructure with one whose dependencies and shared behavior are managed outside the service.

Spring Framework and Spring Boot are related but distinct. The Framework supplies the container and infrastructure APIs. Boot can configure many of them from dependencies and application properties, reducing setup work. An application can use Spring Framework without Boot; using a YAML file such as `application.yml` for configuration is commonly part of a Boot application.

## A Spring-shaped order service

The service should depend on capabilities, not specific integration classes. For example, define interfaces for the data operation, payment, and email:

```java
package com.example.orders;

import java.math.BigDecimal;

public interface OrderStore {
    void insert(String customerId, BigDecimal amount);
}
```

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
    void send(String recipient, String message);
}
```

A JDBC implementation can use Spring’s `JdbcClient` rather than opening and closing connections in each repository method:

```java
package com.example.orders;

import java.math.BigDecimal;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class JdbcOrderStore implements OrderStore {

    private final JdbcClient jdbc;

    public JdbcOrderStore(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public void insert(String customerId, BigDecimal amount) {
        jdbc.sql("insert into orders(customer_id, amount) values (:customerId, :amount)")
                .param("customerId", customerId)
                .param("amount", amount)
                .update();
    }
}
```

The service receives its collaborators through its constructor. Its transaction boundary is declared rather than implemented with manual connection calls:

```java
package com.example.orders;

import java.math.BigDecimal;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {

    private final OrderStore orders;
    private final PaymentClient payments;
    private final EmailSender email;

    public OrderService(
            OrderStore orders, PaymentClient payments, EmailSender email) {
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

The interfaces need concrete implementations registered as Spring beans for the application to start. Those implementations belong at the integration boundary; the service does not need to know how they connect to a payment provider or email system.

For a managed call, transaction infrastructure can begin a transaction before the service method and complete it afterward. Under the usual Spring transaction defaults, an unchecked exception or `Error` causes rollback. This does not make a remote payment part of the database transaction: the payment provider cannot be rolled back merely because the database transaction fails.

```mermaid
sequenceDiagram
    participant Caller
    participant Proxy as "Transaction infrastructure"
    participant Service as "OrderService"
    participant Store as "OrderStore"
    participant Payment as "PaymentClient"
    Caller->>Proxy: placeOrder(customerId, amount)
    Proxy->>Proxy: begin transaction
    Proxy->>Service: invoke method
    Service->>Store: insert order
    Service->>Payment: charge customer
    Service-->>Proxy: return or throw
    Proxy->>Proxy: commit or roll back
    Proxy-->>Caller: return or propagate exception
```

The sequence shows transaction handling around the managed service call, while also making clear that the payment call is a separate interaction.

## Configuration and testing

In a Boot application, configuration can move out of Java source and into `application.yml`, with secrets supplied through the environment:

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

The application still needs payment and email implementations, plus database infrastructure. Boot can configure common infrastructure when the appropriate dependencies and properties are present. Do not put real secrets in a checked-in configuration file.

Constructor injection also makes a plain unit test possible. It can pass in a fake store and lambdas for the two interfaces without starting Spring or contacting external systems:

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
        OrderStore store = (customerId, amount) -> { };
        PaymentClient failingPayment =
                (customerId, amount) -> {
                    throw new IllegalStateException("Payment declined");
                };
        EmailSender recordingEmail =
                (recipient, message) -> sent.add(recipient);

        OrderService service =
                new OrderService(store, failingPayment, recordingEmail);

        assertThrows(
                IllegalStateException.class,
                () -> service.placeOrder("c-42", new BigDecimal("19.99")));
        assertEquals(0, sent.size());
    }
}
```

This test checks the service’s behavior, not Spring’s wiring or the database transaction. Those concerns need their own integration tests when they matter. Separating the tests lets a quick unit test check business behavior without pretending it proves that SQL, transaction configuration, or external integrations work.

```mermaid
classDiagram
    class OrderService {
        -OrderStore orders
        -PaymentClient payments
        -EmailSender email
        +placeOrder(customerId, amount)
    }
    class OrderStore {
        <<interface>>
        +insert(customerId, amount)
    }
    class PaymentClient {
        <<interface>>
        +charge(customerId, amount)
    }
    class EmailSender {
        <<interface>>
        +send(recipient, message)
    }
    OrderService --> OrderStore
    OrderService --> PaymentClient
    OrderService --> EmailSender
```

The class diagram shows that the service depends on interfaces, so a test can supply alternatives without changing the service.

## What Spring Is NOT

### A replacement for sound design

Spring will wire a class with too many responsibilities just as readily as a well-focused one. A large number of constructor parameters can be a useful sign to reconsider what the class owns.

### A guarantee that remote work is transactional

A database transaction does not automatically include an HTTP call, email delivery, or payment-provider operation. Choose boundaries that account for failures across systems; for example, an application may record an event in the database and process it separately.

### Required for every Java class

A small utility, library, or standalone program may be clearer as plain Java. Spring is useful when its container and infrastructure fit the application, not as a requirement to annotate every type.

## Putting It All Together

The original service had to create collaborators, configure them, manage a connection, and implement transaction behavior alongside the order rule. Spring gives these responsibilities clearer homes: the application context assembles managed objects, configuration can vary by environment, and infrastructure can provide shared behavior around managed calls.

For you as the developer, the practical change is straightforward: make dependencies explicit, keep integration details at the edges, and test business behavior with substitutes where appropriate. Spring reduces the amount of plumbing in the service, but you still choose sensible responsibilities, transaction boundaries, and failure handling.

The next step is to understand inversion of control and dependency injection: the ideas behind letting a container assemble objects while keeping their needs visible in their constructors.
