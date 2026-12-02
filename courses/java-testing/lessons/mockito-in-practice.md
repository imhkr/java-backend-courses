# Mockito in Practice

The warehouse team notices that order `ORD-17` is marked as submitted, but no dispatch command reaches the shipping queue. The Java service returns `SUBMITTED` after reserving stock. A recent edit removed the call that sends the command, and the test still passes because it checks only the return value.

You could catch the missing command by running a real queue in every test. But the question you need to answer first is smaller: when inventory reserves two units of `SKU-9`, does the service ask the publisher to send the right command?

You replace inventory and the publisher with test doubles, objects that stand in for dependencies during a test. You tell the inventory double to approve the reservation. Then you inspect the call to the publisher double, including the order ID, SKU, and quantity.

Now the missing call fails a test that runs without a warehouse database or a queue. A separate test still needs to check whether the real publisher can send a command the shipping system understands. The two tests fail for different reasons, which makes each failure easier to diagnose.

**Mockito is a Java test library that creates replacement objects whose answers you can configure and whose calls you can inspect.**

## Choose the Boundary

Start with the promise the service makes. Given an order for two units of `SKU-9`, it asks inventory to reserve those units. A reservation is a commitment of stock, not just a count of what's available. If inventory declines, the service returns `OUT_OF_STOCK` without asking the publisher to send anything.

If inventory approves, the service gives the publisher a dispatch command: a message containing the order ID, SKU, and quantity. `SUBMITTED` means the publisher call returned normally. It does not mean the warehouse has shipped the order. For now, the service lets a publication failure reach its caller rather than converting it into a success status.

```mermaid
flowchart TD
    A["Test supplies an order"] --> B["DispatchService asks Inventory"]
    B --> C{"Reservation approved"}
    C -->|"Yes"| D["DispatchPublisher receives the command"]
    C -->|"No"| E["Return OUT_OF_STOCK"]
    D -->|"Call returns normally"| F["Return SUBMITTED"]
```
1. **Test supplies an order** gives `DispatchService` an order with known values so the test can recognize the command it expects later.
2. **DispatchService asks Inventory** passes the SKU and quantity to the dependency that owns the reservation decision.
3. **Reservation approved** selects the path using Inventory's answer. **Yes** goes to **DispatchPublisher receives the command**. **No** goes straight to **Return OUT_OF_STOCK**, so no publication is attempted.
4. **DispatchPublisher receives the command** hands off the order ID, SKU, and quantity. **Call returns normally** leads to **Return SUBMITTED**. A thrown exception does not take that arrow.

Here's the service in `src/main/java/com/example/fulfillment/DispatchService.java`. The two interfaces describe the work the service needs done without committing it to a particular database or messaging library.

```java
package com.example.fulfillment;

public final class DispatchService {
    private final Inventory inventory;
    private final DispatchPublisher publisher;

    public DispatchService(Inventory inventory, DispatchPublisher publisher) {
        this.inventory = inventory;
        this.publisher = publisher;
    }

    public DispatchResult dispatch(DispatchOrder order) {
        if (!inventory.reserve(order.sku(), order.quantity())) {
            return DispatchResult.OUT_OF_STOCK;
        }

        publisher.publish(new DispatchCommand(
                order.orderId(), order.sku(), order.quantity())); // Send only after approval.
        return DispatchResult.SUBMITTED;
    }
}

interface Inventory {
    boolean reserve(String sku, int quantity);
}

interface DispatchPublisher {
    void publish(DispatchCommand command);
}

record DispatchOrder(String orderId, String sku, int quantity) {}

record DispatchCommand(String orderId, String sku, int quantity) {}

enum DispatchResult {
    SUBMITTED,
    OUT_OF_STOCK
}

final class DispatchUnavailableException extends RuntimeException {
    DispatchUnavailableException(String message) {
        super(message);
    }
}
```

