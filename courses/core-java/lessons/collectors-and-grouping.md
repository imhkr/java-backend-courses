# Collectors and Grouping

At 9 a.m., an operations dashboard needs one row per region: how many payments succeeded, how much money they moved, and which successful payment was largest. The input is a list of payment attempts. The dashboard does not need to keep those attempts after it builds the report.

Your first implementation uses three maps and updates them inside a loop. It works until a new requirement arrives: a region with only failed attempts must still appear, with a success count of zero. Moving one condition to the wrong part of the loop makes those regions disappear.

A stream gives you a way to describe which elements to process. It does not, by itself, say what state to keep as the elements arrive. That choice determines whether the report retains every payment or just the few values needed to answer the dashboard’s questions.

The design becomes easier to review when you separate two decisions: which region owns each attempt, and what state that region should keep. You can then change the report without rewriting the logic that assigns attempts to regions.

**A collector is a recipe for creating accumulation state, adding elements to it, merging partial states, and turning the completed state into a result.**

## Choose the Shape of the Result

A stream is a pipeline that reads elements from a source. Calling `collect` is a *terminal operation*: it runs the pipeline and returns a result. In `Collector<T, A, R>`, `T` is the input element type, `A` is the state that changes during collection, and `R` is the returned result type. The state and the result can be the same object, but they do not have to be.

Grouping splits the input into groups using a *classifier*, a function that computes a key for each element. `Payment::region` is a classifier. A *downstream collector* is the recipe applied to the elements of each group. If you omit it, `groupingBy` collects each group into a list. If you supply `counting()`, each group produces a count instead.

```mermaid
flowchart TD
    A["Payment attempts"] --> B["Region classifier"]
    B --> C["East group"]
    B --> D["West group"]
    C --> E["East count"]
    D --> F["West count"]
    E --> G["Counts by region"]
    F --> G
```
1. `Payment attempts` supplies each attempt to `Region classifier`, which reads its region.
2. `Region classifier` routes East keys to `East group` and West keys to `West group`. A group is created only when its key first appears.
3. `East group` updates `East count`, and `West group` updates `West count`. For this report, neither group needs to retain its payment objects.
4. `East count` and `West count` become the values in `Counts by region`, keyed by the regions that own them.

Start with money in cents and a single currency. The model rejects missing region keys at the boundary so that a payment cannot fail classification halfway through a report. Save each public type in a file named after the type, under `com/example/payments`.

```java
package com.example.payments;

import java.util.Objects;

public record Payment(String id, String region, long cents, boolean successful) {
    public Payment {
        Objects.requireNonNull(id, "id");
        Objects.requireNonNull(region, "region");
        if (cents < 0) {
            throw new IllegalArgumentException("cents must be non-negative");
        }
    }
}
```

Here are three shapes for the same data. The list version is useful when a caller needs to inspect the attempts. It is the wrong shape when the caller needs only a count. The third version uses `partitioningBy`, which always produces entries for both Boolean keys, even when one side is empty. Ordinary grouping does not promise an entry for a key it never sees.

```java
package com.example.payments;

import java.util.List;
import java.util.Map;

import static java.util.stream.Collectors.counting;
import static java.util.stream.Collectors.groupingBy;
import static java.util.stream.Collectors.partitioningBy;

public final class PaymentViews {
    private PaymentViews() {}

    public static Map<String, List<Payment>> attemptsByRegion(List<Payment> payments) {
        return payments.stream().collect(groupingBy(Payment::region));
    }

    public static Map<String, Long> attemptCounts(List<Payment> payments) {
        return payments.stream().collect(groupingBy(Payment::region, counting()));
    }

    public static Map<Boolean, Long> countsByOutcome(List<Payment> payments) {
        return payments.stream().collect(partitioningBy(Payment::successful, counting()));
    }
}
```

With three East attempts and one West attempt, `attemptCounts` returns `3` for East and `1` for West. Those are values, not a guarantee about which key appears first when you print the map. If all four attempts failed, `countsByOutcome` still returns `0` for `true`. If there were no North attempts, `attemptCounts` has no North entry. A region catalog, not a collector, tells you which unobserved regions should appear.

