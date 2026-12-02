# Adapter and Facade

At 10:15, an order service calls a new shipping provider for the first time. The order has a parcel weight of 1,250 grams, but the provider expects kilograms. The provider returns the price as an integer number of cents and calls a successful quote `QUOTED`. The order service expects a decimal dollar amount and does not know that status exists.

Getting the first quote working takes a few lines. The trouble starts when checkout and the support console copy those lines. One caller rounds the weight before sending it; another treats every unsuccessful response as an address rejection. Now the same parcel gets different answers depending on who asks.

Then both callers need to check whether the order is eligible for delivery and add a handling fee. Each caller picks an order for those steps. One contacts the provider before checking eligibility, spending part of its request budget on an order it cannot ship.

The team makes two changes. One object learns to speak the provider's language. Another gives both callers a single operation: quote delivery for this order. The provider can change its response format without changing checkout, and checkout no longer decides when to contact the provider.

**An adapter makes an existing component usable through an interface your code expects, while a facade gives callers a simpler entry point to several related operations.**

## Two Problems, Two Boundaries

A boundary is where one part of a program hands work to another. In this example, the application crosses two boundaries. At the first, checkout asks the delivery subsystem for an answer without knowing its steps. At the second, the delivery subsystem asks an external provider for a price without speaking the provider's protocol, meaning the rules for its requests and responses.

The **facade** owns the first boundary. Its public method takes a delivery request and returns a delivery quote. A caller does not have to remember to check eligibility first or apply the fee last. The method names the result the caller wants, not the steps needed to produce it.

The **adapter** owns the second boundary. The application defines an interface called `CarrierRates` with the argument and result types it wants to use. The adapter implements that interface using the provider's existing HTTP API. It converts grams to kilograms, cents to dollars, and provider statuses to application outcomes. Adapting a status is not just renaming it: an address rejection and an unreadable provider response require different decisions from the caller.

```mermaid
flowchart LR
    C["Checkout"] --> F["DeliveryQuoteFacade"]
    F --> P["DeliveryPolicy"]
    F --> A["CarrierRates adapter"]
    A --> N["Carrier API"]
```

1. `Checkout` calls `DeliveryQuoteFacade` to get one complete delivery quote. It does not select a carrier or run individual steps.
2. `DeliveryQuoteFacade` calls `DeliveryPolicy` first. If the order is ineligible, it stops before making a network call. The policy also supplies the handling fee once a carrier price is available.
3. `DeliveryQuoteFacade` calls the `CarrierRates adapter` through the application-owned `CarrierRates` interface. The application passes grams and expects a dollar amount.
4. The `CarrierRates adapter` calls the `Carrier API` using its request format. It interprets the response before returning to the facade, which adds the fee and returns the quote to checkout.

The two patterns can appear independently. If the provider already implements the interface your application expects, the facade does not need an adapter. If all a caller needs is a carrier price, an adapter may be sufficient. Needing both here is a consequence of two separate changes: the provider speaks a different language, and the application has a sequence it wants callers to follow consistently.

There is a cost to each boundary. Adding a Java interface means another type to read and another implementation to find when debugging. Adding a facade means choosing an owner for the workflow and resisting the temptation to put every delivery-related method on it. Keep each only where it removes a real obligation from callers.

**Key points**
- An adapter changes how a dependency is called and how its answers are interpreted.
- A facade changes what callers need to know to complete an operation.
- Use both only when you have both a contract mismatch and a workflow worth centralizing.

## Build the Delivery Quote

Use `spring-boot-starter-restclient` for the outbound HTTP client. Keep the following types in `com.example.delivery`, each in its own file. The application's Spring Boot entry point should scan that package. No web controller is needed to show the two boundaries: checkout and support code can both inject the same facade.

Start with the interface the delivery subsystem needs. `CarrierRates` accepts grams, returns a `BigDecimal` in US dollars, and promises that the answer excludes the application's handling fee. `BigDecimal` represents decimal values without the binary rounding that makes `double` a poor default for money. This deliberately single-currency example checks the provider's currency rather than interpreting any amount it receives as dollars. A request guarantees a nonblank postal code and a positive weight; the policy will make the separate decision about how heavy a parcel the service accepts.

