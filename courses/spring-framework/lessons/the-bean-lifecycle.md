# The Bean Lifecycle

An order service needs to append each accepted order to a local decision journal. The first version opens `decisions.log` on the first request. Most starts look fine. Then a deployment gives the service a read-only working directory, and the first customer discovers the problem when the journal cannot open.

You move the open operation into startup. Now the bad deployment fails before it can take orders. That fixes when the failure appears, but it leaves another question: who closes the file when the service stops?

Spring already creates the journal and hands it to the order recorder. An object that Spring creates or otherwise manages is called a *bean*. You can give Spring two callbacks—methods it calls at specific points—to open and close the journal.

With that change, the constructor takes the destination, startup opens the file, request handling writes to it, and shutdown closes it. Each failure now belongs to a recognizable stage instead of surfacing on whichever request happens to touch the file first.

**The bean lifecycle is the sequence in which Spring creates a bean, supplies its dependencies, initializes it, makes it available for use, and, when Spring owns its cleanup, destroys it.**

## Decide When Failure Should Happen

The constructor establishes what the journal *is*: a writer for a particular destination. Initialization establishes whether it is *ready*: the destination has been opened successfully. Keeping those steps separate lets you construct the object without touching the file system and lets Spring treat an open failure as a startup failure.

The `ApplicationContext` is the Spring container your application starts and stops. A *bean definition* is the container’s recipe for producing a bean, not the object itself. Among other things, that recipe specifies a *scope*: the rule that determines how instances are shared. The journal uses the default `singleton` scope, which means one shared instance per bean definition in this container, not one per JVM.

```mermaid
flowchart LR
    A["Bean definition"] --> B["Constructed journal"]
    B --> C["Open destination"]
    C -->|"Open succeeds"| D["Usable journal"]
    C -->|"Open fails"| E["Startup fails"]
    D --> F["Close journal"]
```

1. **Bean definition** tells Spring how to create the journal. Reading the definition does not open a file.
2. **Constructed journal** has its destination but no open writer. The object exists, but it cannot accept an order record yet.
3. **Open destination** runs as part of initialization. This is the point where the application commits to having a working journal before it starts.
4. If the open succeeds, **Usable journal** is the initialized instance Spring can supply to its consumers.
5. If the open fails, **Startup fails** because this journal is an eager singleton: Spring tries to create it during startup even if no caller has asked for it yet.
6. When the container closes normally, **Close journal** releases the writer. No later call should attempt to use it.

Move work into initialization when the bean cannot safely do its job without it. Do not move work there just because it would be nice to finish early. Opening a required local destination gives you a meaningful startup check. Downloading an optional report at startup, by contrast, makes service availability depend on a system the service may not need to handle its first request.

**Key points**
- A bean definition describes how to create an instance; it is not the instance.
- An eager singleton must initialize successfully before the context finishes starting.
- Use startup to establish what the bean needs to serve correctly, not to run every preparatory task.

## Write a Bean That Owns a Resource

Use `@PostConstruct` for the method that must run after dependency injection—the step where Spring supplies the objects a bean needs. Use `@PreDestroy` for the method that releases the resource. Both annotations come from `jakarta.annotation`, not `javax.annotation`. Neither annotation changes what the Java `new` operator does.

```mermaid
flowchart LR
    A["JournalConfiguration"] -->|"Supplies destination"| B["DecisionJournal"]
    B -->|"Constructor dependency"| C["DecisionRecorder"]
    C -->|"Append decision"| B
    B -->|"Write and flush"| D["decisions.log"]
```

1. **JournalConfiguration** supplies the destination when it creates **DecisionJournal**.
2. Spring supplies **DecisionJournal** to **DecisionRecorder** as a constructor dependency. The recorder does not open or close the journal.
3. **DecisionRecorder** asks **DecisionJournal** to append a decision when an order is accepted.
4. **DecisionJournal** writes and flushes that record to **decisions.log**. It is the only bean in this example that owns the writer.

