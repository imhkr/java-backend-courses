# SecurityContext and the Principal

Alice opens the order page and sees order `A-105`. Bob opens the same page and sees `B-240`. The page looks right, but the endpoint gets the customer name from the URL: `GET /orders?customer=bob`. What happens if Bob changes `bob` to `alice`?

The server already checked Bob’s password before it let his request reach the endpoint. The problem is that the endpoint ignores the result of that check. It uses a customer name Bob can change instead of the identity Spring Security verified.

Change the endpoint to read the verified identity. Bob can still send `?customer=alice`, but the server looks up Bob’s orders. Alice uses the same endpoint and sees hers. Neither caller needs to tell the endpoint who they are.

The verified caller is the *principal*. Your controller can receive the principal directly, or it can receive an `Authentication` object that carries the principal along with other facts about the caller. Neither approach requires the controller to check a password.

**A `SecurityContext` holds the current `Authentication`, which tells your code who the principal is and what authorities Spring Security granted that caller.**

## From Credentials to Caller Identity

A credential is proof a caller presents, such as a password. The principal is the identity that proof is meant to establish. “I’m Bob” names a principal; Bob’s password helps prove the claim. An application can receive a name without receiving any proof at all, which is why a name in a query parameter cannot establish identity.

Spring Security represents the proof being checked and the result of a successful check with the same interface: `Authentication`. You’ll see one instance carrying a claim on the way into the check and another carrying the verified identity on the way out. In application code, you normally consume the result. You don’t build it from the request yourself.

A granted authority is a permission label attached to an authenticated caller. For example, the demo users both have the label `orders:read`. The label doesn’t decide anything on its own: a rule must check it. It also doesn’t say *whose* orders a caller may read.

```mermaid
flowchart LR
    Request["Request credentials"] --> Check["Credential check"]
    Check --> Result["Verified Authentication"]
    Result --> Context["SecurityContext"]
    Context --> Holder["SecurityContextHolder"]
    Holder --> Handler["Order handler"]
```
1. **Request credentials** go to the **Credential check**. In this lesson, the caller sends a username and password, and Spring Security verifies them before invoking the endpoint.
2. The **Credential check** produces a **Verified Authentication** on success. It identifies the caller and carries the authorities assigned to that caller.
3. Spring Security places **Verified Authentication** in the **SecurityContext**. The context is the container; the authentication is the record inside it.
4. **SecurityContextHolder** makes that **SecurityContext** available to code running on the current thread. An execution thread is what runs the request code; it is not a user account or a login session.
5. The **Order handler** uses the identity made available through **SecurityContextHolder**. Spring MVC can supply it as a method argument, so the handler doesn’t have to call the holder itself.

In this example, `authentication.getName()` returns `alice` or `bob`. `authentication.getPrincipal()` returns the principal object, which implements `UserDetails`, Spring Security’s interface for username-and-password account data. The name is convenient for selecting one of two demo customers. The object is useful when you need a particular signed-in user attribute and know what principal type your authentication mechanism supplies.

Don’t assume that `getPrincipal()` always returns a `UserDetails`. A different authentication mechanism can supply a different type. Likewise, don’t assume that `getName()` is a suitable long-term key in your database. If a username can change, map the verified identity to an immutable account ID before looking up customer data.

**Key points**
- Credentials prove a claim; the principal is the identity the claim is about.
- `Authentication` carries the principal and authorities; `SecurityContext` holds the current `Authentication`.
- Use the verified caller, not a request-supplied customer name, to select that caller’s data.

## Reading the Principal in Java

Build a small Spring Boot application with two endpoints. `GET /me` lets you inspect the current caller. `GET /orders` uses the current caller to select order history. Both require authentication, and neither takes the caller’s identity from the URL.

```mermaid
flowchart LR
    Caller["Verified Authentication"] --> Me["/me"]
    Me --> View["Caller view"]
    Caller --> Orders["/orders"]
    Orders --> History["OrderHistory"]
```
1. **Verified Authentication** is the common source of caller identity for both endpoints. The endpoints make different uses of the same authentication result.
2. **`/me`** reads **Verified Authentication** and returns a **Caller view** containing the caller’s username and authority labels. It doesn’t return the full principal or the authentication object.
3. **`/orders`** reads **Verified Authentication** and passes its caller name to **OrderHistory**. The store selects orders by that name, whether or not the request includes a `customer` parameter.

