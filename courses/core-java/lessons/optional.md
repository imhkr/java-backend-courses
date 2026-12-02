# Optional

A bookstore charges 399 cents to ship to the northeast. Most other merchants use the regional rate of 599 cents. Checkout looks for a merchant-specific rate first, then tries the regional rate if the merchant has no usable one.

The first implementation returns `null`, meaning no object reference, when it cannot find a rate. One caller remembers to check for it. Another reads the price directly and throws a `NullPointerException`. A third substitutes zero, so a missing rate becomes free shipping even though zero is also a valid, deliberately configured price.

Changing the lookup’s return type makes the missing case visible, but the caller still has a decision to make. A draft order can show no estimate yet. A checkout that is about to collect payment must either produce a price or report that it cannot price the shipment.

The revised checkout separates finding a rate from deciding what to do without one. It also waits to read the regional rate until it knows it needs it. That detail matters when the rate book moves from memory to a database.

**An `Optional<T>` instance represents either one non-null value of type `T` or the ordinary absence of a value. A method returning `Optional<T>` should return an instance, not `null`.**

## Model the Missing Rate

Start with the question your method answers. `findMerchantRate` asks whether a rate is stored for a merchant and a shipping zone. It does not ask whether the rate can be used at checkout. A disabled rate is still a stored rate; the pricing code decides whether it is eligible.

A *repository* is an interface the application uses to read or write stored data without depending on how that data is stored. Here, `RateBook` is a read-only repository. Its contract distinguishes a successful lookup that finds nothing from a lookup that fails. The first returns an empty `Optional`; the second reports an error.

```mermaid
flowchart TD
    A["Read stored rate"] --> B["Successful read found a rate?"]
    A --> E["Read failed"]
    B -->|Yes| C["Present Optional"]
    B -->|No| D["Empty Optional"]
    E --> F["Propagate error"]
```

1. **Read stored rate** asks the repository for one key, such as `bookshop` and `US-NE`. A successful read gets to **Successful read found a rate?**; a failed read takes the separate **Read failed** path.
2. A yes at **Successful read found a rate?** produces a **Present Optional**. That includes disabled rates and rates whose price is zero.
3. A no at **Successful read found a rate?** produces an **Empty Optional**. The read worked; there was no match.
4. **Read failed** leads to **Propagate error**, because a failed read cannot tell you whether a rate exists.

A Java record carries named values. This one keeps the configured price and the enabled flag separate. A zero-cent rate is valid; a negative one is rejected at construction rather than treated as missing later.

```java
package com.example.shipping;

public record ShippingRate(int cents, boolean enabled) {
    public ShippingRate {
        if (cents < 0) {
            throw new IllegalArgumentException("Shipping cents must not be negative");
        }
    }
}
```

The repository uses `Optional<ShippingRate>` for both lookups. The type argument `ShippingRate` tells the caller what it can get if a result is present. The `Optional` reference itself must never be `null`.

```java
package com.example.shipping;

import java.util.Optional;

public interface RateBook {
    Optional<ShippingRate> findMerchantRate(String merchant, String zone);

    Optional<ShippingRate> findZoneRate(String zone);
}
```

Use `Optional.of(rate)` when `rate` must be non-null: it throws `NullPointerException` if that assumption is false. Use `Optional.empty()` when you already know there is no result. Use `Optional.ofNullable(rate)` at a boundary where the source documents that a returned `null` means no result. Choosing the factory is part of the contract: `ofNullable` would hide a defect if `null` were not a legitimate outcome.

The examples share one package. Put each public top-level type in its own file, named after the type, under `src/com/example/shipping`. Keep nested types inside their enclosing types. The in-memory repository in the next section implements the same contract a database-backed implementation would expose.

**Key points**
- Define what an empty result means for each method.
- A stored but disabled rate, a missing rate, and a failed read are different outcomes.
- Return `Optional.empty()` rather than `null` for absence. A present `Optional` cannot contain `null`.

## Compose the Lookup

A *fallback* is the next source you try when the preferred source yields no usable result. Checkout prefers the merchant rate and falls back to the zone rate. Both candidates have to be enabled. Only after choosing a rate does checkout read its price.

```mermaid
flowchart TD
    A["Merchant lookup"] --> B["Merchant rate eligible?"]
    B -->|Yes| E["Chosen rate"]
    B -->|No| C["Zone lookup"]
    C --> D["Zone rate eligible?"]
    D -->|Yes| E
    D -->|No| F["No eligible rate"]
    E --> G["Return cents"]
    F --> H["Throw missing rate exception"]
```

