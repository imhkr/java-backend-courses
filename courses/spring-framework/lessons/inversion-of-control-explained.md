# Inversion of Control Explained

You are asked to add one test to a checkout service. The test should prove that a receipt is sent after an order is saved. It sounds like ten minutes of work.

Then you open the class. Its constructor builds a database repository and an SMTP mail client with `new`. Running your test means running a database and a mail server, or editing the class you were only supposed to test.

So you change the class to accept both collaborators as constructor parameters. The test now passes in fakes and finishes without a network. Nothing about the checkout logic changed.

What changed is who decides which objects the service works with. Before, the service decided. After, whoever creates the service decides.

**Inversion of Control means your code gives up control over creating, wiring or calling parts of the program, and something outside it takes that control over.**

## Who Is in Control?

"Control" is vague until you name what is being controlled. In ordinary code, a class controls three things about its collaborators:

- which concrete class gets used
- when it is created, and with what settings
- how long it lives and who shares it

Here is a service that holds all three.

```java
package com.example.ioc;

import java.util.ArrayList;
import java.util.List;

public class TightlyCoupledCheckout {

    static final class PostgresOrderRepository {
        private final List<String> rows = new ArrayList<>();

        void save(String orderId) {
            rows.add(orderId); // stands in for a real INSERT
        }
    }

    static final class SmtpReceiptSender {
        void send(String email, String orderId) {
            System.out.println("Receipt sent to " + email + " for order " + orderId);
        }
    }

    static final class CheckoutService {
        private final PostgresOrderRepository orders = new PostgresOrderRepository();
        private final SmtpReceiptSender receipts = new SmtpReceiptSender();

        void checkout(String orderId, String email) {
            orders.save(orderId);
            receipts.send(email, orderId);
        }
    }

    public static void main(String[] args) {
        new CheckoutService().checkout("A-1", "ana@example.com");
    }
}
```

`CheckoutService` is supposed to know how checkout works. It also knows that orders live in PostgreSQL and that email goes over SMTP. Switching either one means editing the checkout class, and a test cannot substitute anything because there is no opening to put a substitute into.

### The same service, with control inverted

Define what the service needs as interfaces, and ask for them in the constructor.

```java
package com.example.ioc;

public class InvertedCheckout {

    interface OrderRepository {
        void save(String orderId);
    }

    interface ReceiptSender {
        void send(String email, String orderId);
    }

    static final class CheckoutService {
        private final OrderRepository orders;
        private final ReceiptSender receipts;

        CheckoutService(OrderRepository orders, ReceiptSender receipts) {
            this.orders = orders;
            this.receipts = receipts;
        }

        void checkout(String orderId, String email) {
            orders.save(orderId);
            receipts.send(email, orderId);
        }
    }

    public static void main(String[] args) {
        OrderRepository orders = orderId -> System.out.println("Saved " + orderId);
        ReceiptSender receipts = (email, orderId) ->
                System.out.println("Receipt sent to " + email + " for order " + orderId);

        new CheckoutService(orders, receipts).checkout("A-1", "ana@example.com");
    }
}
```

```text
Saved A-1
Receipt sent to ana@example.com for order A-1
```

The service now states what it needs and says nothing about where it comes from. Handing a class its collaborators like this is called dependency injection. It is the most common way to invert control over object creation, and it gets its own lesson next.

### The Hollywood principle

Inversion of Control is older than Spring and wider than object creation. The usual nickname is the Hollywood principle: "don't call us, we'll call you."

With a library, your code is in charge. You call `List.of` or `Files.readString` when you want to. With a framework, the framework runs the program and calls your code when it decides the time has come.

```java
package com.example.ioc;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

public class Callbacks {

    public static void main(String[] args) {
        var names = new ArrayList<>(List.of("Mira", "Bo", "Alexander"));

        // You write the comparison. sort() decides when and how often to run it.
        names.sort(Comparator.comparingInt(String::length));

        System.out.println(names);
    }
}
```

```text
[Bo, Mira, Alexander]
```

You never call the comparison yourself. You hand it over and the sorting algorithm calls it. That is a small inversion of control over flow.