### Configure the Demo

Use this `pom.xml` for the demo module. Put each public Java type in a file named after that type under `src/main/java/com/example/orders/`.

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
    <artifactId>caller-orders</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-security</artifactId>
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

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

The app uses HTTP Basic, which sends a username and password with the request. It uses *stateless* security: Spring Security doesn’t use an HTTP session to carry the identity from one request to the next. A `SecurityContextRepository` controls where a context is loaded from and saved to. This demo uses a request attribute, a named value attached to the current servlet request, so the saved context is available only within that request.

```java
package com.example.orders;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.context.RequestAttributeSecurityContextRepository;

@Configuration(proxyBeanMethods = false)
public class OrdersSecurityConfiguration {

    @Bean
    SecurityFilterChain ordersSecurity(HttpSecurity http) throws Exception {
        var requestContexts = new RequestAttributeSecurityContextRepository();

        return http
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .securityContext(context ->
                        context.securityContextRepository(requestContexts))
                .httpBasic(basic ->
                        basic.securityContextRepository(requestContexts)) // Save to the request only.
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    UserDetailsService demoUsers(PasswordEncoder passwords) {
        var alice = User.withUsername("alice")
                .password(passwords.encode("alice-demo-password"))
                .authorities("orders:read")
                .build();
        var bob = User.withUsername("bob")
                .password(passwords.encode("bob-demo-password"))
                .authorities("orders:read")
                .build();
        return new InMemoryUserDetailsManager(alice, bob);
    }
}
```

`UserDetailsService` loads account data by username. The in-memory implementation is enough here because the point is what happens *after* the caller’s password has been checked. The demo passwords are for local use only. The route rule checks whether the caller is authenticated; it does not check `orders:read`. That label is included so you can see the difference between an identity and an authority.

### Read the Caller in a Controller

`@AuthenticationPrincipal` tells Spring MVC to supply the principal inside the authentication. Request an `Authentication` parameter instead when you need the name, authorities, or other facts about the authentication itself. `/me` takes both arguments so you can compare them; a normal endpoint usually needs only one.

```java
package com.example.orders;

import java.util.List;

import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CallerController {

    @GetMapping("/me")
    public CallerView me(
            @AuthenticationPrincipal(errorOnInvalidType = true) UserDetails principal,
            Authentication authentication) {
        var authorities = authentication.getAuthorities().stream()
                .map(GrantedAuthority::getAuthority)
                .sorted()
                .toList();
        return new CallerView(principal.getUsername(), authorities);
    }

    public record CallerView(String username, List<String> authorities) {
    }
}
```

The typed principal works here because this route requires a signed-in caller and the configured username-and-password mechanism supplies a `UserDetails`. By default, the annotation’s resolver returns `null` if the principal has the wrong type. `errorOnInvalidType = true` turns a type mismatch into an exception instead of letting it pass unnoticed. It does not make a missing principal appear. If you later make `/me` public or change how users authenticate, revisit that parameter.

### Select Orders by the Verified Caller

The order store is a fixed map so you can tell at a glance which customer owns each order. The security decision is in what the controller passes to the store.

```java
package com.example.orders;

import java.util.List;
import java.util.Map;

import org.springframework.stereotype.Service;

@Service
public class OrderHistory {

    private final Map<String, List<String>> ordersByCustomer = Map.of(
            "alice", List.of("A-105"),
            "bob", List.of("B-240"));

    public List<String> forCustomer(String customer) {
        return ordersByCustomer.getOrDefault(customer, List.of());
    }
}
```

This first version compiles but is intentionally not registered as a controller. It shows the mistake: even after Spring Security verifies Bob, the code lets a request parameter select Alice.