Put each public type in a matching `.java` file under `src/main/java/com/example/lifecycle/`. The journal opens exactly one resource during initialization and publishes the writer to the rest of the class only after the open succeeds.

```java
package com.example.lifecycle;

import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

public final class DecisionJournal implements AutoCloseable {
    private final Path destination;
    private BufferedWriter writer;

    public DecisionJournal(Path destination) {
        this.destination = destination;
    }

    @PostConstruct
    private synchronized void open() {
        try {
            writer = Files.newBufferedWriter(
                    destination,
                    StandardCharsets.UTF_8,
                    StandardOpenOption.CREATE,
                    StandardOpenOption.APPEND);
        } catch (IOException failure) {
            throw new UncheckedIOException("Cannot open journal: " + destination, failure);
        }
    }

    public synchronized void append(String decision) throws IOException {
        if (writer == null) {
            throw new IllegalStateException("Journal is not open");
        }
        writer.write(decision);
        writer.newLine();
        writer.flush();
    }

    @Override
    @PreDestroy
    public synchronized void close() {
        BufferedWriter currentWriter = writer;
        writer = null;
        if (currentWriter != null) {
            try {
                currentWriter.close();
            } catch (IOException failure) {
                throw new UncheckedIOException("Cannot close journal: " + destination, failure);
            }
        }
    }
}
```

`append` holds the same lock as `close`, so a close cannot split a record written through this instance. That lock does not stop a caller from trying another append after shutdown starts. The guard makes that mistake visible. It also means all callers of this instance serialize on file I/O; that is a deliberate trade-off in a small example, not a design for a high-throughput audit system.

The recorder uses constructor injection and has no callbacks. It needs a journal, but it does not own the journal’s resources.

```java
package com.example.lifecycle;

import java.io.IOException;

public final class DecisionRecorder {
    private final DecisionJournal journal;

    public DecisionRecorder(DecisionJournal journal) {
        this.journal = journal;
    }

    public void recordAcceptance(String orderId) throws IOException {
        journal.append(orderId + " ACCEPTED");
    }
}
```

A method marked `@Bean` is a factory method: Spring calls it to obtain an instance. For `decisionRecorder`, Spring resolves the method parameter before calling the method. The method then passes that dependency to the constructor. There is no direct call from one `@Bean` method to another.

```java
package com.example.lifecycle;

import java.nio.file.Path;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class JournalConfiguration {
    @Bean(destroyMethod = "") // Use @PreDestroy, not an inferred destroy method.
    DecisionJournal decisionJournal() {
        return new DecisionJournal(Path.of("decisions.log"));
    }

    @Bean
    DecisionRecorder decisionRecorder(DecisionJournal journal) {
        return new DecisionRecorder(journal);
    }
}
```

Spring can infer a destruction method for a bean returned from an `@Bean` method, including a public `close` method. The empty `destroyMethod` value switches off that inference here; it does not disable `@PreDestroy`. `AutoCloseable` gives ordinary Java code a way to own the same kind of object explicitly, which matters when the bean’s scope changes.

**Key points**
- Import `@PostConstruct` and `@PreDestroy` from `jakarta.annotation`.
- Give resource ownership to the bean that opens and closes the resource, not to every consumer.
- `@Bean(destroyMethod = "")` disables inferred destruction, not annotated destruction.

## Under the Hood

For this example, startup begins with `new AnnotationConfigApplicationContext(JournalConfiguration.class)`. The constructor registers the configuration class and refreshes the context. A *refresh* is the operation that takes the context from registered configuration to a running container. The distinction matters because Spring learns how to build the journal before it actually builds one.

