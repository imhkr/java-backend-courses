# Refreshing Configuration at Runtime

At 10:15, the checkout team needs to give its shipping provider more time to return a quote. The provider has asked the team to move its deadline from 800 milliseconds to 1.2 seconds during a maintenance window. The checkout service reads the deadline from a central configuration repository, so an engineer changes one line and merges it.

At 10:20, requests still time out after 800 milliseconds. The configuration server can serve the new value, but the four running checkout instances loaded their settings at startup. A commit changes what the server can serve. It does not reach into a running Java object and change a field.

The team could restart all four instances. Instead, it wants to tell one instance to reread its settings, check that the quote client really uses the new deadline, and then update the other three. Requests already in progress should keep the deadline they started with.

Spring Cloud can do this, but only if you decide what changes and when. Updating the list of configuration values that Spring consults is one step. Replacing the Java object that captured those values is another. Neither step coordinates a fleet for you.

**Runtime configuration refresh is an explicit operation that reloads configuration in a running application and makes selected components use the new values without restarting the process.**

## From a Commit to a Running Instance

A *property source* is a named collection of configuration values, such as the values in a YAML file or in a Config Server response. The Spring `Environment` provides an ordered view of those sources. When code asks for `checkout.quote.timeout`, Spring resolves the key according to that order. An override with higher precedence can still win after the remote value changes.

The Config Client is the part of Spring Cloud that reads configuration from Config Server. At startup, a `configserver:` import tells Spring Boot to fetch the application's remote settings. That import is not a subscription. It does not poll Git or open a connection that delivers later commits.

An *Actuator endpoint* is a management operation exposed by a running application. For this lesson, `POST /actuator/refresh` asks the receiving checkout instance to reload its configuration. It does not ask its peers to do anything. With four replicas behind a load balancer, one successful POST means one replica handled the request, not four.

```mermaid
flowchart LR
    Git["Configuration repository"] --> Server["Config Server"]
    Ops["Operator"] --> Refresh["Refresh endpoint"]
    Refresh --> Client["Checkout A"]
    Client --> Server
    Server --> Client
    Client --> Rule["New quote settings"]
```

1. The **Configuration repository** supplies the stored values to **Config Server**. A commit makes a new value available to the server; it does not notify the checkout application.
2. The **Operator** sends a POST to the **Refresh endpoint** on a specific checkout instance, after confirming the server can serve the intended value.
3. The **Refresh endpoint** starts a local refresh on **Checkout A**. It does not send a command to the other replicas.
4. **Checkout A** contacts **Config Server** through the Config Client to reread its remote sources.
5. **Config Server** returns the configuration for Checkout A's application, profile, and label. A profile selects environment-specific settings; a label selects a server-side configuration version, such as a Git branch.
6. **Checkout A** can now create **New quote settings** from the new effective property values when the application next needs them.

Not everything that came from configuration should change at runtime. A quote deadline is a good candidate if it applies to a bounded operation and has a safe range. Changing the database URL, main HTTP port, or the set of beans registered at startup is a different problem. Those values help construct infrastructure with its own lifecycle. Prefer a deployment for them unless you have designed and tested a specific transition.

For the checkout service, the reloadable unit is an immutable *snapshot*: the deadline and its revision label, captured together in one object. The revision is an application-defined name for the settings, not the repository commit hash. Giving each intended change a different revision lets an operator verify what a consumer actually sees without publishing the contents of the entire environment.

**Key points**
- A configuration commit changes what Config Server can serve, not what a running bean uses.
- `POST /actuator/refresh` acts on the instance that receives it.
- The effective value depends on property-source precedence, even after a successful reload.

## Build a Refreshable Quote Deadline

Use a Java 25 application with Spring Boot 4.2.0 and import the `org.springframework.cloud:spring-cloud-dependencies` bill of materials at version `2026.0.0`. Add `spring-boot-starter-webmvc`, `spring-boot-starter-actuator`, and `spring-cloud-starter-config`. The bill of materials supplies consistent dependency versions for the Spring Cloud modules.

