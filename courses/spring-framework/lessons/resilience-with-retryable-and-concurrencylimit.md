# Resilience with @Retryable and @ConcurrencyLimit

A shopper opens the page for SKU `A17`. The pricing API asks the catalog service for a price. The catalog returns HTTP `503`, meaning it cannot serve the request right now. The pricing API makes one call, so even a brief catalog restart can turn into a failed page.

The first fix repeats every failed call. The page now survives some restarts, but a request for a nonexistent SKU hits the catalog three times and still fails. During a longer outage, the pricing API sends extra traffic to the service that is already struggling.

The second fix repeats only the failure this particular read is designed to tolerate: a catalog `503`. It also gives each running copy of the pricing API eight places for active catalog calls. A caller that must wait before trying again gives up its place so another caller can use it.

Now the team can answer two different questions: how much extra work can one price lookup create, and how much catalog work can this running copy start at once? Both answers come from where the annotations sit in the code, not just from the numbers written on them.

**A retry policy decides which failures justify another attempt and how many more attempts to make, while a concurrency limit caps how many invocations may execute at the same time.**

## Choose What to Repeat and What to Limit

A *logical lookup* is one request from the application for a price. An *attempt* is one execution of the code that tries to obtain that price. A *retry* is any attempt after the first. With `maxRetries = 2`, one logical lookup can run up to three attempts. A successful first attempt does not spend the remaining two.

Put the retry boundary around the logical lookup. Put the concurrency boundary around one attempt, including receipt and decoding of the HTTP response. These boundaries differ on purpose: the delay between attempts does not use a catalog connection, so it should not occupy one of the eight places reserved for active catalog work.

```mermaid
flowchart TD
    A["Start a price lookup"] --> B["Run one catalog attempt"]
    B -->|Price returned| C["Return the price"]
    B -->|Failure thrown| D["Check exception and retry budget"]
    D -->|Allowed with retries left| E["Wait 100 ms"]
    E --> B
    D -->|Otherwise| F["Report the failure"]
```

1. `Start a price lookup` enters `Run one catalog attempt` immediately. The first attempt does not wait for a retry delay, although it may have to wait for a concurrency slot.
2. If `Run one catalog attempt` returns a price, `Return the price` finishes the lookup without starting another attempt.
3. If `Run one catalog attempt` throws, `Check exception and retry budget` asks whether this failure is eligible and whether the lookup has another retry left.
4. An eligible failure with budget left reaches `Wait 100 ms`, then returns to `Run one catalog attempt`. The new attempt must obtain a slot of its own.
5. An ineligible failure or an exhausted budget reaches `Report the failure`. Another attempt would either repeat work that is unlikely to help or violate the lookup's retry policy.

A status code is not a policy by itself. Here, `503` is eligible because the operation only reads a price, the catalog is allowed to recover between calls, and the pricing API can afford a short delay. An HTTP `404` means the requested resource was not found; repeating the same lookup is not this application's way of handling a missing SKU. A response that cannot be decoded is a different problem again. Repeating it may hide an incompatible deployment without giving the shopper a price.

A *slot* is one place in the concurrency limit, not a worker thread or an HTTP connection. `@ConcurrencyLimit(8)` in this example admits up to eight active calls to the protected method on the shared Spring bean. Additional callers wait for a place, because the default `policy` is `ConcurrencyLimit.ThrottlePolicy.BLOCK`. To turn away excess calls instead, set `policy = ConcurrencyLimit.ThrottlePolicy.REJECT`; a call that finds no free slot then fails with `InvocationRejectedException` from `org.springframework.resilience`. With blocking, a cap on active work does not by itself cap the number of waiting callers.

**Key points**
- Two retries permit three attempts, including the first.
- Choose eligible failures for the operation, not for the HTTP client as a whole.
- Limit individual attempts when waiting between them should not consume capacity.

## Build Two Method Boundaries

