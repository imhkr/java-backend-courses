# AWS Lambda with Java and SnapStart

The parcel team runs a Java function called `parcel-quotes`. It accepts a shipping zone and a package count, then calculates a price from a rate card bundled with the application. The calculation is a map lookup and a multiplication. Yet the first quote after a quiet period takes longer than the quotes that follow.

The difference is where the request lands. When AWS Lambda needs a new execution environment—the isolated workspace that runs the function—it has to start Java and initialize the handler before the handler can calculate a quote. That extra work is a cold start. A sudden burst can cause several cold starts even while existing environments are busy serving traffic.

The team moves that setup off the request path. It publishes a numbered version of the function with SnapStart enabled. Lambda starts Java, constructs the handler, loads the rate card, and saves the initialized environment. When a burst requires another environment, Lambda restores that saved state instead of building the handler again from scratch.

That change makes a question about performance into a question about correctness: what can several environments safely inherit? Every copy should get the same rate card. They should not all get the same environment identifier, and a quote’s 30-second validity window should start when the quote is calculated, not when the function is published.

**AWS Lambda SnapStart is a startup optimization that saves an initialized execution environment for a published function version and restores new environments from that snapshot when capacity is needed.**

## What SnapStart Changes

A *handler* is the application entry point that Lambda calls for an event. For this function, the event is a JSON document describing a parcel quote. The handler can reuse objects it built during *Init*, the Lambda phase that prepares the runtime and the function code. A request that lands in an already initialized environment is a *warm invocation*.

Think about two separate decisions: which version gets the request, and whether that version already has an idle environment. A *published version* is a numbered release with fixed code and version-specific configuration. `$LATEST` is the editable working copy. An *alias* is a name, such as `live`, that callers can use instead of a version number. Enabling SnapStart on the function configures it for published versions; invoking `$LATEST` does not use it.

```mermaid
flowchart TD
    Invoke["Invoke selected version"] --> Idle{"Idle initialized environment?"}
    Idle -->|Yes| Handle["QuoteHandler handles event"]
    Idle -->|No| Mode{"Version uses SnapStart?"}
    Mode -->|No| Init["Start Java and run Init"]
    Mode -->|Yes| Restore["Restore snapshot and run hooks"]
    Init --> Handle
    Restore --> Handle
```

1. **Invoke selected version** sends the event to a specific release. The diagram compares versions that are ready to accept traffic.
2. **Idle initialized environment?** asks whether the version can reuse an existing environment. On **Yes**, **QuoteHandler handles event** without another startup or restore.
3. On **No**, **Version uses SnapStart?** determines how Lambda prepares a new environment.
4. On **No**, **Start Java and run Init** builds the runtime and application state before **QuoteHandler handles event**.
5. On **Yes**, **Restore snapshot and run hooks** resumes saved state and runs any registered restore callbacks before **QuoteHandler handles event**.

SnapStart changes the last branch, not the quote calculation. The distinction matters when you choose what to optimize. If a slow response spends most of its time waiting for a carrier’s rate API, restoring Java faster will not shorten that API call. If startup dominates the slowest requests, moving repeatable setup to publication can help. For this small sample, loading two rates is deliberately cheap; use it to observe the lifecycle, not to estimate the savings for a larger application.

**Key points**
- Warm invocations reuse an initialized environment with or without SnapStart.
- SnapStart changes how Lambda creates new capacity for a published version.
- Enabling SnapStart does not make unqualified calls to `$LATEST` use it.

## Build a Snapshot-Friendly Handler

This application uses the managed Java 25 runtime and a plain Java handler. No web server is needed: Lambda receives the invocation and passes an event to the handler. The handler has three dependencies: a rate card, an environment identity, and a clock. The rate card is versioned data. The identity belongs to one environment. The clock is reusable, but the time it reports must be read for each quote.

A *checkpoint* is the point at which the runtime’s initialized state is captured. The `org.crac` library exposes lifecycle callbacks around that point. Its `Resource` interface declares `beforeCheckpoint` and `afterRestore`; the CRaC context is the registry that knows which resources to call.