This setup binds the HTTP listener to loopback for a local exercise. Both the quote example and the management endpoint are local-only. Do not copy this exposure into a shared deployment without an access-control design.

Save this as the checkout application's `application.yml`:

```yaml
spring:
  application:
    name: checkout
  config:
    import: "configserver:http://localhost:8888"

server:
  address: 127.0.0.1

management:
  endpoints:
    web:
      exposure:
        include: "health,refresh" # Expose the refresh operation for this local exercise.
```

There is no `optional:` prefix on the import. This example treats remote config as required: it should fail startup rather than quietly run with missing settings if Config Server cannot be reached. In the configuration repository served by Config Server, put the following in `checkout.yml` and commit it:

```yaml
checkout:
  quote:
    timeout: 800ms
    revision: quote-001
```

The application entry point enables component scanning in `com.example.checkout`. Put each public type in its own source file in that package.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(CheckoutApplication.class, arguments);
    }
}
```

Start with the mistake that causes the original incident. `@Value` injects a resolved property into a bean when Spring constructs it. This bean is a *singleton*: the application context normally creates one instance and reuses it. The constructor stores a duration in a field, not a live reference to the property.

```java
package com.example.checkout;

import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.convert.DurationStyle;
import org.springframework.stereotype.Component;

@Component
public class StartupQuoteTimeout {

    private final Duration timeout;

    public StartupQuoteTimeout(@Value("${checkout.quote.timeout}") String timeout) {
        this.timeout = DurationStyle.detectAndParse(timeout); // Captured once at construction.
    }

    public Duration timeout() {
        return timeout;
    }
}
```

Keep that class for comparison in the exercise. For the working version, make the settings holder a *refresh-scoped bean*. A scope defines when Spring creates, reuses, or discards a bean instance. `@RefreshScope` gives callers a stable *proxy*, an object that forwards method calls to a target Spring can replace. The target stores an immutable record. Validate the range at the point where the record is built so an invalid deadline cannot become a usable snapshot.

```java
package com.example.checkout;

import java.time.Duration;

public record QuoteSettings(Duration timeout, String revision) {

    public QuoteSettings {
        if (timeout == null
                || timeout.compareTo(Duration.ofMillis(100)) < 0
                || timeout.compareTo(Duration.ofSeconds(2)) > 0) {
            throw new IllegalArgumentException("Quote timeout must be between 100ms and 2s");
        }
        if (revision == null || revision.isBlank()) {
            throw new IllegalArgumentException("Quote revision must not be blank");
        }
    }
}
```

Declare the scope on the bean whose target needs to be replaced. `Environment#getRequiredProperty` reads the current effective value at target creation. Keep the target class and the intercepted method non-final: the default proxy for `@RefreshScope` is class-based. The record can be final because Spring does not proxy it.

```java
package com.example.checkout;

import org.springframework.boot.convert.DurationStyle;
import org.springframework.cloud.context.config.annotation.RefreshScope;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;

@Configuration(proxyBeanMethods = false)
public class QuoteConfiguration {

    @Bean
    @RefreshScope // Keep the proxy and replace its target on demand.
    public RefreshableQuoteSettings quoteSettings(Environment environment) {
        var timeout = DurationStyle.detectAndParse(
                environment.getRequiredProperty("checkout.quote.timeout"));
        var revision = environment.getRequiredProperty("checkout.quote.revision");
        return new RefreshableQuoteSettings(new QuoteSettings(timeout, revision));
    }
}
```

```java
package com.example.checkout;

public class RefreshableQuoteSettings {

    private final QuoteSettings settings;

    public RefreshableQuoteSettings(QuoteSettings settings) {
        this.settings = settings;
    }

    public QuoteSettings snapshot() {
        return settings;
    }
}
```