1. **Merchant lookup** reads the rate for this merchant and zone. **Merchant rate eligible?** asks whether the returned rate exists and is enabled.
2. A yes at **Merchant rate eligible?** goes directly to **Chosen rate**. A no, whether the rate is missing or disabled, starts **Zone lookup**.
3. **Zone lookup** reads the regional rate. **Zone rate eligible?** applies the same existence and enabled checks.
4. A yes at **Zone rate eligible?** goes to **Chosen rate**. A no produces **No eligible rate**.
5. **Chosen rate** leads to **Return cents**, including a deliberately configured zero. **No eligible rate** leads to **Throw missing rate exception**, because checkout requires a price.

In the in-memory implementation, a `Map` associates each key with a value. `Map.copyOf` disallows null keys and values, so `Map.get` returning `null` for a valid key means the key was not found. This is a good place for `ofNullable`: it translates the map’s convention once, before the result reaches a caller.

```java
package com.example.shipping;

import java.util.Map;
import java.util.Optional;

public final class InMemoryRateBook implements RateBook {
    private final Map<MerchantZone, ShippingRate> merchantRates;
    private final Map<String, ShippingRate> zoneRates;

    public InMemoryRateBook(
            Map<MerchantZone, ShippingRate> merchantRates,
            Map<String, ShippingRate> zoneRates) {
        this.merchantRates = Map.copyOf(merchantRates);
        this.zoneRates = Map.copyOf(zoneRates);
    }

    @Override
    public Optional<ShippingRate> findMerchantRate(String merchant, String zone) {
        return Optional.ofNullable(merchantRates.get(new MerchantZone(merchant, zone)));
    }

    @Override
    public Optional<ShippingRate> findZoneRate(String zone) {
        return Optional.ofNullable(zoneRates.get(zone));
    }

    public record MerchantZone(String merchant, String zone) {
    }
}
```

The quote service uses three kinds of callbacks, which are pieces of code passed to another method. A predicate tests a value and returns a boolean. A function transforms a value into another value. A supplier takes no input and produces a result when called. `ShippingRate::enabled` and `ShippingRate::cents` are *method references*: they name methods to use as callbacks without calling the methods at the point where you write the reference.

```java
package com.example.shipping;

import java.util.Objects;
import java.util.Optional;

public final class ShippingQuotes {
    private final RateBook rates;

    public ShippingQuotes(RateBook rates) {
        this.rates = Objects.requireNonNull(rates);
    }

    public Optional<ShippingRate> eligibleRate(String merchant, String zone) {
        return rates.findMerchantRate(merchant, zone)
                .filter(ShippingRate::enabled)
                .or(() -> rates.findZoneRate(zone).filter(ShippingRate::enabled));
    }

    public int quoteInCents(String merchant, String zone) {
        return eligibleRate(merchant, zone)
                .map(ShippingRate::cents)
                .orElseThrow(() -> new MissingShippingRateException(merchant, zone));
    }

    public static final class MissingShippingRateException extends RuntimeException {
        public MissingShippingRateException(String merchant, String zone) {
            super("No active shipping rate for " + merchant + " in " + zone);
        }
    }
}
```

`filter` keeps a present value if the predicate passes. In `eligibleRate`, the merchant rate can therefore become empty in two ways: the repository found nothing, or it found a disabled rate. `or` calls its supplier only for an empty result and expects the supplier to return another `Optional`, since the fallback lookup can miss too.

`map` changes what a present result contains. Here it changes a `ShippingRate` to its price, represented as an `Integer` inside the `Optional` because a generic type cannot hold a primitive `int` directly. `orElseThrow` returns that price if present and calls the exception supplier only if empty. Returning from `quoteInCents` converts the `Integer` back to `int`.

A draft preview has a different contract: the zone may not have been entered, and an estimate is not required. If you used `map` to call `eligibleRate`, the result would be `Optional<Optional<ShippingRate>>`: an outer layer for whether a zone was entered and an inner layer for whether a rate was found. This preview does not need those two layers. `flatMap` expects a function that already returns an `Optional` and uses that result directly.

```java
package com.example.shipping;

import java.util.Objects;
import java.util.Optional;

public final class ShippingPreview {
    private final ShippingQuotes quotes;

    public ShippingPreview(ShippingQuotes quotes) {
        this.quotes = Objects.requireNonNull(quotes);
    }

    public Optional<Integer> previewInCents(String merchant, String enteredZone) {
        return Optional.ofNullable(enteredZone)
                .flatMap(zone -> quotes.eligibleRate(merchant, zone))
                .map(ShippingRate::cents);
    }
}
```