A *Spring bean* is an object that Spring creates or manages. A *proxy* is a wrapper that Spring can expose in place of that object so it can run extra behavior around a method call. The wrapped object is the *target*. Here, the controller calls one proxy for retry behavior, and the retry target calls another proxy for concurrency control.

```mermaid
flowchart LR
    C["PriceController"] --> R["PriceLookup proxy"]
    R --> L["PriceLookup target"]
    L --> G["CatalogAttempt proxy"]
    G --> A["CatalogAttempt target"]
    A --> H["Catalog HTTP API"]
```

1. `PriceController` calls `PriceLookup proxy` with the SKU from the request. Calling through the proxy gives Spring a chance to apply the retry policy.
2. `PriceLookup proxy` invokes `PriceLookup target` once per attempt. It decides whether to invoke it again when an exception comes back.
3. `PriceLookup target` calls `CatalogAttempt proxy` on every attempt. That separate bean reference makes each attempt go through admission again.
4. `CatalogAttempt proxy` admits the call to `CatalogAttempt target` only when a slot is available. It takes the slot before calling the target.
5. `CatalogAttempt target` calls `Catalog HTTP API` and finishes handling the response before returning or throwing. The concurrency slot therefore covers the outbound work and response decoding.

Use `spring-boot-starter-webmvc`, `spring-boot-starter-restclient`, and, for the tests at the end, `spring-boot-starter-test`. This `pom.xml` sets the Spring Boot version and the Java release for the example.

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
    <artifactId>pricing</artifactId>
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
            <artifactId>spring-boot-starter-restclient</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

Put the application classes in `src/main/java/com/example/pricing`. The annotations in this lesson come from Spring Framework's `org.springframework.resilience.annotation` package. `@EnableResilientMethods` enables their method interception; the two annotations on the service methods declare what to apply.

```java
package com.example.pricing;

import java.time.Duration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.resilience.annotation.EnableResilientMethods;
import org.springframework.web.client.RestClient;

@SpringBootApplication
@EnableResilientMethods // Enable interception of the annotated methods.
@EnableConfigurationProperties(PricingApplication.CatalogSettings.class)
public class PricingApplication {

    public static void main(String[] args) {
        SpringApplication.run(PricingApplication.class, args);
    }

    @Bean
    RestClient catalogClient(RestClient.Builder builder, CatalogSettings settings) {
        var requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(settings.connectTimeout());
        requestFactory.setReadTimeout(settings.readTimeout());

        return builder.baseUrl(settings.baseUrl())
                .requestFactory(requestFactory)
                .build();
    }

    @ConfigurationProperties("clients.catalog")
    public record CatalogSettings(
            String baseUrl, Duration connectTimeout, Duration readTimeout) {
    }
}
```

In `src/main/resources/application.yml`, give the client explicit timeouts. The connect timeout limits a connection attempt; the read timeout limits how long a network read waits for data. Neither is a deadline for the whole lookup.

```yaml
clients:
  catalog:
    base-url: "http://127.0.0.1:8081"
    connect-timeout: 200ms
    read-timeout: 300ms
```

The catalog returns a SKU, an amount in the currency's smallest unit, and a currency code. For example, `1299` with `USD` means 12 dollars and 99 cents.

```java
package com.example.pricing;

public record PriceQuote(String sku, long amountMinor, String currency) {
}
```

Keep status classification at the HTTP boundary. `CatalogAttempt` knows what the catalog's `503` means; `PriceLookup` only needs to know which exception represents a failure it may retry. Other error statuses retain `RestClient`'s normal handling.