```mermaid
sequenceDiagram
    participant App
    participant Ctx
    participant Factory
    participant Hooks
    participant Journal
    App->>Ctx: Create and refresh context
    Ctx->>Factory: Process definitions and hooks
    Ctx->>Factory: Create eager singletons
    Factory->>Journal: Construct via configuration
    Factory->>Factory: Populate member dependencies
    Factory->>Hooks: Run before-init processors
    Hooks->>Journal: Call PostConstruct
    Factory->>Journal: Run other init methods if set
    Factory->>Hooks: Run after-init processors
    Factory->>Factory: Track cleanup and cache result
    Ctx-->>App: Return refreshed context
```

1. **App** constructs **Ctx**, the `AnnotationConfigApplicationContext`. Its superclass, `GenericApplicationContext`, creates the `DefaultListableBeanFactory` in its constructor. That factory is **Factory** in the diagram. During `AbstractApplicationContext.refresh()`, `obtainFreshBeanFactory()` obtains this existing factory; it does not replace it.
2. **Ctx** runs processors that can add or change definitions before normal bean creation. `ConfigurationClassPostProcessor` processes `JournalConfiguration`, and `ConfigurationClassBeanDefinitionReader` registers definitions for its `@Bean` methods. **Ctx** also registers bean post-processors with **Factory**. Those processors operate on individual instances instead of recipes. **Hooks** represents that chain, which includes `CommonAnnotationBeanPostProcessor`.
3. **Ctx** calls `finishBeanFactoryInitialization()`, which delegates eager singleton creation to `DefaultListableBeanFactory.preInstantiateSingletons()`. Spring need not rely on the order of the `@Bean` methods in the file: resolving the recorder’s factory-method parameter requires the journal first.
4. **Factory** enters the creation path in `AbstractAutowireCapableBeanFactory.createBean()` and `doCreateBean()`. For this bean, it invokes the factory method on `JournalConfiguration`, which constructs **Journal**. At this point the destination exists, but the writer is still `null`.
5. **Factory** runs `populateBean()` before initialization. This step applies writable property values and gives eligible processors a chance to inject annotated fields or methods. The journal has none. Constructor arguments and factory-method parameters were resolved earlier, because the instance could not be constructed without them.
6. **Factory** enters `initializeBean()` and calls **Hooks** for the before-initialization pass. The callbacks run on the thread creating the bean; this example does not hand initialization off to an executor.
7. **Hooks** calls `open()` on **Journal**. `CommonAnnotationBeanPostProcessor` inherits the lifecycle annotation machinery from `InitDestroyAnnotationBeanPostProcessor`, which caches lifecycle method metadata by bean class. Spring uses that metadata to invoke the annotated method even though it is private. The annotation itself does not open anything; `Files.newBufferedWriter()` does.
8. **Factory** invokes other initialization callbacks on **Journal** if configured. The order is `@PostConstruct`, then `InitializingBean.afterPropertiesSet()` if the bean implements that interface, then a distinct custom method configured with `@Bean(initMethod = "...")`. The journal only uses the first mechanism. There is no need to express the same initialization three ways.
9. **Factory** calls **Hooks** for the after-initialization pass. A processor can return a wrapper, such as a proxy that intercepts method calls, in place of the original instance. This example has no such processor for the journal. An init callback should not assume it is executing through the proxy that callers may eventually receive.
10. **Factory** registers destruction for the underlying **Journal**, and the singleton registry stores the completed, exposed instance by bean name. These are separate records: the singleton cache answers lookups, while the destruction registry records what needs cleanup.
11. **Ctx** finishes refreshing and returns to **App**. The next lookup of the recorder gets the shared instance; a later call to `append()` does not rerun initialization.

