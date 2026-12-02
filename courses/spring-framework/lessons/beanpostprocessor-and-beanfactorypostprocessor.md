# BeanPostProcessor and BeanFactoryPostProcessor

Your billing service starts with four workers per invoice queue. That value is fine for the main application, but the reconciliation application shares a smaller database connection pool. You want it to start with two workers without adding a reconciliation-specific branch to the shared queue class.

You also want to see which queues actually start. A queue can be configured but never created, so printing its settings at startup does not answer the question. You need a message from the point where a queue has finished its own initialization.

A Spring *bean* is an object managed by the container. A *bean definition* is the container’s recipe for creating one: it can hold a type, constructor arguments, property values, and lifecycle settings. Changing the recipe and observing the object are two different jobs.

You move the worker override to the recipe stage and the startup message to the object stage. The queue initializes with two workers, and the message reports the value the queue actually received. Neither change needs to know how the other is implemented.

**In Spring, a `BeanFactoryPostProcessor` changes bean definitions before normal bean creation, while a `BeanPostProcessor` participates in creating individual bean instances and can observe or replace the object Spring exposes.**

## Choose the Phase

The *bean factory* stores definitions and creates objects from them. The *application context* coordinates that factory and manages the wider lifecycle, including a startup operation called *refresh*. During refresh, Spring gives factory post-processors a turn before it registers the instance post-processors that will handle ordinary application beans.

Choose by asking what you need to touch. If you need to change an input before an object receives it, edit the definition. If you need to read a value from the initialized object, use the instance hook. An instance hook is too late to change a value that the constructor already used. A factory hook is too early to report whether initialization succeeded.

```mermaid
flowchart TD
    Need["What needs to change?"]
    Recipe["Bean definition"]
    Object["Bean instance"]
    Factory["BeanFactoryPostProcessor"]
    Instance["BeanPostProcessor"]
    Need -->|"Creation input"| Recipe
    Need -->|"Object behavior or observation"| Object
    Recipe --> Factory
    Object --> Instance
```
1. **What needs to change?** separates the input used to create a queue from the result of creating it. Make this choice before choosing an interface.
2. A **Bean definition** holds a **Creation input**, such as the worker count. A **BeanFactoryPostProcessor** edits that input before normal application beans are created.
3. A **Bean instance** is the object you need for **Object behavior or observation**. A **BeanPostProcessor** receives that object as it moves through initialization.

Not every worker count needs a factory post-processor. If an application owns the queue wiring, it can pass two directly to the constructor, or pass a value read from application configuration. A factory post-processor earns its keep when infrastructure must adjust a definition supplied elsewhere, such as one imported from a shared module. The example uses a single definition so you can see exactly which input changes.

There is a separate extension for adding definitions: `BeanDefinitionRegistryPostProcessor` extends `BeanFactoryPostProcessor` and adds a registry callback. A *registry* is the place where definitions are registered under names. Use its callback when your work is to register more recipes. The worker override only edits a recipe that already exists.

**Key points**
- Change the recipe with `BeanFactoryPostProcessor`; observe or replace the instance with `BeanPostProcessor`.
- Prefer direct constructor wiring or application configuration when you already own the definition.
- Use `BeanDefinitionRegistryPostProcessor` when the job is to register additional definitions.

## Build the Invoice Queue

Run this example with Spring’s `spring-context` module on the classpath. It uses `AnnotationConfigApplicationContext`, a standalone application context that lets you watch the container without starting a web server. Put each public type in its own file. The queue does not launch threads; its worker count represents the concurrency setting a real queue would use when starting its workers.

The queue receives its count through its constructor. It also implements `InitializingBean`, whose `afterPropertiesSet()` callback Spring invokes during initialization, after dependency injection. Here the callback marks the queue as started and prints the setting. A real queue can keep framework-specific lifecycle interfaces out of the business class by configuring an initialization method instead.

