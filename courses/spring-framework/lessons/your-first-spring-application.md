# Your First Spring Application

A warehouse operator needs one answer before releasing order `A-104`: where should it go? The rule is already clear. The order reference starts with `A`, so the operator should take it to Dock 3. What you need is a small Java program that can answer the question without making the routing code responsible for starting the application.

In plain Java, `main` could create both the routing service and the object that looks up docks. That is a perfectly good start. The trouble begins when the routing service creates its own lookup object: now changing where routes come from means editing the service, and testing a different route means working around a choice the service made for itself.

Instead, give the routing service a constructor that asks for a dock lookup. Put the choice of lookup in a separate configuration class. You can now change the route source without touching the code that formats the instruction. So far, that is ordinary Java; you have not needed Spring.

Then let Spring read the configuration, build the objects in dependency order, and hand the finished routing service to `main`. The program prints `Send order A-104 to Dock 3.` and exits. There is no web server, database, or background worker to explain the result.

**A Spring application context is the container that reads bean definitions, creates and connects the objects they describe, and manages those objects until the context closes.**

## Decide What Spring Should Build

The first question is not “Which annotation do I need?” It is “Which object should choose the implementation?” `DispatchService` knows how to turn an order reference and a dock into an instruction. `DockDirectory` describes the lookup the service needs. `InMemoryDockDirectory` implements that lookup with a small table held in memory.

A **dependency** is an object another object needs to do its job. `DockDirectory` is a dependency of `DispatchService`. Passing the directory into the service's constructor is **constructor injection**. The constructor makes the dependency visible and prevents a caller from creating the service without supplying one.

A **bean** is an object managed by a Spring container. A **bean definition** is the container's recipe for obtaining and managing such an object. Here, the recipes come from `@Bean` methods in a `@Configuration` class. Each method says how to produce a bean; a method parameter says what the method needs Spring to supply before it can run.

```mermaid
flowchart LR
    Main["DispatchApplication"] --> Context["Application context"]
    Context --> Config["DispatchConfiguration"]
    Config --> Directory["DockDirectory bean"]
    Config --> Service["DispatchService bean"]
    Service --> Directory
```
1. `DispatchApplication` starts the `Application context` and asks it for the service rather than choosing a directory itself.
2. `Application context` reads `DispatchConfiguration` to find the recipes for this program.
3. `DispatchConfiguration` describes how to create the `DockDirectory bean`: use an in-memory table with route `A` pointing to Dock 3.
4. `DispatchConfiguration` also describes how to create the `DispatchService bean`: call its constructor with a directory.
5. `DispatchService bean` uses the `DockDirectory bean` when it calculates an instruction. The service depends on the lookup contract, not on the in-memory implementation.

Moving these choices out of the service is **inversion of control**: the service no longer controls how its dependency is obtained. Spring takes over that part of application assembly. The service still controls what to do with the dependency once it has it. It parses the order reference, asks for a dock, and formats the result.

For two objects, you could assemble them yourself in `main` with the same constructor. Prefer that if the graph is small and you do not need container features. The point of this exercise is to see what Spring takes on and what it leaves alone, not to make a two-object program shorter.

**Key points**
- Keep the choice of implementation in configuration, not in the service that uses it.
- A bean definition describes an object; the bean is the object Spring obtains from that definition.
- Constructor injection works in plain Java; Spring automates the choice and supply of constructor arguments through your configuration.

## Build and Run the Application

Use Java 25 and Maven 3.9 or later. This is a Spring Framework application, not a Spring Boot application. The only direct library dependency is `spring-context`, which provides the context and configuration annotations. You do not need a Boot starter or an `application.yml`: the single example route is deliberately part of the Java configuration, and this plain context does not automatically load Boot configuration files.

Put this `pom.xml` in the project root. The compiler setting selects Java 25, while `spring-context` selects the Spring Framework release used in the lesson.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>first-spring-application</artifactId>
    <version>1.0.0-SNAPSHOT</version>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-context</artifactId>
            <version>7.1.0</version>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
        </plugins>
    </build>
</project>
```

### Write the Plain Java Classes

Place the Java files under `src/main/java/com/example/dispatch/`, one file per public type. Begin with `DockDirectory.java`. The interface defines a contract: given a route code, return a dock if the route exists. `Optional.empty()` means the directory has no entry for that code.

```java
package com.example.dispatch;