`enteredZone` may be `null` at this input boundary. A blank or invalid zone is a separate validation question. The preview intentionally returns empty both when no zone was entered and when no eligible rate was found. If the interface needs to tell a user which action to take, preserve that distinction instead of combining the two cases.

**Key points**
- Use `filter` to test a candidate and `or` to try another lookup only when needed.
- Use `map` for a plain result and `flatMap` for a result that is already optional.
- Apply checkout’s missing-rate policy at the point where checkout requires a price.

## Under the Hood

In OpenJDK 25, `java.util.Optional` is a final class with one instance field: a private, final reference named `value`. There is no separate presence flag. A non-null field means present, and a null field means empty. The class initializes a shared empty instance when the JVM initializes `Optional`. Sharing that instance is an implementation detail, not an identity guarantee you can rely on.

Application setup constructs the rate book, makes the immutable maps, and passes the rate book to `ShippingQuotes`. It does not build an `Optional` pipeline ahead of time. Each call executes the chain using ordinary method calls. `Optional.ofNullable` returns the shared empty instance for `null` in OpenJDK and constructs a wrapper for a non-null value.

Follow one quote for `outlet` in `US-NE`. The merchant has a configured rate, but it is disabled. The `Optional` lane below represents whichever wrapper receives a call at that step; it is not one object changing its contents.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Service as Quotes
    participant Store as RateBook
    participant Wrapper as Optional
    App->>Service: quoteInCents for outlet
    Service->>Store: findMerchantRate
    Store-->>Service: Present disabled rate
    Service->>Wrapper: filter
    Wrapper-->>Service: Empty
    Service->>Wrapper: or
    Wrapper->>Service: Run zone supplier
    Service->>Store: findZoneRate
    Store-->>Service: Present zone rate
    Service->>Wrapper: filter
    Wrapper-->>Service: Present zone rate
    Service-->>Wrapper: Return supplier result
    Wrapper-->>Service: Return zone Optional
    Service->>Wrapper: map cents
    Wrapper-->>Service: Present boxed cents
    Service->>Wrapper: orElseThrow
    Wrapper-->>Service: Return boxed cents
    Service-->>App: Return 599 cents