```java
package com.example.lifecycle;

import org.springframework.beans.factory.InitializingBean;

public final class InvoiceQueue implements InitializingBean {
    private final int workerCount;
    private boolean started;

    public InvoiceQueue(int workerCount) {
        if (workerCount < 1) {
            throw new IllegalArgumentException("workerCount must be positive");
        }
        this.workerCount = workerCount;
    }

    @Override
    public void afterPropertiesSet() {
        started = true;
        System.out.printf("InvoiceQueue started with %d workers%n", workerCount);
    }

    public int workerCount() {
        return workerCount;
    }

    public boolean started() {
        return started;
    }
}
```

The application registers `invoiceQueue` by class with an explicit indexed constructor argument. The index identifies position zero in the constructor argument list. The factory hook uses the same index to replace four with two, so the queue never sees the original value. Both processors are returned by `static` `@Bean` methods: Spring can invoke these methods without first creating the configuration object that declares them.

```java
package com.example.lifecycle;

import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class InvoiceLifecycleConfig {

    @Bean
    static BeanFactoryPostProcessor invoiceWorkerOverride() {
        return beanFactory -> beanFactory.getBeanDefinition("invoiceQueue")
                .getConstructorArgumentValues()
                .addIndexedArgumentValue(0, 2); // Replace the constructor input.
    }

    @Bean
    static InvoiceQueueReporter invoiceQueueReporter() {
        return new InvoiceQueueReporter();
    }
}
```

This is a deliberate definition contract: the name `invoiceQueue` refers to a bean registered by class, and constructor argument zero is its worker count. Do not carry the same override over unchanged if the shared module switches to a no-argument `@Bean` method that calls `new InvoiceQueue(4)`. The factory cannot edit a number written inside a Java method body by changing the method’s definition metadata.

The reporter uses a *callback*: a method Spring calls at a defined point in its own work. Its `postProcessAfterInitialization` method matches the queue by name and type, reads its state, then returns the same object. Returning the object tells Spring what the next post-processor should receive. The logger uses the JDK’s `System.Logger`; in this standalone example, it emits one message per matching bean creation rather than one per invoice.

```java
package com.example.lifecycle;

import org.springframework.beans.factory.config.BeanPostProcessor;

public final class InvoiceQueueReporter implements BeanPostProcessor {
    private static final System.Logger LOGGER =
            System.getLogger(InvoiceQueueReporter.class.getName());

    @Override
    public Object postProcessAfterInitialization(Object bean, String beanName) {
        if ("invoiceQueue".equals(beanName) && bean instanceof InvoiceQueue queue) {
            LOGGER.log(
                    System.Logger.Level.INFO,
                    "{0} initialized: started={1}, workers={2}",
                    beanName, queue.started(), queue.workerCount());
        }
        return bean; // Keep the object unchanged for the next processor.
    }
}
```

The entry point registers the configuration and queue before calling `refresh()`. The default scope is *singleton*: the factory keeps one shared instance for this definition. This singleton is also *eager*, so the context creates it during refresh rather than waiting for the subsequent `getBean` call.

```java
package com.example.lifecycle;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class InvoiceApplication {

    private InvoiceApplication() {
    }

    public static void main(String[] arguments) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(InvoiceLifecycleConfig.class);
            context.registerBean("invoiceQueue", InvoiceQueue.class,
                    definition -> definition.getConstructorArgumentValues()
                            .addIndexedArgumentValue(0, 4));
            context.refresh();

            InvoiceQueue queue = context.getBean("invoiceQueue", InvoiceQueue.class);
            if (!queue.started() || queue.workerCount() != 2) {
                throw new IllegalStateException("Expected a started, two-worker queue");
            }
        }
    }
}
```

```mermaid
flowchart LR
    Register["Register invoiceQueue with 4"]
    Override["Override argument 0 with 2"]
    Start["Initialize InvoiceQueue"]
    Report["Report the initialized queue"]
    Get["Get the shared queue"]
    Register --> Override --> Start --> Report --> Get
```
1. **Register invoiceQueue with 4** records the module’s default in the definition without constructing the queue.
2. **Override argument 0 with 2** runs during refresh. It replaces the original definition value before the factory resolves the constructor arguments.
3. **Initialize InvoiceQueue** first constructs the object with two workers, then invokes `afterPropertiesSet()`. The queue marks itself started and prints `InvoiceQueue started with 2 workers`.
4. **Report the initialized queue** runs after that callback. The message includes `started=true` and `workers=2`; the logging backend controls the prefix and formatting.
5. **Get the shared queue** retrieves the existing object. It does not run the constructor or reporter again.