The constructor is the point where production code and tests can supply different implementations. In a test, you pass Mockito objects directly. You don't need to change the service, start Spring, or ask a dependency injection container to replace anything.

Keep `DispatchOrder` and `DispatchCommand` real. They're records: they carry data and compare by the values of their components. Mocking their accessors would make you configure the order one field at a time without gaining control over anything expensive or unpredictable. The useful boundary is where the service asks another system to do work, not where it reads the order ID.

**Key points**
- Replace dependencies that own external decisions or effects, not the data those dependencies exchange.
- Define precisely what a successful return means and what it does not mean.
- Use constructor injection to test the real service without starting its surrounding application.

## Stub Inputs, Verify Effects

A **mock** is a test double that records its calls and can supply configured answers. **Stubbing** means configuring an answer to a particular call. **Verification** means checking calls the mock has already recorded. In this example, you stub inventory because its answer drives the branch, and you verify publication because sending the command is part of the service's promise.

```mermaid
flowchart LR
    A["Arrange Inventory approval"] --> B["Act by calling dispatch once"]
    B --> C["Assert the returned status"]
    B --> D["Verify the recorded publish call"]
    D --> E["Assert the command values"]
```
1. **Arrange Inventory approval** supplies the answer for `reserve("SKU-9", 2)` before the service runs. That selects the branch without making a real reservation.
2. **Act by calling dispatch once** runs the real service. This produces a return value and gives the publisher mock a chance to record a call.
3. **Assert the returned status** checks the caller-facing result. This check alone says nothing about whether the publisher received a command.
4. **Verify the recorded publish call** checks that publication was requested exactly once. **Assert the command values** checks what was sent, so a call for the wrong order cannot pass.

Use Gradle 9.2 with a Java 25 toolchain for this standalone example. Name the project in `settings.gradle`:

```groovy
rootProject.name = 'dispatch-mockito'
```

Put the test dependencies in `build.gradle`. A Java agent is code the JVM loads at startup to give a library access to instrumentation, the ability to inspect or change class definitions. The separate `mockitoAgent` configuration supplies just the Mockito JAR to the test JVM's `-javaagent` option. The normal test dependencies still supply Mockito's runtime dependencies.

```groovy
plugins {
    id 'java'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

configurations {
    mockitoAgent
}

def mockitoVersion = '5.20.0'

dependencies {
    testImplementation 'org.junit.jupiter:junit-jupiter:6.1.0'
    testRuntimeOnly 'org.junit.platform:junit-platform-launcher:6.1.0'
    testImplementation "org.mockito:mockito-junit-jupiter:${mockitoVersion}"
    mockitoAgent("org.mockito:mockito-core:${mockitoVersion}") {
        transitive = false
    }
}

tasks.named('test') {
    useJUnitPlatform()
    jvmArgs "-javaagent:${configurations.mockitoAgent.singleFile.absolutePath}"
}
```

Put the tests in `src/test/java/com/example/fulfillment/DispatchServiceTest.java`. A JUnit Jupiter extension gets hooks into the test lifecycle. `MockitoExtension` uses those hooks to initialize the `@Mock` fields before `@BeforeEach` runs, so `createService()` can pass the initialized mocks to the constructor.