```java
package com.example.pricing;

import org.springframework.resilience.annotation.ConcurrencyLimit;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class CatalogAttempt {

    private final RestClient catalogClient;

    public CatalogAttempt(RestClient catalogClient) {
        this.catalogClient = catalogClient;
    }

    @ConcurrencyLimit(8) // A slot covers one HTTP attempt and its decoding.
    public PriceQuote fetch(String sku) {
        PriceQuote quote = catalogClient.get()
                .uri("/prices/{sku}", sku)
                .retrieve()
                .onStatus(status -> status.value() == 503, (request, response) -> {
                    throw new CatalogUnavailableException("Catalog returned HTTP 503");
                })
                .body(PriceQuote.class);

        if (quote == null) {
            throw new IllegalStateException("Catalog returned no price body for " + sku);
        }
        return quote;
    }
}

final class CatalogUnavailableException extends RuntimeException {

    CatalogUnavailableException(String message) {
        super(message);
    }
}
```

```java
package com.example.pricing;

import org.springframework.resilience.annotation.Retryable;
import org.springframework.stereotype.Service;

@Service
public class PriceLookup {

    private final CatalogAttempt catalogAttempt;

    public PriceLookup(CatalogAttempt catalogAttempt) {
        this.catalogAttempt = catalogAttempt;
    }

    @Retryable(includes = CatalogUnavailableException.class, maxRetries = 2, delay = 100)
    public PriceQuote lookup(String sku) {
        return catalogAttempt.fetch(sku); // Cross the gate on every attempt.
    }
}
```

```java
package com.example.pricing;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PriceController {

    private final PriceLookup priceLookup;

    public PriceController(PriceLookup priceLookup) {
        this.priceLookup = priceLookup;
    }

    @GetMapping("/prices/{sku}")
    public PriceQuote price(@PathVariable("sku") String sku) {
        return priceLookup.lookup(sku);
    }
}
```

The controller does not start a second retry loop. It also does not promise that an upstream status is the same status the shopper receives. Translating a failed catalog lookup into the pricing API's own error response is a separate decision.

Putting both annotations on one method makes their relative interception order matter. Writing one annotation above the other does not specify that order. Here the order is explicit in the calls: retry surrounds `lookup`, and each execution of `lookup` enters the gate around `fetch`. If you instead need to limit *whole logical lookups*, including callers resting between attempts, call the retry bean from a separate outer gated bean. That is a different capacity policy.

**Key points**
- Enable interception with `@EnableResilientMethods`.
- Translate only the intended upstream failure into the exception named by `includes`.
- Use separate bean calls when the order of retry and concurrency control matters.

## Under the Hood

### What Spring Builds at Startup

During context startup, `ConfigurationClassPostProcessor` processes the application's configuration. `@EnableResilientMethods` enables the infrastructure that recognizes the resilience annotations and applies Spring's method interception. Spring calls this mechanism *aspect-oriented programming*, or AOP: behavior is attached to selected method calls without putting that behavior in the target's method body.

The `DefaultListableBeanFactory` manages the application beans. In normal eager singleton creation, Spring resolves the constructor dependencies, passes them to the constructor to create the target, and then initializes the resulting instance. A *singleton* here means one shared bean for that definition in this application context. Spring's `BeanPostProcessor` mechanism lets infrastructure wrap an initialized target before exposing the bean to its callers. That is why the `CatalogAttempt` argument injected into `PriceLookup` is the protected bean reference, not an unwrapped object.

In Spring AOP an *advisor* couples a matching rule to the behavior to apply. `AdvisedSupport` holds the proxy's advisor configuration, from which Spring resolves a method's interceptor chain. These service classes do not implement service interfaces, so Spring uses subclass-based proxies through `CglibAopProxy`. At startup there is no `A17` request, no attempt in progress, and no slot reserved for a future call. The configuration is shared; the execution state arrives with callers.

### What Happens on a Request

An *interceptor* is a link in a method's call chain. It can run work before or after the target, decide not to call it, or propagate the outcome. The AOP Alliance `MethodInterceptor` receives a `MethodInvocation`. Spring's `ReflectiveMethodInvocation` carries the target, method, arguments, interceptor chain, and position in that chain; its `proceed()` advances the call toward the target. The chain describes what applies to a method. It is not the retry counter for any particular request.

