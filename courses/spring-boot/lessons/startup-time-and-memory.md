# Startup Time and Memory

A new replica of the shipping service has one job before it joins a rollout: be ready to quote a parcel. The quote rules fit in five postal-code bands. The service still builds a lookup table with 100,000 entries before it opens its HTTP port.

The table was meant to make each quote cheap. Instead, every replica builds and keeps an entry for every possible postal code, including codes it will never see. During a rollout, the old replicas still have to serve traffic while the new ones pay that cost.

You could tell Spring to create components only when they are needed. That might make the startup log appear sooner, but it does not eliminate the table. If nothing asks for it before the service declares itself ready, the first burst of customers pays for building it.

Instead, keep the five bands and calculate the band number directly. Check a couple of known quotes before declaring the service ready. Then measure when it becomes ready, how long the first quote takes, and how much memory it uses both at startup and under traffic.

**Startup and memory tuning means reducing the work and memory a service needs to become useful and stay useful, rather than moving the cost to its first users.**

## Measure the Cold Start

A *cold start* here means starting a fresh Java Virtual Machine (JVM), not restarting a timer inside an existing process. A fresh JVM does not inherit the previous process’s loaded classes or compiled code. The host might still have the application files in its file cache, though, so repeated cold process starts are not necessarily cold disk starts. Record which one you are measuring instead of treating them as interchangeable.

```mermaid
flowchart LR
    A["Process launched"] --> B["HTTP port open"]
    B --> C["Boot reports Started"]
    C --> D["Readiness probe passes"]
    D --> E["First quote succeeds"]
    E --> F["Traffic reaches steady state"]
```
1. **Process launched** starts the outside clock. It includes JVM setup and any time Java spends getting to your `main` method.
2. **HTTP port open** means the server accepts connections. In this application, that happens during Spring’s startup, before Boot runs the final application checks.
3. **Boot reports Started** is the framework’s log milestone after it has built and refreshed the application context, the object that manages application components. It does not mean those final checks passed.
4. **Readiness probe passes** means a caller asked whether the replica should receive traffic and got a successful answer. The probe observes readiness on its next attempt, not at the exact instant the state changes.
5. **First quote succeeds** means the shipping endpoint returned the expected price. In this experiment, send that request after the probe passes, with no other quote traffic in between.
6. **Traffic reaches steady state** means the service has been handling a representative request rate long enough to observe its normal response times and memory behavior. This is a different measurement from the first quote.

Keep these as separate observations. Measure launch to the first successful readiness probe, then time the first quote from send to response. Check the quote body as well as the HTTP status. An HTTP success with the wrong price is not evidence that a change is safe. Also record the polling interval: a probe that runs once a second cannot tell you that readiness improved by a few milliseconds.

Compare repeated launches with the same Java build, CPU allocation, memory settings, and application artifact. Start one replica at a time for the first comparison. Then repeat under the conditions that hurt you, such as constrained CPU or several replicas starting while the old ones serve traffic. Running from an IDE once tells you much less than measuring the rollout you actually need to improve.

The measurement itself can change the result. The readiness probe is an HTTP request, so it may initialize part of the same web stack the quote will use. That is useful if production does the same thing. Use the same probe and request order for both versions, and collect heavier diagnostics on separate runs if they distort the timings.

**Key points**
- Measure readiness, first useful response, and steady-state behavior separately.
- An open port and Boot’s `Started` line are milestones, not readiness checks.
- Compare fresh processes under the same conditions before drawing conclusions.

## Remove Work Before Deferring It

Use one runnable application and select either rate implementation with a Spring *profile*, a named condition that determines which component definitions Spring registers. The `materialized` profile selects the original table; without it, the application uses the compact calculation. Both versions run the same HTTP endpoint and readiness check.

```mermaid
flowchart LR
    A["Quote controller"] --> C["RateTable contract"]
    B["Startup quote check"] --> C
    C -->|"materialized active"| D["MaterializedRateTable"]
    C -->|"materialized inactive"| E["BandRateTable"]
```
1. **Quote controller** calls the **RateTable contract** after validating the postal code. It asks for a price without knowing how the price is stored.
2. **Startup quote check** calls the same **RateTable contract** with known inputs. It checks the implementation that real requests will use.
3. When **materialized active** applies, Spring registers **MaterializedRateTable**, which generates one lookup entry per postal code.
4. When **materialized inactive** applies, Spring registers **BandRateTable**, which computes the band and reads its price. Exactly one implementation serves both callers.