```java
package com.example.fulfillment;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class DispatchServiceTest {
    @Mock
    Inventory inventory;

    @Mock
    DispatchPublisher publisher;

    private DispatchService service;

    @BeforeEach
    void createService() {
        service = new DispatchService(inventory, publisher);
    }

    @Test
    void queuesExactlyTheReservedOrder() {
        var order = new DispatchOrder("ORD-17", "SKU-9", 2);
        when(inventory.reserve("SKU-9", 2)).thenReturn(true);

        var outcome = service.dispatch(order);

        assertEquals(DispatchResult.SUBMITTED, outcome);
        var sent = ArgumentCaptor.forClass(DispatchCommand.class);
        verify(publisher).publish(sent.capture()); // Capture the one recorded command.
        assertEquals(new DispatchCommand("ORD-17", "SKU-9", 2), sent.getValue());
    }

    @Test
    void doesNotPublishWhenStockIsUnavailable() {
        var order = new DispatchOrder("ORD-17", "SKU-9", 2);
        when(inventory.reserve("SKU-9", 2)).thenReturn(false);

        assertEquals(DispatchResult.OUT_OF_STOCK, service.dispatch(order));

        verifyNoInteractions(publisher);
    }

    @Test
    void propagatesPublisherFailure() {
        var order = new DispatchOrder("ORD-17", "SKU-9", 2);
        var command = new DispatchCommand("ORD-17", "SKU-9", 2);
        var failure = new DispatchUnavailableException("dispatch broker timed out");
        when(inventory.reserve("SKU-9", 2)).thenReturn(true);
        doThrow(failure).when(publisher).publish(command); // Stub an exception on a void call.

        var observed = assertThrows(
                DispatchUnavailableException.class, () -> service.dispatch(order));

        assertSame(failure, observed);
    }
}
```

An `ArgumentCaptor` lets you read a recorded argument after verification. In the approval test, `verify(publisher)` expects one matching call by default, and the captor lets that verification match the `publish` call without specifying its payload in advance. The next assertion compares the recorded command to a real record. A missing call, two calls, and one call with the wrong quantity all fail.

The decline test configures `false` even though it is the default result for an unstubbed `boolean` method. That explicit stub makes the intended request visible. It also gives Mockito a configured call to check: if the service no longer asks to reserve those two units, an unused stub can make the test fail instead of letting a default answer hide the change.

`doThrow` configures the failure of `publish`, which returns `void`. You can't pass a `void` call as a value to `when(...)`. Here the assertion checks that the caller receives the original failure. It does not prove whether the queue accepted a command or whether the service attempted to publish more than once.

**Key points**
- Stub an input that determines the path, then verify the effect that defines success.
- Capture a command when you want to check the call count separately from the payload.
- Use `doThrow(...).when(mock).method(...)` to make a `void` method fail.

## Under the Hood

In `when(inventory.reserve("SKU-9", 2)).thenReturn(true)`, Java must evaluate `inventory.reserve("SKU-9", 2)` before it can call `when`. On a fresh mock, that first `reserve` call returns `false`. Mockito can still install the `true` answer because the mock records the attempted call before returning. The value `false` is not how Mockito identifies the method.

```mermaid
sequenceDiagram
    participant T as Test
    participant A as Mockito API
    participant O as Ongoing stubbing
    participant D as Dispatch
    participant I as Inventory mock
    participant IH as Inventory handler
    participant IS as Inventory store
    participant P as Publisher mock
    participant PH as Publisher handler
    participant PS as Publisher store
    T->>I: Call reserve for setup
    I->>IH: Forward reserve invocation
    IH->>IS: Record call and set stubbing candidate
    Note over IH: Report ongoing stubbing on this thread
    IH-->>I: Default false
    I-->>T: false
    T->>A: when(false)
    A-->>T: Ongoing stubbing from this thread
    T->>O: thenReturn(true)
    O->>IS: Remove setup invocation, then add answer
    T->>D: Dispatch order
    D->>I: Reserve stock
    I->>IH: Forward reserve invocation
    IH->>IS: Record call and look up stub
    IS-->>IH: Matching stub
    IH-->>I: true
    I-->>D: true
    D->>P: Publish command
    P->>PH: Forward publish invocation
    PH->>PS: Record call and look up stub
    PS-->>PH: No matching stub
    PH-->>P: Default answer
    P-->>D: Return normally
    D-->>T: Return SUBMITTED
    T->>A: verify(publisher) sets pending verification
    A-->>T: Same publisher mock
    Note over T: sent.capture() registers a matcher and returns null
    T->>P: Call publish with the null placeholder
    P->>PH: Forward publish invocation
    Note over PH: Consume pending verification from this thread
    PH->>PS: Read recorded invocations
    PS-->>PH: Invocation history
    Note over PH: Check for one match and capture the original command
    PH-->>P: Verification completes
    P-->>T: Return control
```
1. **Test** calls the **Inventory mock**. The **Inventory handler** records the invocation, makes it the stubbing candidate, and reports ongoing stubbing in the current thread’s progress state.
2. The **Inventory handler** returns the default `false` through the mock. No stock is reserved.
3. `when(false)` retrieves the ongoing stubbing operation. `thenReturn(true)` removes the setup invocation from the **Inventory store**’s recorded history before adding the answer.
4. **Test** gives the order to **Dispatch**, which calls the **Inventory mock** to request a reservation.
5. The **Inventory handler** records that invocation, finds the matching stub, and returns `true` through the mock.
6. **Dispatch** constructs the command and calls the **Publisher mock**. The **Publisher handler** records that invocation in the separate **Publisher store**.
7. The publisher mock returns normally, so **Dispatch** returns `SUBMITTED`.
8. `verify(publisher)` sets pending verification on the test thread and returns the same publisher mock. `sent.capture()` registers a matcher and returns `null`. The **Publisher handler** consumes the pending verification rather than recording the verification call as a new publication.
9. Verification checks the **Publisher store**’s history for exactly one matching call and captures that call’s original argument.