This order is why a startup callback can use injected dependencies, but is a poor place to assume the whole application is running. Other singletons may still be under construction. In a Spring Boot servlet application using embedded Tomcat, `onRefresh()` creates Tomcat and removes its connectors. `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton initialization, and that is when the port opens. A connection to the port still does not prove that every lazy bean has been created.

Shutdown is a separate pass. `AbstractApplicationContext.close()` enters `doClose()`, publishes a `ContextClosedEvent`, and asks the lifecycle processor to stop running components before destroying singletons. The singleton registry uses recorded dependency relationships to destroy dependents before their dependencies. If a recorder had its own destruction callback, Spring would run it before closing the journal it depends on.

For a singleton with registered cleanup, Spring uses a `DisposableBeanAdapter`. The adapter calls destruction-aware post-processors first, which is how `CommonAnnotationBeanPostProcessor` reaches `@PreDestroy`. It then calls `DisposableBean.destroy()` if applicable and invokes a distinct configured or inferred destruction method when one applies. For this journal, the annotated method is the only destruction callback. It closes the writer on the shutdown path rather than waiting for garbage collection.

### See It Yourself

Run `LifecycleDemo` from the final section in a debugger. Set breakpoints in `DecisionJournal.open()`, `DecisionJournal.append()`, and `DecisionJournal.close()`. At `open()`, find `AbstractAutowireCapableBeanFactory.initializeBean()` on the stack. At `append()`, the call comes from application code, not from that factory. At `close()`, look for `DisposableBeanAdapter.destroy()` on the stack. You can watch `writer` go from `null`, to an open writer, and back to `null`.

**Key points**
- Spring processes definitions before building ordinary eager singletons.
- `@PostConstruct` runs after injection and before `afterPropertiesSet()` and a distinct custom init method.
- The exposed singleton and its destruction callback are tracked separately.

## Handle Failure and Shutdown

If an eager bean’s initialization fails, Spring fails the refresh and cleans up singletons whose destruction was already registered. Do not assume it will call `@PreDestroy` on the bean that failed to initialize. That bean may never have reached destruction registration. If you acquire two resources and acquiring the second fails, release the first in the initialization failure path. In the journal, the open call is the only acquisition, and the assignment happens only when it returns.

```mermaid
flowchart TD
    A["Open required resource"] -->|"Failure"| B["Release partial acquisitions"]
    B --> C["Fail startup"]
    A -->|"Success"| D["Serve work"]
    D -->|"Shutdown begins"| E["Stop accepting work"]
    E --> F["Finish in-flight work"]
    F --> G["Close context and destroy beans"]
```

1. **Open required resource** tests the condition that must hold before the service can record a decision.
2. On failure, **Release partial acquisitions** uses the resources the initialization code still owns. It does not wait for a destroy callback that might never be registered.
3. **Fail startup** reports the original failure so the process does not serve with a journal that cannot write.
4. On success, **Serve work** uses the open resource for normal requests.
5. When shutdown begins, **Stop accepting work** prevents new operations from claiming the resource.
6. **Finish in-flight work** lets already accepted operations finish within the service’s shutdown budget.
7. **Close context and destroy beans** releases the resource after its users are done. If Spring manages the work producer, the stop and drain can instead happen during the context’s lifecycle-stop phase, before bean destruction.

Here is the shutdown mistake in a standalone application. The local variable going out of scope does not close the context. This program neither closes it explicitly nor registers a JVM shutdown hook for it.

```java
package com.example.lifecycle;