In this trace, the first catalog attempt returns `503` and the second succeeds. The `Controller` is running on the thread serving the HTTP request. `Retry proxy` and `Gate proxy` are distinct Spring proxies.

```mermaid
sequenceDiagram
    participant C as Controller
    participant R as Retry proxy
    participant L as PriceLookup
    participant G as Gate proxy
    participant A as CatalogAttempt
    C->>R: lookup A17
    R->>L: Attempt 1
    L->>G: fetch A17
    G->>G: Take a slot
    G->>A: Run fetch
    A-->>G: Throw on HTTP 503
    G->>G: Release the slot
    G-->>L: Propagate failure
    L-->>R: Propagate failure
    R->>R: Wait 100 ms
    R->>L: Attempt 2
    L->>G: fetch A17
    G->>G: Take a slot
    G->>A: Run fetch
    A-->>G: Return price from HTTP 200
    G->>G: Release the slot
    G-->>L: Return price
    L-->>R: Return price
    R-->>C: Return price
```

1. `Controller` calls `lookup A17` on `Retry proxy`. The retry interception applies to this call, and `Retry proxy` invokes `PriceLookup` for `Attempt 1` without a retry pause.
2. `PriceLookup` calls `fetch A17` on `Gate proxy`. The gate takes a slot, waiting if all eight are occupied, and only then tells `CatalogAttempt` to run `fetch`. The admission state is shared by callers of this gated method; it is not a fresh allowance of eight for each request.
3. `CatalogAttempt` builds the outbound GET with `RestClient`. Reading the body triggers the exchange through `SimpleClientHttpRequestFactory`, which uses the JDK's `HttpURLConnection`. The registered status handler sees `503` and throws before a price body is decoded.
4. `Gate proxy` releases the slot even though `CatalogAttempt` threw. The failure propagates to `PriceLookup` and then to `Retry proxy`. That order is why the failed attempt is no longer counted as active catalog work.
5. `Retry proxy` matches the exception against `includes`, finds capacity in this lookup's retry budget, and waits 100 milliseconds. This delay belongs to the caller's invocation. No executor receives a scheduled retry job in this synchronous example.
6. `Retry proxy` invokes `PriceLookup` for `Attempt 2`. `PriceLookup` makes a fresh call to `Gate proxy`, which takes a slot again before running `CatalogAttempt`. The earlier slot is not reserved for retries.
7. This time `CatalogAttempt` gets HTTP `200`, decodes the JSON into a `PriceQuote`, and returns it. `Gate proxy` releases the slot and returns the price to `PriceLookup`, which returns it to `Retry proxy`. The retry work stops on success, and `Retry proxy` returns the price to `Controller`.

The two boundaries hold different state. The retry interception needs to know how many retries remain for *this lookup* and whether its failure qualifies. The gate needs to know how many calls across *all callers of this protected method* are active. Sharing retry state would let one shopper spend another shopper's retries. Making admission state private to each caller would make the concurrency limit ineffective.

### See It Yourself

Run `PriceLookupTest.recoversOnThirdAttempt` from the last section in a debugger. Set breakpoints in `PriceLookup.lookup`, `CatalogAttempt.fetch`, and `org.springframework.aop.framework.ReflectiveMethodInvocation.proceed()`. The first two breakpoints let you count the target executions. The last one lets you inspect the interceptor chain as each proxy call proceeds. Start with the application breakpoints so you can skip unrelated framework calls.

On the first two attempts, inspect the stack when `CatalogUnavailableException` is thrown. The gate's invocation is inside the retrying invocation. Step out until the retry logic handles the failure: the `fetch` call has already unwound. The next time `fetch` is reached, you are in a new invocation of the gate, not a continuation of the failed HTTP exchange.

**Key points**
- Spring can expose a proxy instead of the initialized target bean.
- An interceptor chain belongs to a method call; retry state belongs to one logical lookup.
- The gate releases its slot before the outer retry waits.

