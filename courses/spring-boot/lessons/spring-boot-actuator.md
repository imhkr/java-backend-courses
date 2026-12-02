# Spring Boot Actuator

At 02:10 a payment worker stops draining its report queue. The pod still answers `/actuator/health` with `{"status":"UP"}`, so Kubernetes keeps sending it traffic. The health endpoint reports the checks it has, and none of them measures whether the worker is keeping up.

The on-call engineer needs two separate answers: should this replica keep accepting work, and which queue is falling behind? The first is a traffic decision. The second is a diagnostic question. Neither requires restarting the process.

The team adds a readiness check for the replica’s local backlog and a management endpoint for inspecting individual queues. Readiness is the signal Kubernetes uses to decide whether a pod should receive Service traffic. The management endpoint gives an operator the queue name, pending count, and paused flag without adding those fields to a customer-facing API.

The team also implements a pause operation, but leaves it unpublished in the normal deployment. The operator can inspect the queue with an `OPS` account; a separate maintenance configuration must explicitly allow mutations before anyone can pause it over HTTP.

**Spring Boot Actuator is Boot’s management interface for publishing operational checks and actions separately from your application’s business API.**

## Custom Endpoints Without a Controller

An Actuator endpoint is a named set of management operations. `@Endpoint` declares the name, `@ReadOperation` declares a read, and `@WriteOperation` declares a mutation. On HTTP, reads use `GET` and writes use `POST`; `@DeleteOperation`, if you need it, uses `DELETE`. A `@Selector` parameter contributes a path segment. The Java method name does not.

Use a servlet application with `spring-boot-starter-webmvc`, `spring-boot-starter-actuator`, and `spring-boot-starter-security`. Keep the application class in `com.example.ops` or a parent package so component scanning finds the service and configuration. Enable Java’s `-parameters` compiler option so Actuator can use operation parameter names such as `name` and `paused` for binding.

Start with the state the endpoint will expose. This example is replica-local: restarting the process resets the map, and pausing a queue here does not pause it on another replica. It models a control flag, not a broker or a running worker.

```java
package com.example.ops;

import java.time.Instant;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import org.springframework.stereotype.Service;

@Service
public class JobQueueService {

    public record QueueStats(
            String name, long pending, long failed, boolean paused, Instant oldestSince) {

        QueueStats withPaused(boolean value) {
            return new QueueStats(name, pending, failed, value, oldestSince);
        }
    }

    private final Map<String, QueueStats> queues = new ConcurrentHashMap<>();

    public JobQueueService() {
        Instant now = Instant.now();
        queues.put("email", new QueueStats("email", 12, 0, false, now.minusSeconds(30)));
        queues.put("report", new QueueStats("report", 340, 7, false, now.minusSeconds(900)));
    }

    public Map<String, QueueStats> snapshot() {
        return Map.copyOf(queues);
    }

    public QueueStats find(String name) {
        return queues.get(name);
    }

    public QueueStats setPaused(String name, boolean paused) {
        return queues.computeIfPresent(name, (key, stats) -> stats.withPaused(paused));
    }
}
```

`ConcurrentHashMap` allows requests to read and update the map concurrently. `computeIfPresent` updates one entry atomically and returns the updated record. That is more precise than updating the entry and then doing a second lookup: a concurrent request could change the entry between those two calls. `snapshot()` returns an immutable copy, not a consistent transaction across all entries.

Declare the endpoint and register it as a bean. `@Endpoint` describes an Actuator endpoint; do not rely on it alone to make the class a component.

```java
package com.example.ops;

import java.util.Comparator;
import java.util.List;

import org.springframework.boot.actuate.endpoint.annotation.Endpoint;
import org.springframework.boot.actuate.endpoint.annotation.ReadOperation;
import org.springframework.boot.actuate.endpoint.annotation.Selector;
import org.springframework.boot.actuate.endpoint.annotation.WriteOperation;
import org.springframework.stereotype.Component;

@Component
@Endpoint(id = "jobqueue")
public class JobQueueEndpoint {

    private final JobQueueService service;

    public JobQueueEndpoint(JobQueueService service) {
        this.service = service;
    }

    @ReadOperation
    public List<JobQueueService.QueueStats> queues() {
        return service.snapshot().values().stream()
                .sorted(Comparator.comparing(JobQueueService.QueueStats::name))
                .toList();
    }

    @ReadOperation
    public JobQueueService.QueueStats queue(@Selector String name) {
        return service.find(name); // No value gives this HTTP read a 404.
    }

    @WriteOperation
    public JobQueueService.QueueStats pause(@Selector String name, boolean paused) {
        return service.setPaused(name, paused);
    }
}
```