The two messages answer different questions. The queue’s message says its initialization callback ran. The reporter says the object reached the instance hook after that callback. Neither establishes that a later bean initialized successfully or that the whole application is ready.

**Key points**
- Register definitions before `refresh()`; let Spring create their instances during or after refresh.
- Return a sufficiently specific processor type from a `static` `@Bean` method.
- Return the original instance when your post-processor only observes it.

## Under the Hood

The handoff begins with `new AnnotationConfigApplicationContext()`. Its superclass, `GenericApplicationContext`, creates a `DefaultListableBeanFactory` in its constructor. When the application registers the queue, that factory already exists. Later, `obtainFreshBeanFactory()` returns it as part of refresh; in this kind of context, the call does not allocate a second factory or reload the queue definition.

The factory maintains separate structures for definitions, post-processors, and created singletons. Definitions are keyed by bean name. Instance post-processors are held in an ordered list. Created singleton objects live in a separate cache, also keyed by name. The distinction matters: replacing a constructor argument in the definition does not rewrite an object already in the cache.

```mermaid
sequenceDiagram
    participant App as App
    participant Ctx as Context
    participant Delegate as Delegate
    participant Factory as Factory
    App->>Ctx: refresh
    Ctx->>Delegate: Invoke factory processors
    Delegate->>Factory: Discover definitions and hooks
    Delegate->>Factory: Apply definition changes
    Ctx->>Delegate: Register instance processors
    Delegate->>Factory: Install processor chain
    Ctx->>Factory: Initialize eager singletons
    Factory-->>Ctx: Singleton creation completes
    Ctx-->>App: Refresh returns
    App->>Factory: Look up invoiceQueue via context
    Factory-->>App: Return cached queue via context
```
1. **App** calls `refresh` on **Context**, beginning the startup sequence with the registered definitions.
2. **Context** asks **Delegate** to invoke factory processors. The **Delegate** is `PostProcessorRegistrationDelegate`, which coordinates the processor stages.
3. **Delegate** uses **Factory** to discover definitions and hooks. It processes registry callbacks first so that configuration parsing can register definitions that later stages need.
4. **Delegate** calls the factory processors with **Factory** as their input. The worker override changes the definition stored there.
5. **Context** then asks **Delegate** to register instance processors, rather than constructing ordinary application beans first.
6. **Delegate** obtains those processors and installs their chain in **Factory**, so future creations can pass through the callbacks.
7. **Context** asks **Factory** to initialize eager singletons. This is where the queue is created and processed in this example.
8. **Factory** returns control when eager singleton initialization completes. **Context** finishes refresh and returns to **App**.
9. **App** looks up `invoiceQueue` through **Context**. **Factory** finds the cached queue and returns it through the context without repeating creation.

### From Registration to the Processor List

`AnnotationConfigApplicationContext` registers the infrastructure that understands annotated configuration. One of those beans, `ConfigurationClassPostProcessor`, participates in the registry phase. Its configuration parsing leads `ConfigurationClassBeanDefinitionReader` to register definitions for `invoiceWorkerOverride` and `invoiceQueueReporter` from the two `@Bean` methods. At this point, the methods have not run merely because their definitions were registered.

`AbstractApplicationContext.refresh()` calls `invokeBeanFactoryPostProcessors()` before `registerBeanPostProcessors()`. In the first stage, `PostProcessorRegistrationDelegate` invokes registry callbacks, then factory callbacks. It obtains the `invoiceWorkerOverride` processor and calls `postProcessBeanFactory()` on it. Obtaining that processor invokes its static factory method; running the returned callback changes index zero in the queue’s constructor arguments. Spring clears cached merged definition metadata after the factory-processing phase so later creation can use the changes. A *merged definition* is the factory’s working view of a recipe, with inherited metadata resolved when applicable.