A regular singleton can consume the refresh-scoped bean. The important line is the call to `snapshot()` inside the operation, not in the constructor. This diagnostic controller treats each incoming request as the start of one quote operation. In a real quote client, pass the captured duration into the outbound call and carry the same snapshot through the operation.

```java
package com.example.checkout;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class QuoteSettingsController {

    private final RefreshableQuoteSettings liveSettings;
    private final StartupQuoteTimeout startupTimeout;

    public QuoteSettingsController(
            RefreshableQuoteSettings liveSettings, StartupQuoteTimeout startupTimeout) {
        this.liveSettings = liveSettings;
        this.startupTimeout = startupTimeout;
    }

    @GetMapping("/internal/quote-settings")
    public QuoteSettingsView currentSettings() {
        var snapshot = liveSettings.snapshot(); // Capture once per operation.
        return new QuoteSettingsView(
                snapshot.timeout().toMillis(),
                snapshot.revision(),
                startupTimeout.timeout().toMillis());
    }

    public record QuoteSettingsView(long timeoutMs, String revision, long startupTimeoutMs) {
    }
}
```

```mermaid
flowchart LR
    Request["Quote request"] --> Controller["Quote controller"]
    Controller --> Proxy["Stable proxy"]
    Proxy --> Target["Current settings target"]
    Target --> Snapshot["Immutable snapshot"]
    Snapshot --> Controller
```

1. A **Quote request** arrives at the **Quote controller**, which is a singleton and keeps the same injected references across requests.
2. The **Quote controller** calls `snapshot()` on the **Stable proxy** once at the start of the operation.
3. The **Stable proxy** resolves the **Current settings target**, creating it if the scope does not have one cached.
4. The **Current settings target** returns its **Immutable snapshot**, which contains both the deadline and the revision.
5. The **Immutable snapshot** goes back to the **Quote controller**. It stays usable for this operation even if a refresh invalidates the target before the operation finishes.

With Config Server and checkout running, use the first GET below to check the baseline and warm the refresh-scoped target. Then commit a change to `timeout: 1200ms` and `revision: quote-002` in the remote `checkout.yml`. Once Config Server serves those values, run all three commands in order:

```bash
curl --fail-with-body --silent --show-error \
  http://127.0.0.1:8080/internal/quote-settings
curl --fail-with-body --silent --show-error --request POST \
  http://127.0.0.1:8080/actuator/refresh
curl --fail-with-body --silent --show-error \
  http://127.0.0.1:8080/internal/quote-settings
```

On the first pass with `quote-001` already loaded and no pending change, both timeout values should be 800. On the pass after the commit, the first GET still shows `quote-001`. The final GET should show `timeoutMs` of `1200`, `revision` of `quote-002`, and `startupTimeoutMs` of `800`. The stale comparison field is deliberate. It shows the difference between a changed environment and a changed consumer.

**Key points**
- Put `@RefreshScope` on the bean that must be recreated, not on every consumer.
- Capture an immutable snapshot once per operation; do not cache it in a singleton constructor.
- Verify the value at the consumer, not just in the response to the refresh POST.

## Under the Hood

At startup, Spring Boot processes `spring.config.import` before creating application beans. The Config Client supplies a `ConfigServerConfigDataLocationResolver` and a `ConfigServerConfigDataLoader` for `configserver:` locations. The resolver identifies the remote resources to load; the loader obtains configuration from Config Server. The results enter the application `Environment` as property sources. This is why remote values are already available when the `StartupQuoteTimeout` constructor runs.

Spring Cloud registers `org.springframework.cloud.context.scope.refresh.RefreshScope` as a bean scope. This is a class, distinct from the `@RefreshScope` annotation in `org.springframework.cloud.context.config.annotation`. Spring's scoped-proxy machinery registers the proxy under the public bean name, `quoteSettings`, and the target bean definition under `scopedTarget.quoteSettings`. A *bean definition* is the recipe Spring uses to construct a bean. Refresh removes the cached instance, not the recipe or the public proxy.