```java
package com.example.orders;

import java.util.List;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;

public class UnsafeOrdersExample {

    private final OrderHistory history;

    public UnsafeOrdersExample(OrderHistory history) {
        this.history = history;
    }

    @GetMapping("/orders")
    public List<String> orders(@RequestParam("customer") String customer) {
        return history.forCustomer(customer); // Wrong: the caller chooses the account.
    }
}
```

Register this version instead. It still reads a string from somewhere, but who controls that string is different: Spring Security assigns the name after verifying credentials.

```java
package com.example.orders;

import java.util.List;

import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrdersController {

    private final OrderHistory history;

    public OrdersController(OrderHistory history) {
        this.history = history;
    }

    @GetMapping("/orders")
    public List<String> orders(Authentication authentication) {
        return history.forCustomer(authentication.getName()); // Use the verified caller.
    }
}
```

**Key points**
- Use `@AuthenticationPrincipal` for the principal object and an `Authentication` parameter when you need the full authentication result.
- Match a typed principal parameter to what your configured authentication mechanism actually supplies.
- For a self-service endpoint, make the verified caller the input to the data lookup.

## Under the Hood

At startup, `http.build()` produces a `DefaultSecurityFilterChain`: a request matcher and an ordered list of servlet filters. A filter can inspect a request, stop it, or pass it to the next filter. In the servlet container, `DelegatingFilterProxy` delegates to Spring Security’s `FilterChainProxy`, which selects the first matching security chain for each request. Your `OrdersController` is a separate Spring bean; it is not responsible for starting authentication.

The chain and its collaborators are built once at startup. A `SecurityContext` and a successful `Authentication` are not built once for the application. They belong to the execution that needs them. In this demo, each fresh HTTP request must supply valid Basic credentials to reach a protected controller; it cannot reuse authentication from an earlier request.

The diagram follows a successful `GET /orders` from Bob. The servlet container runs this synchronous path on one request thread. The diagram groups intermediate filters into the arrow leading to MVC; they still run before the controller.

```mermaid
sequenceDiagram
    participant Chain as FilterChainProxy
    participant Ctx as ContextFilter
    participant Basic as BasicFilter
    participant Mgr as ProviderManager
    participant App as MVC
    Chain->>Ctx: Enter selected chain
    Ctx->>Ctx: Install deferred context
    Ctx->>Basic: Continue filter chain
    Basic->>Mgr: Authenticate token
    Mgr-->>Basic: Return verified token
    Basic->>Basic: Set and save context
    Basic->>App: Continue through access checks
    App-->>Basic: Return from servlet
    Basic-->>Ctx: Unwind filter chain
    Ctx->>Ctx: Clear thread local
```
1. **FilterChainProxy** selects the matching chain and passes control down to **ContextFilter**, the `SecurityContextHolderFilter`. This puts context setup before any filter that might need to read or replace the current identity.
2. **ContextFilter** calls `loadDeferredContext` on the repository and installs the returned supplier through the `SecurityContextHolderStrategy`. A supplier is a function that provides a value when called. The default strategy, `ThreadLocalSecurityContextHolderStrategy`, stores the supplier in a `ThreadLocal`, whose value is separate for each thread. This lets the repository look for a saved context only when it is needed.
3. **ContextFilter** continues the chain to **BasicFilter**, the `BasicAuthenticationFilter`. Its `BasicAuthenticationConverter` reads the Basic authorization header and creates an unauthenticated `UsernamePasswordAuthenticationToken`. That token carries Bob’s claim and password, not a verified identity. On this fresh request, there is no previously authenticated caller.
4. **BasicFilter** calls `authenticate` on its `AuthenticationManager`. The manager, **ProviderManager**, routes the token to a provider that can handle it, delegating to a parent manager if necessary. For this username-and-password setup, `DaoAuthenticationProvider` loads Bob via `UserDetailsService` and checks the presented password via `PasswordEncoder.matches`.
5. **ProviderManager** returns a verified token to **BasicFilter**. The token contains Bob’s principal and granted authorities. By default, the manager erases credentials from successful results that support credential erasure; a downstream controller does not need Bob’s password.
6. **BasicFilter** creates an empty context, sets the verified authentication on it, and installs it through the holder strategy. It also calls `saveContext` on the configured repository. Installing the context makes it visible on the current thread; saving it makes it available from the configured storage location. Here that location is an attribute on this same request, not an HTTP session.
7. **BasicFilter** continues through the remaining filters before **MVC** runs. Among them, `SecurityContextHolderAwareRequestFilter` wraps the servlet request so `getUserPrincipal()` can read the current authenticated caller. `AuthorizationFilter` checks the configured access rule. Only after the request passes that check does `DispatcherServlet` dispatch to the controller.
8. **MVC** resolves the controller arguments, calls the handler, writes the response, and returns control through the filter chain to **BasicFilter**. An unannotated `Authentication` argument uses the servlet request principal: the wrapper returns the `Authentication` itself, which implements `java.security.Principal`. For `@AuthenticationPrincipal`, Spring Security’s `AuthenticationPrincipalArgumentResolver` instead reads `getPrincipal()` from the current `Authentication`.
9. **BasicFilter** returns and the chain unwinds back to **ContextFilter**. The controller has finished using Bob’s identity. Returning from the controller does not trigger another repository save by `SecurityContextHolderFilter`.
10. **ContextFilter** calls `clearContext()` in a `finally` block. The default strategy removes the current thread’s holder entry, even if downstream code threw an exception. The container can now reuse the thread without leaving Bob’s identity installed for the next request.