## Budget for Load, Not Just Failures

A *replica* is one running copy of the application. With four replicas and one eight-slot gate in each, this path can have up to 32 active `fetch` invocations across those replicas. A fifth replica raises that ceiling to 40. Neither number includes other applications or any path that bypasses `CatalogAttempt`. Do not treat a local limit as the catalog's global capacity allowance.

With the default blocking policy, the gate protects active work, not waiting work. If the catalog slows down, requests spend longer holding the eight available slots. New callers wait, and callers finishing their retry delay can join the same wait. Blocking preserves the concurrency cap, but the pricing API can still accumulate requests that use memory, hold open connections, and consume caller time.

```mermaid
flowchart LR
    A["First attempt gets HTTP 503"] --> B["Release catalog slot"]
    B --> C["Wait 100 ms"]
    C --> D["Wait if all slots are busy"]
    F["New lookup arrives"] --> D
    D -->|Slot available| E["Run next catalog attempt"]
```

1. `First attempt gets HTTP 503` leads to `Release catalog slot` because that attempt has thrown and is no longer executing.
2. After `Release catalog slot`, the retrying caller reaches `Wait 100 ms`. Another caller can use the freed capacity during that pause.
3. When `Wait 100 ms` finishes, the retry reaches `Wait if all slots are busy`. It has no reservation based on the slot it previously held.
4. `New lookup arrives` also reaches `Wait if all slots are busy`; first attempts and retries draw from the same local capacity.
5. When a slot is available, one admitted caller moves to `Run next catalog attempt`. The diagram does not promise that a retry or a first attempt gets priority.

A *deadline* is the latest time at which a result is still useful. Suppose a caller can wait 800 milliseconds and each of three attempts takes 250 milliseconds. Two pauses of 100 milliseconds bring the lookup to 950 milliseconds, before any time spent waiting for a slot. The connect and read settings in this example do not enforce the caller's deadline. `@Retryable` also has a `timeout` attribute: a total time budget for the first call and its retries, delays included, with no budget by default. This example does not set it, and it is no substitute for client timeouts on the individual network operations. Work out how much time you can allocate to admission, the exchange, and retry delays before choosing a retry count. Sometimes the right count is zero.

Retries also increase the work offered to a struggling service. If 100 lookups all reach the two-retry limit, they generate 300 attempt invocations instead of 100. The gate changes how much of that work can run at once, not how much the retry policy can offer. A fixed delay can also send many retries back at once after a shared failure. *Backoff* means allowing more time between later attempts; *jitter* means varying the wait to spread attempts out. Both change when work arrives. Neither makes an extra attempt free.

Measure logical lookups and catalog attempts separately. Track how long callers wait for admission, how long admitted attempts run, and how often lookups fail after retries. If the lookup gets slower while admitted attempt times stay steady, investigate waiting time before increasing the HTTP timeouts. Longer timeouts could let each caller hold a scarce slot for longer without fixing the source of the delay.

**Key points**
- Multiply a local limit by the number of replicas before comparing it with upstream capacity.
- Budget for admission wait, attempts, and retry pauses, not just network reads.
- Monitor retries as additional work even when shoppers eventually receive successful responses.

## What This Resilience Layer Is NOT

### Not a Rewrite of Java Calls

A proxied call and a call on `this` are not the same. A call on `this` from inside the target stays on that object. It does not re-enter the proxy and cannot trigger a new retry interceptor.

```mermaid
flowchart TD
    C["PriceController"] --> P["PriceLookup proxy"]
    P --> T["PriceLookup target"]
    T --> G["CatalogAttempt proxy"]
    W["SelfCallingPriceLookup target"] -->|Call on this| M["lookupAgain on the same target"]
```