```java
package com.example.delivery;

import java.math.BigDecimal;

public interface CarrierRates {
    BigDecimal quoteUsd(String postalCode, int grams);

    final class AddressNotServed extends RuntimeException {
        public AddressNotServed() {
            super("Carrier does not serve the destination");
        }
    }

    final class ProviderFailure extends RuntimeException {
        public ProviderFailure(String message) {
            super(message);
        }

        public ProviderFailure(String message, Throwable cause) {
            super(message, cause);
        }
    }
}
```

```java
package com.example.delivery;

public record DeliveryRequest(String postalCode, int grams) {
    public DeliveryRequest {
        if (postalCode == null || postalCode.isBlank() || grams <= 0) {
            throw new IllegalArgumentException(
                    "A postal code and positive parcel weight are required");
        }
    }
}
```

For the fictional provider, Northstar, assume an HTTP `POST` to `/quotes`. The body has `destinationPostalCode` and `weightKg`. An HTTP 200 response with `QUOTED` includes `amountMinor` and `currency`; `ADDRESS_NOT_SERVED` means the destination cannot be served. In this contract, `POST` calculates a quote without purchasing anything. Do not infer that property for another provider merely from the endpoint name.

`RestClient` is Spring's synchronous HTTP client: this operation waits for a response on the calling thread. The adapter takes it through the constructor. Only the adapter names Northstar's request fields, response fields, route, and statuses.

```java
package com.example.delivery;

import java.math.BigDecimal;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

final class NorthstarRatesAdapter implements CarrierRates {
    private final RestClient client;

    NorthstarRatesAdapter(RestClient client) {
        this.client = client;
    }

    @Override
    public BigDecimal quoteUsd(String postalCode, int grams) {
        var request = new NorthstarRequest(
                postalCode, BigDecimal.valueOf(grams, 3)); // Grams to kilograms.

        NorthstarReply reply;
        try {
            reply = client.post()
                    .uri("/quotes")
                    .body(request)
                    .retrieve()
                    .body(NorthstarReply.class);
        } catch (RestClientException failure) {
            throw new ProviderFailure("Northstar quote request failed", failure);
        }

        if (reply == null) {
            throw new ProviderFailure("Northstar returned an empty quote");
        }
        if ("ADDRESS_NOT_SERVED".equals(reply.status())) {
            throw new AddressNotServed();
        }
        if (!"QUOTED".equals(reply.status())
                || !"USD".equals(reply.currency())
                || reply.amountMinor() == null
                || reply.amountMinor() < 0) {
            throw new ProviderFailure("Northstar returned an invalid quote");
        }

        return BigDecimal.valueOf(reply.amountMinor(), 2); // Cents to dollars.
    }

    record NorthstarRequest(String destinationPostalCode, BigDecimal weightKg) {}

    record NorthstarReply(String status, Long amountMinor, String currency) {}
}
```

The response uses `Long`, not `long`, so a missing amount can be distinguished from an explicit zero-cent quote. The normal result for 1,250 grams and `amountMinor: 725` is a request weight of `1.250` kilograms and a carrier price of `7.25` dollars. The adapter preserves the provider exception as a cause when Spring reports a client error; it does not require higher-level code to catch HTTP exceptions to determine whether the provider failed.

Now implement the workflow. Keep the eligibility and fee rules in `DeliveryPolicy`; keep their order in `DeliveryQuoteFacade`. For this example, parcels over 20,000 grams are ineligible, and the fee is `1.50` dollars. The quote exposes its two components so a caller can display a breakdown without reimplementing the formula.

```java
package com.example.delivery;

import java.math.BigDecimal;
import org.springframework.stereotype.Component;

@Component
final class DeliveryPolicy {
    void requireEligible(DeliveryRequest request) {
        if (request.grams() > 20_000) {
            throw new IllegalArgumentException("Parcel exceeds 20 kilograms");
        }
    }

    BigDecimal handlingFeeUsd() {
        return new BigDecimal("1.50");
    }
}
```

```java
package com.example.delivery;

import java.math.BigDecimal;

public record DeliveryQuote(BigDecimal carrierUsd, BigDecimal handlingUsd) {
    public BigDecimal totalUsd() {
        return carrierUsd.add(handlingUsd);
    }
}
```

```java
package com.example.delivery;

import org.springframework.stereotype.Service;

@Service
public final class DeliveryQuoteFacade {
    private final DeliveryPolicy policy;
    private final CarrierRates rates;

    DeliveryQuoteFacade(DeliveryPolicy policy, CarrierRates rates) {
        this.policy = policy;
        this.rates = rates;
    }

    public DeliveryQuote quote(DeliveryRequest request) {
        policy.requireEligible(request); // Reject locally before spending a call.
        var carrierUsd = rates.quoteUsd(request.postalCode(), request.grams());
        return new DeliveryQuote(carrierUsd, policy.handlingFeeUsd());
    }
}
```