**Key points**
- Use `groupingBy` for one result per observed key and `partitioningBy` for exactly two Boolean buckets.
- Choose a downstream collector based on the state the report actually needs.
- Treat missing keys and zero-valued entries as different results.

## Keep the Rows You Mean to Keep

The dashboard’s zero-count requirement is about *where* the success condition runs. A filter on the stream decides which attempts reach the classifier. A downstream `filtering` collector decides which attempts contribute to an already selected group. If all West attempts failed, the first design deletes West from the report; the second keeps West and returns zero.

```mermaid
flowchart TD
    A["Failed West attempt"] --> B["Stream filter"]
    A --> C["Region grouping"]
    B --> D["No West entry"]
    C --> E["West bucket"]
    E --> F["Downstream filter"]
    F --> G["West count is zero"]
```
1. `Failed West attempt` is the only West input. The picture sends it down two alternative pipelines.
2. In the first pipeline, `Stream filter` drops the attempt before classification. The result has `No West entry` because no West attempt reaches grouping.
3. In the second pipeline, `Region grouping` uses the attempt’s key to create `West bucket`. The bucket exists even if nothing contributes to its value.
4. `Downstream filter` receives the attempt from `West bucket` and skips the count update. The count started at zero, so `West count is zero`.

The dashboard also needs multiple results from the same successful attempts. `summingLong` adds extracted `long` values. `maxBy` keeps the best element according to a comparator, a function that defines an ordering. It returns an `Optional`, a value that is either present or empty, because there might be no successful payment. `mapping` transforms a contributing element before sending it to another collector; here it lets the report retain a payment ID instead of a full payment.

`teeing` sends each contributing element to two downstream collectors, then merges their finished results. Nesting it once gives us three results: count, total, and largest success. Use this when the views share the same input and the merged result reads clearly. A short explicit loop can be easier to read if the metric rules start to diverge.

```java
package com.example.payments;

import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

import static java.util.stream.Collectors.counting;
import static java.util.stream.Collectors.filtering;
import static java.util.stream.Collectors.groupingBy;
import static java.util.stream.Collectors.mapping;
import static java.util.stream.Collectors.maxBy;
import static java.util.stream.Collectors.summingLong;
import static java.util.stream.Collectors.teeing;

public final class RegionalReports {
    private RegionalReports() {}

    public record RegionSummary(
            long successes, long totalCents, Optional<String> largestPaymentId) {}

    private record RankedPayment(long cents, String id) {}

    private record Amounts(long totalCents, Optional<String> largestPaymentId) {}

    private static final Comparator<RankedPayment> LARGEST_FIRST_CHOICE =
            Comparator.comparingLong(RankedPayment::cents)
                    .thenComparing(RankedPayment::id, Comparator.reverseOrder());

    public static Map<String, Long> missingFailureOnlyRegions(List<Payment> payments) {
        return payments.stream()
                .filter(Payment::successful) // Wrong: failed attempts never establish a region.
                .collect(groupingBy(Payment::region, counting()));
    }

    public static Map<String, Long> successfulCounts(List<Payment> payments) {
        return payments.stream().collect(groupingBy(
                Payment::region,
                filtering(Payment::successful, counting()))); // Right: group before filtering.
    }

    public static Map<String, RegionSummary> summaries(List<Payment> payments) {
        return payments.stream().collect(groupingBy(
                Payment::region,
                filtering(Payment::successful, teeing(
                        counting(),
                        teeing(
                                summingLong(Payment::cents),
                                mapping(
                                        (Payment payment) ->
                                                new RankedPayment(payment.cents(), payment.id()),
                                        maxBy(LARGEST_FIRST_CHOICE)),
                                (total, largest) ->
                                        new Amounts(total, largest.map(RankedPayment::id))),
                        (count, amounts) -> new RegionSummary(
                                count, amounts.totalCents(), amounts.largestPaymentId())))));
    }

    public static void main(String[] args) {
        var payments = List.of(
                new Payment("p-101", "East", 1_200, true),
                new Payment("p-102", "East", 1_200, true),
                new Payment("p-103", "East", 700, false),
                new Payment("p-104", "West", 900, false));

        var report = summaries(payments);
        System.out.println(Objects.requireNonNull(report.get("East")));
        System.out.println(Objects.requireNonNull(report.get("West")));
    }
}
```

