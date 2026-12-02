# Bean Scopes

A checkout endpoint needs a place to collect warnings while it validates an order. The first implementation puts an `ArrayList` in a Spring bean and injects that bean into the checkout service. In a local test, one checkout adds a warning and returns it as expected.

Then two checkouts overlap. One customer sees the other customer’s warning because both calls write to the same list. The service has no reason to remember warnings after a checkout, but the object holding them lives much longer than either call.

The team marks the warning collector as a prototype, which tells Spring to create a new instance each time the container is asked for that bean. The bug survives. Spring asks for the collector once when it constructs the checkout service, and the service keeps that one reference.

The fix is to decide what should share the state. Warnings that belong to one checkout go in a local object created by that operation. If several components handling the same HTTP request need to add warnings independently, they can use a request-scoped bean instead. The checkout service can remain shared because it no longer holds mutable state belonging to individual customers.

**A Spring bean scope is the rule the container uses to decide which callers share a bean instance and where that instance’s lifetime is managed.**

## Choose the Sharing Boundary

A *bean* is an object managed by Spring. A *bean definition* is the container’s recipe for obtaining that object: it describes how to create it and includes its scope. Two definitions can use the same Java class without sharing an instance. Scope applies to the definition, not to every object of that class.

```mermaid
flowchart TD
    N["Need mutable state"] --> O["One operation: local object"]
    N --> L["Each container lookup: prototype"]
    N --> R["One HTTP request: request"]
    N --> S["Several requests in one session: session"]
    N --> C["One container: singleton"]
```

1. `Need mutable state` starts with a question: which calls need to see changes made by other calls?
2. `One operation: local object` keeps the state in a method or passes it explicitly to helpers. Spring does not manage that object, and another invocation does not share it unless you pass it out.
3. `Each container lookup: prototype` gives each lookup a new Spring-created object. Use it when the object needs Spring-managed dependencies or initialization, not just because it is mutable.
4. `One HTTP request: request` lets cooperating components in an active request resolve the same object, without sharing that object with other requests.
5. `Several requests in one session: session` lets requests associated with the same servlet HTTP session share an object. A session is server-managed state associated with a client across requests; it is not necessarily the same thing as a signed-in user.
6. `One container: singleton` shares one instance per bean name in the owning Spring container. This is also the usual choice for services that have no mutable per-call state.

Singleton is the default. Spring normally creates non-lazy singletons during application-context startup. An *application context* is the Spring container your application runs with. A singleton can also be *lazy*, meaning Spring skips its usual eager creation at startup. If a non-lazy singleton directly requires a lazy singleton, however, the dependency still has to be created to construct the eager bean. Once created, the lazy singleton is shared just like any other singleton.

A prototype is different: Spring does not keep one shared instance for later lookups. It creates a new instance when a lookup or dependency resolution asks for it. That can happen during startup if an eager singleton requires it. Here are definitions for an operation collector and a lazy singleton whose construction you can observe later in the lesson:

```java
package com.example.scopes;

import java.util.ArrayList;
import java.util.List;

public final class CheckoutNotes {

    private final List<String> messages = new ArrayList<>();

    public void add(String message) {
        messages.add(message);
    }

    public List<String> snapshot() {
        return List.copyOf(messages);
    }
}
```

```java
package com.example.scopes;

import org.springframework.beans.factory.config.ConfigurableBeanFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Lazy;
import org.springframework.context.annotation.Scope;

@Configuration(proxyBeanMethods = false)
public class CheckoutScopes {

    @Bean
    @Scope(ConfigurableBeanFactory.SCOPE_PROTOTYPE)
    public CheckoutNotes checkoutNotes() {
        return new CheckoutNotes();
    }

    @Bean
    @Lazy // Defer creation without changing the singleton scope.
    public ShippingLabels shippingLabels() {
        return new ShippingLabels();
    }

    public record ShippingLabels() {
    }
}
```

`CheckoutNotes.snapshot()` returns a copy of the accumulated messages so the response does not expose the collector’s mutable list. The collector itself is not thread-safe. Prototype scope keeps separate lookups from sharing it, but it cannot stop code from handing the same instance to multiple threads.

The `ShippingLabels` record is deliberately empty: the useful observation is *when* its factory method runs, not what it does. Lazy creation can keep optional work off the startup path, but it moves construction time and possible configuration failures to the first caller. Prefer eager creation for dependencies that must work before the application is ready.