### What exists before the test runs

Gradle starts a test worker JVM with the `-javaagent` argument. That makes instrumentation available before Mockito needs it, rather than relying on Mockito to attach an agent after the JVM has started. This setting belongs to the test worker; the application does not need a Mockito agent to run.

Before each test, `MockitoExtension` starts a `MockitoSession` and initializes the annotated fields. A `MockMaker` is Mockito's extension point for creating and intercepting mocks. The default mock maker in Mockito 5 uses Byte Buddy, a library that generates and transforms Java classes. For these two interfaces, Mockito needs generated implementations: there is no concrete `Inventory` or `DispatchPublisher` method body to run. Calls on those implementations go to Mockito's `MockHandler` rather than to an adapter.

### What changes on each call

`MockHandlerImpl.handle` receives an invocation, a description of the mock, the method, and the arguments. Its `InvocationContainerImpl` keeps configured stubs and recorded invocations separately. A stub pairs a call pattern with an `Answer`, Mockito's representation of what to do when a call matches. A recorded invocation describes what actually happened. You need that distinction because a call can be recorded even if it has no configured answer.

During the first `reserve` call, the handler exposes an ongoing stubbing operation through Mockito's per-thread progress state. `Mockito.when` retrieves that operation, and `thenReturn(true)` adds the answer to the container. When `DispatchService` later calls `reserve`, `InvocationContainerImpl.findAnswerFor` looks for a matching stub. A newer matching stub takes precedence over an older matching one. If nothing matches, the handler uses the mock's default answer. For an unstubbed `boolean` method in this example, that is `false`.

`ThreadSafeMockingProgress` gives Mockito separate progress state for each calling thread. It holds temporary information such as a pending verification request or the argument matchers supplied by the test. An argument matcher is a rule for deciding which values count as a match. The mock's configured answers and recorded invocations, by contrast, belong to the mock. Two threads can call the same mock without sharing the temporary instructions each thread is assembling.

`verify(publisher)` sets up the pending verification and gives the test the same publisher mock back. `sent.capture()` registers a matcher and returns a placeholder, `null` for this reference type. When the handler sees the pending verification, it uses the matcher to check the recorded invocations. The placeholder is not the value being asserted. On successful verification, the captor holds the argument from the original call. It holds a reference, not a deep copy, which is another reason the immutable command record is useful here.

All the calls in this example run on the test thread. Mockito does not start a delivery thread when `publish` is invoked. After the test, `MockitoExtension` finishes the session. Its default strict stubbing can report unused stubs and flag likely argument mismatches. Strict stubbing does not mean that every unstubbed call is an error.