```text
RegionSummary[successes=2, totalCents=2400, largestPaymentId=Optional[p-101]]
RegionSummary[successes=0, totalCents=0, largestPaymentId=Optional.empty]
```

The comparator gives larger amounts higher rank. On equal amounts, its reversed ID comparison gives the lexicographically smaller ID higher rank, so `maxBy` picks `p-101`. The tie rule is part of the report, not a side effect of input order. If the amounts tie and the IDs also match, the report cannot distinguish the two candidates anyway.

The report makes one pass over the stream, but each successful attempt still updates three metrics. The ranked value also adds work: mapping avoids retaining a full payment for each winner, at the cost of constructing a small candidate value for each success. If the report already keeps its input list or allocation is a measured bottleneck, use `maxBy` on `Payment` and adapt the finished result to an ID instead. That trades candidate allocations for one retained payment reference per nonempty group.

**Key points**
- Filter before grouping to remove elements from classification; filter downstream to keep observed groups.
- Use `teeing` when independent metrics share input and a clear finishing step.
- Specify how to break ties and represent missing winners.

## Under the Hood

Follow `payments.stream().collect(groupingBy(Payment::region, counting()))` on Java 25. The stream API specifies the behavior; the class names in this trace describe OpenJDK 25’s implementation. Your code should depend on the collector contract, not on the exact object types you see in a debugger.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Pipeline
    participant R as Reduction
    participant G as Groups
    participant D as Counter
    C->>P: collect with groupingBy
    P->>R: Evaluate a reduction
    R->>G: Create the map
    loop Each attempt
        R->>G: Classify and find bucket
        opt Missing region
            G->>D: Create a zero state
        end
        G->>D: Add one attempt
    end
    R-->>P: Return accumulated map before finishing
    P->>G: Invoke the grouping finisher
    loop Each bucket
        G->>D: Finish the count
        D-->>G: Return a Long
        G->>G: Replace the working value with the Long
    end
    G-->>P: Return the finished map
    P-->>C: Return the result