The refresh endpoint is implemented by `org.springframework.cloud.endpoint.RefreshEndpoint`. In a Config Data setup like this one, it delegates to `org.springframework.cloud.context.refresh.ConfigDataContextRefresher`, a subclass of `ContextRefresher`. The sequence below starts with a warmed target and shows what happens when the POST finishes before the next GET begins.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant App as Checkout HTTP
    participant Ref as Refresher
    participant Config as Config Server
    participant Scope as Refresh scope
    participant Proxy as Settings proxy
    participant Factory as Spring bean factory
    participant Target as Settings target
    Caller->>App: POST /actuator/refresh
    App->>Ref: RefreshEndpoint delegates local refresh
    Ref->>Config: Load remote configuration through Config Data
    Config-->>Ref: Return remote configuration
    Ref->>Ref: Update sources, compute changed keys, and publish EnvironmentChangeEvent
    Ref->>Scope: refreshAll()
    Scope-->>Ref: Invalidation complete
    Ref-->>App: Return changed keys
    App-->>Caller: Send refresh result
    Caller->>App: GET /internal/quote-settings
    App->>Proxy: Controller calls snapshot()
    Proxy->>Factory: Resolve scopedTarget.quoteSettings
    Factory->>Scope: Get scoped target
    Scope->>Factory: Invoke creation callback on cache miss
    Factory-->>Scope: Return target built from the current environment
    Scope-->>Factory: Return cached target
    Factory-->>Proxy: Return target
    Proxy->>Target: snapshot()
    Target-->>Proxy: Return immutable snapshot
    Proxy-->>App: Return snapshot
    App-->>Caller: Send revision and timeout
```

1. **Caller** sends `POST refresh` to **Checkout HTTP**, which dispatches the management request to `RefreshEndpoint`.
2. **Checkout HTTP** invokes **Refresher**. `RefreshEndpoint#refresh` delegates to `ContextRefresher#refresh`; it does not enqueue a background job.
3. **Refresher** reloads configuration through the Config Data machinery, which contacts **Config Server** using the application's configuration selection.
4. **Config Server** returns property sources to **Refresher**. A network or configuration error at this point can fail the POST.
5. **Refresher** updates the live sources, computes changed keys, and publishes an `EnvironmentChangeEvent`. Listeners can now react to changes in the environment.
6. **Refresher** clears the refresh scope. The cached settings target is removed, but the **Settings proxy** remains injected in its consumers.
7. **Refresher** returns the changed keys to **Checkout HTTP**. These keys describe the environment comparison, not the outcome of constructing a new target.
8. **Checkout HTTP** sends the refresh result to **Caller**. The result is not proof that the settings target can be built.
9. **Caller** sends `GET quote settings` to **Checkout HTTP**. This is a separate request and can execute on a different server thread.
10. **Checkout HTTP**, through the controller, calls the **Settings proxy** for a snapshot.
11. The **Settings proxy** resolves the target. With an empty cache, Spring invokes `QuoteConfiguration#quoteSettings`, reads the current environment, validates the record, and caches the new target.
12. The **Settings proxy** returns the new snapshot to **Checkout HTTP** through the controller.
13. **Checkout HTTP** returns the revision and timeout to **Caller**. This response shows that the consumer path can obtain the settings.

### What Changes First

`ContextRefresher#refresh` runs the environment refresh before calling `RefreshScope#refreshAll`. During the environment phase, `ConfigDataContextRefresher` reruns configuration processing against a separate environment and brings updated property sources into the live one. It does not construct another checkout application context with a second copy of your controllers. The live `Environment` still exposes an ordered collection of sources. The refresher compares property values before and after the update to produce the set of changed keys it reports.

The refresher publishes `EnvironmentChangeEvent` after updating those sources. Spring normally delivers application events synchronously unless event delivery has been configured otherwise. One Spring Cloud listener, `ConfigurationPropertiesRebinder`, reacts by rebinding eligible `@ConfigurationProperties` beans. A *configuration-properties bean* is an object populated from a group of related configuration keys, usually under a shared prefix. Rebinding that kind of bean is a different mechanism from replacing a refresh-scoped target, and it does not rerun the constructor of an arbitrary singleton that used `@Value`.