**Key points**
- Scope decides which lookups share an instance; laziness decides when creation can be deferred.
- A singleton is shared per bean name in the owning container, not across the entire JVM.
- Prefer a local object when state belongs to one operation and needs no Spring services.

## Give Each Checkout Its Own State

Injecting a prototype into a singleton is legal. The trap is expecting Spring to resolve the dependency again every time you call a method on the singleton. Constructor injection supplies an argument at construction time. It does not change what reading a Java field means later.

```mermaid
flowchart TD
    B["Build checkout service"] --> D["Direct injection: store collector"]
    D --> F["First and second checkout reuse collector"]
    B --> P["Provider injection: store lookup"]
    P --> R["Each checkout calls getObject"]
    R --> X["Each checkout gets its own collector"]
```

1. `Build checkout service` is the one-time construction of an eager singleton in this example.
2. `Direct injection: store collector` resolves the prototype while constructing the service and assigns that specific instance to a field.
3. `First and second checkout reuse collector` follows from both calls reading the same field. Even sequential calls retain old messages; overlapping calls also access one mutable list without coordination.
4. `Provider injection: store lookup` assigns an `ObjectProvider<CheckoutNotes>` instead of a `CheckoutNotes`. An `ObjectProvider` is a Spring handle you can call to resolve a dependency later.
5. `Each checkout calls getObject` moves dependency resolution into the operation, at the point where a new collector is needed.
6. `Each checkout gets its own collector` is the result of that lookup resolving a *prototype*. A provider for a singleton would return the shared object instead.

Here is the broken wiring as plain Java. It has no component annotation so you can construct it explicitly for the experiment without registering a second checkout service.

```java
package com.example.scopes;

import java.util.List;

public final class SharedNotesCheckout {

    private final CheckoutNotes notes;

    public SharedNotesCheckout(CheckoutNotes notes) {
        this.notes = notes; // Captures one instance for this service's lifetime.
    }

    public List<String> checkout(String orderId, boolean addressNeedsReview) {
        if (addressNeedsReview) {
            notes.add(orderId + ": address needs review");
        }
        return notes.snapshot();
    }
}
```

Here is the corrected service for a collector that needs to be a Spring bean. Make one lookup at the start of the operation and pass the result to any helper that needs it. Calling `getObject()` separately in two helpers would create two collectors, and neither snapshot would contain all the warnings.

```java
package com.example.scopes;

import java.util.List;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;

@Service
public final class ProviderNotesCheckout {

    private final ObjectProvider<CheckoutNotes> notesProvider;

    public ProviderNotesCheckout(ObjectProvider<CheckoutNotes> notesProvider) {
        this.notesProvider = notesProvider;
    }

    public List<String> checkout(String orderId, boolean addressNeedsReview) {
        CheckoutNotes notes = notesProvider.getObject(); // One lookup per checkout.
        if (addressNeedsReview) {
            notes.add(orderId + ": address needs review");
        }
        return notes.snapshot();
    }
}
```

In this example the collector only wraps a list, so the simpler production choice is to construct it directly. Keep the provider version for cases where Spring needs to inject dependencies into the collector or apply initialization to it. A plain constructor call has neither of those effects.

```java
package com.example.scopes;

import java.util.List;

public final class LocalNotesCheckout {

    public List<String> checkout(String orderId, boolean addressNeedsReview) {
        CheckoutNotes notes = new CheckoutNotes(); // No container lookup needed.
        if (addressNeedsReview) {
            notes.add(orderId + ": address needs review");
        }
        return notes.snapshot();
    }
}
```

For HTTP request state, the tradeoff is different. Suppose a controller and a validation service both need to record information about the same request and passing it explicitly through each call would obscure the business API. Use a request-scoped bean. For session state, consider a shipping region the same client chooses in one request and reads in another. The following configuration declares both scopes for a Spring MVC servlet application; these beans are not needed for the standalone checkout probe.