```
1. `Caller` passes the collector returned by `groupingBy` to `Pipeline`. Java evaluates `counting()` and `groupingBy(...)` before it calls `collect`; constructing those recipes does not read any attempts.
2. `Pipeline` asks `Reduction` to evaluate the terminal operation. On the sequential path, the reduction initializes its state and runs on the calling thread.
3. `Reduction` calls the grouping supplier to create the map used by `Groups`. It starts empty because the classifier has not seen any keys.
4. For each attempt, `Reduction` invokes the grouping accumulator. `Groups` computes the region and looks up the matching bucket.
5. In the `Missing region` branch, `Groups` asks `Counter` to create a zero state. When the key already exists, it reuses that state instead.
6. `Groups` passes the attempt to `Counter`, which increments the state for that region. The loop repeats once per input element.
7. `Reduction` returns the accumulated map to `Pipeline`. It already represents all input elements, but its values are still working states, not finished counts.
8. `Pipeline` asks `Groups` to finish the buckets. `Groups` invokes `Counter`’s finisher for each bucket, receives a `Long`, and replaces that bucket’s working value with the finished count.
9. `Groups` returns the finished map to `Pipeline`, which returns it to `Caller`. No downstream state array is exposed as a map value.

### Recipe Construction and Traversal

`Collectors.groupingBy` builds a collector backed by OpenJDK’s `Collectors.CollectorImpl`. Four functions describe its lifecycle. The *supplier* creates empty state. The *accumulator* updates one state from one element. The *combiner* merges two states. The *finisher* converts the merged state into the result. A collector also reports *characteristics*: flags that tell the stream which execution shortcuts are legal.

`Collection.stream()` obtains a `Spliterator`, an object that traverses elements and can try to split the source into portions. It uses `StreamSupport.stream` to build a sequential pipeline. Source and pipeline objects exist before terminal evaluation, but the group map and counts do not. A stream `filter` adds a pipeline stage at construction time; its predicate runs on elements during traversal. Downstream `filtering` takes a different route: it wraps the accumulator, so the predicate runs only after the grouping accumulator has selected the bucket.

For this collector, `ReferencePipeline.collect` evaluates a reduction created by `ReduceOps.makeRef`. A reduction *sink* is the internal receiver for elements that survive the pipeline stages. It calls the supplier when traversal begins and invokes the accumulator as elements arrive. This arrangement lets a stream filter pass accepted elements directly to the next receiver; it does not have to build a second list first.

The default grouping map is a `HashMap` in OpenJDK 25, not a public promise about what `groupingBy` returns. The accumulator rejects a `null` classifier result and calls `Map.computeIfAbsent` with the downstream supplier. A different map factory does not bypass the null check. For `counting()`, OpenJDK uses the `summingLong` collector with a mapper that returns `1L`. Its working value is a one-element `long[]`, so each accepted attempt updates that slot rather than replacing a boxed count in the map.

`counting()` must finish that array into a `Long`. The grouping finisher uses `Map.replaceAll` to finish each bucket in the accumulated map. Contrast that with `groupingBy(Payment::region)`: its downstream list collector already holds the lists it wants to return. `IDENTITY_FINISH` means the accumulated state is already the result, so `ReferencePipeline.collect` can skip the final conversion. It does not mean the results are immutable.

### Combining Partial Results

A sequential traversal needs no combiner. A parallel traversal with ordinary `groupingBy` can split the source and build separate maps for separate tasks. In OpenJDK, `ReduceOps` uses fork/join tasks for the parallel reduction. Each task accumulates into its own state; the map does not have to be thread-safe because multiple tasks do not accumulate into the same map. A worker can run more than one task, so think in terms of *one state per partial result*, not one map per thread.

When the reduction joins partial results, the grouping combiner merges entries from one map into the other. If a region occurs in both maps, it calls the downstream combiner. For `counting()`, that adds two partial counts. For list grouping, it appends elements from one list to another. Only after the final merge does the stream finish the grouped result. Splitting the input can help with expensive work per element, but merging buckets and allocating partial states are extra costs that the sequential run avoids.

A combiner must be *associative*: different ways of grouping the merges must give equivalent results. It must also satisfy the *identity* constraint: combining an accumulated state with a fresh empty state as the right operand must produce an equivalent result. For example, the average of two partial averages is wrong if the halves contain different numbers of payments. A partial average of `100` from one payment and `300` from three payments yields `200` by that rule; the correct result is `250`. Keep the sum and the count in each partial state, merge each field, and divide only at the end.

### See It Yourself

This collector logs the lifecycle without depending on OpenJDK internals. It uses a mutable `long[]` as state and declares no characteristics, so the stream cannot treat the array as the finished `Long` or share it between tasks for concurrent accumulation.

```java
package com.example.payments;

import java.util.List;
import java.util.stream.Collector;

import static java.util.stream.Collectors.groupingBy;

public final class CollectorTrace {
    private CollectorTrace() {}