The `jobqueue` id gives the endpoint its base path, `/actuator/jobqueue`. The unselected read lists queues at that path. The selected read matches `/actuator/jobqueue/report`, with `report` bound to `name`. If the write is published, a `POST` to the same selected path binds `name` from the path and `paused` from the top-level JSON field in `{"paused":true}`.

Return no value from a read when you want Actuator’s default HTTP `404` behavior. Do not use `Optional.empty()` as a shorthand for that status: an `Optional` is still a returned object. The same rule also explains a limitation of this write example. For an unknown queue it returns no value, which yields `204` for a write rather than `404`. Treat that as a no-op contract; if operators need an explicit missing-queue status, design an HTTP-specific response instead of assuming read and write defaults are identical.

```mermaid
flowchart LR
    A["JobQueueEndpoint"] --> B["queues read"]
    A --> C["queue read"]
    A --> D["pause write"]
    B --> E["GET /actuator/jobqueue"]
    C --> F["GET /actuator/jobqueue/report"]
    D --> G["POST /actuator/jobqueue/report"]
```

1. `JobQueueEndpoint` declares three operations on one bean. Actuator discovers them from their annotations, not from their method names.
2. The `queues read` has no selector, so `GET /actuator/jobqueue` returns a sorted list of queue records.
3. The `queue read` has a selector, so `GET /actuator/jobqueue/report` looks up one queue. An absent record produces `404`.
4. The `pause write` uses the same selector with a different HTTP method. `POST /actuator/jobqueue/report` changes the flag only if that operation is published and the request passes security.

Use a `@RestController` instead when you are building a product API, need a complex request body, or need precise HTTP semantics for every outcome. Actuator’s smaller operation model buys you centralized publication controls. It costs you some of the expressiveness a controller gives you.

**Key points**
- Register the bean explicitly; `@Endpoint` declares its management contract.
- The endpoint id and selectors determine the URL, not the Java method name.
- No return value means `404` for a read and `204` for a write.

## Health That Means Something

A health contributor supplies a named health result. A `HealthIndicator` is a contributor that runs a check and returns a status, optionally with details. A health group selects which contributors to combine for a particular decision. For example, readiness can include a backlog check while liveness, the signal used to decide whether a process should be restarted, does not.

If a dependency is slow, calling it from `health()` makes the probe just as slow. This is the wrong shape for the queue example. It compiles, but there is deliberately no component annotation: do not register it alongside the real indicator.

```java
package com.example.ops;

import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.web.client.RestClient;

public class BlockingBacklogHealthIndicator implements HealthIndicator {

    private final RestClient client;

    public BlockingBacklogHealthIndicator(RestClient client) {
        this.client = client;
    }

    @Override
    public Health health() {
        // Wrong: every probe waits for a remote call on the request thread.
        Long pending = client.get().uri("/pending").retrieve().body(Long.class);
        if (pending == null) {
            return Health.unknown().build();
        }
        return pending > 1_000 ? Health.down().build() : Health.up().build();
    }
}
```

The actual time spent in that call depends on the HTTP client and its configured timeouts. A kubelet deadline limits how long the kubelet waits; it does not reliably cancel work on the server. Under load, new probe requests can arrive while old checks are still waiting on sockets. Moving each call to a virtual thread and timing out the wait still leaves an admission-control problem: a stalled peer can accumulate outstanding calls.

For this replica-local example, read local state directly. The map holds two queues; there is no network request or reason to create a thread. For a large queue inventory, maintain a count when the state changes instead of copying and scanning the inventory on every probe.

```java
package com.example.ops;

import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.stereotype.Component;

@Component("jobBacklog")
public class BacklogHealthIndicator implements HealthIndicator {

    private static final long MAX_PENDING = 1_000;

    private final JobQueueService service;

    public BacklogHealthIndicator(JobQueueService service) {
        this.service = service;
    }

    @Override
    public Health health() {
        // Right: use local state instead of calling a peer for every probe.
        long pending = service.snapshot().values().stream()
                .mapToLong(JobQueueService.QueueStats::pending)
                .sum();
        Health.Builder result = pending > MAX_PENDING ? Health.down() : Health.up();
        return result.withDetail("pending", pending)
                .withDetail("threshold", MAX_PENDING)
                .build();
    }
}
```