```java
package com.example.scopes;

import java.util.concurrent.atomic.AtomicReference;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.context.annotation.RequestScope;
import org.springframework.web.context.annotation.SessionScope;

@Configuration(proxyBeanMethods = false)
public class WebCheckoutScopes {

    @Bean
    @RequestScope // Calls on the injected reference resolve the current request.
    public RequestNotes requestNotes() {
        return new RequestNotes();
    }

    @Bean
    @SessionScope // Calls resolve the current HTTP session.
    public ShippingPreference shippingPreference() {
        return new ShippingPreference();
    }

    public static class RequestNotes {

        private final CheckoutNotes notes = new CheckoutNotes();

        public void add(String message) {
            notes.add(message);
        }

        public java.util.List<String> snapshot() {
            return notes.snapshot();
        }
    }

    public static class ShippingPreference {

        private final AtomicReference<String> region = new AtomicReference<>("US");

        public String currentRegion() {
            return region.get();
        }

        public void selectRegion(String selectedRegion) {
            region.set(selectedRegion);
        }
    }
}
```

Both annotations default to a *class-based scoped proxy*: the injected object is a generated subclass that forwards method calls to the target for the current scope. That is why `RequestNotes` and `ShippingPreference` are not `final` and why their forwarded methods are not `final`. The application can inject either reference into a singleton without asking for an HTTP request or session at startup. The target is needed when the singleton actually calls a forwarded method.

The session example uses an `AtomicReference` so concurrent reads and writes of the region are safe within one JVM. If two requests set different regions, the last write wins. If the requirement is “change the region only if it still matches what the customer saw,” a simple setter is not enough. Scope does not supply that business rule.

**Key points**
- Direct constructor injection resolves a prototype once for that singleton instance.
- Call `ObjectProvider.getObject()` once per operation when the operation needs one fresh Spring-managed object.
- Request and session proxies let a singleton hold a stable reference while the target changes.

## Under the Hood

Follow the definitions from startup to method call. A *bean factory* is the part of the container that stores bean definitions and resolves them to objects. In an `AnnotationConfigApplicationContext`, the `DefaultListableBeanFactory` exists from context construction. During refresh, Spring processes `CheckoutScopes`; `ConfigurationClassBeanDefinitionReader` registers the definitions for its `@Bean` methods. The definitions for `checkoutNotes` and `shippingLabels` now exist, even though neither factory method has to run yet.

During startup, `DefaultListableBeanFactory.preInstantiateSingletons()` initiates creation of ordinary non-lazy singleton beans. It does not pre-instantiate `checkoutNotes`, which is a prototype. It skips `shippingLabels` during the eager pass because it is lazy. For `ProviderNotesCheckout`, constructor dependency resolution recognizes `ObjectProvider<CheckoutNotes>` and returns a provider tied to that dependency. It does not create the notes target until you request it.

### A prototype lookup during checkout

```mermaid
sequenceDiagram
    participant Service as Checkout
    participant Provider as Provider
    participant Factory as Bean factory
    participant Config as Config
    Service->>Provider: getObject
    Provider->>Factory: Resolve notes dependency
    Factory->>Config: Call checkoutNotes
    Config-->>Factory: New notes object
    Factory-->>Provider: Initialized notes
    Provider-->>Service: Return notes
    Service->>Service: Add warnings and copy list
```

1. `Checkout` calls `getObject` on `Provider` on the thread running the checkout. There is no dedicated scope worker thread.
2. `Provider` asks `Bean factory` to resolve the original `CheckoutNotes` dependency. `DefaultListableBeanFactory` finds the matching definition and resolves it through the bean lookup path.
3. `Bean factory` reaches the prototype branch in `AbstractBeanFactory.doGetBean()`. It does not look for a previously created prototype instance to reuse. It invokes the creation path in `AbstractAutowireCapableBeanFactory`, whose `createBean()` and `doCreateBean()` handle creation. Invoking the definition’s factory method calls `checkoutNotes()` on `Config`.
4. `Config` returns a `New notes object` with an empty list. This method returns a fresh instance because its body calls `new CheckoutNotes()`.
5. `Bean factory` returns `Initialized notes` to `Provider` once the applicable injection and initialization steps have run. It does not save the object as a reusable scoped instance or register it for automatic prototype destruction.
6. `Provider` returns the notes to `Checkout`. If this had been direct constructor injection, the lookup and creation would have happened when Spring built the service, rather than here.
7. `Checkout` adds warnings and copies the list for the result. A later call runs the same lookup path again and gets a different collector.