Use this `pom.xml`. The web starter serves the endpoint; Actuator, Boot’s management feature set, supplies the readiness and startup endpoints.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>shipping-startup</artifactId>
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
            <artifactId>spring-boot-starter-actuator</artifactId>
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

Put each Java type in its own file under `src/main/java/com/example/shipping`. The entry point installs a bounded recorder for Spring startup steps before it runs the application.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.metrics.buffering.BufferingApplicationStartup;

@SpringBootApplication
public class ShippingApplication {

    public static void main(String[] args) {
        SpringApplication application = new SpringApplication(ShippingApplication.class);
        application.setApplicationStartup(new BufferingApplicationStartup(4096));
        application.run(args);
    }
}
```

These are fictional postal codes and prices. The accepted integers run from `0` through `99_999`, and each band covers `20_000` codes. The interface holds the shared pricing rule so the experiment changes how you look up a price, not which price you return.

```java
package com.example.shipping;

public interface RateTable {

    int POSTAL_CODE_COUNT = 100_000;
    int BAND_WIDTH = 20_000;

    int centsFor(int postalCode);

    static int bandRate(int bandIndex) {
        return switch (bandIndex) {
            case 0 -> 499;
            case 1 -> 599;
            case 2 -> 699;
            case 3 -> 799;
            case 4 -> 899;
            default -> throw new IllegalArgumentException("Unknown band: " + bandIndex);
        };
    }
}
```

The original implementation *materializes* the rule: it stores the answer for every input in advance. The map is filled in the constructor and not modified afterward. The problem is not concurrent access; it is paying for thousands of stored answers to a five-band rule.

```java
package com.example.shipping;

import java.util.HashMap;
import java.util.Map;

import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("materialized")
public class MaterializedRateTable implements RateTable {

    private final Map<Integer, Integer> centsByPostalCode = new HashMap<>();

    public MaterializedRateTable() {
        for (int postalCode = 0; postalCode < POSTAL_CODE_COUNT; postalCode++) {
            // Stores a separate lookup entry for every code, even unused ones.
            centsByPostalCode.put(postalCode, RateTable.bandRate(postalCode / BAND_WIDTH));
        }
    }

    @Override
    public int centsFor(int postalCode) {
        return centsByPostalCode.get(postalCode);
    }
}
```

The compact implementation replaces the map with integer division and the same price rule. It retains no per-code data and has nothing substantial to initialize on its first use. This is a good fit because the bands have fixed widths. If the rules instead came from an irregular tariff file, you would need a representation that preserved those ranges and a measurement of lookup cost under load.

```java
package com.example.shipping;

import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("!materialized")
public class BandRateTable implements RateTable {

    @Override
    public int centsFor(int postalCode) {
        // Derives the same price without building or keeping a lookup table.
        return RateTable.bandRate(postalCode / BAND_WIDTH);
    }
}
```

The controller rejects invalid inputs before invoking the pricing rule. It returns a record, a Java type for a fixed set of data components; here the response has one field, `cents`.

```java
package com.example.shipping;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class QuoteController {

    private final RateTable rates;

    public QuoteController(RateTable rates) {
        this.rates = rates;
    }

    @GetMapping("/quotes/{postalCode}")
    public Quote quote(@PathVariable("postalCode") int postalCode) {
        if (postalCode < 0 || postalCode >= RateTable.POSTAL_CODE_COUNT) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Postal code out of range");
        }
        return new Quote(rates.centsFor(postalCode));
    }

    public record Quote(int cents) {
    }
}
```

An `ApplicationRunner` is a component whose `run` method Boot calls after refreshing the context but before declaring the application ready. Use it here for a small, deterministic check of the active rate implementation. It is not a substitute for testing every band boundary, and it does not prove that the HTTP path works.

```java
package com.example.shipping;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

@Component
public class QuoteStartupCheck implements ApplicationRunner {

    private final RateTable rates;

    public QuoteStartupCheck(RateTable rates) {
        this.rates = rates;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        // Prevents readiness if the active implementation fails these known quotes.
        if (rates.centsFor(0) != 499 || rates.centsFor(99_999) != 899) {
            throw new IllegalStateException("Unexpected shipping rates");
        }
    }
}
```

In `src/main/resources/application.yml`, enable the probes and expose the startup recorder over HTTP. Bind this diagnostic application to loopback so the endpoints are reachable locally, not from the network. Do not copy the diagnostic exposure into a public deployment.

```yaml
server:
  address: "127.0.0.1"