You meet larger versions all the time. A servlet container calls your request handler. JUnit finds your `@Test` methods and invokes them. A message listener runs when a message arrives. In each case you supply the behaviour and someone else owns the schedule.

Spring does both kinds. It calls your controllers and listeners (flow), and it creates and connects your objects (creation). When Spring developers say "IoC", they usually mean the second.

```mermaid
flowchart TD
    A["CheckoutService creates its own dependencies"] --> B["new PostgresOrderRepository()"]
    A --> C["new SmtpReceiptSender()"]
    D["Test or container creates the service"] --> E["CheckoutService receives OrderRepository and ReceiptSender"]
```

The top branch shows a class that controls its own collaborators, while the bottom branch shows control moved to whoever constructs the service.

## Moving the Wiring Somewhere Else

Inverting control does not remove the work of creating objects. It moves it. Something still has to call `new`.

The place where an application assembles its objects is often called the composition root. In the example above it is `main`. For a program with five classes, that is a fine answer and you need no framework.

It gets tedious as the program grows. You have to create objects in dependency order, make sure shared things such as a connection pool are created once, and close resources on shutdown. Every new constructor parameter means editing the wiring code.

### A container in a few lines

You can automate part of this yourself. A container holds recipes for building objects and hands out the results.

```java
package com.example.ioc;

import java.util.HashMap;
import java.util.Map;
import java.util.function.Function;

public class TinyContainer {

    private final Map<Class<?>, Function<TinyContainer, ?>> recipes = new HashMap<>();
    private final Map<Class<?>, Object> instances = new HashMap<>();

    public <T> void register(Class<T> type, Function<TinyContainer, T> recipe) {
        recipes.put(type, recipe);
    }

    public <T> T get(Class<T> type) {
        Object existing = instances.get(type);
        if (existing == null) {
            var recipe = recipes.get(type);
            if (recipe == null) {
                throw new IllegalStateException("No recipe for " + type.getName());
            }
            existing = recipe.apply(this);
            instances.put(type, existing);
        }
        return type.cast(existing);
    }

    interface Greeting {
        String text();
    }

    record Greeter(Greeting greeting) {
        String greet(String name) {
            return greeting.text() + ", " + name;
        }
    }

    public static void main(String[] args) {
        var container = new TinyContainer();
        container.register(Greeter.class, c -> new Greeter(c.get(Greeting.class)));
        container.register(Greeting.class, c -> () -> "Hello");

        System.out.println(container.get(Greeter.class).greet("Ana"));
    }
}
```

```text
Hello, Ana
```

Notice that `Greeter` is registered before `Greeting`, and it still works. The container resolves the dependency when someone asks for it, so you no longer order the construction by hand. Each object is also created once and reused.

This toy lacks a lot: it does not read constructors for you, detect cycles, or shut anything down, and it is not thread-safe. Those are the jobs a real container does.

## How Spring Does It

Spring's container is called the IoC container. The objects it creates and manages are called beans. You give it configuration metadata, which says what should exist, and it works out how to build it.

```mermaid
flowchart LR
    A["Your classes"] --> C["Spring IoC container"]
    B["Configuration metadata"] --> C
    C --> D["Wired, ready-to-use beans"]
```

The diagram shows the two inputs: plain classes and a description of which ones to manage. The output is a set of connected objects.

Add one dependency to a Maven project.

```xml
<dependency>
    <groupId>org.springframework</groupId>
    <artifactId>spring-context</artifactId>
    <version>7.1.0</version>
</dependency>
```

Now mark the classes and let the container wire them.

```java
package com.example.ioc;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.stereotype.Component;

public class SpringCheckout {

    interface OrderRepository {
        void save(String orderId);
    }

    interface ReceiptSender {
        void send(String email, String orderId);
    }

    @Component
    static class LoggingOrderRepository implements OrderRepository {
        @Override
        public void save(String orderId) {
            System.out.println("Saved " + orderId);
        }
    }

    @Component
    static class ConsoleReceiptSender implements ReceiptSender {
        @Override
        public void send(String email, String orderId) {
            System.out.println("Receipt sent to " + email + " for order " + orderId);
        }
    }

    @Component
    static class CheckoutService {
        private final OrderRepository orders;
        private final ReceiptSender receipts;

        CheckoutService(OrderRepository orders, ReceiptSender receipts) {
            this.orders = orders;
            this.receipts = receipts;
        }

        void checkout(String orderId, String email) {
            orders.save(orderId);
            receipts.send(email, orderId);
        }
    }

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(
                CheckoutService.class,
                LoggingOrderRepository.class,
                ConsoleReceiptSender.class)) {

            context.getBean(CheckoutService.class).checkout("A-1", "ana@example.com");
        }
    }
}
```