import java.util.Optional;

public interface DockDirectory {

    Optional<String> findDock(String routeCode);
}
```

`InMemoryDockDirectory.java` implements that contract. `Map.copyOf` takes an unmodifiable copy of the supplied routes, so the lookup does not change if the caller later edits its input map. The directory neither reads a file nor reaches across the network.

```java
package com.example.dispatch;

import java.util.Map;
import java.util.Optional;

public final class InMemoryDockDirectory implements DockDirectory {

    private final Map<String, String> docksByRoute;

    public InMemoryDockDirectory(Map<String, String> docksByRoute) {
        this.docksByRoute = Map.copyOf(docksByRoute);
    }

    @Override
    public Optional<String> findDock(String routeCode) {
        return Optional.ofNullable(docksByRoute.get(routeCode));
    }
}
```

In `DispatchService.java`, keep the example rule narrow: the part of the reference before the first hyphen is the route code, and there must be something after the hyphen. A malformed reference and an unknown route are different failures. The first cannot be parsed; the second parsed successfully but has no dock.

```java
package com.example.dispatch;

import java.util.Objects;

public final class DispatchService {

    private final DockDirectory directory;

    public DispatchService(DockDirectory directory) {
        this.directory = Objects.requireNonNull(directory, "directory");
    }

    public String instructionFor(String orderReference) {
        int separator = orderReference.indexOf('-');
        if (separator < 1 || separator == orderReference.length() - 1) {
            throw new IllegalArgumentException(
                    "Expected a route code and order number: " + orderReference);
        }

        String routeCode = orderReference.substring(0, separator);
        String dock = directory.findDock(routeCode)
                .orElseThrow(() -> new IllegalArgumentException(
                        "No dock configured for route " + routeCode));

        return "Send order " + orderReference + " to " + dock + ".";
    }
}
```

### Add the Recipes and Entry Point

`DispatchConfiguration.java` is where you choose the implementation. Spring uses the method names `dockDirectory` and `dispatchService` as the default bean names. The service recipe declares a `DockDirectory` parameter so Spring can resolve the dependency instead of relying on a direct call between recipe methods.

`proxyBeanMethods = false` disables interception of Java calls between `@Bean` methods in this configuration class. That is appropriate here: no recipe directly calls another recipe. It does not turn off bean management. Spring still calls the methods itself and manages their results.

```java
package com.example.dispatch;

import java.util.Map;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class DispatchConfiguration {

    @Bean
    public DockDirectory dockDirectory() {
        return new InMemoryDockDirectory(Map.of("A", "Dock 3", "B", "Dock 7"));
    }

    @Bean
    public DispatchService dispatchService(DockDirectory directory) {
        return new DispatchService(directory);
    }
}
```

`DispatchApplication.java` starts the context. Use `getBean` once at this boundary to obtain the program's entry service; the service itself has no need to look anything up in Spring. `AnnotationConfigApplicationContext` can be used in a try-with-resources statement, so Java closes it even if `instructionFor` throws after startup.

```java
package com.example.dispatch;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class DispatchApplication {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(
                DispatchConfiguration.class)) {
            DispatchService dispatch = context.getBean(DispatchService.class);
            String orderReference = args.length == 0 ? "A-104" : args[0];
            System.out.println(dispatch.instructionFor(orderReference));
        }
    }
}
```

```mermaid
flowchart TD
    Maven["Maven compiles the sources"] --> Java["Java runs DispatchApplication"]
    Java --> Open["Open the context"]
    Open --> Call["Call instructionFor"]
    Call -->|route exists| Print["Print the instruction"]
    Call -->|no matching dock| Error["Throw an exception"]
    Print --> Close["Close the context"]
    Error --> Close
```
1. `Maven compiles the sources`, using the declared Spring dependency to resolve the context and annotations.
2. `Java runs DispatchApplication` with the compiled classes and their dependencies on the classpath.
3. `Open the context` registers the configuration and creates the beans before returning to `main`.
4. `Call instructionFor` passes the input to the service after the context has started.
5. If the route exists, `Print the instruction` sends the result to standard output. If there is `no matching dock`, `Throw an exception` ends the call without printing a misleading instruction.
6. Both paths reach `Close the context`: Java closes the resource when execution leaves the `try` block, including while an exception propagates.

For a Unix-like shell, the following commands compile the project, write the resolved dependency classpath to a file, and run the program. On Windows, use `;` rather than `:` as the Java classpath separator.

```bash
mvn -q compile org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath \
  -Dmdep.outputFile=target/classpath.txt