In the second stage, the delegate discovers instance processors by type, creates them, and registers them with the factory. The static `invoiceQueueReporter()` method supplies the reporter. The declared return type lets Spring recognize the method’s result as a `BeanPostProcessor` without calling the method just to find out. Processor objects themselves must exist to do the processing, so they do not all go through the complete chain they are helping to assemble.

For auto-detected processors, Spring uses `PriorityOrdered` first, then `Ordered`, then processors without either interface. Lower order values come first within an ordered group. Registry callbacks still have their own earlier phase, and Spring moves certain internal instance processors to the end of the chain. Do not use source declaration order as a contract. For a `BeanPostProcessor` added directly through the factory’s `addBeanPostProcessor()` method, registration order applies instead of those ordering interfaces.

### From Definition to Cached Object

`finishBeanFactoryInitialization()` triggers eager singleton initialization. For a normal bean creation path, `AbstractAutowireCapableBeanFactory.createBean()` calls `doCreateBean()`. The factory instantiates the queue with the updated argument and then runs `populateBean()` for property population and the applicable injection callbacks. This example has no setter or field dependencies; its only input was supplied at construction.

```mermaid
sequenceDiagram
    participant F as Factory
    participant Q as Queue
    participant B as Before chain
    participant A as After chain
    participant S as Singleton cache
    F->>Q: Construct with 2
    F->>Q: Populate properties if needed
    F->>B: Run before-init callbacks
    B-->>F: Return current object
    F->>Q: Call afterPropertiesSet
    F->>A: Run after-init callbacks
    A-->>F: Return exposed object
    F->>S: Store completed singleton
```
1. **Factory** constructs **Queue** with two workers, the value from the updated recipe.
2. **Factory** performs the property-population phase for **Queue**. There are no property values to set in this example, but the phase precedes initialization.
3. **Factory** invokes the **Before chain** with the current object. Each processor’s returned object becomes the input to the next processor; here the chain returns the queue unchanged.
4. **Factory** calls `afterPropertiesSet` on **Queue**. The queue marks itself started.
5. **Factory** invokes the **After chain**. The reporter reads the initialized state and returns the queue unchanged, so it remains the object exposed by that chain.
6. **Factory** stores the completed object in **Singleton cache**. Later lookups by the same name can reuse it.

Inside `initializeBean()`, Spring invokes supported factory-aware callbacks before the before-initialization chain. These are callbacks through which a bean can receive container information, such as its name via `BeanNameAware`. `CommonAnnotationBeanPostProcessor`, when registered, invokes `jakarta.annotation.PostConstruct` as part of that before-initialization chain. That is after injection and before `afterPropertiesSet()`. A distinct custom initialization method, if configured, follows `afterPropertiesSet()` and precedes the after-initialization chain.

Each of the two instance chains takes the object returned by one processor and passes it to the next. Returning `null` from one of these callbacks stops that particular chain and keeps the last non-null object; it does not remove the bean from the factory. Return the received bean when it does not match. A processor can also return a *proxy*, an object that presents the bean’s contract while intercepting calls before they reach the target. A reporter sees the object at its own position in the chain, not necessarily the object ultimately put into the cache.

In this standalone run, the processor-registration stages and the queue’s eager creation run on the thread that calls `refresh()`. These callbacks are synchronous in that creation path. A lazy bean, meaning one created only when needed, can run its callbacks on the thread that first requests it. A prototype, meaning a definition that supplies a new instance on each request, can run the same processor concurrently for different instances. Keep processor state immutable where possible and do not assume a dedicated processor thread.

### See It Yourself

Set breakpoints in `PostProcessorRegistrationDelegate.invokeBeanFactoryPostProcessors()` and `PostProcessorRegistrationDelegate.registerBeanPostProcessors()`, then run `InvoiceApplication`. Inside the worker override, inspect `beanFactory.getBeanDefinition("invoiceQueue").getConstructorArgumentValues()` before and after the replacement. The definition changes from four to two while the queue constructor has yet to run.