The explicit bean name `jobBacklog` is the contributor id used in configuration. Boot also supports the convention of dropping a trailing `HealthIndicator` from an indicator bean name. The example reports `UP` for its seeded total of 352 and `DOWN` above 1,000. The threshold is a policy choice, not a recommended value for a real workload.

```mermaid
flowchart LR
    A["Readiness group"] --> B["readinessState"]
    A --> C["jobBacklog"]
    B --> D["Status aggregator"]
    C --> D
    D --> E["HTTP status mapper"]
```

1. The `Readiness group` selects the contributors relevant to accepting traffic, rather than running every registered health check.
2. `readinessState` reports whether Boot considers the application ready to accept traffic.
3. `jobBacklog` reports `UP` or `DOWN` from the local pending count.
4. The `Status aggregator` combines the two statuses. With the default ordering, `DOWN` takes precedence over `OUT_OF_SERVICE`, and both take precedence over `UP`.
5. The `HTTP status mapper` turns the aggregate into a response status. By default `DOWN` and `OUT_OF_SERVICE` map to `503`; `UP` maps to `200`.

A failed readiness probe removes the pod from normal Service traffic after the configured failure threshold. It does not pause a worker consuming directly from a broker. Use backlog in readiness only when removing incoming traffic gives this replica a chance to recover. If all replicas report the same shared queue depth, the same rule can remove all replicas at once while leaving the backlog untouched. In that case, alert on queue depth and keep readiness tied to what each replica can actually serve.

If you must check a remote system, sample it independently with bounded connect and read times and a limit on concurrent checks. Store the last result with its observation time, then let the indicator read that snapshot. Decide what an absent or stale sample means before deploying it. Keep details limited to useful fields such as count, threshold, and sample age; exception messages may expose connection strings or other internal data.

**Key points**
- A group chooses contributors; an aggregator chooses the group status.
- A fast local check avoids coupling probe latency to a remote dependency.
- Readiness changes Service routing; it does not stop a queue consumer.

## Under the Hood

Two things happen at different times. At startup, Boot discovers endpoint beans and registers HTTP mappings for the operations it chooses to publish. At request time, Spring MVC matches one of those mappings and calls its operation. This split is why removing an endpoint from the exposure list is different from rejecting an authenticated caller.

Start at `@Component` on `JobQueueEndpoint`. During configuration processing, `ClassPathBeanDefinitionScanner` registers its bean definition. A bean definition is a recipe for creating a Spring object; it is not the object itself. The servlet application context already has a `DefaultListableBeanFactory`, created by `GenericApplicationContext` when the context was constructed. When the endpoint bean is needed, the factory uses `AbstractAutowireCapableBeanFactory` to create it and resolves its constructor argument to the `JobQueueService` bean.

`WebEndpointDiscoverer` finds registered `@Endpoint` candidates through the application context. It builds an exposable web endpoint that holds the endpoint ID and its eligible web operations. Each operation has a request predicate and an invoker. The predicate describes the path, HTTP method, and media type conditions for a match. The invoker adapts the operation’s named inputs to its Java method.

```mermaid
flowchart TD
    A["ClassPathBeanDefinitionScanner"] --> B["JobQueueEndpoint bean definition"]
    B --> D["WebEndpointDiscoverer"]
    D -->|Obtain target from bean factory| C["JobQueueEndpoint bean"]
    E["Exposure and access settings"] --> D
    D --> F["Exposable web endpoint with eligible operations"]
    C -->|Target for operation invokers| F
    F --> G["WebMvcEndpointHandlerMapping"]
```

1. `ClassPathBeanDefinitionScanner` finds the type because of `@Component` and registers the `JobQueueEndpoint bean definition`.
2. `WebEndpointDiscoverer` finds candidates from bean registrations. It does not scan the classpath on every request.
3. When discovery needs the target, it obtains the `JobQueueEndpoint bean` from the context. If the bean has not been instantiated, the factory creates it and resolves its constructor dependency.
4. Exposure filters endpoint IDs for HTTP. Access can exclude an endpoint or omit its mutating operations from the web model. For Boot’s conditional endpoint beans, availability can also determine whether a bean is created at all.
5. `WebMvcEndpointHandlerMapping` registers MVC mappings from the exposable endpoint’s operations. A selector such as `name` is represented by a path pattern that can match many concrete values.