The example uses *reflection*, Java’s ability to look up types and call methods at runtime, to register those callbacks during Init. The compiler therefore does not need the CRaC library, but the deployed JAR still does. A *dynamic proxy* is an object the JDK creates at runtime to implement an interface. Here, the proxy implements `Resource` and forwards its two callbacks to `EnvironmentIdentity`.

```mermaid
flowchart LR
    Handler["QuoteHandler"] --> Rates["RateCard"]
    Rates --> Data["shipping-rates.properties"]
    Handler --> Clock["Clock"]
    Handler -->|strong reference| Identity["EnvironmentIdentity"]
    Identity -->|strong reference| Resource["Resource proxy"]
    Identity -->|registers proxy| Registry["CRaC context"]
    Registry -->|weak reference| Resource
```

1. **QuoteHandler** uses **RateCard** to look up the price per package.
2. **RateCard** reads **shipping-rates.properties** during Init and keeps the parsed values, so the handler does not reopen the file for each quote.
3. **QuoteHandler** uses **Clock** to read the current time during invocation. Keeping the clock is different from keeping an old timestamp.
4. **QuoteHandler** holds a **strong reference** to **EnvironmentIdentity**. That ordinary Java reference keeps the identity alive while the handler is alive.
5. **EnvironmentIdentity** holds a **strong reference** to the **Resource proxy**, which forwards the callbacks to it.
6. **EnvironmentIdentity** registers the **Resource proxy** with **CRaC context** so the registry can find it at checkpoint and restore.
7. **CRaC context** holds a **weak reference** to the **Resource proxy**. A weak reference does not keep an object alive on its own, which is why the identity retains the proxy.

Put the price data in `src/main/resources/shipping-rates.properties`. The amounts are US cents per package. This file travels with the release; it is not a feed for prices that change independently of deployment.

```properties
LOCAL=399
REGIONAL=699
```

Put the Java files in `src/main/java/com/example/parcel`. `RateCard.java` validates the packaged data and builds an unmodifiable map. Failing here is intentional: a release with a missing or malformed rate card should not start serving quotes.

```java
package com.example.parcel;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.HashMap;
import java.util.Map;
import java.util.Properties;

final class RateCard {

    private final Map<String, Long> centsByZone;

    private RateCard(Map<String, Long> centsByZone) {
        this.centsByZone = Map.copyOf(centsByZone);
    }

    static RateCard load() {
        Properties rates = new Properties();
        try (InputStream input =
                     RateCard.class.getResourceAsStream("/shipping-rates.properties")) {
            if (input == null) {
                throw new IllegalStateException("Missing shipping-rates.properties");
            }
            rates.load(input);
        } catch (IOException exception) {
            throw new UncheckedIOException("Cannot read the rate card", exception);
        }

        if (rates.isEmpty()) {
            throw new IllegalStateException("Empty rate card");
        }

        Map<String, Long> prices = new HashMap<>();
        for (String zone : rates.stringPropertyNames()) {
            long cents = Long.parseLong(rates.getProperty(zone));
            if (cents <= 0 || cents > Long.MAX_VALUE / 20) {
                throw new IllegalStateException("Invalid rate for zone: " + zone);
            }
            prices.put(zone, cents);
        }
        return new RateCard(prices);
    }

    long centsPerPackage(String zone) {
        Long cents = centsByZone.get(zone);
        if (cents == null) {
            throw new IllegalArgumentException("Unknown shipping zone: " + zone);
        }
        return cents;
    }
}
```

`EnvironmentIdentity.java` owns the environment’s diagnostic identifier. The initial value works when running without SnapStart. With SnapStart, the checkpoint callback clears the field and the restore callback assigns a new value. Neither callback needs a network call.