    public static void main(String[] args) {
        var attempts = List.of(
                new Payment("p-101", "East", 1_200, true),
                new Payment("p-102", "East", 1_200, true),
                new Payment("p-104", "West", 900, false));

        Collector<Payment, long[], Long> tracedCount = Collector.of(
                () -> {
                    System.out.println("create count state");
                    return new long[1];
                },
                (state, attempt) -> {
                    System.out.println("add " + attempt.id());
                    state[0]++;
                },
                (left, right) -> {
                    System.out.println("merge count states");
                    left[0] += right[0]; // Merge totals, not the number of partial states.
                    return left;
                },
                state -> {
                    System.out.println("finish count " + state[0]);
                    return state[0];
                });

        var stream = args.length == 0 ? attempts.stream() : attempts.parallelStream();
        var counts = stream.collect(groupingBy(Payment::region, tracedCount));
        System.out.printf("East=%d West=%d%n", counts.get("East"), counts.get("West"));
    }
}
```

```bash
javac -d out com/example/payments/Payment.java com/example/payments/CollectorTrace.java
java -cp out com.example.payments.CollectorTrace
java -cp out com.example.payments.CollectorTrace parallel
```

In the sequential run, look for two creation events, three additions, no merges, and one finish event per group. The last line is `East=2 West=1`. In the parallel run, look for independently created states and a possible merge for East. Do not assert the order of trace messages across threads or the order in which buckets finish. To inspect the real built-in recipe, step from the `collect` call into `ReferencePipeline.collect` with JDK sources attached, then inspect the map just before and after the grouping finisher.

**Key points**
- Collector construction describes the work; terminal evaluation creates and fills the state.
- `groupingBy` manages keys and buckets; the downstream collector owns the lifecycle of each bucket’s value.
- Ordinary parallel grouping uses separate partial states and merges them before finishing.
- Test any custom combiner with uneven partitions and empty states.

## Make the Production Costs Explicit

Start with the number of distinct keys, sometimes called *key cardinality*. A count per region needs one bucket per observed region, regardless of how many attempts share it. A count per payment ID can need almost one bucket per attempt. Grouping into lists adds storage for a reference to each accepted element. It does not copy the payment objects, but those references keep the objects reachable as long as the report lives. Under load, a few overlapping list-shaped reports can make garbage collection work harder even if each request looked inexpensive in isolation.

```mermaid
flowchart TD
    A["Report request"] --> B{"Can the source aggregate the full input?"}
    B -->|Yes| C["Consider source aggregation"]
    B -->|No| D["Size the key space"]
    C --> E["Measure rows returned"]
    D --> F{"Need individual attempts"}
    F -->|Yes| G["Bound detail results"]
    F -->|No| H["Keep summaries"]
```
1. `Report request` first asks `Can the source aggregate the full input?`: can the storage system compute the required summaries before the Java service retrieves the detail rows?
2. The `Yes` branch goes to `Consider source aggregation`. If the storage system supports the required calculations, it may return grouped results instead of transferring every payment.
3. After choosing that design, `Measure rows returned` checks whether fewer rows cross the service boundary. Also check the source query cost; less transfer does not mean the source did less work.
4. The `No` branch goes to `Size the key space`. When Java must combine the inputs, estimate how many groups it might keep, not just how many elements it reads.
5. `Need individual attempts` decides what each bucket retains. The `Yes` branch leads to `Bound detail results`, for example with a page of attempts and a clear limit.
6. The `No` branch leads to `Keep summaries`: hold only the state the finished report needs.

If all attempts live in one database, usually start by asking it for the count and total per region. That avoids allocating a Java object per attempt and sending detail rows across the network. Make sure the database query groups all attempts and applies success conditions inside the aggregates when the report must preserve failed-only regions. Java grouping makes more sense when the inputs are already in memory, come from several sources, or use domain calculations that are impractical to express at the source.

Decide whether numeric overflow is allowed. `summingLong` uses ordinary `long` addition; it does not report overflow. For this model’s non-negative cents, you can enforce a documented input bound or reject an unrepresentable total with `Math.addExact`. If customer totals can be larger than a `long`, use a wider representation instead of catching an overflow and returning a misleading amount.

```java
package com.example.payments;

import java.util.List;
import java.util.Map;

import static java.util.stream.Collectors.groupingBy;
import static java.util.stream.Collectors.reducing;

public final class CheckedTotals {
    private CheckedTotals() {}

    public static Map<String, Long> successfulCentsByRegion(List<Payment> payments) {
        return payments.stream().collect(groupingBy(
                Payment::region,
                reducing(
                        0L,
                        payment -> payment.successful() ? payment.cents() : 0L,
                        Math::addExact))); // Fail rather than wrap on overflow.
    }
}
```

`reducing` combines values using an operation and an identity value. Here `0L` adds nothing, and failed attempts contribute it without deleting the group. With non-negative values, an overflowing final sum cannot be made representable by another merge order. This collector uses boxed `Long` working values, so checked arithmetic here also changes allocation behavior compared with `summingLong`. If checked sums are necessary and profiling shows that cost matters, an explicit loop with primitive fields is a reasonable next step.

Be deliberate about parallel grouping. `groupingByConcurrent` can share a concurrent map when collecting a parallel stream because the collector declares `CONCURRENT` and `UNORDERED`. The former allows multiple threads to accumulate into the same state; the latter says the result need not preserve encounter order, the order elements came from the source. When its downstream collector is not concurrent, OpenJDK synchronizes accumulation on each bucket. If nearly every attempt goes to East, the workers contend for the same bucket. The concurrent map does not make the returned lists safe for callers to mutate concurrently after collection.

```java
package com.example.payments;