### See It Yourself

Run the approval test on its own, then run it again with the test worker waiting for a debugger:

```bash
gradle test --tests 'com.example.fulfillment.DispatchServiceTest.queuesExactlyTheReservedOrder'
gradle test --debug-jvm --tests 'com.example.fulfillment.DispatchServiceTest.queuesExactlyTheReservedOrder'
```

Attach a debugger to the test worker on port `5005` and set a breakpoint in `MockHandlerImpl.handle`. Follow the method names on the invocations: `reserve` during setup, `reserve` from the service, `publish` from the service, then `publish` from the verification line. Compare the last two stops. The first `publish` is recorded. The second checks the history instead of adding another command to it.

**Key points**
- Java evaluates the mock call inside `when(...)` before Mockito can install the answer.
- Configured answers, recorded invocations, and per-thread setup state serve different purposes.
- Verification checks history; it does not replay the dependency call.

## Keep Tests Honest Under Change

### Match the request you mean to stub

With plain arguments, Mockito matches the supplied values. Use a matcher when a test needs a rule instead, such as accepting any non-null SKU string while still requiring exactly two units. Once you use a matcher for one argument in a call, use matchers for all its arguments. `eq(2)` turns the exact quantity into a matcher so Mockito can pair both matcher rules with their parameter positions.

The first test in `src/test/java/com/example/fulfillment/DispatchMatcherTest.java` reproduces the setup error. The second demonstrates a valid setup that deliberately leaves the SKU flexible.

```java
package com.example.fulfillment;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.exceptions.misusing.InvalidUseOfMatchersException;
import org.mockito.junit.jupiter.MockitoExtension;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class DispatchMatcherTest {
    @Mock
    Inventory inventory;

    @Mock
    DispatchPublisher publisher;

    @Test
    void reproducesMixedMatcherError() {
        assertThrows(InvalidUseOfMatchersException.class,
                () -> when(inventory.reserve(anyString(), 2)).thenReturn(true)); // Wrong: only one matcher.
    }

    @Test
    void acceptsAnSkuStringButRequiresTwoUnits() {
        when(inventory.reserve(anyString(), eq(2))).thenReturn(true); // Right: two arguments, two matchers.
        var service = new DispatchService(inventory, publisher);

        assertEquals(DispatchResult.SUBMITTED,
                service.dispatch(new DispatchOrder("ORD-17", "SKU-9", 2)));
    }
}
```

In the wrong version, `anyString()` records one matcher before `reserve` is intercepted. Mockito sees two parameters but only one registered matcher and rejects the invocation. The error occurs during setup, before `when` receives a value.

The working version demonstrates syntax, but a wider match can weaken a service test. If converting `SKU-9` to the wrong SKU is a bug you need to catch, keep `when(inventory.reserve("SKU-9", 2))` from the main suite. When a refactor leaves a stub unused, check the actual arguments and the selected branch before making the stub less specific or turning off strictness. Keep branch-specific stubs in the tests that use them, not in a shared setup method.

### Check the side effect, not just the status

These two tests differ by one verification. The disabled example is intentionally weak: delete the `publisher.publish(...)` line in the service and that test would still pass if you enabled it. The second test fails because it checks the publication request. Put the example in `src/test/java/com/example/fulfillment/DispatchVerificationTest.java`.

```java
package com.example.fulfillment;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class DispatchVerificationTest {
    @Mock
    Inventory inventory;

    @Mock
    DispatchPublisher publisher;

    @Disabled("Teaching example: misses a dropped publication")
    @Test
    void checksOnlyTheStatus() {
        when(inventory.reserve("SKU-9", 2)).thenReturn(true);
        var service = new DispatchService(inventory, publisher);

        assertEquals(DispatchResult.SUBMITTED,
                service.dispatch(new DispatchOrder("ORD-17", "SKU-9", 2))); // Wrong: no publication check.
    }

    @Test
    void checksTheStatusAndExpectedCommand() {
        when(inventory.reserve("SKU-9", 2)).thenReturn(true);
        var service = new DispatchService(inventory, publisher);

        assertEquals(DispatchResult.SUBMITTED,
                service.dispatch(new DispatchOrder("ORD-17", "SKU-9", 2)));

        verify(publisher).publish(new DispatchCommand("ORD-17", "SKU-9", 2)); // Right: check the effect.
    }
}
```