java -cp "target/classes:$(cat target/classpath.txt)" \
  com.example.dispatch.DispatchApplication
```

The application's output is:

```text
Send order A-104 to Dock 3.
```

Pass `B-209` after the class name to exercise the other route; the application prints `Send order B-209 to Dock 7.` Pass `Z-209` to see the unknown-route exception. That exception occurs after a successful startup: Spring can build the service without knowing which order you will pass it.

**Key points**
- The service and directory are plain Java; the configuration and entry point are the only classes that import Spring.
- Declare bean dependencies as `@Bean` method parameters so Spring resolves them.
- Start one context for this run and close it when the run finishes.

## Under the Hood

The important line is `new AnnotationConfigApplicationContext(DispatchConfiguration.class)`. It does more than save a configuration class for later. This constructor registers the class and calls `refresh()` before returning. A **refresh** is the startup sequence that processes definitions and prepares the context for use.

### From Configuration Class to Definitions

`AnnotationConfigApplicationContext` extends `GenericApplicationContext`. During construction, `GenericApplicationContext` creates a `DefaultListableBeanFactory`. The **bean factory** is the part that stores definitions, resolves dependencies, and obtains bean instances. The application context wraps that factory with a startup and shutdown lifecycle.

The context uses `AnnotatedBeanDefinitionReader` to register `DispatchConfiguration` and the infrastructure needed to process it. At this point, registering the configuration is not the same as invoking `dockDirectory()` or `dispatchService()`. The registry has a definition for the configuration class; Spring still has to interpret its annotations.

`AbstractApplicationContext.refresh()` coordinates the next steps. Its call to `obtainFreshBeanFactory()` gets the factory that `GenericApplicationContext` already owns; it does not allocate a second one. Spring then invokes **bean factory post-processors**, which can inspect or add definitions before ordinary application beans are instantiated. `ConfigurationClassPostProcessor` is the one that processes the registered configuration class. It uses `ConfigurationClassBeanDefinitionReader` to register definitions for the two `@Bean` methods.

The method definitions record how Spring should obtain each bean. For `dispatchService`, the recipe refers to the configuration bean and its `dispatchService` factory method. A **factory method** is a method whose returned value is the object to manage. The definition is not a stored `DispatchService` instance, nor is it a list of the orders the service might receive.

```mermaid
sequenceDiagram
    participant App as Main
    participant Ctx as Context
    participant Proc as Config processor
    participant Fac as Bean factory
    participant Cfg as Config bean
    App->>Ctx: Construct with configuration
    Ctx->>Fac: Register configuration
    Ctx->>Proc: Run definition processing
    Proc->>Fac: Register both bean recipes
    Ctx->>Fac: Pre-create eager singletons
    Fac->>Fac: Resolve directory dependency
    Fac->>Cfg: Call dockDirectory
    Cfg-->>Fac: Return directory
    Fac->>Cfg: Call dispatchService
    Cfg-->>Fac: Return service
    Fac-->>Ctx: Finish singleton creation
    Ctx-->>App: Return ready context
    App->>Ctx: Request service by type
    Ctx->>Fac: Look up managed service
    Fac-->>Ctx: Return stored service
    Ctx-->>App: Hand back service