1. `PriceController` calls `PriceLookup proxy`, so Spring can apply retry behavior.
2. `PriceLookup proxy` invokes `PriceLookup target` for an attempt.
3. `PriceLookup target` calls `CatalogAttempt proxy`, so Spring can enforce the concurrency limit for that attempt.
4. On the separate wrong path, `SelfCallingPriceLookup target` calls `lookupAgain on the same target` using `this`. No retry proxy sits on that arrow, so the annotation on `lookupAgain` does not take effect for that call.

This deliberately wrong variant is not registered as a component. Even if you register it as a bean and call `lookup` from another bean, the important call is still the internal one.

```java
package com.example.pricing;

import org.springframework.resilience.annotation.Retryable;

public class SelfCallingPriceLookup {

    private final CatalogAttempt catalogAttempt;

    public SelfCallingPriceLookup(CatalogAttempt catalogAttempt) {
        this.catalogAttempt = catalogAttempt;
    }

    public PriceQuote lookup(String sku) {
        return this.lookupAgain(sku); // Wrong: this call bypasses the retry proxy.
    }

    @Retryable(includes = Exception.class, maxRetries = 2, delay = 100) // Wrong: too broad.
    public PriceQuote lookupAgain(String sku) {
        return catalogAttempt.fetch(sku);
    }
}
```

Calling `lookupAgain` directly through a Spring proxy would fix interception but expose the second bug: the broad exception match would also retry failures such as a missing SKU. The `PriceLookup` used by the application fixes both by putting the narrow policy on the method the controller actually calls. Keep subclass-proxied methods overridable: a final method cannot be advised by that proxy, and a final target class cannot be subclassed to create it.

### Not a Guarantee That a Write Runs Once

An operation is *idempotent* when repeating the same request does not add another intended effect. Reading a price does not reserve stock. Creating a reservation can deduct stock, and a timeout does not tell you whether that deduction happened. The catalog could commit the reservation and lose the response on its way back.

Do not copy the price policy onto a reservation just because both calls use `RestClient`. If duplicates must be safe, the receiving service needs a way to recognize the same logical reservation. One design uses a stable request identifier and records it atomically with the reservation. The sender must reuse the identifier across attempts. Generating a new identifier inside the retried method gives the receiver a different request on every attempt.

### Not a Rate Limit or a Circuit Breaker

A *rate limit* caps how often work may start over a time interval. A concurrency limit caps simultaneous work. Eight fast calls can finish and free eight places for more calls well within the same second. If the catalog contract is requests per second, a limit of eight active calls does not enforce it.

A *circuit breaker* stops sending calls for a period based on recent outcomes. This retry policy does not remember the last shopper's failure when the next shopper arrives. If the catalog stays down, a new lookup can still make its initial call and spend its own retries. If persistent failures should suppress new calls, that is a different policy, with a separate decision about when to try the upstream again.

**Key points**
- Test annotated methods through Spring-managed references, not calls on `this`.
- Retry a write only when repeating it is safe or you can establish that the original attempt did not take effect.
- Concurrency, request rate, and failure history are different things to control.

## Putting It All Together

Test the policy through a real Spring application context so the tests exercise the proxies. Replace the HTTP transport at the client boundary rather than mocking `CatalogAttempt`: the status handler is part of what you need to verify. `MockRestServiceServer` serves expected responses to `RestClient` without opening a network connection.

```mermaid
flowchart TD
    A["Test calls PriceLookup bean"] --> B["Mock server returns scripted statuses"]
    B -->|503 then 503 then 200| C["Return price after three attempts"]
    B -->|404| D["Fail after one attempt"]
    B -->|503 then 503 then 503| E["Fail after three attempts"]
```

1. `Test calls PriceLookup bean` gets the bean from Spring and invokes the same retry entry point the controller uses. `Mock server returns scripted statuses` supplies responses to the actual `CatalogAttempt` HTTP code.
2. With `503 then 503 then 200`, the first two responses qualify for retries. `Return price after three attempts` verifies that the third response succeeds and is decoded.
3. With `404`, `Fail after one attempt` verifies that a permanent error for this lookup does not cause another call.
4. With `503 then 503 then 503`, every response is eligible by exception type, but `Fail after three attempts` verifies that the budget stops the loop.