```java
package com.example.parcel;

import java.lang.reflect.Proxy;
import java.util.Objects;
import java.util.UUID;

final class EnvironmentIdentity {

    private volatile UUID value = UUID.randomUUID();
    private Object checkpointResource;

    UUID current() {
        return Objects.requireNonNull(value, "Environment identity is not initialized");
    }

    void registerCheckpointHooks() {
        try {
            Class<?> resourceType = Class.forName("org.crac.Resource");
            Class<?> contextType = Class.forName("org.crac.Context");
            Class<?> coreType = Class.forName("org.crac.Core");

            Object resource = Proxy.newProxyInstance(
                    resourceType.getClassLoader(),
                    new Class<?>[] {resourceType},
                    (proxy, method, arguments) -> switch (method.getName()) {
                        case "beforeCheckpoint" -> {
                            beforeCheckpoint();
                            yield null;
                        }
                        case "afterRestore" -> {
                            afterRestore();
                            yield null;
                        }
                        case "equals" -> proxy == arguments[0];
                        case "hashCode" -> System.identityHashCode(proxy);
                        case "toString" -> "EnvironmentIdentity checkpoint resource";
                        default -> throw new UnsupportedOperationException(method.getName());
                    });

            Object context = coreType.getMethod("getGlobalContext").invoke(null);
            contextType.getMethod("register", resourceType).invoke(context, resource);
            checkpointResource = resource; // Keep the weakly registered proxy alive.
        } catch (ReflectiveOperationException exception) {
            throw new IllegalStateException("Cannot register SnapStart checkpoint hooks", exception);
        }
    }

    private void beforeCheckpoint() {
        value = null;
        System.out.println("quote_phase=before_checkpoint");
    }

    private void afterRestore() {
        value = UUID.randomUUID(); // Generate a new ID in each restored environment.
        System.out.println("quote_phase=after_restore environment_id=" + value);
    }
}
```

`QuoteHandler.java` implements Lambda’s `RequestHandler` interface. The public no-argument constructor is the entry point for the managed runtime. It delegates to the constructor that accepts dependencies, so a test can supply a fixed clock without registering a runtime callback.

```java
package com.example.parcel;

import com.amazonaws.services.lambda.runtime.Context;
import com.amazonaws.services.lambda.runtime.RequestHandler;
import java.time.Clock;

public final class QuoteHandler
        implements RequestHandler<QuoteHandler.QuoteRequest, QuoteHandler.QuoteResponse> {

    private final RateCard rateCard;
    private final EnvironmentIdentity environmentIdentity;
    private final Clock clock;

    public QuoteHandler() {
        this(RateCard.load(), new EnvironmentIdentity(), Clock.systemUTC());
        environmentIdentity.registerCheckpointHooks();
        System.out.println("quote_phase=init");
    }

    QuoteHandler(RateCard rateCard, EnvironmentIdentity environmentIdentity, Clock clock) {
        this.rateCard = rateCard;
        this.environmentIdentity = environmentIdentity;
        this.clock = clock;
    }

    @Override
    public QuoteResponse handleRequest(QuoteRequest request, Context context) {
        if (request == null || request.zone() == null
                || request.packages() < 1 || request.packages() > 20) {
            throw new IllegalArgumentException("Supply a zone and 1 to 20 packages");
        }

        long totalCents = rateCard.centsPerPackage(request.zone()) * request.packages();
        String expiresAt = clock.instant().plusSeconds(30).toString(); // Read per quote.
        System.out.println("quote_phase=invoke environment_id=" + environmentIdentity.current()
                + " request_id=" + context.getAwsRequestId());

        return new QuoteResponse(request.zone(), request.packages(), totalCents, "USD", expiresAt);
    }

    public record QuoteRequest(String zone, int packages) {}

    public record QuoteResponse(
            String zone, int packages, long totalCents, String currency, String expiresAt) {}
}
```