Direct verification is concise when you know the expected argument. It counts calls matching that argument, so it does not rule out a second call with a different command. The captor test checks that stronger rule by matching publications first and inspecting the single payload afterward. Pick the assertion that expresses the promise instead of routinely verifying every collaborator call.

### Keep simulated failure separate from delivery evidence

In production, the publisher may wait for an acknowledgement, a response from the message broker that confirms acceptance. During a traffic spike, that wait can time out because the broker is slow or the connection breaks. A timeout tells the caller that it didn't get confirmation. It does not tell the caller whether the broker accepted the message.

```mermaid
flowchart TD
    A["Publisher reports a timeout"] --> B{"Broker accepted the command"}
    B -->|"Yes"| C["Retry can create a duplicate"]
    B -->|"No"| D["No command was accepted"]
    C --> E["Recovery must account for prior effects"]
    D --> E
```
1. **Publisher reports a timeout** means the application lacks confirmation. It cannot answer **Broker accepted the command** from the timeout alone.
2. On **Yes**, **Retry can create a duplicate** because the first command can still reach shipping. A retry of the whole service method can also attempt another stock reservation.
3. On **No**, **No command was accepted** means shipping has nothing to process from that attempt, even though inventory may already have reserved stock.
4. Both outcomes reach **Recovery must account for prior effects**. Durable workflow state keyed by order ID is one way to resume interrupted work or prevent duplicate effects. The key alone does not make a retry safe.

The mock that throws is useful for checking the service's response to an error. It does not model either broker outcome. Don't treat the example service as a complete production workflow: it doesn't persist progress between reservation and publication. Under load, immediate retries can add work to an already slow broker, while services waiting for acknowledgements tie up request capacity. The unit test can tell you that a failure reaches the caller; it cannot tell you that retrying is safe.

The synchronous boundary also matters when you verify. Today, `dispatch` calls the publisher before returning. If a future version schedules publication on a worker thread, checking for no interactions immediately after the method returns could pass before the worker runs. Wait for the relevant completion signal before inspecting the mock; an arbitrary sleep makes the result depend on how busy the machine is.

**Key points**
- Use either plain arguments or a matcher for every parameter in a stubbed call.
- Verify the outbound command when a success status alone could conceal a missing effect.
- A mocked timeout tests the caller's response, not the outcome of a real delivery attempt.

## What Mockito Is NOT

Choose the test by the evidence you need. A controlled answer is useful when the real dependency would make a business branch hard to reach. It is the wrong substitute when the dependency's actual behavior is the subject of the test.

```mermaid
flowchart TD
    A["Choose the evidence you need"] --> B["Business rules use real values"]
    A --> C["Wire compatibility needs a protocol-level test"]
    A --> D["Capacity needs representative load"]
```
1. **Choose the evidence you need** starts with the claim you want the test to support, not with a decision to mock everything.
2. **Business rules use real values** keeps the order, command, and service real so the test exercises the code that computes the result.
3. **Wire compatibility needs a protocol-level test** takes you beyond the Java interface to what the publishing adapter sends and what the shipping consumer can decode. Local adapter behavior can be tested separately without a live protocol exchange.
4. **Capacity needs representative load** requires realistic work and timing. A set of recorded method calls provides neither.

### A Replacement for Real Domain Values