```
1. `Main` constructs `Context` with the explicit configuration class, so no package search is needed.
2. `Context` registers the configuration in `Bean factory` through the annotated definition reader.
3. During refresh, `Context` runs `Config processor` so the configuration metadata is interpreted before ordinary beans are built.
4. `Config processor` adds both bean recipes to `Bean factory` through the configuration definition reader.
5. `Context` asks `Bean factory` to pre-create eager singletons: beans that should have one managed instance per definition in this factory and should be ready at startup.
6. The self-call on `Bean factory` shows dependency resolution. The service recipe needs a `DockDirectory`, and the factory can identify the directory recipe by type. If the directory was already created when the factory reaches the service, the factory reuses it. The diagram groups that lookup and the directory's creation into one path to show the dependency.
7. `Bean factory` calls `dockDirectory` on `Config bean`, the instance of `DispatchConfiguration`, to obtain the directory. `Config bean` returns the in-memory directory to the factory.
8. `Bean factory` calls `dispatchService` on `Config bean` with that directory. `Config bean` returns the service, which keeps the directory in its constructor-initialized field.
9. `Bean factory` finishes singleton creation and returns control to `Context`. `Context` finishes refresh and returns ready to `Main`.
10. `Main` requests the service by type. `Context` delegates to `Bean factory`, which identifies the definition and returns the stored service. `Context` hands that same object back to `Main`.

### From Definitions to Objects

Before creating the regular application singletons, `refresh()` registers **bean post-processors**. Unlike the factory post-processors that work with definitions, bean post-processors get a chance to work with bean instances during creation. There is no application-specific post-processor changing the service in this example. The distinction matters because a definition can be correct while an error in instance creation or initialization still prevents startup.

`AbstractApplicationContext.finishBeanFactoryInitialization()` calls `DefaultListableBeanFactory.preInstantiateSingletons()`. The actual creation logic lives in `AbstractAutowireCapableBeanFactory.createBean()` and `doCreateBean()`. For these `@Bean` definitions, the factory obtains the configuration instance and invokes the appropriate factory method. It resolves `dispatchService`'s method parameter before invoking that method. The call to `new DispatchService(directory)` is your Java code inside the method, not a separate constructor choice Spring makes for the service.

`DefaultListableBeanFactory` maintains a map of bean definitions keyed by name. The completed singleton instances are held separately in the singleton registry implemented by `DefaultSingletonBeanRegistry`. The distinction explains why `getBean(DispatchService.class)` after refresh does not run the recipe a second time. The factory identifies the bean by type and finds the finished instance under its name. It also explains why a second independent context would not share that instance: it would have its own factory and registry.

The ordering you can rely on is that the directory is available before Spring calls `dispatchService`. You do not need to rely on the source order of the two methods. If Spring reaches the service while the directory is not yet instantiated, it obtains the directory while resolving that parameter. If it reaches the directory first, the service gets the already-created instance.

In this program, `main` drives refresh, calls `instructionFor`, and closes the context. No work in the example is handed off to another thread. When `main` calls `instructionFor`, it makes an ordinary Java method call. The service then reads a map through the directory interface. The container does not participate in that order lookup.

### See It Yourself

Set breakpoints in `DispatchConfiguration.dockDirectory`, `DispatchConfiguration.dispatchService`, and `DispatchService.instructionFor`. Debug `DispatchApplication` with `A-104`. The two configuration breakpoints hit while the context constructor is still on the stack. At the service recipe breakpoint, inspect `directory`: it is already an `InMemoryDockDirectory`. The `instructionFor` breakpoint hits only after the constructor has returned and `main` has obtained the service.

With Spring sources attached in your debugger, add a breakpoint in `ConfigurationClassBeanDefinitionReader.loadBeanDefinitions`. It hits before either application recipe runs. Then add a breakpoint in `AbstractAutowireCapableBeanFactory.doCreateBean`; you can inspect the bean name as the factory moves from recording recipes to creating objects.

**Key points**
- The context constructor registers the configuration and performs a refresh before returning.
- Configuration processing records recipes before the factory invokes the application recipes.
- Dependency resolution supplies a directory before the service recipe runs; later lookups reuse the stored service.
- A normal service call runs your Java code, not a new round of Spring wiring.

## Avoid the First Production Mistakes

A command-line program gives you a short feedback loop. In a long-lived application, the same wiring choices affect how often you allocate objects, whether the application can start when a dependency is slow, and what happens when several callers share a service.

### Do Not Call One Recipe From Another

Here is a tempting change. You see an existing `dockDirectory()` method, so you call it while constructing the service.

```java
package com.example.dispatch;

import java.util.Map;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class DirectCallDispatchConfiguration {

    @Bean
    public DockDirectory dockDirectory() {
        return new InMemoryDockDirectory(Map.of("A", "Dock 3"));
    }

    @Bean
    public DispatchService dispatchService() {
        // Wrong here: a direct Java call creates a second directory.
        return new DispatchService(dockDirectory());
    }
}
```

With interception disabled, that call goes straight to the Java method body. Spring can still create and store a managed `dockDirectory` bean from the same method, but the service holds a different object. Both directories return Dock 3, so a check of the printed output alone will not catch the error.

The right version asks Spring for the dependency through the parameter. This is the same pattern used in `DispatchConfiguration`; the separate class makes it possible to compare the two without modifying the working example.

```java
package com.example.dispatch;