Use this `pom.xml` to build an archive that includes the application, its resources, and its dependencies. `aws-lambda-java-core` supplies the handler interface and invocation context; it is not the AWS SDK. The CRaC dependency has `runtime` scope because the code loads it during Init rather than importing it. The Maven Shade Plugin includes it in the deployable JAR with the `lambda` classifier.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>parcel-quotes</artifactId>
    <version>1.0.0</version>
    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>
    <dependencies>
        <dependency>
            <groupId>com.amazonaws</groupId>
            <artifactId>aws-lambda-java-core</artifactId>
            <version>1.2.3</version>
        </dependency>
        <dependency>
            <groupId>org.crac</groupId>
            <artifactId>crac</artifactId>
            <version>1.4.0</version>
            <scope>runtime</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-shade-plugin</artifactId>
                <version>3.6.1</version>
                <executions>
                    <execution>
                        <phase>package</phase>
                        <goals>
                            <goal>shade</goal>
                        </goals>
                        <configuration>
                            <shadedArtifactAttached>true</shadedArtifactAttached>
                            <shadedClassifierName>lambda</shadedClassifierName>
                            <createDependencyReducedPom>false</createDependencyReducedPom>
                        </configuration>
                    </execution>
                </executions>
            </plugin>
        </plugins>
    </build>
</project>
```

**Key points**
- Load immutable, release-specific data in the handler constructor when it is useful across invocations.
- Keep a strong reference to every registered CRaC resource whose callbacks must run.
- Reuse the clock, not a timestamp read during initialization.

## Under the Hood

The two developer actions to trace are publishing a version and invoking it. Publishing prepares the state Lambda can restore. Invoking may reuse a warm environment or restore a new one. The sequence below follows the restore path.

```mermaid
sequenceDiagram
    participant Operator as Operator
    participant Lambda as Lambda
    participant Runtime as Java runtime
    participant Handler as QuoteHandler
    participant Identity as EnvironmentIdentity
    Operator->>Lambda: Publish version
    Lambda->>Runtime: Start Init
    Runtime->>Handler: Construct handler
    Handler->>Identity: Set up checkpoint hooks
    Runtime->>Identity: Call beforeCheckpoint via proxy
    Lambda->>Lambda: Capture snapshot
    Operator->>Lambda: Invoke ready version
    Lambda->>Runtime: Restore environment
    Runtime->>Identity: Call afterRestore via proxy
    Runtime->>Handler: Call handleRequest
    Handler-->>Runtime: Return quote
    Runtime-->>Lambda: Send response
    Lambda-->>Operator: Return invoke result