A duplicate operation mapping is a startup problem, not a way to overload an endpoint by JSON fields. For example, two `@ReadOperation` methods with no selector on `jobqueue` both describe a `GET` at the same path. Ordinary named inputs do not add a path segment. Use a selector if the operations address different paths, or combine the reads under a single operation if they are different views of the same resource.

Registration precedes traffic. For an embedded Tomcat servlet context, Boot creates the server during `onRefresh()` with its connectors removed. Once non-lazy singleton creation is finished, `WebServerStartStopLifecycle` starts the server during `finishRefresh()`, and the port opens. With a separate management port, the management server has its own context and startup lifecycle. The important ordering is local to that context: its mappings are initialized before it accepts requests.

Now follow an authorized `GET /actuator/jobqueue/report`. Tomcat dispatches to the servlet on a request thread after the security filters have allowed the request. `DispatcherServlet` looks through its handler mappings until one matches. The Actuator MVC mapping uses Spring MVC’s normal request conditions, so a matching path alone is not enough: the HTTP method must also match. It returns a handler for the already-discovered operation.

```mermaid
sequenceDiagram
    participant C as Client
    participant D as DispatcherServlet
    participant M as Actuator mapping
    participant I as Operation invoker
    participant E as JobQueueEndpoint
    C->>D: GET /actuator/jobqueue/report
    D->>M: Find handler for request
    M-->>D: Matched operation handler
    D->>I: Invoke via MVC handler
    I->>E: queue with name report
    E-->>I: QueueStats or no value
    I-->>D: Result for MVC response
    D-->>C: JSON response or 404
```

1. `Client` sends the selected read. After filtering, the servlet container dispatches it to `DispatcherServlet`.
2. `DispatcherServlet` asks `Actuator mapping`, the `WebMvcEndpointHandlerMapping`, for a matching handler.
3. `Actuator mapping` matches the request predicate and returns the `Matched operation handler`. MVC records the extracted path variable for the handler to use.
4. `DispatcherServlet` delegates execution through a handler adapter. The Actuator handler builds named inputs from the path variables and any applicable query or body fields, then calls `Operation invoker`.
5. `Operation invoker` converts inputs to the declared parameter types and invokes `JobQueueEndpoint.queue` reflectively with `report`. Missing required input or a failed conversion produces a bad request rather than a call with a made-up value.
6. `JobQueueEndpoint` returns a `QueueStats` record or no value. The invoker passes that result back through the MVC handler, which applies Actuator’s HTTP response rules.
7. MVC writes the response to `Client`. For a returned record, its Jackson 3 message converter writes JSON using the negotiated content type. For no value on this read, the response is `404`.

There is no worker handoff in this example. Reading the map, sorting the list, and writing the response all take time on the thread servicing the request. Actuator can cache the result of parameterless read operations using `management.endpoint.<id>.cache.time-to-live`. That can help an expensive inventory operation, but it does not cache `queue(name)` by name. A cached `queues()` response can also lag after a pause, so leave caching off if the list is how operators confirm a recent change.

### See It Yourself

Use the configuration in the next section, then set a breakpoint in `AbstractWebMvcEndpointHandlerMapping.initHandlerMethods` before startup to inspect registration. Set a second breakpoint in `JobQueueEndpoint.queue` and send the selected read. The stack shows the servlet dispatch, Actuator’s handler, and the invocation of the endpoint bean on the request thread. These commands prompt for the local `ops` password:

```bash
curl -i --user ops http://localhost:8081/actuator/jobqueue/report
curl -i --user ops http://localhost:8081/actuator/jobqueue/unknown
curl -i http://localhost:8081/actuator/health/readiness
```

With the seeded state, look for `200` on the first read, `404` on the second, and `200` on readiness after startup. Inspect the first response’s `Content-Type` rather than assuming clients will always negotiate `application/json`.

**Key points**
- Bean discovery and HTTP mapping registration happen at startup, before the server accepts traffic.
- MVC matches both the path and the HTTP method; the invoker binds named inputs and calls the bean.
- Slow synchronous operations consume request capacity, and the built-in read cache does not cache selector lookups.

## Exposing Actuator Safely in Production

When an endpoint is unreachable, ask three questions in order. **Access** determines which operations are available. **Exposure** determines whether an available endpoint is published over a particular transport, such as HTTP. **Security** evaluates a request and decides whether its caller may reach the published operation. Adding an id to the web exposure list does not override an access setting of `none`.