There are two different paths to a `401` in this demo. If a request supplies an incorrect password, `BasicAuthenticationFilter` handles the authentication failure and invokes the mechanism that starts an authentication challenge, called an `AuthenticationEntryPoint`. If a request supplies no credentials, the Basic filter continues. `AnonymousAuthenticationFilter` makes an anonymous authentication available when there is no caller. The access rule rejects that caller, and `ExceptionTranslationFilter` starts the challenge. Neither path invokes `OrdersController`.

Notice the two separate storage locations. The holder’s thread-local entry makes the context easy to find during execution. The repository’s request attribute allows it to be recovered within the same request if needed. Neither location carries Bob’s identity into his next HTTP request. In a session-based design, the repository may have a longer lifetime; the thread-local entry still must be removed when request processing finishes.

### See It Yourself

Add this to `src/main/resources/application.yml` locally to see which filters the selected chain invokes:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Send `GET /me` once with valid credentials and once without. To inspect the state, set breakpoints in `BasicAuthenticationFilter.doFilterInternal`, `AuthenticationPrincipalArgumentResolver.resolveArgument`, and `ThreadLocalSecurityContextHolderStrategy.clearContext`. On the successful request, watch the principal change from a username claim in the incoming token to a `UserDetails` in the successful token. On the request without credentials, the argument resolver is never reached because the route rejects anonymous access. Use demo users when debugging; there is no reason to inspect or capture a real password.

**Key points**
- The filter chain is built at startup; the caller identity is established while processing a request.
- The holder makes the context available during execution; the repository defines where it can be recovered.
- Access rules run before MVC, and the context filter clears thread-local state as the chain unwinds.

## Keeping Identity Safe in Production

The default holder works well while the request stays on one thread. It does not follow work submitted to an executor, which is an object that schedules tasks to run. For example, a controller might submit an order-view event to a pool of worker threads and return the response before a worker starts. Calling `SecurityContextHolder` on that worker is not the same as calling it on the request thread.

```mermaid
flowchart TD
    Request["Request thread"] --> Plain["Plain pool submission"]
    Request --> Wrapped["Wrapped pool submission"]
    Plain --> Missing["No caller installed"]
    Wrapped --> Install["Install captured context"]
    Install --> Work["Run identity-aware task"]
    Work --> Cleanup["Restore previous context"]
```
1. The **Request thread** has the caller’s context while it handles the request. When it schedules work, it can make a **Plain pool submission** or a **Wrapped pool submission**.
2. A **Plain pool submission** hands the task to an executor without carrying the request’s identity. **No caller installed** means the application has not provided the worker with the submitting caller’s context. The task must not expect to find it there.
3. A **Wrapped pool submission** captures the submitting thread’s context when work is submitted. **Install captured context** places that context on the worker for the duration of the task.
4. **Run identity-aware task** can now call code that reads the holder. **Restore previous context** cleans up in `finally`: if the worker’s previous context equals an empty context, the wrapper clears the holder; otherwise, it restores the previous context. This also happens when the task throws.