spring:
  main:
    lazy-initialization: false # Keep required components eager in both comparison runs.
management:
  endpoint:
    health:
      probes:
        enabled: true
  endpoints:
    web:
      exposure:
        include: [health, startup]
```

**Key points**
- Change the representation first when you can eliminate work outright.
- Keep the rate contract, endpoint, and readiness check identical in the two runs.
- Put small checks required to serve traffic before readiness, not on customer requests.

## Under the Hood

Start at `application.run(args)`. A *bean* is an object managed by Spring. A *bean definition* is its creation recipe: the factory can know about the recipe before it has constructed the object. That distinction explains why excluding a component, delaying its creation, and making its constructor cheaper have different effects.

```mermaid
sequenceDiagram
    participant App as SpringApplication
    participant Ctx as Web context
    participant Beans as Bean factory
    participant Web as Tomcat
    participant State as Availability
    App->>Ctx: Create context and set startup recorder
    App->>Beans: Load source and register its definition via BeanDefinitionLoader
    App->>Ctx: Refresh
    Ctx->>Beans: Process configuration
    Ctx->>Web: Initialize without open port
    Ctx->>Beans: Build eager singletons
    Ctx->>Web: Start HTTP connector
    Ctx-->>App: Refresh complete
    App->>App: Publish started and call runners
    App->>State: Publish accepting traffic
```
1. **SpringApplication** prepares the environment, which contains settings such as the active profile, then creates the **Web context** and supplies the application source and startup recorder. For this servlet application the context is an `AnnotationConfigServletWebServerApplicationContext`. Its `GenericApplicationContext` base already creates a `DefaultListableBeanFactory` during construction.
2. **SpringApplication** uses `BeanDefinitionLoader` to register the application source with the **Web context**’s bean-definition registry, backed by the **Bean factory**. At this point the factory has a recipe for `ShippingApplication`; it has not built the shipping service’s object graph.
3. **SpringApplication** asks the **Web context** to refresh. `AbstractApplicationContext.refresh()` orchestrates the work. Its `obtainFreshBeanFactory()` step obtains the existing factory for this context; it does not replace it with another one.
4. The **Web context** runs configuration processing against the **Bean factory** before it builds the application’s eager objects. `ConfigurationClassPostProcessor` processes the application configuration, including its component scan. `ClassPathBeanDefinitionScanner` registers matching component definitions; the profile conditions keep the inactive rate implementation out of the factory.
5. The **Web context** enters `ServletWebServerApplicationContext.onRefresh()` and creates embedded **Tomcat**. Tomcat initializes, but its connectors are removed during this initialization. Creating the web server object here is not the same as opening the HTTP port.
6. In `finishBeanFactoryInitialization()`, the **Web context** calls `DefaultListableBeanFactory.preInstantiateSingletons()` on the **Bean factory**. A *singleton* here is a shared instance for one bean definition in this factory, not a JVM-wide object. Spring creates the non-lazy singletons that have not already been created.
7. In `finishRefresh()`, the **Web context** starts lifecycle components through `DefaultLifecycleProcessor`. `WebServerStartStopLifecycle` calls the web server’s `start()` method. **Tomcat** restores the connector and opens the HTTP port. Requests now run on server request threads, separately from the thread that is still finishing Boot startup.
8. The **Web context** returns control to **SpringApplication**. The context refresh and web-server start are complete, but Boot still has application work to do.
9. **SpringApplication** reports `Started`, publishes `ApplicationStartedEvent`, and calls the runners. `QuoteStartupCheck.run()` executes on the startup thread in this example. If it throws, Boot fails startup instead of moving on to accepting traffic.
10. **SpringApplication** publishes `ApplicationReadyEvent` and then publishes the `ReadinessState.ACCEPTING_TRAFFIC` change. **Availability** is the application state that the readiness health indicator reads. An external router must actually honor the probe; the state change does not prevent direct requests to an already open port.

Step 6 is where the original design incurs its main cost. When the factory needs `QuoteController` or `QuoteStartupCheck`, it resolves the `RateTable` constructor dependency. If that instance does not exist yet, `AbstractAutowireCapableBeanFactory.createBean()` and `doCreateBean()` drive its creation. Spring resolves constructor arguments before invocation, then performs any remaining dependency population and initialization. The finished singleton is stored by name in the factory’s singleton registry. Both consumers receive the same rate object.

There is no background initialization configured for the table in this example. Its constructor runs on the startup thread. Each `HashMap.put()` stores a mapping in an array-backed hash table, with entry objects and boxed integer keys. As the table grows, it needs larger backing arrays. A superseded array can become garbage; the final table remains reachable from the rate bean. In the compact profile, the same dependency resolution happens, but there is no growing object graph to build or retain.

Once traffic arrives, the controller calls an already constructed rate bean. The compact version computes the band on each call. Both versions still have request costs, including MVC dispatch and encoding the response as JSON. A faster constructor, or even a zero-cost constructor, would not predict the whole first-request time.

### See It Yourself

Build once, then start the original implementation:

```bash
mvn clean package
java -jar target/shipping-startup-0.0.1-SNAPSHOT.jar \
  --spring.profiles.active=materialized