The small configuration class below turns the implementation into a Spring bean, an object managed by the application context. It uses Boot's `RestClient.Builder` and chooses the JDK HTTP transport explicitly. The two durations are example settings, not production defaults.

```java
package com.example.delivery;

import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class CarrierConfiguration {
    @Bean
    CarrierRates carrierRates(
            RestClient.Builder builder,
            @Value("${delivery.northstar.base-url}") String baseUrl) {
        var transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300))
                .build();
        var factory = new JdkClientHttpRequestFactory(transport);
        factory.setReadTimeout(Duration.ofSeconds(1));

        return new NorthstarRatesAdapter(builder
                .baseUrl(baseUrl)
                .requestFactory(factory)
                .build());
    }
}
```

In `application.yml`, use a reserved example hostname as a placeholder. Point the setting to a provider sandbox or HTTP test server before running a quote.

```yaml
delivery:
  northstar:
    base-url: https://northstar.example
```

```mermaid
flowchart TD
    R["DeliveryRequest"] --> E{"Eligible parcel?"}
    E -->|No| L["Local rejection"]
    E -->|Yes| Q["CarrierRates quote"]
    Q -->|No price| X["Carrier error"]
    Q -->|Price| B["DeliveryQuote"]
```

1. `DeliveryRequest` supplies the postal code and grams for the operation.
2. `Eligible parcel?` checks the 20,000-gram limit before asking for a price. `No` leads to `Local rejection`: the policy throws, and there is no HTTP request.
3. `Yes` leads to `CarrierRates quote`, which asks the configured adapter for a carrier price.
4. `No price` leads to `Carrier error`, either `AddressNotServed` or `ProviderFailure`. The facade lets the error propagate; it does not make up a total.
5. `Price` leads to `DeliveryQuote`. The facade pairs the price with the policy's fee, and `totalUsd()` gives `8.75` for the `7.25` carrier quote.

**Key points**
- Define the application contract before writing code against the provider's contract.
- Convert weight and monetary units, validate the currency, and translate failure meanings in the adapter.
- Put the order of the delivery steps in the facade; keep individual rules in the policy.

## Under the Hood

Neither pattern requires a Spring runtime feature. The facade calls Java methods, and the adapter implements a Java interface. Spring builds the objects and connects them. The HTTP client handles serialization, transport, and response decoding only after the facade reaches the adapter.

### Startup: Spring Builds the Object Graph

An object graph is a set of objects and the references that connect them. During startup, component scanning discovers `DeliveryPolicy`, `DeliveryQuoteFacade`, and `CarrierConfiguration`. `ClassPathBeanDefinitionScanner` registers bean definitions for scanned components. A bean definition is a recipe for creating a bean; registration does not construct the object. `ConfigurationClassBeanDefinitionReader` handles configuration class definitions and registers the `carrierRates` bean definition from the `@Bean` method.

In a Boot application, `DefaultListableBeanFactory` holds these definitions and resolves dependencies. When it creates the facade, it needs one `DeliveryPolicy` and one `CarrierRates` for the constructor. To supply the latter, Spring invokes the `carrierRates` factory method if that bean is not already available. That method creates a JDK `HttpClient`, puts it in a `JdkClientHttpRequestFactory`, builds the `RestClient`, and constructs `NorthstarRatesAdapter`. No quote request is sent during those steps. Spring then passes the policy and adapter references to the facade constructor.

The facade and adapter are singleton beans by default: Spring shares one instance of each within the bean factory. Their fields hold dependencies, not order data. Every quote has its own method arguments and local variables, so concurrent calls do not overwrite each other's weight or address.

### Runtime: One Quote Through Both Boundaries

```mermaid
sequenceDiagram
    participant C as Checkout
    participant F as Facade
    participant P as Policy
    participant A as Adapter
    participant H as HTTP client
    C->>F: Quote 1250 grams
    F->>P: Check eligibility
    P-->>F: Allowed
    F->>A: Ask for USD price
    A->>H: POST quote in kilograms
    H-->>A: QUOTED 725 cents
    A-->>F: Carrier price 7.25 USD
    F->>P: Get handling fee
    P-->>F: Fee 1.50 USD
    F-->>C: Quote totals 8.75 USD
```