```

1. **Operator** publishes a version. **Lambda** starts preparing that numbered version because its SnapStart setting applies to published versions.
2. **Lambda** starts Init in an execution environment. The **Java runtime** prepares to load the configured handler.
3. The **Java runtime** constructs **QuoteHandler** through its public no-argument constructor. That constructor loads the rate card and retains the resulting dependencies.
4. **QuoteHandler** creates **EnvironmentIdentity** and asks it to register its hooks. `Class.forName` loads the CRaC types, and `Proxy.newProxyInstance` creates a `Resource` implementation. The registration code invokes `Core.getGlobalContext()` and the context’s `register` method. If registration fails, Init fails rather than serving requests without the callbacks.
5. The **Java runtime** calls `beforeCheckpoint` through the proxy to **EnvironmentIdentity**. The callback clears the field so a restored environment does not inherit that identifier.
6. **Lambda** captures a snapshot of the initialized environment’s memory and disk state. The rate map and the constructed handler are part of the application state it can restore.
7. **Operator** invokes the ready version. **Lambda** has no idle environment for this particular invocation, so it needs to prepare another one.
8. **Lambda** restores an environment from the snapshot. The **Java runtime** resumes with the initialized application state instead of reconstructing **QuoteHandler**.
9. The **Java runtime** calls `afterRestore` through the proxy to **EnvironmentIdentity**. The callback assigns the new environment its own identifier before the handler serves the event.
10. The **Java runtime** calls `handleRequest` on **QuoteHandler** with the decoded event and an invocation context.
11. **QuoteHandler** reads the rate map and the current time, then returns a `QuoteResponse` to the **Java runtime**.
12. The **Java runtime** serializes the result and sends it to **Lambda**. **Lambda** returns the invoke result to **Operator** because this is a synchronous invocation.

There are three useful state boundaries in that sequence. At Init, `Properties.load` parses the resource stream, the temporary `HashMap` collects the rates, and `Map.copyOf` creates the map retained by `RateCard`. The stream is closed before the environment is captured. Later, restoring the environment restores that map; it does not repeat the resource read or rerun the constructor. Code the JVM has not needed yet can still incur first-use costs, so a restored environment is not evidence that every execution path has been exercised.

At the checkpoint and restore boundaries, the runtime calls the registered `Resource` methods. The proxy uses Java object identity for equality and hashing, so clearing or replacing the UUID does not change how the proxy is identified. With several resources, `beforeCheckpoint` runs in reverse registration order and `afterRestore` in registration order. If a higher-level resource depends on a lower-level one, registering the lower-level resource first lets you close the dependent first and restore the dependency first. This example has only one resource and creates no application threads. The `volatile` field makes the identity update visible to a later read without requiring the callback and handler to use the same Java thread.

At invocation, the managed runtime communicates with the Lambda Runtime API, the local interface through which a runtime receives invocation events and returns results. It maps the event into `QuoteRequest` and supplies a `com.amazonaws.services.lambda.runtime.Context`. That context describes *this invocation*, unlike `org.crac.Context`, which represents a lifecycle callback registry. The next warm invocation can use the same handler and environment identity, but it gets its own event, request ID, and expiry calculation. Standard Lambda environments in this example process one invocation at a time; concurrent invocations can run in separate environments restored from the same snapshot.

Restore is a phase with its own deadline. The runtime must load and the `afterRestore` callbacks must finish within 10 seconds, or Lambda returns a `SnapStartTimeoutException`. Increasing the function’s invocation timeout does not increase this restore limit. A restore hook that waits for an unavailable service can therefore prevent the quote handler from running at all.

### See It Yourself

After deploying the function in the last section, use the AWS CLI v2 to read its CloudWatch log group:

```bash
aws logs tail "/aws/lambda/${FUNCTION:-parcel-quotes}" --since 30m
```

Find `quote_phase=init` and `quote_phase=before_checkpoint` around publication, and `quote_phase=after_restore` when Lambda restores an environment. Look for two `quote_phase=invoke` lines with the same `environment_id` and different request IDs to confirm warm reuse. Group related lines by log stream and identity rather than expecting every environment’s events to appear in one uninterrupted sequence.

Lambda emits an `INIT_REPORT` for SnapStart initialization. Check invocation `REPORT` lines for `Restore Duration` when a restore occurs, and look for `RESTORE_REPORT` when restoration fails. Two sequential invokes may both land in a warm environment; they are not a reliable way to force a restore.

**Key points**
- Publication runs Init and checkpoint callbacks; scale-out can run restore callbacks without rerunning constructors.
- Before-checkpoint ordering is reverse registration order; after-restore ordering is registration order.
- Runtime loading and restore callbacks share a 10-second restore deadline.

## Production Pitfalls

Review every field built during Init as if you were going to copy it into several processes. Some values become cheaper to reuse. Others become wrong in ways that are hard to detect in a single-environment test.

```mermaid
flowchart TD
    Value["Value created during Init"] --> Safe{"Safe to copy unchanged?"}
    Safe -->|Yes| Keep["Keep in snapshot"]
    Safe -->|No| Reset{"Valid for the environment's lifetime and quick to recreate?"}
    Reset -->|Yes| Hook["Recreate after restore"]
    Reset -->|No| Use["Create or validate at use time"]