import java.io.IOException;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class UnclosedJournalDemo {
    public static void main(String[] arguments) throws IOException {
        var context = new AnnotationConfigApplicationContext(JournalConfiguration.class);
        context.getBean(DecisionRecorder.class).recordAcceptance("order-42");
        // Wrong: returning from main does not call context.close().
    }
}
```

The file can still contain `order-42 ACCEPTED`: `append()` flushed the writer. Seeing the record is not evidence that `@PreDestroy` ran. Use try-with-resources, as in `LifecycleDemo`, to close a context your code owns even if using it throws. A normal Spring Boot application registers a JVM shutdown hook by default to close its context. Neither a hook nor try-with-resources can run after a forced kill such as `SIGKILL`.

Under load, a close callback is too late to tell a busy service to stop accepting work. For example, an application-owned background worker might have pulled an order just before shutdown. If the context closes the writer first, the worker will fail when it tries to append. Stop that producer and wait for accepted work before closing the resource. For a Spring-managed worker that needs coordinated startup and shutdown, `SmartLifecycle` gives it a stop phase before singleton destruction. A worker implementing `stop(Runnable)` must invoke the supplied callback when it has actually stopped, not merely when it has requested a stop.

Make this path bounded. Starting several instances at once can turn an unbounded initialization call to a slow external system into a stalled deployment. During shutdown, a worker that never finishes or a close blocked on storage can consume the time the process supervisor allows before it kills the process. Use explicit timeouts for remote I/O and track how long required initialization and worker drain take. Keep `@PreDestroy` focused on releasing resources; do not make it perform the only copy of a business-critical write.

**Key points**
- Clean up partial initialization in the code that acquired the resources.
- Close the context explicitly when your code owns it.
- Stop and drain work before releasing resources; a forced kill skips callbacks.

## What the Bean Lifecycle Is NOT

```mermaid
flowchart TD
    A["DecisionJournal instance"] -->|"Direct new"| B["No Spring callbacks"]
    A -->|"Managed singleton"| C["Spring initializes and destroys"]
    A -->|"Managed prototype"| D["Spring initializes only"]
    D --> E["Caller closes journal"]
```

1. **DecisionJournal instance** starts with the same Java constructor in all three paths. What differs is who handles the instance next.
2. **No Spring callbacks** applies to an instance made by a direct `new` outside the container. Nothing calls the annotated methods automatically.
3. **Spring initializes and destroys** applies to the managed singleton in this example. Spring initializes it on creation and runs its registered destruction callback when the context closes.
4. **Spring initializes only** applies to a managed prototype, a scope in which Spring creates a new instance each time one is requested. Spring still calls initialization callbacks.
5. **Caller closes journal** is the ownership rule for that prototype. Closing the context is not a substitute for closing instances already handed out.

### Not a Hook on Every Java Object

A JUnit test or standalone program can construct the journal directly, but it has not asked Spring to initialize that instance. Contrast the direct constructor call with the lookup from a refreshed context.

```java
package com.example.lifecycle;

import java.io.IOException;
import java.nio.file.Path;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class JournalCreationExamples {
    public static void unmanaged() throws IOException {
        var journal = new DecisionJournal(Path.of("decisions.log"));
        journal.append("order-42 ACCEPTED"); // Wrong: open was never called.
    }

    public static void managed() throws IOException {
        try (var context = new AnnotationConfigApplicationContext(JournalConfiguration.class)) {
            var journal = context.getBean(DecisionJournal.class);
            journal.append("order-42 ACCEPTED"); // Spring has already opened the writer.
        }
    }
}
```

The unmanaged example throws `IllegalStateException` with the message `Journal is not open`. The `new` inside `JournalConfiguration` is different: it returns the instance to Spring as part of the factory-method call, and Spring takes it through the rest of bean creation.

### Not Automatic Cleanup for Every Scope

A prototype can own a resource, but Spring does not register it for destruction. The code that obtains it must have a cleanup plan. In the following example, one operation owns the journal and closes it with Java’s try-with-resources. It does not wait for Spring to call `@PreDestroy`.

```java
package com.example.lifecycle;

import java.io.IOException;
import java.nio.file.Path;
import org.springframework.beans.factory.config.ConfigurableBeanFactory;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Scope;

public final class PrototypeJournalDemo {
    @Configuration(proxyBeanMethods = false)
    public static class PrototypeConfiguration {
        @Bean(destroyMethod = "")
        @Scope(ConfigurableBeanFactory.SCOPE_PROTOTYPE)
        DecisionJournal scratchJournal() {
            return new DecisionJournal(Path.of("scratch-decisions.log"));
        }
    }

    public static void forgetToClose(AnnotationConfigApplicationContext context)
            throws IOException {
        var journal = context.getBean(DecisionJournal.class); // Wrong: no owner closes it.
        journal.append("order-43 ACCEPTED");
    }