```

From another terminal, poll readiness. Once it succeeds, send the first quote, then retrieve the recorded startup steps.

```bash
curl -sS -w '\nHTTP %{http_code}\n' \
  http://127.0.0.1:8080/actuator/health/readiness
curl -fsS http://127.0.0.1:8080/quotes/90210
curl -fsS http://127.0.0.1:8080/actuator/startup
```

The quote response is `{"cents":899}`. The readiness request may fail to connect before Tomcat opens the port, and it can return HTTP `503` after the port opens but before readiness changes. The runner is small enough here that a person typing commands can easily miss that interval.

In the startup response, look at step names, durations, and tags such as the bean name on bean-instantiation steps. Spring records named steps with parent relationships; a parent can include the time of its children, so adding every duration double-counts work. The recorder also has a finite capacity and does not trace all JVM activity. Treat it as a way to locate work, not a complete accounting of process launch time.

For the most direct observation, set breakpoints at `MaterializedRateTable`’s constructor, `WebServerStartStopLifecycle.start()`, and `QuoteStartupCheck.run()`. They let you inspect the order and the threads involved. Stop the original process and repeat without `--spring.profiles.active=materialized`; the materialized constructor breakpoint should no longer be hit. Use breakpoints for order, not timing.

**Key points**
- Spring registers recipes first and then creates the eager objects that use them.
- Tomcat is created during refresh, but its connector opens later in the lifecycle.
- Boot runs application runners after refresh and before announcing readiness.
- Use startup steps to find work; use an outside clock to measure elapsed startup.

## Budget Memory Under Load

The *Java heap* holds Java objects. The *live set* is the set of objects that are still reachable and therefore cannot be reclaimed by the garbage collector. In the original version, the map and its entries remain live as long as the rate bean holds them. By contrast, unused arrays from table growth and short-lived quote responses can be reclaimed once nothing refers to them. Both kinds of allocation can contribute to a startup peak.

```mermaid
flowchart TD
    A["Container memory budget"] --> B["Java heap"]
    A --> C["Other JVM memory"]
    A --> D["Other charged memory"]
    B --> E["Live and short-lived objects"]
    C --> F["Class metadata, code, stacks, buffers"]
    D --> G["File cache and other processes"]
```
1. **Container memory budget** must cover all memory charged to the container, not just memory used for Java objects.
2. **Java heap** contains **Live and short-lived objects**. The retained rate table and disposable per-request objects share this part of the budget.
3. **Other JVM memory** includes **Class metadata, code, stacks, buffers**. The JVM uses storage for loaded-class metadata, generated machine code, thread stacks, and buffers allocated outside the heap.
4. **Other charged memory** includes **File cache and other processes** when they are charged to the same container. A heap measurement does not include those charges.

Do not confuse the heap maximum with the memory the operating system sees. `-Xmx` caps the Java heap, not the whole process. *Resident set size* (RSS) measures memory pages mapped by a process and currently resident in RAM, including shared pages. The memory charged to a Linux *control group*, the kernel’s accounting and limits boundary for a group of processes, is a different view. Compare a container’s charge with its limit, and use JVM and process measurements to explain the gap.

Measure more than one point: the maximum during startup, memory after readiness, and the maximum under representative traffic. A table can raise both the startup peak and the retained heap. The compact version can remove those objects without causing an equally large drop in RSS: the JVM can keep memory available for subsequent allocations rather than immediately returning it to the operating system.

For a diagnostic run on HotSpot, the JVM implementation used by many OpenJDK distributions, enable *Native Memory Tracking* to break down memory HotSpot accounts for outside and inside the heap. Use *Java Flight Recorder* to capture JVM events across startup and a controlled traffic window. The heap sizes below are experiment settings, not sizing advice.

```bash
java -Xms128m -Xmx256m -XX:NativeMemoryTracking=summary \
  -XX:StartFlightRecording=filename=materialized.jfr,settings=profile,dumponexit=true \
  -jar target/shipping-startup-0.0.1-SNAPSHOT.jar \
  --spring.profiles.active=materialized