```

1. **Value created during Init** is any value the initialized application might retain, including code-generated state rather than just data read from files.
2. **Safe to copy unchanged?** asks whether all environments may inherit the same value. On **Yes**, **Keep in snapshot** avoids rebuilding safe objects such as the immutable rate map.
3. On **No**, **Valid for the environment's lifetime and quick to recreate?** asks whether the value can be rebuilt quickly and remain valid across invocations in that environment. A quote expiry belongs to an individual request, so it takes the **No** branch even though it is cheap to compute.
4. On **Yes**, **Recreate after restore** gives each environment a fresh value, such as its diagnostic identifier.
5. On **No**, **Create or validate at use time** keeps request-specific or expiring work off the restore path. A value may still be reused if you check that it is valid when needed.

### Copied Identity and Stale Time

Both fields in the following example are wrong if you construct `FrozenQuoteState` in the handler constructor. `final` means the reference cannot be reassigned; it says nothing about whether the value is safe to duplicate.

```java
package com.example.parcel;

import java.time.Instant;
import java.util.UUID;

public final class FrozenQuoteState {

    private final UUID environmentId = UUID.randomUUID(); // Copied into restored environments.
    private final Instant expiresAt = Instant.now().plusSeconds(30); // Starts during Init.

    public UUID environmentId() {
        return environmentId;
    }

    public Instant expiresAt() {
        return expiresAt;
    }
}
```

In the working handler, `EnvironmentIdentity.afterRestore` gives each environment a fresh identifier, and `clock.instant()` starts the validity window inside `handleRequest`. The expiry bug also affects ordinary warm reuse: a fixed expiry created in the constructor becomes stale even without a snapshot. The two fixes differ because one value belongs to the environment and the other belongs to the quote.

Treat Lambda’s request ID as an identifier for an invocation, not for a business operation. If the caller retries a purchase, those invocations may have different request IDs. To make a retried purchase safe, use a stable operation identifier from the caller and a durable record of whether that operation already succeeded.

### Connections and Credentials Go Stale

A snapshot of your process is not a snapshot of a remote service. A database can close a socket while your environment is suspended, and a token can expire while it sits in the snapshot. Do not capture a connection or a resolved session token and assume it will work at first use. Let a client that supports reconnecting manage its connections, and use refreshable credential providers rather than retained credential values. If you use the AWS SDK for Java v2, test the particular client and transport you deploy; successful client construction is not proof that its first request will succeed.

Reconnect or refresh when needed instead of putting an unbounded network call in `afterRestore`. Put time limits on downstream calls and leave room in the invocation budget for any retry. Under a burst, many environments may try to reconnect at once. Reconnecting on demand avoids opening connections for environments that do not need them, but it does not cap the total connection rate. Protect the downstream service with an explicit concurrency limit or another form of admission control.

### A Ready Snapshot Is Not Permanent

Lambda can regenerate a snapshot, so Init is not a once-only deployment hook. Do not put database migrations, message publication, or other one-time business actions in the handler constructor. Use a separately controlled release step for work that must happen exactly once in your deployment process.

For Java, if a version has not been invoked for 14 days, Lambda deletes its snapshot and the version becomes `Inactive`. A synchronous invocation of that inactive version receives `SnapStartNotReadyException` and starts snapshot regeneration. The caller should not retry in a tight loop; wait for the version to become `Active` before trying again. Before routing traffic back to an old version, verify that it is ready and smoke-test it with a harmless request.

**Key points**
- Review timestamps, identifiers, sockets, and credentials by lifetime, not by whether their fields are `final`.
- Keep restore hooks short and bound downstream work separately.
- Verify readiness before routing traffic to an old Java SnapStart version.

## What SnapStart Is NOT

Choose the feature based on the delay or correctness problem you actually have.

```mermaid
flowchart TD
    Need["What does the service need?"] --> Startup["Faster startup"]
    Need --> Capacity["Preinitialized capacity"]
    Need --> Shared["Shared or durable state"]
    Startup --> Package{"Supported managed ZIP runtime?"}
    Package -->|Yes| Snap["Consider SnapStart"]
    Package -->|No| Optimize["Optimize startup without SnapStart"]
    Capacity --> Provisioned["Consider provisioned concurrency"]
    Shared --> Store["Use an external store"]