import java.util.Map;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ParameterDispatchConfiguration {

    @Bean
    public DockDirectory dockDirectory() {
        return new InMemoryDockDirectory(Map.of("A", "Dock 3"));
    }

    @Bean
    public DispatchService dispatchService(DockDirectory directory) {
        // Right: Spring supplies the managed directory.
        return new DispatchService(directory);
    }
}
```

```mermaid
flowchart TD
    Recipe["Service recipe needs a directory"] --> Direct["Direct Java call"]
    Recipe --> Parameter["Method parameter"]
    Direct --> Extra["Separate unmanaged directory"]
    Parameter --> Factory["Bean factory resolves DockDirectory"]
    Factory --> Managed["Managed directory used by service"]
```
1. `Service recipe needs a directory` is the same requirement in both versions.
2. `Direct Java call` takes the first path and executes `dockDirectory()` as ordinary Java because method interception is disabled.
3. The result is a `Separate unmanaged directory`: the service uses this extra instance rather than the directory the factory manages under `dockDirectory`.
4. `Method parameter` takes the second path and makes the dependency explicit to Spring.
5. `Bean factory resolves DockDirectory` by finding the matching bean definition and obtaining its object.
6. The result is the `Managed directory used by service`. The service holds the same directory that the factory would give another bean asking for that dependency.

For a two-entry map, the immediate cost is one extra object. If the recipe instead starts a thread or opens a connection pool, the second instance can consume resources that the context does not know it should close. To see the difference without introducing any of those resources, run each configuration in a separate context and break on the `InMemoryDockDirectory` constructor. The direct-call example constructs it twice; the parameter example constructs it once. Do not register both configurations together merely to compare them: they define beans under the same names.

### Diagnose the Phase Before You Fix the Error

If you remove the only directory recipe and keep the service recipe parameter, startup fails while resolving `DockDirectory`. Spring cannot finish constructing the context. If you instead keep both recipes and run with `Z-209`, startup succeeds and the service reports a missing route during the call. Those failures call for different fixes: restore a definition in the first case; correct the route data or input in the second.

A similar distinction helps when a program grows. If two beans are eligible for the same dependency and Spring cannot select one, inspect the definitions and make the choice explicit. Do not move the selection into the service by making it reach into the container. That trades a startup error you can diagnose for an implementation choice hidden inside the application code.

### Keep Startup Bounded and Shared State Safe

The example builds a map during startup and then only reads it. If you replace that recipe with a network call to retrieve routes, the thread refreshing the context waits for the call. A slow or unavailable counterpart can delay startup or prevent it entirely. Decide whether the application can serve valid work without that data. If it cannot, a bounded startup check can fail clearly. If it can, consider loading the data separately and representing “not ready” explicitly rather than masking it as “unknown route.”

Reuse the context in a long-lived application. Creating one per order repeats definition processing and bean creation and can multiply expensive resources under load. Reuse does not make application state thread-safe: if many threads call a singleton service, Spring does not serialize those calls. Here the directory is read-only and the order reference stays in a method-local variable, so one caller does not overwrite another caller's order.

**Key points**
- Call a recipe directly with `proxyBeanMethods = false` and you get its Java return value, not a container lookup.
- Distinguish a missing bean during refresh from missing business data during a method call.
- Keep startup work bounded and do not build a context for each unit of work.
- A shared bean still needs a design that is safe for concurrent callers.

## What a Spring Application Is NOT

Three distinctions help you decide whether to start a context at all. A context is not a server, a singleton bean is not global state, and constructor injection is not an API your service has to import.

```mermaid
flowchart TD
    Need["What are you trying to verify?"]
    Need -->|Routing rule| Rule["Construct the service directly"]
    Need -->|Bean assembly| Wiring["Start a Spring context"]
    Need -->|HTTP behavior| Web["Add and test a web runtime"]