```

Use `jcmd` from the same OS user and PID namespace, with JVM attachment enabled. Find the process with `jcmd -l` and replace `12345` with its PID. Take the native-memory baseline at readiness and the difference after your traffic window. Stop the process normally before inspecting the recording written on exit.

```bash
jcmd -l
pid=12345
jcmd "$pid" GC.heap_info
jcmd "$pid" VM.native_memory baseline
# Send the same controlled traffic to both implementations before taking the diff.
jcmd "$pid" VM.native_memory summary.diff
jfr summary materialized.jfr
jfr print --events jdk.GarbageCollection,jdk.ObjectAllocationSample materialized.jfr
```

Repeat with the compact profile, using `compact.jfr` and the same settings. An allocation sample shows where objects were created, not which objects are still retained. A short recording can miss events you expected to sample. Native Memory Tracking is also not a complete account of everything a process allocates, and its reserved or committed totals are not RSS. Use these diagnostics to explain differences, not as replacements for operating-system measurements.

In a Linux container where `/sys/fs/cgroup` exposes the application’s own cgroup v2, inspect the current charge and memory event counters:

```bash
cat /sys/fs/cgroup/memory.current
cat /sys/fs/cgroup/memory.events
```

A single read of `memory.current` is not a peak; sample it across startup and the traffic window. Look at event-counter changes when investigating a failed start. If the kernel kills the process for exceeding its memory budget, Java may never get the chance to log an exception. If starts slow down with no corresponding memory growth, check CPU contention too: class loading, compilation, garbage collection, and request processing still have to fit within the CPU available to the replica.

**Key points**
- Heap maximum, live heap, process RSS, and container memory charge answer different questions.
- Measure startup peaks and traffic peaks, not just memory after a quiet start.
- Use allocation and native-memory diagnostics to explain changes, not to infer retention or container usage directly.

## What Startup and Memory Tuning Is NOT

A single improved number can hide a worse release. Look at what improved and what stayed costly before attributing the change to less work.

```mermaid
flowchart TD
    A["One metric improves"] --> B["Only port or Started improves"]
    A --> C["Ready improves but first quote slows"]
    A --> D["Heap falls but container peak holds"]
    B --> E["Check service readiness"]
    C --> F["Find deferred work"]
    D --> G["Measure other memory"]
```
1. **One metric improves** is a reason to investigate. It is not yet evidence that the service is cheaper to start or operate.
2. If **Only port or Started improves**, **Check service readiness**. A milestone moved earlier, but the replica may still need the same time to become useful.
3. If **Ready improves but first quote slows**, **Find deferred work**. Check what is being created during the first request that used to be created before readiness.
4. If **Heap falls but container peak holds**, **Measure other memory**. Check JVM native categories, process residency, and the container’s charges rather than assuming the heap reading explains the peak.

### Turn Everything Lazy

*Lazy initialization* means creating a bean when it is first requested rather than pre-creating it during refresh. The tempting change is this replacement in `application.yml`:

```yaml
spring:
  main:
    lazy-initialization: true # Moves eligible initialization; it does not remove it.
```

The cost can reappear on a request thread. If multiple requests need the same not-yet-created shared component, one can do the initialization while others wait to obtain it. Errors such as missing configuration can also surface on that traffic path. In this sample, the runner still needs the rate bean before readiness, so global laziness does not even move that table’s construction past readiness.

Keep the eager setting for the required quote path and use `BandRateTable` to remove its unnecessary work. Deferral is worth considering for an optional path that does not determine readiness, provided you can bound its first-use delay and tolerate a failure there without losing the quote service.

### Size the Heap to the Container Limit

For a container capped at `512 MiB`, setting the heap maximum to `512 MiB` leaves no budget for non-heap costs if the heap grows to its cap. A smaller maximum reserves some budget for those costs, but the right value depends on what the process actually uses.

```bash
# Wrong for a 512 MiB budget: allows the heap alone to consume that budget.
java -Xmx512m -jar target/shipping-startup-0.0.1-SNAPSHOT.jar