```

1. **What does the service need?** separates a startup delay, a capacity requirement, and a data requirement. A service can have more than one, but they call for different solutions.
2. **Faster startup** leads to **Supported managed ZIP runtime?** because SnapStart is available only for supported managed runtimes and does not support container-image functions.
3. On **Yes**, **Consider SnapStart** if initialization contributes materially to first-request latency. On **No**, **Optimize startup without SnapStart** rather than assuming the option applies to the artifact.
4. **Preinitialized capacity** leads to **Consider provisioned concurrency**, which prepares environments in advance rather than restoring them as demand requires.
5. **Shared or durable state** leads to **Use an external store** because an execution environment’s state is neither shared across environments nor a durable record.

### Not Provisioned Concurrency

*Provisioned concurrency* initializes a configured number of environments in advance so that traffic within that prepared capacity can use them. SnapStart makes creating environments cheaper in latency terms but does not reserve idle capacity or remove restore latency. The two features cannot be used together on the same function version. Provisioned capacity adds a cost for keeping environments ready, and traffic beyond that capacity can still require new environments.

For Java managed runtimes, SnapStart has no separate snapshot caching or restoration fee. Normal Lambda billing still applies, including billable runtime loading and restore-hook work. Compare cost and latency at the arrival pattern you actually expect, not just at steady traffic.

### Not Shared or Durable State

Every restored rate map starts with the same entries, but each copy belongs to its environment. Updating a mutable map in one environment would not update the others, and an environment can disappear without notice. The sample returns an estimate; it does not save a quote that a checkout system can later look up and honor. If checkout needs that guarantee, store the quote and its validity window outside the function.

### Not a Container-Image Feature

Deploy this example as a JAR archive to the managed `java25` runtime. Packaging the same code in a Lambda container image does not give it SnapStart. If your image is required for its operating-system libraries or custom runtime setup, measure and optimize that startup path directly. Do not change packaging solely for SnapStart until you know initialization is material to request latency.

**Key points**
- SnapStart speeds up environment creation; it does not reserve ready capacity.
- Snapshot copies are local to an environment and are not a database.
- A Lambda container-image deployment cannot use SnapStart.

## Putting It All Together

Build the archive with JDK 25 and Maven 3.9 or later. Use AWS CLI v2 credentials that can create and invoke the function and pass its execution role. The *execution role* is the IAM role Lambda assumes when running your code. For this example, use an existing role that trusts `lambda.amazonaws.com` and can write CloudWatch logs; the function needs no permissions for other application services.

```mermaid
flowchart TD
    Archive["Deployment JAR"] --> Latest["Editable function version"]
    Latest --> Version["Published numbered version"]
    Version --> Ready{"Version ready and tested?"}
    Ready -->|Yes| Switch["Point live alias at version"]
    Ready -->|No| Keep["Leave live alias unchanged"]
    Switch --> Invoke["Invoke the live alias"]
```

1. **Deployment JAR** contains `QuoteHandler`, its dependencies, and the bundled rate data.
2. **Editable function version** is `$LATEST`. Uploading the archive there does not change what an existing `live` alias serves.
3. **Published numbered version** fixes the release’s code and version-specific settings and starts SnapStart preparation.
4. **Version ready and tested?** means checking that the candidate is `Active`, verifying that SnapStart optimization is `On`, and invoking the candidate directly to check its behavior.
5. On **Yes**, **Point live alias at version** makes that tested release the target for callers. On **No**, **Leave live alias unchanged** keeps the previous target, or leaves the alias uncreated on the first deployment.
6. **Invoke the live alias** gives callers a stable name and lets you verify the actual version that served the request.

Create a disposable function in a region where you can use the managed runtime. Set `LAMBDA_ROLE_ARN` to the role you prepared before running these commands.

```bash
: "${LAMBDA_ROLE_ARN:?Set LAMBDA_ROLE_ARN to an existing Lambda execution role ARN}"
export AWS_DEFAULT_REGION=us-east-1
export FUNCTION=parcel-quotes