For the example, `QuoteSettings` is not a `@ConfigurationProperties` bean. It changes only because the scoped target is recreated. `RefreshScope#refreshAll` clears the scope even if the comparison reports no changed keys. A POST is therefore not necessarily cheap just because the same revision is available: it can still invalidate previously built targets.

### What Other Requests Can See

The refresh call runs on the thread that handles the management request. Later target creation can run on a thread handling application traffic. Spring Cloud synchronizes its refresh operation locally and uses a target cache with locking around scoped invocation and destruction. That coordination protects a target while a proxied method is using it. It does not place every application request or bean behind one lock.

In this design the proxied method returns an immutable object and finishes. A request can keep using that object after the target is cleared. Another request may acquire a new snapshot after the refresh. If a request enters while the environment is changing but before the target is invalidated, it can still get the old cached snapshot. There is no application-wide transaction over the environment, the bean cache, and in-flight requests. The snapshot gives one quote operation stable settings; it does not give every request the same cutover instant.

### See It Yourself

Put breakpoints on `RefreshEndpoint#refresh`, `ConfigDataContextRefresher#updateEnvironment`, `RefreshScope#refreshAll`, and `QuoteConfiguration#quoteSettings`. Warm the target with a GET and send the POST without any concurrent application traffic. Follow the first three breakpoints on the management request thread. Then send the GET and watch the factory method run on the thread serving that request. Inspect `checkout.quote.timeout` in the environment and compare it with the field in `StartupQuoteTimeout`: the environment value changes, but the singleton's stored duration does not.

**Key points**
- Refresh updates property sources and publishes `EnvironmentChangeEvent` before clearing the refresh scope.
- The proxy and bean definition survive; the cached target is the part that is replaced.
- The POST can finish before the new target exists, so test the next real access.

## Roll It Out Without Surprises

The production question is not just whether a value can change. It is whether old and new values can safely coexist. An 800-millisecond and a 1.2-second deadline can coexist if the parent checkout request has enough time left for other work. A change to the meaning of a shared contract may not be safe while two revisions are active. In that case coordinate a compatible deployment instead of treating config refresh as a switch.

Start with one instance, often called a *canary*: the first instance to receive a change so you can observe its effects before proceeding. Target its management endpoint through a restricted operations path, not through a public load-balanced URL. Inspect the expected configuration from Config Server before acting. Afterwards, verify the revision from the consumer and exercise the quote path under representative load.

```mermaid
flowchart TD
    Check["Check server revision"] --> One["Refresh Checkout A"]
    One --> Probe["Probe quote path"]
    Probe --> Pass["Healthy at new revision"]
    Probe --> Fail["Error or wrong revision"]
    Pass --> Rest["Refresh remaining instances"]
    Fail --> Stop["Stop and restore good values"]
    Stop --> Recovery["Verify recovery at rollback revision"]
```

1. **Check server revision** confirms that Config Server serves the intended settings for the same application, profile, and label the checkout instances use.
2. **Refresh Checkout A** sends the operation to one named instance and waits for the POST to finish.
3. **Probe quote path** checks the consumer's revision and sends a real quote request so target construction and downstream behavior are both tested.
4. **Healthy at new revision** means the candidate revision is active and quote behavior is acceptable. That is the condition for moving to **Refresh remaining instances**. Apply the same verification to those instances.
5. **Error or wrong revision** means the canary did not apply the intended settings or the service behavior is unacceptable. Move to **Stop and restore good values** rather than extending the change.
6. **Stop and restore good values** publishes the known-good settings under a distinct rollback revision and explicitly refreshes affected instances. **Verify recovery at rollback revision** checks that those instances report the rollback revision and can quote successfully; it does not resume the candidate rollout.