### Pass Identity Explicitly When That Is All You Need

The following methods are alternatives, not steps in the same workflow. The constructor takes an application-managed executor. If a worker only needs a few fields to describe what happened, capture those fields on the request thread and pass them as data. Wrap the executor when existing worker code actually needs to consult Spring Security’s holder.

```java
package com.example.orders;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

import org.springframework.security.authentication.AuthenticationTrustResolver;
import org.springframework.security.authentication.AuthenticationTrustResolverImpl;
import org.springframework.security.concurrent.DelegatingSecurityContextExecutor;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;

public final class OrderViewWork {

    private static final AuthenticationTrustResolver TRUST =
            new AuthenticationTrustResolverImpl();

    private final Executor workerPool;
    private final Executor contextAwarePool;

    public OrderViewWork(Executor workerPool) {
        this.workerPool = workerPool;
        this.contextAwarePool = new DelegatingSecurityContextExecutor(workerPool);
    }

    public CompletableFuture<String> callerFromPlainPool() {
        return CompletableFuture.supplyAsync(
                OrderViewWork::requireCallerName, workerPool); // Wrong: no caller is carried.
    }

    public CompletableFuture<String> callerFromContextAwarePool() {
        return CompletableFuture.supplyAsync(
                OrderViewWork::requireCallerName, contextAwarePool); // Install and restore.
    }

    public CompletableFuture<OrderView> describeView(Authentication caller, String orderId) {
        var event = new OrderView(caller.getName(), orderId); // Capture only the needed data.
        return CompletableFuture.supplyAsync(() -> event, workerPool);
    }

    private static String requireCallerName() {
        var authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null || !authentication.isAuthenticated()
                || TRUST.isAnonymous(authentication)) {
            throw new IllegalStateException("No signed-in caller on this thread");
        }
        return authentication.getName();
    }

    public record OrderView(String customer, String orderId) {
    }
}
```

`describeView` illustrates the data you would pass to a worker. It doesn’t write an audit record, and constructing the record alone doesn’t need an executor. In a real task, the worker would use that record for work such as sending an event. Because the record contains just two immutable strings, the worker doesn’t need access to the request or its authentication.

`DelegatingSecurityContextExecutor` captures a context reference, not a deep copy of the caller’s identity and permissions. Don’t mutate a captured context from parallel tasks. Don’t turn on inheritable thread-local storage to fix pooled work, either: pool threads are reused, not created for each submission. Inheriting a value when a thread is created cannot tell that thread who submitted its current task.

### Keep the Lifetime Short

A delayed task is not a continuation of the user’s authority forever. If Bob submits an order export and his account loses access before the export runs, a captured context is not evidence that he still has permission. Store the initiating account ID to record who requested the work. If execution requires current permission, recheck it when the worker runs.

Under load, a slow worker can let queued tasks accumulate. If every queued task holds a captured context, the queue also retains the associated principal and authorities after the request has ended. Prefer a few immutable identifiers when they suffice. Bound the queue and decide how the application responds when it fills rather than letting work and retained data grow without limit.

There is also a cost before any work reaches a controller. This demo checks a password on every authenticated request. Password hashing is deliberately expensive, so bursts of requests can consume CPU even when the order lookup is cheap. HTTP Basic is useful here because the credential check is easy to observe. Don’t choose this design for a high-volume system without accounting for repeated password verification, and never send real Basic credentials over plain HTTP.

**Key points**
- A normal executor does not carry the submitting thread’s security context.
- Pass immutable caller data when that is enough; wrap the executor only when the task needs the context.
- Captured identity is neither proof of current permission nor a reason to keep whole contexts in a long queue.

## What SecurityContext Is NOT

Three questions sound similar but belong to different parts of the system: Where can identity be recovered? Who is calling now? Can that caller access this order?