Put this test in `src/test/java/com/example/pricing/PriceLookupTest.java`. Run it with `mvn -Dtest=PriceLookupTest test` using Java 25. The failure cases assert that the lookup fails and that it makes exactly the expected requests; they do not establish the pricing API's public error response.

```java
package com.example.pricing;

import org.junit.jupiter.api.Test;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.resilience.annotation.EnableResilientMethods;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class PriceLookupTest {

    private static final String CATALOG_URL = "http://catalog.test";
    private static final String PRICE_URL = CATALOG_URL + "/prices/A17";

    @Test
    void recoversOnThirdAttempt() {
        var builder = RestClient.builder().baseUrl(CATALOG_URL);
        var server = MockRestServiceServer.bindTo(builder).build();
        server.expect(requestTo(PRICE_URL)).andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        server.expect(requestTo(PRICE_URL)).andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        server.expect(requestTo(PRICE_URL)).andRespond(withSuccess("""
                {"sku":"A17","amountMinor":1299,"currency":"USD"}
                """, MediaType.APPLICATION_JSON));

        try (var context = startContext(builder)) {
            var lookup = context.getBean(PriceLookup.class); // Use the Spring proxy.
            assertEquals(new PriceQuote("A17", 1299, "USD"), lookup.lookup("A17"));
            server.verify();
        }
    }

    @Test
    void doesNotRetryNotFound() {
        var builder = RestClient.builder().baseUrl(CATALOG_URL);
        var server = MockRestServiceServer.bindTo(builder).build();
        server.expect(requestTo(PRICE_URL)).andRespond(withStatus(HttpStatus.NOT_FOUND));

        try (var context = startContext(builder)) {
            var lookup = context.getBean(PriceLookup.class);
            assertThrows(RuntimeException.class, () -> lookup.lookup("A17"));
            server.verify();
        }
    }

    @Test
    void stopsAfterTwoRetries() {
        var builder = RestClient.builder().baseUrl(CATALOG_URL);
        var server = MockRestServiceServer.bindTo(builder).build();
        for (int attemptNumber = 1; attemptNumber <= 3; attemptNumber++) {
            server.expect(requestTo(PRICE_URL))
                    .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        }

        try (var context = startContext(builder)) {
            var lookup = context.getBean(PriceLookup.class);
            assertThrows(RuntimeException.class, () -> lookup.lookup("A17"));
            server.verify(); // A fourth request is unexpected.
        }
    }

    private static AnnotationConfigApplicationContext startContext(RestClient.Builder builder) {
        var context = new AnnotationConfigApplicationContext();
        context.registerBean(RestClient.class, builder::build);
        context.register(RetryTestConfiguration.class, CatalogAttempt.class, PriceLookup.class);
        context.refresh();
        return context;
    }

    @Configuration(proxyBeanMethods = false)
    @EnableResilientMethods
    static class RetryTestConfiguration {
    }
}
```

These are single-caller tests. To verify the gate, use a test upstream that can hold responses open until the test releases them. Wait until eight requests have reached the upstream and confirm that all eight calls remain in flight. Start a ninth caller and verify that it is waiting inside the gate before releasing any response; submitting the task is not enough. Then release one response and verify that the ninth request reaches the upstream. Bound the test's waits and use a test client read timeout longer than the maximum response hold.

The useful result is not that the pricing API can survive every catalog failure. It is that it makes a limited promise: it can repeat a safe read for a specific failure, it can bound active work on each replica, and it stops when the retry budget runs out. If the catalog remains unavailable, return a failure rather than keep creating work that will not help the shopper.

**Key points**
- Verify success after a retry, rejection of a permanent failure, and retry exhaustion.
- Use concurrent callers and a controlled upstream to verify admission separately.
- Choose an explicit boundary and budget for each kind of resilience.