For a singleton lookup, the path diverges at the lifetime decision. `DefaultSingletonBeanRegistry`, part of the bean factory’s class hierarchy, maintains a name-keyed registry of shared instances. A lookup of an already created singleton uses that instance. The first lookup of a lazy singleton creates it and makes it available for later lookups. The registry coordinates publishing the singleton; it does not coordinate calls to the bean’s business methods after the reference is returned.

### A request target during method invocation

A servlet web application context registers the `request` and `session` scopes through `WebApplicationContextUtils`. These scopes implement Spring’s `Scope` interface, which lets the bean factory delegate storage to something other than its singleton registry. A scope’s `get` operation receives a bean name and an `ObjectFactory` that can create the target if it is missing.

For a proxied `@RequestScope` definition, Spring registers the original target under an internal name such as `scopedTarget.requestNotes`. The public name `requestNotes` provides the proxy, built by `ScopedProxyFactoryBean`. It uses `SimpleBeanTargetSource` to obtain the target by its internal name on a forwarded call. The proxy is shareable; the target it selects is not shared across requests.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Proxy as Notes proxy
    participant Factory as Bean factory
    participant Scope as Request scope
    participant Attrs as Request attributes
    Caller->>Proxy: add warning
    Proxy->>Factory: Look up scoped target
    Factory->>Scope: Get target or create
    Scope->>Attrs: Read target by name
    opt Target missing
        Scope->>Factory: Create target via factory
        Factory-->>Scope: Initialized target
        Scope->>Attrs: Store target by name
    end
    Scope-->>Factory: Request target
    Factory-->>Proxy: Request target
    Proxy->>Proxy: Invoke add on target
    Proxy-->>Caller: Return from add
```

1. `Caller` invokes `add` on `Notes proxy` while a servlet request is active. In an ordinary Spring MVC dispatch, `FrameworkServlet` exposes request attributes on the thread handling the request.
2. `Notes proxy` uses its target source to ask `Bean factory` for the internal target name, not the public name that would return the proxy again.
3. `Bean factory` reads the target definition’s scope and calls `Request scope`, passing the internal name and a factory callback for creation.
4. `Request scope` obtains the current `RequestAttributes` through `RequestContextHolder`. It asks `Request attributes` for the object under that name. In a servlet request, `ServletRequestAttributes` accesses servlet request attributes for this scope.
5. In the `Target missing` branch, `Request scope` invokes the factory callback. `Bean factory` creates and initializes the target, then returns it to `Request scope`, which stores it in `Request attributes`. If the target is present, those three steps are skipped.
6. `Request scope` returns the target to `Bean factory`, which returns it to `Notes proxy`. A second forwarded method call in the same request resolves the same target by name. A separate request has separate attributes and can create its own target.
7. `Notes proxy` invokes `add` on that target and returns control to `Caller`. The mutation happens on the target’s list, not on the shared proxy.

Session scope follows the same delegation pattern but stores the object as an HTTP session attribute. Requests that resolve the same target name in the same session can get the same object. Looking up a missing session-scoped target can create an HTTP session when the object is stored, so session scope is not free just because you never call `getSession()` in business code.

For the normal synchronous MVC path, Spring clears or restores the thread’s request bindings as dispatch finishes and runs registered request destruction callbacks on request completion. Session destruction callbacks are tied to the servlet session lifecycle, such as expiration or invalidation. Spring registers such callbacks when a scoped bean needs destruction work. Prototypes, by contrast, get initialization but not automatic destruction by the container. If a prototype owns a resource that needs closing, the caller needs an explicit cleanup strategy.

### See It Yourself

Run this main class with Spring Context on the classpath and the earlier classes in the same package. It registers only the configuration and checkout classes named in the constructor. That keeps servlet infrastructure out of the experiment and makes the difference between startup resolution and operation-time resolution visible.

```java
package com.example.scopes;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class ScopeProbe {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(
                CheckoutScopes.class,
                SharedNotesCheckout.class,
                ProviderNotesCheckout.class)) {
            var shared = context.getBean(SharedNotesCheckout.class);
            System.out.println(shared.checkout("A-17", true));
            System.out.println(shared.checkout("B-24", false));

            var provider = context.getBean(ProviderNotesCheckout.class);
            System.out.println(provider.checkout("A-17", true));
            System.out.println(provider.checkout("B-24", false));

            var first = context.getBean(CheckoutScopes.ShippingLabels.class);
            var second = context.getBean(CheckoutScopes.ShippingLabels.class);
            System.out.println(first == second);
        }
    }
}
```

The five lines printed by the probe, apart from any framework logging, are:

```text
[A-17: address needs review]
[A-17: address needs review]
[A-17: address needs review]
[]
true
```

Break on `CheckoutScopes.checkoutNotes()`. The first hit is during context construction for `SharedNotesCheckout`; neither of its two method calls hits the breakpoint. Each provider-backed checkout hits it once. Then break on `CheckoutScopes.shippingLabels()`: it runs at the first explicit lookup, not the second. In the MVC application, break on `WebCheckoutScopes.requestNotes()`. Call `add` and `snapshot` during one request, then issue another request. The factory method runs on the first forwarded call in each request, not on every call through the proxy.

**Key points**
- Startup registers definitions before the eager singleton creation pass.
- A prototype lookup runs the creation path; it does not reuse a previously created prototype.
- A web-scoped proxy resolves a target by name through the active scope on each forwarded call.
- Bean reuse, dependency initialization, and destruction are separate concerns.

## Design for Load and Failure

Scope mistakes often pass single-user tests. Production adds overlapping requests, background work, and enough traffic for object creation and retained state to matter. Review the bean by asking where its state lives, how many callers can reach it at once, and who releases it.

```mermaid
flowchart TD
    T["Review scoped state under load"] --> C["Concurrent callers"]
    T --> W["Worker thread handoff"]
    T --> M["Retained state"]
    C --> U["Use local state or coordinate writes"]
    W --> V["Pass an immutable snapshot"]
    M --> B["Bound state and close resources"]