```

1. **Caller** invokes `quoteInCents` on **Quotes**. Inside `eligibleRate`, **Quotes** calls `findMerchantRate` on **RateBook**. The map lookup finds a record, so **RateBook** uses `ofNullable` and returns a present wrapper containing the disabled rate.
2. **Quotes** calls `filter` on **Optional**. The wrapper is present, so `filter` calls the predicate through `Predicate.test`. The predicate calls `ShippingRate.enabled`, gets `false`, and **Optional** returns empty to **Quotes**. It does not modify the original wrapper.
3. **Quotes** calls `or` on the empty **Optional**. Because there is no value to keep, `or` calls `Supplier.get`, which enters the zone lambda written in **Quotes**.
4. The lambda in **Quotes** calls `findZoneRate` on **RateBook**. **RateBook** finds the enabled regional rate and returns a present wrapper. The lambda then calls `filter` on that **Optional**. The predicate passes, so `filter` returns the same wrapper to **Quotes**.
5. The lambda in **Quotes** returns that wrapper to the waiting `or` call. **Optional** checks that the supplier did not return `null`, then returns the zone wrapper to **Quotes**. This is the value returned by `eligibleRate`.
6. **Quotes** calls `map` on the present **Optional**. `map` invokes `Function.apply`, which calls `ShippingRate.cents`. The primitive price is *boxed*, meaning converted to an `Integer` reference. `map` wraps the result with `ofNullable` and returns the present price to **Quotes**.
7. **Quotes** calls `orElseThrow`. The **Optional** already has a value, so it returns the `Integer` without calling the exception supplier. **Quotes** unboxes it to an `int` and returns `599` to **Caller**.

If the merchant rate were present and enabled, `filter` would return its receiver and `or` would return it without invoking the zone supplier. If neither rate were eligible, `map` would skip the price function, and `orElseThrow` would call the exception supplier and throw the resulting exception.

There is a useful asymmetry between `map` and `flatMap`. In `map`, a mapper returning `null` becomes an empty result because `map` uses `ofNullable`. In `flatMap`, the mapper is responsible for returning an `Optional`. Returning `null` there throws `NullPointerException`, as does returning `null` from an invoked `or` supplier. A method like `map(ShippingRate::cents)` cannot return `null` from its primitive accessor, but a mapper that reads a nullable reference can turn a data defect into an apparent miss. Use that behavior only if `null` means absence at that step.

With `javac`, the lambdas and method references in this example are emitted as `invokedynamic` instructions. Those instructions link the code that supplies an implementation of the callback interface. The zone supplier captures the service instance and `zone` so it can use them if `get` is called. Creating or obtaining the callback and executing its body are separate events. That distinction explains why constructing a lambda does not itself read the zone rate.

All the calls in the diagram run on the caller’s thread. `Optional` does not start a task, retry a read, catch an exception, or impose a timeout. If a future `findZoneRate` implementation waits for a database connection, the calling thread waits there too.

There are costs even with an in-memory rate book: a lookup key, present wrappers, and, for the price mapping, boxing. Those operations do not necessarily translate into a fresh heap allocation each time. Boxing may reuse an `Integer`, and the just-in-time compiler may eliminate an allocation if it can prove the object does not escape the compiled code. Do not assume that either always happens. If profiling shows that boxing matters on a measured hot path, consider keeping the price primitive at that boundary or using `OptionalInt` where an optional integer is the actual contract. It is a separate type, not a drop-in replacement for the reference-valued pipeline.

### See It Yourself

Once you have collected all the example types, compile them with JDK 25 and use `javap`, the JDK class-file disassembler:

```bash
javac --release 25 -d out src/com/example/shipping/*.java
javap -classpath out -c -p com.example.shipping.ShippingQuotes
javap -c -p java.util.Optional
```

In `ShippingQuotes`, look for `invokedynamic` near the callback arguments and the calls to `filter`, `or`, `map`, and `orElseThrow`. In `Optional`, inspect `or`: the branch that returns the present receiver comes before the call to `Supplier.get`. To see the consequence at run time, put a debugger breakpoint in `InMemoryRateBook.findZoneRate` and run `ShippingDemo` from the final section. The enabled `bookshop` override does not enter that method; the disabled `outlet` override does.

**Key points**
- `Optional` uses a reference to represent presence; it does not mutate as a chain runs.
- `filter`, `map`, and `or` call their callbacks only on the branches that need them.
- The chain runs on the caller’s thread, including any blocking work done by a callback.

## Make Fallbacks Safe Under Load

Suppose checkout already has a cached price for this request. The cache is a store of previously computed results. On a cache hit, the fallback should not read the rate table at all. Choosing the wrong unwrapping method can make that read happen on every hit.

```java
package com.example.shipping;

import java.util.Objects;
import java.util.Optional;
import java.util.function.IntSupplier;

public final class QuoteFallbacks {
    private final IntSupplier loadDefaultCents;

    public QuoteFallbacks(IntSupplier loadDefaultCents) {
        this.loadDefaultCents = Objects.requireNonNull(loadDefaultCents);
    }

    public int eager(Optional<Integer> cachedCents) {
        return cachedCents.orElse(loadDefaultCents.getAsInt()); // Loads even on a hit.
    }

    public int lazy(Optional<Integer> cachedCents) {
        return cachedCents.orElseGet(loadDefaultCents::getAsInt); // Loads only on a miss.
    }
}
```

An `IntSupplier` takes no input and returns an `int`. The bound method reference `loadDefaultCents::getAsInt` names the method on an existing supplier; it does not invoke it. `orElseGet` receives a callback that invokes the method and boxes the result if the cache is empty. In contrast, Java must evaluate `loadDefaultCents.getAsInt()` before calling `orElse`, which receives a value, not an instruction for how to obtain one.

```mermaid
flowchart TD
    A["Cached price present"] --> B["Call with orElse"]
    A --> C["Call with orElseGet"]
    B --> D["Evaluate fallback argument"]
    D -->|Lookup succeeds| E["Return cached price"]
    D -->|Lookup throws| F["Propagate lookup failure"]
    C --> G["Skip supplier body"]
    G --> E
```

1. **Cached price present** is the same input for both branches. **Call with orElse** passes a fallback value; **Call with orElseGet** passes a callback.
2. **Call with orElse** first has to **Evaluate fallback argument**. If the lookup succeeds, `orElse` can finally run and **Return cached price**, ignoring the lookup result.
3. If **Evaluate fallback argument** throws, the caller sees **Propagate lookup failure** even though it had a cached price. `orElse` is never entered.
4. **Call with orElseGet** reaches **Skip supplier body** on a hit, then **Return cached price**. There is no fallback read that can fail on this path.

Use `orElse` for a value you already have, such as a fixed display label. Use `orElseGet` when producing a plain fallback value takes work. Use `or` when the fallback can itself be absent and you want to keep working with an `Optional`. Be careful about where the work sits: `clientFactory()::load` calls `clientFactory()` when evaluating the method reference, while `() -> clientFactory().load()` puts both calls inside the supplier body.

On a warm cache, the eager version sends an unnecessary read for every hit that reaches it. Those reads still compete for database connections and can delay requests that genuinely need a fallback. The lazy version removes that work from hits, but it does not limit work on misses. If many requests miss at once, each can still reach the database. Track hits, misses, fallback reads, and read failures separately so you can tell whether you have unnecessary work, a cold cache, or a failing dependency.

A second production pitfall is turning a thrown storage error into an empty result. The following pair isolates the read boundary. The `Supplier<ShippingRate>` stands for a read API that returns `null` only when it completes successfully and finds no row.

```java
package com.example.shipping;

import java.util.Optional;
import java.util.function.Supplier;

public final class RateReadBoundary {
    private RateReadBoundary() {
    }

    public static Optional<ShippingRate> swallowFailure(Supplier<ShippingRate> read) {
        try {
            return Optional.ofNullable(read.get());
        } catch (RuntimeException failure) {
            return Optional.empty(); // Hides a failed read as a normal miss.
        }
    }

    public static Optional<ShippingRate> preserveFailure(Supplier<ShippingRate> read) {
        return Optional.ofNullable(read.get()); // Converts only a returned null.
    }
}
```

If the merchant read times out, `swallowFailure` can send checkout to the zone rate and charge a different price. If the zone read fails too, checkout can report a missing configuration when the actual problem is storage access. `preserveFailure` separates the cases. An application that deliberately permits degraded pricing should make that a named policy and record when it takes effect, rather than hiding it inside the return type.

**Key points**
- Java evaluates the argument to `orElse` before entering the method.
- `orElseGet` skips the supplier body on hits but does not control load on misses.
- Convert a documented no-result value to empty; do not silently convert read failures.

## What Optional Is NOT

Choose the return type based on what the caller needs to know, not on how many null checks you want to remove.

```mermaid
flowchart TD
    A["What must the caller know?"] --> B["A value is required"]
    A --> C["A value may be absent"]
    A --> D["Different outcomes need different actions"]
    B --> E["Return a value or report failure"]
    C --> F["Return Optional"]
    D --> G["Model outcomes explicitly"]
```

1. **What must the caller know?** starts with the contract, before you choose a type. If **A value is required**, **Return a value or report failure** so the caller never mistakes an incomplete operation for success.
2. If **A value may be absent** as an ordinary result, **Return Optional** to make the two successful outcomes visible.
3. If **Different outcomes need different actions**, **Model outcomes explicitly**. Do not force the caller to guess what an empty result means.

### Not a substitute for a required value

`optional.get()` throws `NoSuchElementException` if the wrapper is empty. An unchecked call to `get()` moves the error without giving it any business context. `quoteInCents` uses `orElseThrow` with `MissingShippingRateException` instead, so a failure identifies what could not be priced. If a method guarantees a result on success, give it a plain return type rather than forcing all callers to unwrap a value that should always be there.

An `Optional` return type does not make `return null;` illegal Java. That line still breaks the contract and can fail at the next `filter` or `map`. Use `return Optional.empty();` for a legitimate miss. If you do branch manually, inspect and use the same returned wrapper; checking a lookup once and calling it again to retrieve the value repeats the work and may observe a different result.

### Not a model for every outcome

`Optional<ShippingRate>` tells you whether you have a rate. It cannot tell you why you do not. The quote search intentionally treats “disabled merchant rate” and “no merchant rate” alike because both lead to the same zone lookup. An administration screen that needs to say “enable this override” or “create an override” cannot make that simplification.

When callers need to take different actions, use a result type that names the outcomes, or report operational failures through an appropriate exception. A successful search for multiple rates is different again: if there are no matches, an empty list usually says everything the caller needs. `Optional<List<ShippingRate>>` only helps if absent and present-but-empty have distinct, documented meanings.

### Not a default field, parameter, or wire format

Prefer `Optional` as a return type. Accepting it as an argument can make callers construct a wrapper just to call you, and it still leaves Java able to pass a null wrapper. Two clear operations, or an input type that represents a genuine draft state, often make a better API. A field of type `Optional` is legal, but choose it for the model rather than copying a method signature into stored state.

A wire format is the agreed representation sent between systems. An `Optional` field does not decide whether a JSON property should be omitted, set to `null`, or rejected when missing. Specify that at the boundary. In memory, `Optional` is also a *value-based* class: equal instances should be treated as interchangeable. Do not test whether a result is empty by comparing wrapper references with `==`, or use a wrapper as a monitor for synchronization.

**Key points**
- Return a plain value when success guarantees one; report missing required data explicitly.
- Use `Optional` only when one kind of absence is enough for the caller.
- Define input and wire contracts separately, and do not rely on wrapper identity.

## Putting It All Together

The rate book reports what is stored. `ShippingQuotes` owns pricing precedence and eligibility. `ShippingPreview` decides that an absent estimate is a normal result. Keeping those responsibilities separate lets checkout and the draft screen share the pricing logic without sharing the same failure policy.

```mermaid
flowchart TD
    A["ShippingDemo"] --> B["Required quote"]
    A --> C["Draft preview"]
    B -->|Eligible rate| D["Cents including zero"]
    B -->|No eligible rate| E["Missing rate exception"]
    C -->|Zone and eligible rate| F["Present preview cents"]
    C -->|No zone or no eligible rate| G["Empty preview"]
```

1. **ShippingDemo** constructs one rate book and exercises two entry points: **Required quote** and **Draft preview**. The diagram covers successful reads, not storage failures.
2. **Required quote** yields **Cents including zero** when the search selects an eligible rate. If a successful search has no eligible candidate, it yields **Missing rate exception** instead of inventing a price.
3. **Draft preview** yields **Present preview cents** when a zone was entered and an eligible rate exists. Without a zone it skips the rate search, and without an eligible rate it has nothing to display. Both cases yield **Empty preview**.

The demo uses an enabled override, a disabled override, a free-shipping override, and a region with no stored rate. The last case is caught only so the demo can print the outcome; a real checkout should handle it at the boundary that reports pricing failures.

```java
package com.example.shipping;

import java.util.Map;

public final class ShippingDemo {
    public static void main(String[] args) {
        RateBook rates = new InMemoryRateBook(
                Map.of(
                        new InMemoryRateBook.MerchantZone("bookshop", "US-NE"),
                        new ShippingRate(399, true),
                        new InMemoryRateBook.MerchantZone("outlet", "US-NE"),
                        new ShippingRate(449, false),
                        new InMemoryRateBook.MerchantZone("community", "US-NE"),
                        new ShippingRate(0, true)),
                Map.of("US-NE", new ShippingRate(599, true)));

        ShippingQuotes quotes = new ShippingQuotes(rates);
        ShippingPreview preview = new ShippingPreview(quotes);

        System.out.println("Bookshop: " + quotes.quoteInCents("bookshop", "US-NE"));
        System.out.println("Outlet: " + quotes.quoteInCents("outlet", "US-NE"));
        System.out.println("Community: " + quotes.quoteInCents("community", "US-NE"));
        System.out.println("Draft with zone: " + preview.previewInCents("bookshop", "US-NE")
                .map(cents -> cents + " cents").orElse("no preview"));
        System.out.println("Draft without zone: " + preview.previewInCents("bookshop", null)
                .map(cents -> cents + " cents").orElse("no preview"));

        try {
            quotes.quoteInCents("bookshop", "US-SW");
        } catch (ShippingQuotes.MissingShippingRateException failure) {
            System.out.println(failure.getMessage());
        }
    }
}
```

After compiling, run the demo:

```bash
java -cp out com.example.shipping.ShippingDemo
```

```text
Bookshop: 399
Outlet: 599
Community: 0
Draft with zone: 399 cents
Draft without zone: no preview
No active shipping rate for bookshop in US-SW
```

Notice what the output cannot prove on its own. `Bookshop: 399` would look the same if checkout had eagerly read the zone rate and thrown that result away. When testing a production implementation, check both the price and which reads happened. A recording implementation of `RateBook` can verify that the merchant hit skips the zone read, the disabled override triggers it once, and a failed merchant read does not trigger it at all.

**Key points**
- Normalize absence at the data boundary and apply fallback policy in the service.
- Leave absence visible to callers that can proceed without a value.
- Test which work is skipped as well as which value is returned.