Next, break in `InvoiceQueue`’s constructor, `InvoiceQueue.afterPropertiesSet()`, and `InvoiceQueueReporter.postProcessAfterInitialization()`. Watch the count enter the constructor, then watch `started` become `true` before the reporter reads it. Finally, step over the lookup in `main`: those three breakpoints should not fire again.

**Key points**
- Factory processors change definitions before the instance processor chain is fully registered.
- On the normal creation path, population precedes before-initialization callbacks, initialization methods, and after-initialization callbacks.
- A processor’s return value feeds the next processor; a completed singleton is cached separately from its definition.
- The creation path runs callbacks on the thread doing that work in this example, not on a dedicated processor thread.

## Avoid Startup and Load Traps

The easiest way to break the phase boundary is to call `getBean()` from a factory post-processor. `getBean()` is not a metadata lookup. It asks the factory for an object and can create one on the spot. In the example, the following alternative would construct the queue with four workers before changing its definition to two. Do not register it alongside `InvoiceLifecycleConfig`; it is a replacement that demonstrates the bug.

```java
package com.example.lifecycle;

import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class PrematureInvoiceConfig {

    @Bean
    static BeanFactoryPostProcessor prematureInvoiceOverride() {
        return beanFactory -> {
            beanFactory.getBean("invoiceQueue", InvoiceQueue.class); // Creates it too early.
            beanFactory.getBeanDefinition("invoiceQueue")
                    .getConstructorArgumentValues()
                    .addIndexedArgumentValue(0, 2);
        };
    }

    @Bean
    static InvoiceQueueReporter invoiceQueueReporter() {
        return new InvoiceQueueReporter();
    }
}
```

```mermaid
flowchart TD
    Hook["Factory callback"]
    Resolve["Resolve invoiceQueue object"]
    Early["Cache a 4-worker queue"]
    Late["Change its definition to 2"]
    Read["Read invoiceQueue definition"]
    First["Set argument 0 to 2"]
    Later["Create a 2-worker queue later"]
    Hook -->|"Wrong"| Resolve
    Resolve --> Early --> Late
    Hook -->|"Right"| Read
    Read --> First --> Later
```
1. The **Factory callback** runs before ordinary application bean creation. The method it uses to access the queue determines whether it stays in that phase.
2. The **Wrong** branch uses **Resolve invoiceQueue object**, asking Spring to create the queue before the override and before the reporter is registered.
3. **Cache a 4-worker queue** follows because the original argument is still four. **Change its definition to 2** changes the recipe, not the completed singleton. The next lookup still returns four, and the reporter does not go back and process it.
4. The **Right** branch uses **Read invoiceQueue definition**, which does not require a queue instance. **Set argument 0 to 2** updates only the constructor metadata.
5. **Create a 2-worker queue later** happens after the reporter is registered. The queue receives the correct value and the reporter sees it after initialization.

There is a related trap during instance processor registration. Making a factory method `static` avoids creating its containing configuration object, but it does not make the method’s parameters safe. If the reporter factory method takes `InvoiceQueue` as a parameter, Spring must obtain that queue before it can obtain the reporter. The worker override may already be in place this time, but the queue can still miss the reporter and any other processors not yet registered. The correct reporter in this lesson needs no application bean in its constructor or factory method; it uses the queue that Spring passes to the callback.

A broad callback creates a different problem. For an eager singleton, a network call inside the callback delays refresh. If the callback throws, it can fail bean creation and abort startup. For a lazily created queue, the same network call can delay the first caller. For prototypes, it can run repeatedly and concurrently. Match the intended beans first, keep the callback local, and never make every bean creation wait for a telemetry endpoint just to record a startup message.

Type checks also have a cost when several processors cooperate. A check against a concrete class can stop matching if a previous processor exposes the bean through an interface-based proxy. Here `InvoiceQueue` is final and the example deliberately does not proxy it. For a bean that is meant to be proxied, match a stable bean name or a public interface when that expresses the real requirement. If the requirement is specifically to inspect the final object offered to callers, test the result of a context lookup rather than assuming a position in the chain is last.