mvn clean package

aws lambda create-function \
  --function-name "$FUNCTION" \
  --runtime java25 \
  --handler com.example.parcel.QuoteHandler \
  --role "$LAMBDA_ROLE_ARN" \
  --zip-file fileb://target/parcel-quotes-1.0.0-lambda.jar \
  --memory-size 512 \
  --timeout 5 \
  --snap-start ApplyOn=PublishedVersions

aws lambda wait function-active-v2 --function-name "$FUNCTION"
```

Publish the candidate, wait for it to become active, and inspect the **qualified** configuration. The qualifier is the version number or alias supplied with a Lambda API call. Inspecting `$LATEST` does not tell you whether the published candidate has been optimized.

```bash
VERSION=$(aws lambda publish-version \
  --function-name "$FUNCTION" --query Version --output text)

aws lambda wait published-version-active \
  --function-name "$FUNCTION" --qualifier "$VERSION"

aws lambda get-function-configuration \
  --function-name "$FUNCTION" --qualifier "$VERSION" \
  --query '{State:State,Optimization:SnapStart.OptimizationStatus}'
```

Proceed when `State` is `Active` and `Optimization` is `On`. The following synchronous smoke test invokes the candidate without moving an alias. Inspect the CLI metadata for `FunctionError` and the payload separately. A successful Invoke API call does not imply successful handler execution. For three regional packages, the payload should have `totalCents` equal to `2097`, `currency` equal to `USD`, and an `expiresAt` calculated at invocation time.

```bash
QUOTE_EVENT='{"zone":"REGIONAL","packages":3}'

aws lambda invoke \
  --function-name "$FUNCTION" --qualifier "$VERSION" \
  --cli-binary-format raw-in-base64-out --payload "$QUOTE_EVENT" \
  quote-candidate.json

cat quote-candidate.json
```

Once the candidate passes, create the alias. Compare the two invocation commands: the first is the wrong way to test the live SnapStart release; the second invokes the same target your application callers should use.

```bash
aws lambda create-alias \
  --function-name "$FUNCTION" --name live --function-version "$VERSION"

aws lambda invoke --function-name "$FUNCTION" \
  --cli-binary-format raw-in-base64-out --payload "$QUOTE_EVENT" \
  quote-latest.json # No qualifier: invokes $LATEST, without SnapStart.

aws lambda invoke --function-name "$FUNCTION" --qualifier live \
  --cli-binary-format raw-in-base64-out --payload "$QUOTE_EVENT" \
  quote-live.json # The alias invokes the published version.
```

Check `ExecutedVersion` in the metadata for the alias invocation. On a later release, upload the new JAR, wait for the update to complete, and repeat the publish and smoke-test steps. Use `update-alias` rather than `create-alias` to move `live`. Record its old target first so you know which version to verify if you need to roll back.

```bash
PREVIOUS_VERSION=$(aws lambda get-alias \
  --function-name "$FUNCTION" --name live --query FunctionVersion --output text)

aws lambda update-alias \
  --function-name "$FUNCTION" --name live --function-version "$VERSION"
```

Before relying on SnapStart for a latency target, compare an optimized version with a comparable published version without it. Hold the memory size, payload, and arrival pattern constant. Include quiet periods and bursts, not only a long stream of warm requests. Record caller-observed latency and separate invocations with reported restore work from warm ones. The 99th percentile—the latency at or below which 99 percent of the measured requests finish—can tell you whether the slow end improved. Errors and throttles tell you whether you traded that improvement for another problem. If the remaining delay comes from a downstream dependency, that is the next thing to fix, not a reason to add more work to Init.

**Key points**
- Publish, wait for readiness, smoke-test the candidate, and only then move `live`.
- Verify both SnapStart optimization status and the version that actually handles the invocation.
- Compare caller-observed latency under realistic bursts, not just warm handler duration.