For a small fleet, a controlled operations job can do the fan-out, which means delivering the same operation to multiple instances. Spring Cloud Bus is another option when the fleet already runs a supported message broker. Bus distributes management events so multiple instances can run their local refresh operations. It does not distribute a frozen set of property values or guarantee simultaneous application. Each recipient still has to fetch configuration, and you still have to observe which revision it uses. Do not add a broker solely to avoid writing a four-instance rollout procedure.

The wrong operational shortcut is a single refresh through a generic service address. Even repeating that request four times does not prove each replica handled it; the load balancer can choose the same replica twice. Use a per-instance address supplied by your operations environment. For example, from a shell with two authorized local tunnels already open to distinct management listeners:

```bash
# Wrong: this service address does not identify a particular replica.
curl --fail-with-body --request POST \
  https://checkout.example.com/actuator/refresh

# Right: this tunnel is pinned to the canary; verify it before touching port 18082.
curl --fail-with-body --request POST \
  http://127.0.0.1:18081/actuator/refresh
curl --fail-with-body \
  http://127.0.0.1:18081/internal/quote-settings
```

The first command illustrates what not to do; do not expose refresh publicly to make it work. In the second example, the tunnel must be authorized and forward both paths, or you must probe the consumer through a separate restricted route. In a deployed service, restrict refresh to an operator identity and a management network. Record who requested the change, the intended revision, and the instances verified. Keep the diagnostic route private and never echo an entire environment: it can contain credentials and other sensitive values.

### Validate Before You Invalidate

Suppose someone commits `timeout: 12s`. The property reload can succeed because `12s` is a valid configuration string. The POST can then discard the working target. When the next request uses the proxy, it attempts to construct `QuoteSettings`, fails range validation, and cannot quote. The immutable record prevents invalid behavior, but it does not retain the previous working target as a fallback.

Validate the candidate configuration before making it active. For this example, parse the candidate timeout and construct `QuoteSettings` with the exact values you intend to deploy in a preflight check. If higher-precedence sources can override those values, check the effective values on the canary as well. If the service must continue using the last good settings on any failed reload, design that behavior explicitly: load a candidate, validate the whole group, and only then publish it through an atomic reference. An atomic reference lets readers see either the old complete snapshot or the new complete snapshot. It does not coordinate readers in other processes.

### Budget for Load and Rollback

Longer timeouts are not free even if CPU stays flat. If the shipping provider stalls, each request can hold an outbound connection and an in-flight slot for up to 400 milliseconds longer than before. Enough stalled calls can fill a connection pool and cause unrelated requests to wait. Check the remaining checkout deadline, outbound concurrency, connection-pool pressure, and tail latency, which is the time taken by your slowest requests. A lower error rate from the provider is not a win if callers now time out waiting for checkout.

Refresh traffic itself has a cost. Sending refresh to every instance at once can concentrate fetches on Config Server. If the refreshed targets are expensive to construct, customer requests can also pay their creation cost at roughly the same time. Keep refresh-scoped targets small, pace the rollout, and stop when the server or consumers begin to fail.

Roll back by publishing the known-good values and refreshing affected replicas again. Prefer restoring an explicit value over just deleting the offending key. Deletion is not a reliable way to reset an existing bound setting during refresh, and a lower-precedence source can supply an unexpected value even when a key is truly gone from a file. Use a new revision for the rollback so your probes can distinguish recovery from an instance that never moved.

**Key points**
- A refresh is a privileged write operation; restrict it and verify it per instance.
- Validate before invalidation because a successful refresh can still leave the next request unable to create its target.
- Pace refreshes and observe in-flight work as well as error rates.
- Restore explicit known-good values and verify the rollback through the consumer.

## What Runtime Configuration Refresh Is NOT

```mermaid
flowchart TD
    Change["Proposed change"] --> Value["Compatible per-operation value"]
    Change --> Startup["Startup infrastructure change"]
    Change --> Joint["Change needs joint cutover"]
    Value --> Refresh["Refresh selected instances"]
    Startup --> Deploy["Deploy and restart"]
    Joint --> Coordinate["Use a coordinated rollout"]
```