**Key points**
- Use `getBeanDefinition()` in a metadata hook; `getBean()` can prematurely create the object.
- A static processor factory method can still cause early creation through its parameters.
- Keep processor callbacks narrow, fast, and free of remote work.
- Test the exposed bean when a proxy or processor order affects what callers receive.

## What BeanPostProcessor and BeanFactoryPostProcessor Are NOT

```mermaid
flowchart TD
    Need["What event are you handling?"]
    Ready["Application has finished starting"]
    Call["A business method is called"]
    Rule["A runtime business rule changes"]
    Need --> Ready
    Need --> Call
    Need --> Rule
```
1. **What event are you handling?** distinguishes bean creation from events that take place after, or independently of, bean creation.
2. **Application has finished starting** is about readiness of the whole application, not successful initialization of one queue.
3. **A business method is called** is about invocation, not the factory handing an object through its creation callbacks.
4. **A runtime business rule changes** is about new input to running code, not a definition adjustment during refresh.

### Not an Application Readiness Signal

The reporter can see `started=true` while a later singleton is about to fail. It can also report a lazy queue long after startup. In a Spring Boot application, use a readiness mechanism appropriate to the whole application; `ApplicationReadyEvent` marks the point after startup runners have completed. Whether an external system should send traffic is a separate question, especially if the application still depends on external services.

### Not a Per-Call Interceptor

Creating a queue and submitting an invoice are different events. `postProcessAfterInitialization()` does not run whenever a caller invokes a queue method. An instance processor can install a proxy at creation time, but the proxy, not the processor callback, handles later calls. If you need per-call timing or transactions, put that work in the interception mechanism that runs at the call boundary. If you only need to report construction once, adding a proxy introduces an unnecessary layer.

### Not a Live Configuration Mechanism

Changing the worker count in a bean definition does not resize a running queue. In the example, the queue copies the constructor input into a final field. A real queue with runtime resizing needs an explicit operation that can accept a new count and coordinate with active work. The lifecycle hooks do not remove the need to decide what happens to work already running when concurrency goes down.

**Key points**
- Initialization of one bean is not readiness of the application.
- A post-processor runs during creation; a proxy can intercept later calls.
- Definition changes do not reconfigure already-created objects.

## Putting It All Together

Run the application once with `InvoiceLifecycleConfig`. Read the first message as evidence that the queue initialized with two workers. Read the second as evidence that the reporter received that queue after initialization. The assertion in `main` checks the object the application actually retrieves, without relying on the logger’s formatting.

Then replace `InvoiceLifecycleConfig.class` in the registration call with `PrematureInvoiceConfig.class` and run it again. The queue’s initialization message reports four workers, the reporter does not log the queue, and the assertion fails. That one change separates a definition that has the right final value from a singleton created at the wrong time.

```mermaid
flowchart LR
    Base["Shared default is 4"]
    Setting["Definition argument becomes 2"]
    Queue["Queue initializes with 2"]
    Report["Reporter observes started true"]
    Check["Lookup confirms 2 workers"]
    Base --> Setting --> Queue --> Report --> Check
```
1. **Shared default is 4** gives the reusable module a value that works without the reconciliation override.
2. **Definition argument becomes 2** happens in the factory callback while the recipe is still the input to normal creation.
3. **Queue initializes with 2** proves the constructor received the new value and the queue’s own initialization callback ran.
4. **Reporter observes started true** proves the after-initialization callback saw the initialized state without mutating it.
5. **Lookup confirms 2 workers** checks the singleton exposed to application code, which is the outcome the override was meant to change.

When reviewing a processor, ask what would happen if the target already existed, if it were created a thousand times, or if it were never created. In the invoice example, an already-created singleton defeats the override, repeated creation repeats the report, and no creation means there is no instance to report. Those answers tell you more about the design than the processor’s class name does.

**Key points**
- Verify both the edited creation input and the object the context exposes.
- Keep metadata changes separate from operations on live objects.
- Prefer the narrowest hook that runs at the time your requirement actually occurs.