1. `Checkout` calls `Facade` with a `DeliveryRequest` containing 1,250 grams and the destination postal code. This is a regular Java method call.
2. `Facade` asks `Policy` to check eligibility. `Policy` returns normally, shown as `Allowed`; no boolean result is needed because rejection throws an exception.
3. `Facade` calls `Adapter` through `CarrierRates.quoteUsd`. Java dispatches that interface call to the `NorthstarRatesAdapter` instance supplied at startup. Spring does not look up a bean by name for each quote.
4. `Adapter` creates `NorthstarRequest` and gives it to `HTTP client`. The configured `RestClient` resolves `/quotes` against the base URL. Its HTTP message conversion writes the record as JSON, and `JdkClientHttpRequestFactory` uses the JDK `HttpClient` to send it.
5. `HTTP client` receives the response. `retrieve().body(NorthstarReply.class)` obtains the response and decodes the successful JSON body into the reply record. The diagram abbreviates that record as `QUOTED 725 cents`; it also carries `USD`. By default, an HTTP 4xx or 5xx response raises a client exception here rather than continuing to the success-body mapping in the adapter.
6. `Adapter` checks the status, currency, and amount, then returns `7.25` USD to `Facade`. None of the provider response fields escape the adapter.
7. `Facade` asks `Policy` for the handling fee. `Policy` returns `1.50` USD, after the carrier price is known.
8. `Facade` returns `DeliveryQuote` to `Checkout`. The record holds both amounts; `totalUsd()` adds them when called and yields `8.75`.

The bean factory is not on the request path in this example. The call stack goes from checkout through the facade down to `RestClient`, which exposes a blocking API. The JDK transport can perform its own I/O work on internal threads, but the caller cannot finish the quote while waiting for the response. If the caller runs on a virtual thread, the wait can be cheaper than on a dedicated platform thread; it still consumes time, keeps the quote in flight, and uses downstream capacity.

The design puts two different lifetimes in plain sight. At startup you allocate reusable dependencies, including the HTTP client. On each call you create a request record, process a response record, and return a quote. Building an HTTP client for each quote would discard that separation and make connection reuse harder.

### See It Yourself

Put one breakpoint in `CarrierConfiguration.carrierRates` and another in `NorthstarRatesAdapter.quoteUsd`. Start the application. The first breakpoint shows the client being built without a postal code or weight. Then invoke `DeliveryQuoteFacade.quote` with a 1,250-gram parcel and a test server that returns HTTP 200 with `Content-Type: application/json` and the body `{"status":"QUOTED","amountMinor":725,"currency":"USD"}`. At the second breakpoint, inspect the call stack and step through the grams conversion and response mapping.

Now call the facade with 20,001 grams. The policy throws before the adapter breakpoint. That absence confirms the most important ordering rule in the workflow.

**Key points**
- Spring assembles the dependency graph at startup; ordinary Java calls execute the workflow.
- The adapter converts the request before I/O and interprets the result after I/O.
- Reused beans hold dependencies; per-quote state stays in arguments and local variables.

## Failure, Load, and the Tempting Shortcut

The most damaging adapter mistake is turning an unknown result into a valid-looking one. In the following version, a timeout, an unreadable response, and a genuine zero-dollar quote can all reach checkout as `0.00`. The facade returns a `DeliveryQuote` with a `0.00` carrier amount and a `1.50` handling fee. Its `totalUsd()` method yields `1.50`. The customer sees a plausible number, and the application has lost the information it needed to explain why the number is wrong.

```java
package com.example.delivery;

import java.math.BigDecimal;

public final class ZeroOnFailureRates implements CarrierRates {
    private final CarrierRates delegate;

    public ZeroOnFailureRates(CarrierRates delegate) {
        this.delegate = delegate;
    }

    @Override
    public BigDecimal quoteUsd(String postalCode, int grams) {
        try {
            return delegate.quoteUsd(postalCode, grams);
        } catch (ProviderFailure failure) {
            return new BigDecimal("0.00"); // Wrong: no known price is not free.
        }
    }
}
```

`NorthstarRatesAdapter` keeps `ProviderFailure` distinct from `AddressNotServed` and checks for a missing or negative decoded amount. That is not strict wire-format validation: by default, Jackson can truncate a fractional JSON number such as `725.9` when decoding it into a `Long`. To enforce Northstar's integer-amount contract, reject that coercion or validate the JSON token before converting it. The caller can ask the customer to check an unserved destination. For a provider failure, it can say that a quote is currently unavailable, without implying that the destination is invalid. A business-approved fallback price would need its own rule and a way to identify it as an estimate. It should not masquerade as a carrier quote.