Boot exposes only `health` over HTTP by default. The wrong production response to a missing endpoint is to publish everything. For example, this configuration could expose any available web endpoint, including diagnostics you did not intend to operate remotely:

```yaml
management:
  endpoints:
    web:
      exposure:
        include: "*" # Wrong for this service: publishes more than the operator needs.
```

Use a short allowlist and a read-only ceiling instead. In this `application.yml`, only `health` and `jobqueue` opt in to access. In particular, setting an exposure include without the per-endpoint `access` entries would leave both unavailable under `default: none`.

```yaml
management:
  server:
    port: 8081
  endpoints:
    access:
      default: none
      max-permitted: read-only
    web:
      exposure:
        include: health,jobqueue
  endpoint:
    health:
      access: read-only
      show-details: when-authorized
      roles: OPS
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState,jobBacklog
        liveness:
          include: livenessState
    jobqueue:
      access: read-only
spring:
  security:
    user:
      name: ops
      password: "${OPS_PASSWORD}"
      roles:
        - OPS
```

`management.server.port` gives the management server a separate listener and context. Restrict reachability to that listener at the network layer, while making sure the kubelet can reach the probe paths. The `spring.security.user` settings supply a local demonstration account for this standalone app; provide `OPS_PASSWORD` through your environment. Use your production identity provider and protected transport rather than a shared Basic password. HTTP Basic encodes credentials; it does not encrypt them.

Define an ordered chain for the management surface and a fallback for requests it does not match. The example has no business endpoints, so its fallback denies everything. In an existing app, retain the application’s own authorization rules in that chain. When you define a `SecurityFilterChain` bean, do not count on Boot’s default web security chain to cover omissions.

```java
package com.example.ops;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class ActuatorSecurityConfiguration {

    @Bean
    @Order(1)
    SecurityFilterChain actuatorChain(HttpSecurity http) throws Exception {
        http.securityMatcher("/actuator", "/actuator/**")
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers(
                                "/actuator/health/liveness",
                                "/actuator/health/readiness").permitAll()
                        .anyRequest().hasRole("OPS"))
                .httpBasic(Customizer.withDefaults());
        return http.build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain fallbackChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(auth -> auth.anyRequest().denyAll());
        return http.build();
    }
}
```

This chain assumes the default `/actuator` base path. If you change that path, update the matchers and probe URLs together. `hasRole("OPS")` checks for the authority `ROLE_OPS`. The health setting `roles: OPS` governs who can see authorized health details; it does not replace the security rule. The exact probe URLs are anonymous so the kubelet does not need the operator credential.

```mermaid
flowchart TD
    A["Request for an Actuator path on port 8081"] --> B["Actuator security chain"]
    B -->|Exact probe path; all applicable filters pass| F["MVC operation lookup"]
    B -->|Other Actuator path| D["Check OPS role"]
    D -->|Authorization denied| E["401 or 403"]
    D -->|Role allowed; all applicable filters pass| F
    F -->|Matching published operation| G["Invoke operation"]
    F -->|No matching Actuator operation| H["No Actuator invocation"]
```

1. A request for an Actuator path on port `8081` matches the Actuator security chain first.
2. The exact probe paths do not require authentication. A probe still has to pass the applicable filters and match a published health operation in MVC.
3. Other Actuator paths require the `OPS` role. An unauthenticated read receives a `401` challenge; an authenticated caller lacking the role receives `403`.
4. MVC looks up the operation only after the request passes all applicable filters, including CSRF checks where required.
5. A matching published operation is invoked. If no Actuator operation matches, an absent path can yield `404`, and an unsupported method on a mapped path can yield `405`.

There is one more condition for a pause. To publish it, a maintenance deployment must set both `management.endpoints.access.max-permitted` and `management.endpoint.jobqueue.access` to `unrestricted`, while leaving other endpoints at their narrower settings. Changing the ceiling alone does not give `jobqueue` write access. These are startup decisions; do not expect editing a file beside a running process to register a new mapping.

The security example intentionally keeps cross-site request forgery protection, or CSRF protection, enabled. It prevents another site from causing a browser to submit a mutation using credentials the browser already holds. An authenticated `curl -X POST` without a CSRF token can therefore receive `403` before MVC checks whether the write mapping exists. For an actual maintenance workflow, choose and test either a client that obtains and sends a CSRF token or a separate machine-only security design that does not rely on browser credentials. Do not disable CSRF globally to make a demo command pass.