import java.util.List;
import java.util.concurrent.ConcurrentMap;

import static java.util.stream.Collectors.counting;
import static java.util.stream.Collectors.groupingByConcurrent;

public final class ConcurrentAttemptCounts {
    private ConcurrentAttemptCounts() {}

    public static ConcurrentMap<String, Long> countUnordered(List<Payment> payments) {
        return payments.parallelStream().collect(
                groupingByConcurrent(Payment::region, counting()));
    }
}
```

The concurrent example is a candidate to measure, not an upgrade to the sequential report. Compare full request latency and allocation with realistic traffic, including a heavy region and several concurrent requests. An isolated timing test can miss both contention for a hot bucket and competition for fork/join workers. Keeping the report sequential also makes it easier to predict how much CPU a single request can consume at once.

**Key points**
- Estimate memory from observed keys and the state retained per key.
- Aggregate at the source when it avoids transferring detail rows and preserves report semantics.
- Choose an explicit overflow policy for money.
- Compare sequential and concurrent grouping under realistic key skew and request load.

## What Grouping Is NOT

```mermaid
flowchart TD
    A["Required result"] --> B["Repeated keys form groups"]
    A --> C["Collapse duplicates into one mapped value"]
    A --> D["Stable key order"]
    A --> E["Read-only result"]
    B --> F["Use groupingBy"]
    C --> G["Use toMap with a rule"]
    D --> H["Choose or sort key order"]
    E --> I["Freeze map and values"]
```
1. `Required result` is the contract the caller depends on. The four branches are independent requirements; more than one can apply.
2. For `Repeated keys form groups`, `Use groupingBy` creates one bucket per key and lets multiple elements contribute to it.
3. For `Collapse duplicates into one mapped value`, `Use toMap with a rule` maps each element to a value and merges values for duplicate keys. If duplicates are invalid instead, use the two-argument `toMap` to reject them.
4. For `Stable key order`, `Choose or sort key order` establishes an order instead of assuming the default map supplies one.
5. For `Read-only result`, `Freeze map and values` addresses both the outer result structure and any mutable values held inside it.

### Not a Unique Index

`toMap` builds one value per key. Its two-argument form throws `IllegalStateException` on duplicate keys. That is right if a repeated payment ID means corrupt input. It is wrong if previous attempts for that ID are expected and you meant to count them. If you choose to collapse duplicates, give `toMap` a merge function that states which value survives. Here the requested output is the highest attempted amount per ID, not the most recent attempt.

```java
package com.example.payments;

import java.util.List;
import java.util.Map;

import static java.util.stream.Collectors.toMap;

public final class PaymentIndexes {
    private PaymentIndexes() {}

    public static Map<String, Long> wrongForRepeatedIds(List<Payment> payments) {
        return payments.stream().collect(
                toMap(Payment::id, Payment::cents)); // Throws on a repeated ID.
    }

    public static Map<String, Long> largestAttemptById(List<Payment> payments) {
        return payments.stream().collect(
                toMap(Payment::id, Payment::cents, Long::max)); // Keep the higher amount.
    }
}
```

For two attempts with ID `p-101` and amounts `900` and `1_200`, the merge version returns `1_200`. It loses the fact that there were two attempts. If that fact matters, count or retain the attempts instead.

### Not a Sort

In a sequential pipeline supplied by a `List`, the first occurrence of a region can define its position in the report. Request a `LinkedHashMap` to preserve that insertion order. If the interface specifies alphabetical region order instead, use a `TreeMap` with the appropriate key ordering or sort the finished entries. Neither option sorts payments inside a bucket. Key order and order within a group are separate requirements.

### Not a Read-Only Snapshot

Preventing changes to the outer map does not prevent changes to lists stored as values. To hand off detail groups that callers cannot change, finish each group with `List.copyOf`, then expose the map through an unmodifiable view. The backing map in this method is local and does not escape separately. This is a shallow snapshot: it copies list structure, not the payment objects. That suffices here because `Payment` holds only immutable strings and primitive values.

```java
package com.example.payments;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static java.util.stream.Collectors.collectingAndThen;
import static java.util.stream.Collectors.groupingBy;
import static java.util.stream.Collectors.toList;