```mermaid
flowchart LR
    Repo["Context repository"] --> Context["SecurityContext"]
    Context --> Caller["Caller identity"]
    Caller --> Rule["Order ownership check"]
    Owner["Stored order owner"] --> Rule
```
1. The **Context repository** supplies the **SecurityContext** if a saved one can be recovered for this request. If there is none, the request starts without a verified caller.
2. **SecurityContext** carries the authentication from which the application obtains **Caller identity**. An anonymous marker does not establish a signed-in customer.
3. The **Order ownership check** needs **Caller identity** and the **Stored order owner**. The first comes from authentication; the second comes from application data. Neither can stand in for the other.

### Not a Login Session

An HTTP session is server-side state that can be associated with more than one request. `SecurityContext` does not specify that lifetime. An `HttpSessionSecurityContextRepository` can make a saved context available on later requests; the request-attribute repository in the demo cannot. Setting a value in `SecurityContextHolder` is not a substitute for saving through the appropriate repository. Likewise, clearing the holder at the end of a request does not invalidate a session or delete its saved context.

### Not Proof That a User Signed In

A context can exist with no authentication. On a public route, it can also contain an `AnonymousAuthenticationToken`, a marker that represents the absence of a signed-in caller. That marker can report `isAuthenticated() == true`. This is why the worker helper checks for a missing authentication and rules out anonymous authentication, rather than treating the boolean as proof of sign-in. In a controller like `OrdersController`, the route rule already rejects anonymous callers; don’t duplicate it in every method.

### Not Permission to Read Any Order

Bob’s verified identity lets you answer “Who asked?” It does not settle “May he read `A-105`?” Both demo users have `orders:read`, yet neither is entitled to the other’s orders. `/orders` enforces the self-service boundary by selecting only the caller’s orders. If you add an endpoint that accepts a single order ID, look up the order within that caller’s account or check its stored owner before returning it.

**Key points**
- A context is not a session; the repository determines whether and where it can be recovered.
- A non-null authentication, or even `isAuthenticated()` alone, is not proof of a signed-in customer.
- Verified identity is an input to an ownership decision, not a replacement for it.

## Putting It All Together

Start the demo with `mvn spring-boot:run`. In another terminal, make the same kind of request a browser would make when it knows the desired page but should not get to decide the customer’s identity. The examples use literal passwords because the accounts are local fixtures.

```mermaid
flowchart TD
    Call["Call /orders"] --> Check{"Credentials accepted"}
    Check -->|No| Denied["401 response"]
    Check -->|Yes| Caller["Read verified caller"]
    Caller --> Lookup["Look up caller orders"]
    Lookup --> Response["200 with caller orders"]
```
1. **Call `/orders`** enters the filter chain. **Credentials accepted** asks whether the request established a verified identity under this demo’s Basic authentication setup.
2. On **No**, Spring Security sends a **401 response**. Missing or invalid credentials do not reach the order lookup.
3. On **Yes**, the controller can **Read verified caller** from its `Authentication` argument. A query parameter does not change that caller.
4. **Look up caller orders** uses the verified name as the map key. The **200 with caller orders** contains only what the store associates with that key.

```bash
curl -i http://localhost:8080/me

curl -sS -u alice:alice-demo-password \
  http://localhost:8080/me

curl -sS -u alice:alice-demo-password \
  http://localhost:8080/orders

curl -sS -u bob:bob-demo-password \
  'http://localhost:8080/orders?customer=alice'

curl -i http://localhost:8080/orders
```

The first request returns `401`. Alice’s `/me` response identifies `alice` and lists `orders:read`; her `/orders` response is `["A-105"]`. Bob’s request includes Alice’s name in the query string but returns `["B-240"]`. The final request returns `401` again because it sends no credentials. Bob’s successful request did not sign in the next request or leave Bob installed on a reusable server thread.

When reviewing a controller, follow the identity to the lookup. Ask where the account key came from, how long the authentication is available, and where ownership is enforced. Here the answers are visible on a few lines: Spring Security verifies the caller, MVC supplies the result, and the order store receives the verified name.

**Key points**
- `/me` shows the verified caller; `/orders` puts that identity to work.
- A caller-controlled name must never override the verified identity on a self-service route.
- Trace the identity from verification through data lookup, and check what happens when the next request supplies no credentials.