**Key points**
- An endpoint needs access, exposure, and request authorization; none grants the others.
- Use an explicit endpoint allowlist and keep a read-only ceiling in steady state.
- A `403` on a write does not prove that the write mapping is absent.
- A separate management port isolates the listener; restrict reachability separately.

## What Actuator Is NOT

The question to ask before adding an operation is what decision someone will make from the answer. Different decisions need different evidence.

```mermaid
flowchart LR
    A["Operational question"] -->|Current replica state| B["Actuator endpoint"]
    A -->|Change over time| C["Metrics"]
    A -->|A particular failure| D["Logs or traces"]
    B --> E["Exposure and authorization"]
```

1. An `Operational question` about `Current replica state`, such as whether the report queue is paused, fits an `Actuator endpoint`.
2. A question about `Change over time`, such as whether failures have increased over an hour, needs `Metrics`, recorded measurements that can be queried across time.
3. A question about `A particular failure` needs `Logs or traces`: individual event records or the path of a request through participating services.
4. An `Actuator endpoint` still needs `Exposure and authorization`. A useful answer does not make its data suitable for every caller.

### Not a metrics or tracing system

A queue record tells you what one replica reports now. It cannot tell you whether the count has risen for 20 minutes or whether another service caused the increase. Use a Micrometer meter for measurements over time and traces for individual request paths. Actuator can expose data produced by other instrumentation, but a management operation is not a substitute for collecting it.

### Not a replacement for logs

A health result tells you what a check decided. It should not carry request payloads, stack traces, or a history of failed jobs. Keep those records in the appropriate log system, with identifiers that let the on-call engineer find the relevant events. Give the health result enough context to explain the decision: `pending` and `threshold` suffice for this check.

### Not a security boundary by itself

An exposure list removes routes; it does not authenticate callers to routes that remain. Even a read-only endpoint may reveal configuration names, thread activity, or credentials in a memory dump. Leave endpoints such as `env` and `heapdump` off the allowlist unless you have a specific operating need and a controlled way to reach them.

**Key points**
- Use Actuator for current management state and actions, not historical analysis.
- Health details explain a decision; logs preserve the evidence.
- Read-only access protects against mutations, not disclosure.

## Putting It All Together

At 02:10, the kubelet and the on-call engineer now have different paths. If this replica’s local backlog exceeds 1,000, its readiness group returns `503`. After enough failed probes, Kubernetes stops sending it normal Service traffic. The engineer can still reach the restricted management listener and inspect `report`. Neither action pauses a broker consumer, and the steady-state deployment publishes no pause operation.

```mermaid
flowchart LR
    A["Kubelet"] --> B["Readiness probe"]
    B --> C["Service routing decision"]
    D["Operator"] --> E["Authenticated jobqueue read"]
    E --> F["Per-queue state"]
    D --> G["Pause request in steady state"]
    G --> H["No write operation published"]
```

1. `Kubelet` sends the `Readiness probe` to the configured management URL. Its result informs the `Service routing decision` after the configured probe thresholds are met.
2. `Operator` makes an `Authenticated jobqueue read` against the restricted listener. The response contains `Per-queue state` from the replica that handled the request.
3. `Operator` cannot use a `Pause request in steady state` to change that state. There is `No write operation published`, regardless of whether the caller has the `OPS` role.

Rehearse those paths separately. With the read-only configuration, inspect the registered operations at startup and verify that the selector read is present and the write is absent. Check that an anonymous queue read is challenged and an anonymous readiness check succeeds once the process is ready. In a lower environment, run the demo with its seeded total of 352, then rerun it with a seeded total above 1,000. After startup, verify that the first run reports readiness `UP`, the second reports readiness `DOWN`, and liveness stays `UP` in both.

If pause is part of your incident procedure, rehearse the maintenance configuration and its complete security flow in that lower environment. Verify the flag with a follow-up read, and verify that a real worker honors it before treating it as a control. The example stores the flag but has no worker to consume it. Restore the read-only configuration and confirm that the operation is no longer published.

**Key points**
- Readiness answers whether a replica should receive Service traffic; a queue read explains its local state.
- Publishing a maintenance write and authorizing its caller are separate decisions.
- Rehearse the observable effect of an operation, not just its HTTP response.