1. A **Proposed change** must first be classified by what the application needs to do with it, not by whether it appears in YAML.
2. A **Compatible per-operation value** can be captured at the start of a request, and old and new values can coexist. **Refresh selected instances** with verification after each step.
3. A **Startup infrastructure change** alters how the process builds or starts an essential component. **Deploy and restart** rather than assuming an environment event reconstructs it.
4. A **Change needs joint cutover** when mixed values would violate a contract or invariant. **Use a coordinated rollout**, normally by first making both versions compatible or by arranging an explicit cutover.

### Not a Restart of the Application Context

Refresh does not rerun component scanning, reevaluate and rebuild every startup bean, or recreate the embedded HTTP server. Editing `server.port` in remote configuration is not how you move the listener on a running instance. You may see a changed value in an environment lookup while the existing server still listens on the original port. If your intent is to change the process topology or rewire infrastructure, make that a deployment.

### Not a Live Reference in Every Field

A property lookup returns a value at the time of lookup. Injecting that value with `@Value` does not install a watcher on the receiving field. Similarly, even if a `@ConfigurationProperties` bean gets rebound, a consumer that copied one of its values at construction still owns that copy. Decide whether readers should consult a refreshable target or an explicit snapshot supplier, and make them do it at the operation boundary.

### Not an Atomic Fleet Update

Refreshing Checkout A does not make Checkout B consistent with it. Even a broadcast event cannot prevent a slow recipient, a failed fetch, or an instance that is temporarily unavailable. Instances may also read different revisions if you publish another commit during the rollout. If there is no safe interval in which old and new settings coexist, do not use uncoordinated refresh for the change.

**Key points**
- Refresh replaces selected settings; it does not rebuild the application.
- A changed property does not update copies already stored by consumers.
- Fleet consistency is an operational property you must design for and verify.

## Putting It All Together

The checkout team publishes `quote-002` with `1200ms`, confirms the server serves it, and refreshes Checkout A. Its first verified quote uses the new deadline; a quote that captured `quote-001` just before the refresh keeps 800 milliseconds. Once Checkout A looks healthy, the team moves through the remaining instances. It records the revision each instance actually used, not just the number of successful POSTs.

```mermaid
flowchart LR
    Candidate["Candidate settings"] --> Canary["Refresh and verify canary"]
    Canary -->|Checks pass| Fleet["Refresh and verify remaining instances"]
    Canary -->|Checks fail| Restore["Publish known-good values under a new rollback revision"]
    Fleet -->|Checks pass| Verified["Verified fleet"]
    Fleet -->|Checks fail| Restore
    Verified -->|Later regression requires rollback| Restore
    Restore --> Verify["Refresh and verify affected instances"]
```

1. **Candidate settings** are an explicit revision with bounded values. Validate them before asking a running process to discard its current settings target.
2. **Refresh and verify canary** checks that the candidate produced a usable target and that the quote path behaves as expected. Only then **Refresh and verify remaining instances**.
3. If a check fails or a later regression requires rollback, **Publish known-good values under a new rollback revision**. Stop any further rollout of the candidate.
4. **Refresh and verify affected instances** by checking that their consumer paths report the rollback revision and work as expected. A repository rollback alone cannot fix their in-memory state.

For a service you own, pick the refresh boundary before you add the endpoint. Name the small group of values that must be read together, choose an operation boundary that can capture them once, and decide what to do if validation fails. Then decide how operators will identify individual instances, measure success, and reverse the change. If those decisions are harder than restarting a healthy replica, a controlled deployment may be the simpler and safer choice.

**Key points**
- Choose refresh for compatible values with a clear operation boundary.
- Verify candidate values, consumer behavior, and per-instance revision before widening a rollout.
- Treat a verified rollback as part of the design, not as a separate emergency procedure.