The most damaging facade mistake is treating its existence as permission to hide expensive work. The method name `quote` does not tell an operator how many outbound calls it makes. Adding a second carrier or a retry changes the latency and load seen by the caller. Make those costs explicit when you extend the workflow.

```mermaid
flowchart TD
    O["Carrier outcome"] --> Q{"Usable price?"}
    Q -->|Yes| T["Return DeliveryQuote"]
    Q -->|No| D{"Destination rejected?"}
    D -->|Yes| A["Ask for address review"]
    D -->|No| U["Report quote unavailable"]
```

1. `Carrier outcome` is the result of one adapter call: a valid price, a known address rejection, or a provider failure.
2. `Usable price?` separates a valid price, including a legitimate zero, from errors. `Yes` reaches `Return DeliveryQuote`, where the facade returns the carrier price and the handling fee together. Callers can get the sum with `totalUsd()`.
3. `No` reaches `Destination rejected?`, which distinguishes `AddressNotServed` from `ProviderFailure`. It does not inspect raw provider status text.
4. `Yes` reaches `Ask for address review`: the calling feature can explain that the carrier does not serve this destination.
5. `No` reaches `Report quote unavailable`: the calling feature reports that it cannot obtain a price. It neither blames the address nor returns a fabricated total.

Under load, slow calls accumulate. At a steady rate of 100 quote requests per second reaching the carrier and an average wait of one second, about 100 requests are waiting for the carrier on average. That is arithmetic, not a benchmark. A longer wait ties up more in-flight work, and retries can increase traffic to the dependency that is already struggling. Set a limit on concurrent carrier calls based on what the application and provider can handle. Decide whether surplus calls should wait briefly or fail fast; an unbounded queue just moves the wait elsewhere.

The transport settings in the example limit particular parts of the HTTP operation. They are not a one-second deadline for checkout, which also does local work and may call other dependencies. Give the whole caller operation a time budget, then allocate the outbound call only part of it. Retry only when you can identify a failure likely to clear, the operation is safe to repeat, and a retry still fits that budget. The adapter makes one `RestClient` call and does not retry at the application level. The JDK HTTP client can still retry connection failures internally.

Finally, observe the two boundaries separately. Measure the duration and outcome of the full facade operation and of the outbound carrier call. A rise in local eligibility rejections should not look like a Northstar outage. Use bounded labels such as carrier name and outcome category; do not use postal codes or complete URLs containing customer data as metric labels. Keep raw request and response bodies out of routine logs.

**Key points**
- An unavailable price, an unserved address, and a real zero price are different outcomes.
- A facade hides workflow details from callers, not latency and capacity costs from operators.
- Bound time and concurrency at the dependency, and measure the whole workflow separately.

## What Adapter and Facade Are NOT

```mermaid
flowchart TD
    N["Reason for a new type"] --> C{"Expected contract differs?"}
    N --> W{"Workflow worth centralizing?"}
    C -->|Yes| A["Adapter candidate"]
    C -->|No| D["No adapter needed"]
    W -->|Yes| F["Facade candidate"]
    W -->|No| S["No facade needed"]
```

1. `Reason for a new type` starts the design review. Evaluate the contract and workflow independently.
2. `Expected contract differs?` checks for a mismatch in types, units, operations, or error meanings. If there is a mismatch, consider an adapter that resolves it.
3. `Workflow worth centralizing?` asks whether callers should be relieved of coordinating the steps. If so, consider a facade that owns their order and outcome.
4. If both answers are yes, consider both patterns. If both are no, keep the direct call.

### An Adapter Is Not Just a Data Mapper

A data mapper translates values between representations. Converting `725` cents to `7.25` dollars is mapping. The Northstar adapter also provides an operation that the provider did not directly offer to the application: `quoteUsd` with grams as input and application-level failure meanings. It uses mapping to implement that operation.

If all you need is to convert one already-loaded record into another, use a conversion function or a small mapper. You do not need an application interface and an integration object merely to call `BigDecimal.valueOf`.

### A Facade Is Not a Directory of Services

A facade that exposes `getDeliveryPolicy()` and `getCarrierRates()` gives its caller more objects but no finished operation. Every caller still decides which rule runs first, what happens on rejection, and when to add the fee. That design keeps the very dependency the facade was meant to remove.