    public static void main(String[] arguments) throws IOException {
        try (var context = new AnnotationConfigApplicationContext(PrototypeConfiguration.class);
             var journal = context.getBean(DecisionJournal.class)) {
            journal.append("order-43 ACCEPTED");
        }
    }
}
```

Java closes the resources in reverse declaration order: first the journal, then the context. If you inject a prototype directly into a singleton constructor instead, Spring resolves it once for that construction. It does not create a fresh instance on each call to the singleton. For a short-lived object with explicit ownership, ordinary Java construction is often a better fit than prototype scope; use a managed prototype when you actually need Spring to assemble and initialize it.

### Not a Readiness Check That Keeps Running

`@PostConstruct` tells you the file opened at initialization. It does not tell you there is still space on the volume at 14:05, or that the next flush will succeed. The journal’s `append()` therefore still reports `IOException` to the recorder after a successful startup. Decide how to respond to that runtime failure separately; if recording is required, do not report acceptance merely because the journal opened earlier.

**Key points**
- An annotation does not make a directly constructed object Spring-managed.
- Prototype beans get initialization callbacks but no automatic destruction callback.
- Successful initialization proves a condition held at startup, not that it will hold for every request.

## Putting It All Together

The simplest complete run has one owner at each level. `LifecycleDemo` owns the context. The context owns the singleton journal. The journal owns the writer. The recorder borrows the journal to do its work and never closes it.

```mermaid
flowchart LR
    A["LifecycleDemo"] -->|"Create context"| B["Open journal"]
    B -->|"Get recorder"| C["Record order-42"]
    C -->|"Exit try block"| D["Close context"]
    D -->|"Run PreDestroy"| E["Close writer"]
```

1. **LifecycleDemo** creates the context inside a try-with-resources statement so the context has an explicit owner.
2. **Open journal** happens during context creation, before **LifecycleDemo** obtains the recorder.
3. **Record order-42** uses the journal already injected into the recorder and appends one line.
4. **Close context** happens on exit from the try block, including when recording throws.
5. **Close writer** runs through `@PreDestroy`, ending the journal’s ownership of the open file.

```java
package com.example.lifecycle;

import java.io.IOException;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class LifecycleDemo {
    public static void main(String[] arguments) throws IOException {
        try (var context = new AnnotationConfigApplicationContext(JournalConfiguration.class)) {
            var recorder = context.getBean(DecisionRecorder.class);
            recorder.recordAcceptance("order-42");
        }
    }
}
```

Use this `pom.xml` to run the example on Java 25. The Spring Boot parent supplies the dependency versions, but the application starts a plain Spring context so you can observe the lifecycle without a web server.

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
    <artifactId>bean-lifecycle</artifactId>
    <version>1.0.0-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-context</artifactId>
        </dependency>
        <dependency>
            <groupId>jakarta.annotation</groupId>
            <artifactId>jakarta.annotation-api</artifactId>
        </dependency>
    </dependencies>
</project>
```

From the project directory, compile the code, build the dependency classpath, and run the demo. With a writable directory and no other writer, `tail` prints `order-42 ACCEPTED`. Repeat the debugger run to verify cleanup: the file contents verify the append, while the breakpoint verifies the destroy callback.

```bash
mvn compile dependency:build-classpath -Dmdep.outputFile=target/classpath.txt
java -cp "target/classes:$(cat target/classpath.txt)" com.example.lifecycle.LifecycleDemo
tail -n 1 decisions.log
```

The same ownership check applies when you replace the local journal with another resource. Ask what must be ready before the bean is used, what happens if preparation fails halfway through, and who can prove the last user has stopped before cleanup. If you cannot name that owner, adding a lifecycle annotation will not supply one.

**Key points**
- Keep construction, initialization, ordinary work, and cleanup distinct.
- Verify shutdown directly; successful output does not prove that a destroy callback ran.
- Name the owner responsible for cleanup, especially when instances leave the singleton scope.