# Candidate to validate, not a general ratio: leaves room outside the heap cap.
java -Xmx256m -jar target/shipping-startup-0.0.1-SNAPSHOT.jar
```

A heap that is too small can cause frequent garbage collection or a Java heap exhaustion error. A cap that is too large can leave the operating system to enforce the container limit instead. Validate a candidate against the live set, peak container charge, and response times at the same load. Changing the cap is not a substitute for removing objects you do not need.

### Treat an Open Port as a Green Light

A TCP check tests whether a connection can be established. It cannot tell you whether the quote runner passed. Use the readiness probe for admission, and send an actual quote as a separate functional check.

```bash
nc -z 127.0.0.1 8080 # Checks only whether a TCP connection opens.
curl -fsS http://127.0.0.1:8080/actuator/health/readiness # Checks Boot readiness.
```

In this example the readiness endpoint uses the application’s HTTP port. That matters when adapting the pattern: a probe served only by a separate management listener can succeed even when the application listener cannot serve traffic. Keep checks on the path relevant to what you want to admit, and keep unrelated diagnostics off the public surface.

**Key points**
- Deferring initialization trades startup work for first-use work unless you remove it.
- Leave measured room for memory outside the heap.
- Use readiness to admit traffic and a real request to verify the service.

## Putting It All Together

You have a concrete hypothesis: the shipping service pays to build and retain a map that its pricing rule does not require. The decision is not whether the compact implementation has fewer lines. It is whether it preserves the quote contract and improves the rollout without introducing another cost.

```mermaid
flowchart LR
    A["Measure original"] --> B["Run compact version"]
    B --> C["Check quote contract"]
    C -->|"contract fails"| D["Fix behavior"]
    C -->|"contract passes"| E["Compare timing and memory"]
    E -->|"within budgets"| F["Roll out gradually"]
    E -->|"outside budgets"| G["Profile the remaining cost"]
```
1. **Measure original** gives you a baseline for the materialized profile. Record readiness, the first quote, and memory using the same resource limits you intend to compare.
2. **Run compact version** means starting a fresh process from the same artifact without the `materialized` profile. Keep the recorder, readiness poll, and traffic schedule the same.
3. **Check quote contract** means exercising known prices and band boundaries, not merely looking for an HTTP success.
4. If the **contract fails**, **Fix behavior** before comparing performance. A cheaper implementation is not a valid replacement if it returns an incorrect price or fails to serve a valid quote.
5. If the **contract passes**, **Compare timing and memory** across repeated launches and under your target traffic. Inspect the spread rather than choosing one favorable run.
6. If the results are **within budgets**, **Roll out gradually** and compare new and old replicas under real rollout conditions.
7. If the results are **outside budgets**, **Profile the remaining cost**. Use the signal that missed its budget to choose what to inspect next.

After stopping the baseline process, start the compact implementation:

```bash
java -jar target/shipping-startup-0.0.1-SNAPSHOT.jar
```

Run the same readiness and first-quote measurements, then exercise the valid edges with both versions. The loop prints each postal code next to its returned price so adjacent codes at a band boundary are easy to compare.

```bash
for postal_code in 0 19999 20000 39999 40000 59999 60000 79999 80000 99999; do
  printf '%s ' "$postal_code"
  curl -fsS "http://127.0.0.1:8080/quotes/$postal_code" || break
  printf '\n'
done
```

Choose budgets that reflect your service: how long an old replica can carry traffic during replacement, how much delay a first quote can tolerate, and how much memory headroom you need during a traffic burst. If the table disappears from the startup steps but readiness barely moves, investigate the next dominant step rather than applying another broad setting. If readiness improves but the container still runs near its limit, investigate the memory charge under traffic before lowering the limit.

The change is worth shipping when the price stays correct, the startup cost actually falls where you expected, and neither the first customer nor the container absorbs the difference.

**Key points**
- Keep a reproducible baseline and change one cause at a time.
- Verify correctness before comparing startup and memory results.
- Judge the change by rollout readiness, useful responses, and peak memory together.