Prefer the operation name `quote` and a result the caller can use. Conversely, do not route unrelated delivery operations through that facade just because they mention a parcel. Buying a label has different failure consequences and deserves a separately named operation with those consequences visible to callers.

### Neither Pattern Creates a Transaction

A transaction is a unit of work that a participating resource can commit or roll back. A single facade call looks like one operation in Java; that does not make its local and remote effects atomic. If you extend the subsystem to buy a label and then write an order row, rolling back the database write does not cancel the carrier's purchase.

The quote workflow avoids that problem by not purchasing anything. Keep that property explicit. If a different provider reserves capacity as part of quoting, the adapter cannot erase the reservation by returning a decimal. You need to revisit the application contract and decide who owns that side effect.

**Key points**
- Mapping is one tool an adapter can use; it is not the whole contract.
- A facade gives callers an operation, not a list of dependencies.
- Combining steps in one method does not make their side effects atomic.

## Putting It All Together

Suppose support adds a quick quote to its order screen. Inject `DeliveryQuoteFacade` and give it a `DeliveryRequest`. Support now gets the same weight limit, fee, and error meanings as checkout. It can choose different wording for a provider failure, but it cannot accidentally run the carrier call before eligibility unless it bypasses the facade.

Test each boundary for the rule it owns. The facade test can use a stand-in for `CarrierRates`, meaning a small implementation that returns a controlled value in place of the real adapter. Here the stand-in throws an assertion error if an ineligible parcel reaches it. No Spring context or network is necessary to verify the order of those two steps.

```java
package com.example.delivery;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.math.BigDecimal;
import org.junit.jupiter.api.Test;

class DeliveryQuoteFacadeTest {
    @Test
    void combinesCarrierPriceAndHandlingFee() {
        CarrierRates rates = (postalCode, grams) -> new BigDecimal("7.25");
        var facade = new DeliveryQuoteFacade(new DeliveryPolicy(), rates);

        var result = facade.quote(new DeliveryRequest("02139", 1_250));

        assertEquals(new BigDecimal("8.75"), result.totalUsd());
    }

    @Test
    void rejectsAnOversizeParcelBeforeCallingCarrier() {
        CarrierRates rates = (postalCode, grams) -> {
            throw new AssertionError("Ineligible parcel reached the carrier");
        };
        var facade = new DeliveryQuoteFacade(new DeliveryPolicy(), rates);

        assertThrows(IllegalArgumentException.class,
                () -> facade.quote(new DeliveryRequest("02139", 20_001)));
    }
}
```

Test the adapter against a controlled HTTP server so the test exercises serialization as well as Java branching. Check that the outgoing JSON represents `1.250` kilograms for 1,250 grams. Return `QUOTED` with `725` cents and verify `7.25`. Then return HTTP 200 with `ADDRESS_NOT_SERVED` and verify `AddressNotServed`. Verify that an incomplete `QUOTED` reply and an HTTP 4xx or 5xx response each produce `ProviderFailure`. If the adapter must reject every non-2xx response, add an explicit status rule and test it with a 3xx response carrying an otherwise valid quote body. A facade test with a stand-in cannot tell you whether the real provider receives kilograms or grams.

```mermaid
flowchart LR
    F["Fee or eligibility changes"] --> W["Policy and facade tests"]
    N["Provider contract changes"] --> A["Adapter HTTP tests"]
    C["New quote caller"] --> Q["DeliveryQuoteFacade quote"]
```

1. `Fee or eligibility changes` leads to `Policy and facade tests`. Verify the new rule and preserve the guarantee that an ineligible parcel does not reach the carrier.
2. `Provider contract changes` leads to `Adapter HTTP tests`. Verify the revised request and response formats while keeping application-level meanings intact where the provider still supports them.
3. `New quote caller` leads to `DeliveryQuoteFacade quote`. Give the caller the existing operation rather than a copy of its sequence.

This is the design check to use in review: ask where the next plausible change goes. If Northstar renames a JSON field, change the adapter and its tests. If the fee becomes `2.00`, change the policy and its expectations. If a caller needs a different message when Northstar is down, change that caller's presentation. The boundaries earn their place when these changes stay separate.

**Key points**
- Test the facade for call order and business results without a network.
- Test the adapter with real HTTP messages for units, decoding, and failure meanings.
- Keep provider changes, policy changes, and caller presentation changes in different places.