```text
Saved A-1
Receipt sent to ana@example.com for order A-1
```

Look at `CheckoutService`. Apart from `@Component`, it is the same class you wired by hand. The container sees a single constructor, looks for a bean matching each parameter type, and passes them in. No `@Autowired` is needed when there is only one constructor.

The classes are listed explicitly here so you can see exactly what the container knows about. Real applications usually let Spring find them by scanning packages.

### What happens at startup

```mermaid
sequenceDiagram
    participant M as main
    participant C as Container
    participant S as CheckoutService
    M->>C: create context with 3 classes
    C->>C: record a definition per class
    C->>C: create repository and sender
    C->>S: call constructor with both
    M->>C: getBean(CheckoutService.class)
    C-->>M: the ready instance
```

The sequence shows that beans are normally built while the context starts, before you ask for them. A missing dependency therefore fails at startup and not in the middle of a customer's checkout. Remove `ConsoleReceiptSender.class` from the list and the application refuses to start, with an error naming the type it could not find.

## What You Gain and What It Costs

The gains come from the inversion itself more than from Spring:

- you can test a class by passing in fakes
- you can swap an implementation without editing the classes that use it
- shared objects are created in one place
- the container can wrap your objects to add behaviour such as transactions

That last point matters later. Because Spring hands out the objects, it can hand out a wrapper around your object. An object you create yourself with `new` gets none of that.

The costs are real too. Reading `CheckoutService` no longer tells you which `ReceiptSender` runs; you have to check the configuration or ask your IDE. Wiring mistakes show up when the application starts instead of when it compiles. Stack traces get deeper.

A test, meanwhile, does not need the container at all.

```java
package com.example.ioc;

import java.util.ArrayList;

public class CheckoutCheck {

    public static void main(String[] args) {
        var sent = new ArrayList<String>();
        var service = new InvertedCheckout.CheckoutService(
                orderId -> { },
                (email, orderId) -> sent.add(email + " " + orderId));

        service.checkout("A-1", "ana@example.com");

        if (!sent.contains("ana@example.com A-1")) {
            throw new AssertionError("receipt was not sent");
        }
        System.out.println("ok");
    }
}
```

## What Inversion of Control Is NOT

### It is not the same thing as dependency injection

Inversion of Control is the general idea of handing control to something outside your code. Dependency injection is one specific form of it, focused on how an object gets its collaborators. A sort callback is IoC without any injection of services.

### It is not something only Spring provides

You inverted control with a constructor parameter and a `main` method. Spring automates the wiring and adds features on top. If you can explain your design without Spring, that is a good sign.

### It is not "put everything in the container"

Short-lived data such as an order, a request payload or a value object should be created with `new`. Beans are normally the long-lived parts that do work: services, repositories, clients, controllers.

### It is not the Service Locator pattern

A class that calls `context.getBean(...)` inside its own methods is still in charge of fetching what it needs, and now it also depends on the container. With injection, the class declares its needs and receives them. Keep `getBean` for bootstrapping code like the `main` above.

## Putting It All Together

When you open a class in a Spring codebase, ask what it controls. If it creates its own repository, HTTP client or clock, you have found something a test cannot replace. Move that into a constructor parameter and let the caller decide.

Then decide who the caller is. In a unit test, it is your test method, passing in fakes. In the running application, it is the container, reading your configuration. The class in the middle does not know the difference, and that is the whole point.

Resist the urge to introduce an interface for every class on the way. A concrete class injected through a constructor already inverts control over creation. Add an interface when you have a second implementation, or when the boundary, such as a payment provider or a mail server, is one you want to fake.