public final class OrderedPaymentDetails {
    private OrderedPaymentDetails() {}

    public static Map<String, List<Payment>> snapshot(List<Payment> payments) {
        Map<String, List<Payment>> groups = payments.stream().collect(groupingBy(
                Payment::region,
                LinkedHashMap::new, // Keep first-seen region order.
                collectingAndThen(toList(), List::copyOf))); // Freeze each group.
        return Collections.unmodifiableMap(groups);
    }
}
```

`collectingAndThen` runs one extra function after its wrapped collector finishes. Copying each list creates more work than returning the original accumulating lists. Pay it when callers require a stable read-only result; do not make a detail snapshot just to display three scalar values.

**Key points**
- Use `toMap` for one value per key, with a deliberate duplicate policy.
- Request ordering explicitly when the caller depends on it.
- Make nested values unmodifiable as well as the map when returning a read-only snapshot.

## Putting It All Together

The dashboard contract is now precise: return one row per observed region, count only successes, pick the smallest ID on an amount tie, and show zero totals and no winner when all attempts failed. Returning rows rather than a map lets the endpoint publish an explicit order. Sort after grouping so you sort one item per region, not one item per payment.

```mermaid
flowchart TD
    A["Validated attempts"] --> B["Group all regions"]
    B --> C["Update successful metrics"]
    C --> D["Finish summaries"]
    D --> E["Sort summaries by region key"]
    E --> F["Convert entries to rows"]
    F --> G["Return report"]
```
1. `Validated attempts` supplies payments with non-null keys and non-negative cents. The service contract gives the amounts one currency.
2. `Group all regions` establishes a bucket for each observed region, even if its first attempt failed.
3. `Update successful metrics` applies the downstream predicate and updates the count, total, and best candidate only on success.
4. `Finish summaries` produces zero values and an empty winner for a bucket with no successes; otherwise it returns the accumulated figures and winning ID.
5. `Sort summaries by region key` sorts the map entries in ascending region-key order, not the raw attempts.
6. `Convert entries to rows` constructs one row from each sorted entry.
7. `Return report` hands the caller an unmodifiable list of records without exposing mutable group state.

```java
package com.example.payments;

import java.util.List;
import java.util.Map;
import java.util.Optional;

public final class RegionDashboard {
    private RegionDashboard() {}

    public record Row(
            String region, long successes, long totalCents, Optional<String> largestPaymentId) {}

    public static List<Row> rows(List<Payment> payments) {
        return RegionalReports.summaries(payments).entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .map(entry -> {
                    var summary = entry.getValue();
                    return new Row(
                            entry.getKey(),
                            summary.successes(),
                            summary.totalCents(),
                            summary.largestPaymentId());
                })
                .toList(); // Stream.toList returns an unmodifiable list.
    }
}
```

`RegionDashboard` uses the `summingLong` report, so make its amount bound explicit in the service that calls it. For example, a batch capped at one million attempts, with each attempt capped at one billion cents, can total at most one quadrillion cents. That fits in a `long`. Those are example limits, not limits enforced by the `Payment` record or the dashboard method. If the service cannot guarantee such a bound, make checked or wider sums part of the summary collector before exposing the report.

Test the cases that distinguish this design from the tempting simpler ones. A region with two failed attempts must appear with count `0`, total `0`, and an empty winner. An entirely absent region must not appear. Equal successful amounts must pick the same ID when you reverse the input. Empty input must return no rows. Finally, supply regions in reverse alphabetical order and check the returned row order. These cases protect the report contract even if you replace the collector with a loop later.

**Key points**
- Define membership, metric rules, and output order separately.
- Keep one small summary per observed region and sort the finished rows.
- Test absence, zero values, tie-breaking, and ordering explicitly.