```

1. `Review scoped state under load` looks at the target object and its callers, not just at the annotation on the definition.
2. `Concurrent callers` includes calls to shared singletons and requests from two tabs using the same session. A scope can put both callers on the same object.
3. `Worker thread handoff` occurs when work leaves the thread Spring MVC bound to the request. A scoped proxy keeps its lookup behavior, not the request that happened to submit the task.
4. `Retained state` includes data reachable from long-lived beans or session attributes and resources owned by objects that have no automatic destruction.
5. `Use local state or coordinate writes` removes accidental sharing or gives intended sharing an explicit concurrency rule. Do not assume the scope coordinates business operations.
6. `Pass an immutable snapshot` gives a worker the values it needs without making it look up request state later.
7. `Bound state and close resources` caps the amount retained and makes cleanup someone’s responsibility instead of relying on the next request or garbage collection.

A queued task that calls a request proxy after crossing threads may fail even if the originating request is still open. The worker usually has no request attributes bound, so target resolution can fail with `ScopeNotActiveException`. Even copying a reference to the underlying target is a poor substitute: it can extend the object's lifetime past request completion and introduce concurrent access to state that was designed for one thread.

```java
package com.example.scopes;

import java.util.List;
import java.util.concurrent.Executor;
import java.util.function.Consumer;

public final class CheckoutAuditTasks {

    private final Executor executor;
    private final Consumer<List<String>> auditWriter;

    public CheckoutAuditTasks(Executor executor, Consumer<List<String>> auditWriter) {
        this.executor = executor;
        this.auditWriter = auditWriter;
    }

    public void submitWithLateLookup(WebCheckoutScopes.RequestNotes notes) {
        executor.execute(() -> auditWriter.accept(notes.snapshot())); // Looks up on worker.
    }

    public void submitWithSnapshot(WebCheckoutScopes.RequestNotes notes) {
        List<String> messages = notes.snapshot(); // Resolve before leaving the request.
        executor.execute(() -> auditWriter.accept(messages));
    }
}
```

`submitWithSnapshot` must still be called in the active request. Its benefit is that the task captures the copied list rather than the proxy. An `Executor` decides how the task runs; the bad method may appear to work with a test executor that runs tasks inline. To test the handoff, use an executor that really runs on a different thread and verify the worker sees the captured values. The snapshot fixes request ownership, not task durability: if audit records must survive a process crash, a queued in-memory task is not sufficient.

Session state lasts beyond an individual request. A region code is small; a list that accumulates every checkout warning until the session expires grows with the client’s activity. More sessions mean more retained objects. On multiple application instances, scope alone does not supply shared session storage. If you require session continuity across instances, design for session routing or shared storage and check what that storage can encode. A session-scoped object is not a durable record of a customer’s preferences.

Prototype creation has its own cost. A lookup can involve allocation, dependency resolution, and initialization, not just a `new` instruction. A prototype that opens a connection per call can exhaust connections even though none of its objects are shared. Prefer injecting a shared, thread-safe client or pool into short-lived objects. If a prototype owns a resource, make cleanup explicit, for example by implementing `AutoCloseable` and using try-with-resources at the acquisition site.

**Key points**
- Shared instances require an explicit concurrency strategy for mutable state.
- Resolve web-scoped values on the request thread before submitting independent background work.
- Keep session data small and plan for session storage across application instances.
- Prototype destruction is the owner’s responsibility, not the container’s.

## What Bean Scope Is NOT

```mermaid
flowchart TD
    S["Bean scope"] --> L["Not a startup schedule"]
    S --> T["Not a concurrency guarantee"]
    S --> P["Not a persistence boundary"]