If you mock `DispatchOrder` and stub `quantity()` to return `2`, you're replacing a cheap object you could have constructed in one line. That test now depends on which accessors the service calls. Use the real record and verify the decision or command that follows. The test can then survive a refactor that changes how the service reads the order without changing what it sends.

### A Real Adapter Test

An adapter is the implementation that turns an interface call into work in an external system. The test double never encodes a command, chooses a destination, or opens a connection. A green `verify(publisher).publish(...)` proves that the service requested publication with a particular Java value. It cannot catch a destination typo or a payload the shipping consumer rejects. Test those with the real publishing adapter and a broker, and inspect what the consumer can read.

### A Load Test

Calling the service a thousand times with a mock won't tell you how many orders a real deployment can process. A mock doesn't wait for a network response or compete for broker capacity. It also records calls, retaining arguments for later assertions, so even the memory profile differs from the real adapter. Use Mockito to force a specific failure on demand. Use a workload with representative concurrency, payloads, and dependency behavior to learn how the system responds when it is busy.

**Key points**
- Keep real values and business rules in the test unless replacing them solves a concrete problem.
- Verify protocol and payload compatibility through the real adapter.
- Don't infer latency, throughput, or delivery guarantees from mock interactions.

## Putting It All Together

The missing-publication bug called for three pieces of evidence: an approved reservation leads to the right command, a declined reservation leads to no command, and a publisher failure does not turn into a success result. Keep the checks separate so a failure points to the broken promise.

One more check is useful here if you need to guard against publishing before reserving. An **ordered verification** checks that selected calls occurred in a specified sequence. Mockito's `InOrder` is the API for expressing that requirement across mocks.

```mermaid
flowchart LR
    A["Reserve before publishing"] --> B["Verify the order of calls"]
    C["Decline when stock is unavailable"] --> D["Verify no publication"]
    E["Surface a publication failure"] --> F["Assert the thrown exception"]
```
1. **Reserve before publishing** leads to **Verify the order of calls** because seeing both calls in the history is not enough to show that the stock request came first.
2. **Decline when stock is unavailable** leads to **Verify no publication** because returning `OUT_OF_STOCK` would not undo an accidental publish call.
3. **Surface a publication failure** leads to **Assert the thrown exception** because the caller needs a failure signal, not `SUBMITTED`.

Put the ordered check in `src/test/java/com/example/fulfillment/DispatchOrderOfCallsTest.java`:

```java
package com.example.fulfillment;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class DispatchOrderOfCallsTest {
    @Mock
    Inventory inventory;

    @Mock
    DispatchPublisher publisher;

    @Test
    void reservesInventoryBeforePublishingTheCommand() {
        when(inventory.reserve("SKU-9", 2)).thenReturn(true);
        var service = new DispatchService(inventory, publisher);

        assertEquals(DispatchResult.SUBMITTED,
                service.dispatch(new DispatchOrder("ORD-17", "SKU-9", 2)));

        var calls = inOrder(inventory, publisher);
        calls.verify(inventory).reserve("SKU-9", 2);
        calls.verify(publisher)
                .publish(new DispatchCommand("ORD-17", "SKU-9", 2)); // Match publication after reserve.
    }
}
```

This test checks that the selected reservation call precedes the selected publication call. It does not establish that there were no other calls. Keep the approval test's count check and the decline test's no-publication check for those separate claims. Don't extend the ordered sequence to include unrelated metrics or logging calls; doing so would make those harmless changes break a shipping policy test.

Run the suite with `gradle test`. When a new test fails, read the failure in terms of the promise it protects. An unused reservation stub points you toward the requested SKU, quantity, or branch. A missing publication points you toward the handoff. A mismatched command points you toward the values that crossed the boundary. If all those tests pass and shipping still can't read the command, investigate the real adapter rather than adding more assertions to the mock.

**Key points**
- Test approval, decline, and failure as separate promises.
- Verify call order only when reversing the calls would change the business outcome.
- Use a passing mock test as evidence about service behavior, not external delivery.