```
1. `What are you trying to verify?` separates the program's behavior from the infrastructure used to run it.
2. For `Routing rule`, `Construct the service directly` with a directory you control. A context would add setup without making the rule easier to verify.
3. For `Bean assembly`, `Start a Spring context` so the real recipes and dependency resolution run together.
4. For `HTTP behavior`, `Add and test a web runtime`. This lesson's context has no component listening for HTTP requests.

### Not Automatically a Web Server

Nothing in `spring-context` or in the configuration shown here starts a listener. `main` reads an argument and writes a line. Turning that answer into an HTTP response would be a separate application decision, with a server and a request entry point. Keeping them out of the first example lets you see that Spring's container can assemble objects without any network traffic.

### Not a Global Singleton

“Singleton” here refers to Spring's default **scope**, the rule for how the factory shares a bean. One singleton definition gives one managed instance in that factory. It does not make the Java class impossible to instantiate again. You can construct another `DispatchService` in a test, or even register separate bean definitions of the same class for different purposes. Do not use a static field to store the context and make it accessible everywhere; that would hide which objects your service needs.

### Not Required to Run Business Logic

Make a directory that returns Dock 9 for route `A`, then construct and call the service directly. In `src/main/java/com/example/dispatch/DispatchRuleCheck.java`, the lambda is a small substitute for the directory. It implements the interface's only method, and the check uses ordinary Java rather than a test framework.

```java
package com.example.dispatch;

import java.util.Optional;

public final class DispatchRuleCheck {

    public static void main(String[] args) {
        DockDirectory directory = routeCode -> "A".equals(routeCode)
                ? Optional.of("Dock 9")
                : Optional.empty();

        DispatchService dispatch = new DispatchService(directory);
        String actual = dispatch.instructionFor("A-104");
        String expected = "Send order A-104 to Dock 9.";

        if (!expected.equals(actual)) {
            throw new AssertionError("Expected: " + expected + "; got: " + actual);
        }
    }
}
```

After compiling the added file with `mvn -q compile`, run it on a classpath that contains only the compiled application classes:

```bash
java -cp target/classes com.example.dispatch.DispatchRuleCheck
```

Success produces no output. This check proves the service uses the directory it was given. It does not prove `DispatchConfiguration` supplies a directory in a real context. The earlier application run exercises that assembly; the two checks answer different questions.

**Key points**
- A plain Spring context can assemble and manage objects without opening a port.
- A singleton is shared within a factory for a bean definition, not across the entire JVM.
- Check business rules with plain objects and check wiring by starting the real context.

## Putting It All Together

The useful result is not just that `A-104` prints the right dock. It is that you can predict which line to change when the application takes on a new requirement. If the dispatch instruction changes, edit the service. If the source of routes changes, edit the lookup implementation and the recipe that selects it. If the program needs to accept several order references, change the entry point to call the same service several times inside the same context.

```mermaid
flowchart LR
    Change["A dispatch requirement changes"] -->|New wording| Service["Change DispatchService"]
    Change -->|New route source| Directory["Replace the DockDirectory implementation"]
    Change -->|More input| Main["Change DispatchApplication"]
    Directory --> Config["Update DispatchConfiguration"]
```
1. `A dispatch requirement changes` is the starting point. First identify whether the change concerns the answer, the data, or how the program receives work.
2. For `New wording`, `Change DispatchService`: it owns the instruction that the operator reads.
3. For `New route source`, `Replace the DockDirectory implementation`: the service can retain the same lookup contract while the implementation gets data elsewhere.
4. After replacing the implementation, `Update DispatchConfiguration` to select it so the factory supplies it when building the service.
5. For `More input`, `Change DispatchApplication`: it owns the input loop and can reuse the already-constructed service for each order.

Try the smallest version of that change: alter route `A` from Dock 3 to Dock 5 in `DispatchConfiguration`, recompile, and rerun `DispatchApplication`. The output changes to `Send order A-104 to Dock 5.` Leave `DispatchService` untouched. The plain Java check still expects Dock 9, because it controls its own directory and is checking the service's behavior, not the production route table.

That is the boundary to carry into larger Spring programs. At startup, the container assembles and manages the objects. During a call, your application objects do the work. At shutdown, the owner of the context closes it. Keeping those phases separate makes it easier to tell whether a failure comes from the recipes, the data, or the code that uses them.

**Key points**
- Put application behavior in ordinary Java classes and object assembly in configuration.
- Obtain the entry service once at the boundary, then pass work to it with normal method calls.
- Use the phase of a failure—startup, execution, or shutdown—to decide where to investigate.