```

1. `Bean scope` answers which lookups share a target and who manages that target’s lifetime.
2. `Not a startup schedule` separates reuse from the eager or lazy decision about first creation.
3. `Not a concurrency guarantee` separates owning an instance from protecting the data it contains.
4. `Not a persistence boundary` separates visibility and lifetime in the container from durable storage and business commit rules.

### Not a startup schedule

A singleton can be created on first use. A prototype can be created during startup as a dependency of an eager singleton. Neither case contradicts its scope. To diagnose an unexpected startup cost, find which bean first required the dependency instead of inferring creation order from `singleton` or `prototype`.

### Not a concurrency guarantee

A singleton can safely serve concurrent requests when it has no mutable per-call state and its shared dependencies support concurrent use. A request-scoped object can still be unsafe if you pass it to two threads. Session scope is especially easy to misread: the same client can issue overlapping requests, and each can reach the same target.

### Not a persistence boundary

A request-scoped bean does not start a database transaction. A session-scoped bean does not commit a customer preference to durable storage. Request completion and session expiration control the lifetime of scoped objects, not the outcome of database writes. If losing the data on session expiration is a bug, store it outside the session.

**Key points**
- Scope does not guarantee first-use creation, serialized calls, or durable state.
- Select a scope for sharing, then handle startup, concurrency, and persistence separately.

## Putting It All Together

Return to the checkout endpoint. Keep the service a singleton. Give each call its own notes. In the example as written, `LocalNotesCheckout` has the fewest dependencies and the clearest lifetime. Use `ProviderNotesCheckout` if the collector needs Spring services, and make the lookup once per operation. Do not keep either collector in a singleton field.

```mermaid
flowchart TD
    A["Locate the owner of the state"] --> B["One checkout: local object or prototype"]
    A --> C["One request: request-scoped target"]
    A --> D["One session: small session state"]
    A --> E["No per-call state: singleton service"]
    B --> V["Verify the sharing boundary"]
    C --> V
    D --> V
    E --> V
```

1. `Locate the owner of the state` names the unit that should see a change: an operation, a request, a session, or the application container.
2. `One checkout: local object or prototype` gives each invocation its own notes. Prefer a local object; use a prototype lookup when Spring must participate in creation.
3. `One request: request-scoped target` lets independently injected components share notes for one HTTP request. Choose it only if request-wide sharing is right: two checkouts handled in the same request would otherwise share the collector.
4. `One session: small session state` keeps an intentionally temporary value, such as the selected region, across requests in that session. Store a durable preference elsewhere.
5. `No per-call state: singleton service` keeps the service and its stable dependencies shared without retaining another customer’s warning list.
6. `Verify the sharing boundary` exercises both reuse and isolation: the same operation sees its own notes, a later checkout starts empty, and a different session does not inherit a region selection.

Start with the sequential regression in `ScopeProbe`: the second checkout must return `[]` after the first produces a warning. That catches the prototype-in-singleton mistake without needing to reproduce a race. Then exercise overlapping checkouts to check for shared mutation. If you adopt web scopes, test two forwarded calls in one request and two distinct requests; for session scope, also test two requests in the same session and one in a separate session. Those cases capture the design more directly than checking which annotation is present.

**Key points**
- Give mutable state to the narrowest owner that actually needs to share it.
- Keep singleton services free of mutable per-operation fields.
- Test both sides of the boundary: intended reuse and intended isolation.
