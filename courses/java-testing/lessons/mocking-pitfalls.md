# Mocking Pitfalls

The checkout test is green. It says order `order-17` is paid after the payment gateway approves a charge for $24.99. In production, a second, deliberate payment on the same order never gets charged. The checkout code sent the order ID where it should have sent the payment ID, so the provider treated the second payment as a repeat of the first.

The test replaced the payment gateway with a test double, an object that stands in for a real dependency. This double was a mock: it recorded calls and returned answers chosen by the test. Its instruction was to approve any charge request, so it approved the wrong one just as readily as the right one.

The team tightened the test. Instead of approving any request, the mock approved only a request for payment `pay-42` and exactly `2,499` cents. Now a change from payment ID to order ID broke the test before it reached production.

That fix proved the service built the right request. It did not prove that the HTTP client sent the payment ID to the provider, or that the provider would recognize a repeat after a timeout. Those were separate questions, and the team stopped treating one green test as the answer to all three.

**A mocking pitfall is a way of using a mock that lets a test pass when required behavior is broken or makes it fail when that behavior is unchanged.**

## Decide What the Test Must Prove

Start with the failure you want the test to catch. Here, the checkout service can send a wrong amount, use the wrong payment ID, or report a payment as complete when its outcome is unknown. Those are service decisions. You can test them without opening a network connection.

A *payment intent* is one intended charge, whether it takes one request or several to determine the result. Its ID becomes the *idempotency key*: a value the provider can use to recognize repeated requests for that same charge. A different intended charge needs its own key, even when it belongs to the same order and has the same amount.

```mermaid
flowchart LR
    O["Order"] --> S["Checkout service"]
    S -->|"Build"| Q["Charge request"]
    Q --> G["Payment gateway"]
    G -->|"Status or timeout"| S
    S --> R["Receipt"]
```
1. The **Order** gives **Checkout service** the order ID, payment ID, and amount. The two IDs serve different purposes.
2. **Checkout service** builds a **Charge request** with the payment ID as its key and the amount in cents.
3. The **Charge request** goes to **Payment gateway**. This is the boundary where the service hands off work to a dependency.
4. **Payment gateway** returns a status or throws a timeout. **Checkout service** translates that outcome instead of exposing the gateway's types to its caller.
5. **Checkout service** returns a **Receipt** tied to the order ID. A receipt can say paid, declined, or pending.

The service makes one gateway attempt per `checkout` call. A timeout means the service did not get a definitive result, not that the provider did nothing. The service returns `PENDING` and leaves finding the final outcome to a separate process. The sample does not implement that process.

```java
package com.example.checkout;

import java.util.Objects;

public final class CheckoutService {
    private final PaymentGateway gateway;

    public CheckoutService(PaymentGateway gateway) {
        this.gateway = Objects.requireNonNull(gateway);
    }

    public Receipt checkout(Order order) {
        var request = new ChargeRequest(order.paymentId(), order.totalCents());
        try {
            return switch (gateway.charge(request)) {
                case APPROVED -> new Receipt(order.id(), ReceiptStatus.PAID);
                case DECLINED -> new Receipt(order.id(), ReceiptStatus.DECLINED);
            };
        } catch (GatewayTimeout timeout) {
            return new Receipt(order.id(), ReceiptStatus.PENDING);
        }
    }

    public interface PaymentGateway {
        ChargeStatus charge(ChargeRequest request);
    }

    public record Order(String id, String paymentId, long totalCents) {}

    public record ChargeRequest(String idempotencyKey, long amountInCents) {}

    public record Receipt(String orderId, ReceiptStatus status) {}

    public enum ChargeStatus {
        APPROVED, DECLINED
    }

    public enum ReceiptStatus {
        PAID, DECLINED, PENDING
    }

    public static final class GatewayTimeout extends RuntimeException {
        public GatewayTimeout() {
            super("The payment provider did not return a definitive result");
        }
    }
}
```

Keep the records real in the tests. A `ChargeRequest` record already compares its key and amount by value. Mocking it would force you to supply answers for its accessors and would replace the very equality rule that makes the test readable. Likewise, construct the service with `new`: constructor injection lets the test choose a gateway without starting Spring.

There are two things worth checking here. The receipt is the result the service's caller sees. The charge request is the instruction a different system would act on. An assertion on the receipt alone can miss a wrong instruction; an assertion on the instruction alone can miss a wrong receipt. Check both when both are part of the behavior you want to preserve.

**Key points**
- Replace the dependency you want to control, not the code you want to test.
- Keep data records real so the test exercises normal equality and accessors.
- Check the outward instruction as well as the returned result when both matter.

## Stub Arguments, Verify Outcomes

A *stub* is a rule that supplies an answer when a call matches. An *argument matcher* is the condition Mockito uses to decide whether a call's input matches. A *verification* checks calls the mock has already recorded. These are different jobs: an answer can get the service through a branch, but that does not necessarily mean the input to that branch was correct.

```mermaid
flowchart TD
    W["Request with wrong key"] --> B["Broad stub"]
    W --> E["Exact stub"]
    B --> A["Returns approved"]
    E --> N["Does not match"]
    A --> P["Loose test passes"]
    N --> F["Focused test fails"]
```
1. The **Request with wrong key** contains `order-17` instead of `pay-42`. Both are ordinary strings, and the request itself is non-null.
2. The **Broad stub** accepts any non-null `ChargeRequest`, so it **Returns approved** without examining the key or amount.
3. The **Loose test passes** because it sees the approved receipt and verifies only that some non-null request went out.
4. The **Exact stub** compares the whole request. The wrong key **Does not match**, so the service cannot get the approval the **Focused test** requires. The failure may appear at the gateway call rather than at the receipt assertion.

The tests below use JUnit Jupiter and `org.mockito:mockito-junit-jupiter`. `MockitoExtension` initializes the field marked `@Mock` for the test. The first test looks thorough because it both asserts a result and verifies a call. The problem is that neither check has a way to notice a bad key or amount.

```java
package com.example.checkout;

import com.example.checkout.CheckoutService.ChargeRequest;
import com.example.checkout.CheckoutService.Order;
import com.example.checkout.CheckoutService.PaymentGateway;
import com.example.checkout.CheckoutService.Receipt;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static com.example.checkout.CheckoutService.ChargeStatus.APPROVED;
import static com.example.checkout.CheckoutService.ReceiptStatus.PAID;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class LooseCheckoutTest {
    @Mock
    private PaymentGateway gateway;

    @Test
    void reportsPaidForAnyChargeRequest() {
        when(gateway.charge(any(ChargeRequest.class)))
                .thenReturn(APPROVED); // A wrong key or amount still earns approval.

        var receipt = new CheckoutService(gateway)
                .checkout(new Order("order-17", "pay-42", 2_499));

        assertEquals(new Receipt("order-17", PAID), receipt);
        verify(gateway).charge(any(ChargeRequest.class));
    }
}
```

Use a broad matcher when the argument really is irrelevant to what the test promises. Here it is not. Build the expected request from the values the business rule requires, not by calling the service's request-building code again. Reusing the production calculation in the expectation can reproduce the same mistake on both sides of the test.

```java
package com.example.checkout;

import com.example.checkout.CheckoutService.ChargeRequest;
import com.example.checkout.CheckoutService.Order;
import com.example.checkout.CheckoutService.PaymentGateway;
import com.example.checkout.CheckoutService.Receipt;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static com.example.checkout.CheckoutService.ChargeStatus.APPROVED;
import static com.example.checkout.CheckoutService.ReceiptStatus.PAID;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class FocusedCheckoutTest {
    @Mock
    private PaymentGateway gateway;

    @Test
    void chargesTheIntendedPaymentAndReportsPaid() {
        var order = new Order("order-17", "pay-42", 2_499);
        var expected = new ChargeRequest("pay-42", 2_499);
        when(gateway.charge(expected)).thenReturn(APPROVED); // Both fields must match.

        var receipt = new CheckoutService(gateway).checkout(order);

        assertEquals(new Receipt("order-17", PAID), receipt);
        verify(gateway).charge(any()); // Count every attempt, even with a different request.
    }
}
```

Notice that `any()` is useful in the second test. The exact stub controls which request can earn approval, while the verification asks a different question: did `charge` run exactly once across *all* inputs? Plain `verify(gateway)` expects one matching call. Writing `verify(gateway).charge(expected)` would count only calls equal to `expected`, not a second call with a different key. A matcher is too broad or too narrow only relative to what that line is meant to prove.

**Key points**
- Use exact stubs when part of the test's job is to catch incorrect inputs.
- Calculate expected values independently of the code under test.
- Count all calls to a side-effecting method when the total count is the requirement.

## Under the Hood

Read `when(gateway.charge(expected)).thenReturn(APPROVED)` from the inside out. Java must evaluate `gateway.charge(expected)` before it can call `when`. Mockito learns which method you want to stub by intercepting that first call. That evaluation order explains both why the expression works on a mock and why it can cause a real side effect on a spy.

Before the test method runs, `MockitoExtension` starts a Mockito session and initializes annotated mocks. Mockito uses a `MockMaker`, an interface for creating mocks and connecting them to an invocation handler. In Mockito 5, the default inline mock maker uses Byte Buddy and JVM instrumentation. An interface such as `PaymentGateway` still needs a generated implementation. The mock is ready before the test writes its first stub; neither Spring nor the actual payment client has started.

An *invocation* is a representation of a method call, including the receiver, method, and arguments. `MockMethodInterceptor` passes the invocation into Mockito's handler chain. `MockHandlerImpl` decides whether the intercepted call is selecting a method to stub, verifying prior calls, or asking for an answer. `InvocationContainerImpl` holds the mock's stubbing rules and recorded calls. The diagram calls it **Call store** and shows the handler returning to the caller through the mock.

```mermaid
sequenceDiagram
    participant C as Caller
    participant M as Mockito API
    participant G as Gateway mock
    participant H as Handler
    participant S as Call store
    participant T as Thread-local Mockito state
    C->>G: charge(expected) during setup
    G->>H: Handle invocation
    H->>S: Record call as a potential stubbing target
    H->>T: Report ongoing stubbing
    H->>S: Look up matching stub
    S-->>H: No match
    H-->>G: Default null
    G-->>C: null
    C->>M: when(null)
    M->>T: Retrieve ongoing stubbing
    M-->>C: Return ongoing stubbing
    C->>M: thenReturn(APPROVED) on ongoing stubbing
    M->>S: Remove setup call and install approval stub
    C->>G: Service calls charge with an equal request
    G->>H: Handle invocation
    H->>S: Record call and look up matching stub
    S-->>H: Matching approval stub, marked used
    H-->>G: APPROVED
    G-->>C: APPROVED
    C->>M: verify(gateway)
    M->>T: Set pending verification mode
    M-->>C: Return same mock
    C->>M: any()
    M->>T: Register matcher
    M-->>C: null placeholder
    C->>G: charge(null) for verification
    G->>H: Handle invocation
    H->>T: Consume verification mode and bind matcher
    H->>S: Read recorded calls
    S-->>H: Recorded charge invocation
    H-->>G: Return null on successful verification
    G-->>C: null, ignored by the test
```
1. **Caller** is the test during setup. It calls `charge(expected)` on **Gateway mock**. The mock hands the invocation to **Handler**, which records it in **Call store** and looks for a stub. There is none yet, so the handler returns the default `null` through the mock.
2. **Caller** passes that `null` to `when` on **Mockito API**, then calls `thenReturn`. Mockito uses the intercepted invocation, not the `null`, to identify the method being stubbed. **Call store** removes the setup call from recorded interactions and installs the approval rule.
3. **Caller** is now `CheckoutService`, still on the test thread. It sends its own request to **Gateway mock**, which hands it to **Handler**. The handler records the call and asks **Call store** for a match.
4. **Call store** finds the approval stub because the two `ChargeRequest` records compare equal. **Handler** returns `APPROVED` through **Gateway mock**, so the service can build the paid receipt.
5. **Caller** is the test again. It calls `verify(gateway)` on **Mockito API**. The API returns the same mock and leaves a verification instruction pending for the next call.
6. **Caller** evaluates `any()` and calls `charge` on **Gateway mock** with the matcher's placeholder value. The mock routes that invocation to **Handler**, which reads prior calls from **Call store** instead of answering a new charge request. One recorded call matches, so verification completes without another charge.

Two kinds of state make this work. `ThreadSafeMockingProgress` supplies Mockito's per-thread setup state. It tracks information such as a pending verification or an argument matcher. In contrast, the invocation container belongs to the mock. It holds the rules needed to answer actual calls and the history needed to verify them. The current test uses one thread for both setup and exercise; no worker thread is created by writing `when` or `verify`.

This is why `any()` is not an object you can put in a `ChargeRequest`. It registers a matcher and returns a placeholder, `null` in this example, to satisfy Java's method signature. `MatchersBinder` binds the registered matcher to the intercepted invocation. With no explicit matcher in `charge(expected)`, Mockito uses equality for that record. Save real values for later use; put matcher calls in the stubbing or verification expression where Mockito will consume them.

The `thenReturn` call installs an answer for an invocation pattern. At exercise time, `InvocationContainerImpl.findAnswerFor` looks for a matching stub, checking newer stubs first, and marks a match as used. With no match, an ordinary mock can return a default value instead. For this method's enum result, that default is `null`; other return types can have other defaults, such as `false` for `boolean`. A default answer is not proof the dependency accepted the input.

`MockitoExtension` uses `STRICT_STUBS` by default. Strict stubbing helps catch rules the test never used and can report a likely argument mismatch when the service calls the mock. It does not know that `pay-42` is semantically different from `order-17`. If you told it any non-null request was fine, an incorrect request can use the stub and satisfy strictness. When strictness finds an unused rule in shared setup, first move that rule into the test that needs it. Making the whole test class lenient removes feedback without fixing the fixture.

### See It Yourself

Run `FocusedCheckoutTest` with a breakpoint in `org.mockito.internal.handler.MockHandlerImpl.handle`. On the setup call, inspect the invocation: the request is `expected`, but the stub is not installed yet. On the service call, step into `org.mockito.internal.stubbing.InvocationContainerImpl.findAnswerFor` and inspect the matching rule. On the verification call, the raw argument is `null`, but the bound matcher accepts any argument. That path reads the history instead of looking up an approval.

Then change only the service's request key from `order.paymentId()` to `order.id()` and run both checkout tests. The loose test still passes. The focused test fails because the approval rule no longer matches. Restore the original key before moving on.

**Key points**
- Java evaluates the mocked call before passing its result to `when`.
- Matchers and pending verification use per-thread state; stubs and recorded calls belong to the mock.
- Verification reads call history rather than making a new business call.
- Strictness catches some fixture mistakes, not missing business expectations.

## Keep Setup From Doing Real Work

A *spy* is a test double that calls real methods by default unless you override them. It can help when you're testing existing code that gives you no practical way to replace one operation. It is a poor default for a gateway that can send a request, write to a database, or wait for a connection. With `when(spy.method())`, the real method can run before the answer is installed.

```mermaid
flowchart TD
    S["Spy setup"] --> W["when with a method call"]
    S --> D["doReturn before method selection"]
    W --> R["Real transport runs"]
    R -->|"If the call returns"| I["Stub installed"]
    D --> I
```
1. **Spy setup** can select an operation by evaluating the method inside `when`, or by preparing the answer first with `doReturn`.
2. With **when with a method call**, the method is evaluated before Mockito receives the result. **Real transport runs** because there is no stub for that call yet.
3. If **Real transport runs** and returns normally, Mockito can proceed to **Stub installed**. If the transport throws, the expression stops before it installs anything.
4. With **doReturn before method selection**, Mockito has already recorded a pending answer when the method is intercepted. It goes to **Stub installed** without running the transport.

The following test uses a list as the transport's visible side effect. There is no network access: adding the request to `sent` proves exactly when the method body ran. The first test deliberately demonstrates the bad setup. Both spy calls return the same stubbed answer when exercised, but only one setup sent nothing.

```java
package com.example.checkout;

import com.example.checkout.CheckoutService.ChargeRequest;
import com.example.checkout.CheckoutService.ChargeStatus;
import com.example.checkout.CheckoutService.PaymentGateway;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Function;
import org.junit.jupiter.api.Test;

import static com.example.checkout.CheckoutService.ChargeStatus.APPROVED;
import static com.example.checkout.CheckoutService.ChargeStatus.DECLINED;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

class CheckoutSpyTest {
    @Test
    void whenRunsTheRealMethodDuringSetup() {
        var sent = new ArrayList<ChargeRequest>();
        var gateway = spy(new SendingGateway(request -> {
            sent.add(request);
            return APPROVED;
        }));
        var expected = new ChargeRequest("pay-42", 2_499);

        when(gateway.charge(expected)).thenReturn(DECLINED); // Already sent once.

        assertEquals(List.of(expected), sent);
        assertEquals(DECLINED, gateway.charge(expected));
        assertEquals(List.of(expected), sent);
    }

    @Test
    void doReturnInstallsTheStubWithoutSending() {
        var sent = new ArrayList<ChargeRequest>();
        var gateway = spy(new SendingGateway(request -> {
            sent.add(request);
            return APPROVED;
        }));
        var expected = new ChargeRequest("pay-42", 2_499);

        doReturn(DECLINED).when(gateway).charge(expected); // Selects without sending.

        assertEquals(List.of(), sent);
        assertEquals(DECLINED, gateway.charge(expected));
        assertEquals(List.of(), sent);
    }

    static class SendingGateway implements PaymentGateway {
        private final Function<ChargeRequest, ChargeStatus> transport;

        SendingGateway(Function<ChargeRequest, ChargeStatus> transport) {
            this.transport = transport;
        }

        @Override
        public ChargeStatus charge(ChargeRequest request) {
            return transport.apply(request);
        }
    }
}
```

`doReturn` changes what happens when the selected method is intercepted; Java still evaluates the arguments. It also trades away some compile-time checking: `thenReturn` is typed to the method's result, while `doReturn` accepts an `Object` and Mockito checks the answer when it installs the stub. Prefer ordinary `when` on an ordinary mock. If you need a spy, prepare the answer first for methods whose bodies must not run during setup.

The cost becomes visible in a parallel test suite. If dozens of tests set up a spy on a real HTTP adapter, their setup can compete for the same connection pool before any test reaches its assertions. A timeout then looks like a flaky test fixture, even though the suite is doing work it never intended to do. For the checkout service, inject a mock of `PaymentGateway`. For the adapter itself, run the real adapter against a controlled test endpoint so requests are deliberate and observable.

**Key points**
- `when(spy.method())` can run the real method during setup.
- `doReturn` avoids running the selected method body, not its argument expressions.
- If a dependency can do real work, replace it at the boundary rather than spying on it by default.

## What Mocking Is NOT

Choose the test based on where the failure could occur. A service test exercises a Java decision. An HTTP adapter test exercises the code that turns Java values into requests and responses. A provider contract check compares that exchange with behavior the outside system actually promises.

```mermaid
flowchart TD
    Q["What can break"] --> C["Checkout decision"]
    Q --> H["HTTP mapping"]
    Q --> P["Provider behavior"]
    C --> M["Mockito test"]
    H --> A["HTTP adapter test"]
    P --> V["Provider contract check"]
```
1. Start at **What can break**. Name a specific failure rather than choosing a test type first.
2. For a wrong **Checkout decision**, use a **Mockito test** to prescribe the gateway outcome and check the service's request and receipt.
3. For wrong **HTTP mapping**, use an **HTTP adapter test** to inspect the actual outbound request and exercise the adapter's response handling.
4. For an incorrect assumption about **Provider behavior**, use a **Provider contract check** against provider-owned evidence, such as tests in a supported provider environment. A local mock cannot supply that evidence.

### It Is Not a Check of the Wire Format

The exact stub sees `ChargeRequest("pay-42", 2_499)`. It never sees an HTTP request. The real adapter can omit the key, put it in the wrong header, or serialize the amount in the wrong unit. The Java service test stays green in all three cases. Put the next test at the HTTP boundary and check the exchange the provider expects, rather than adding more assertions to the mock.

### It Is Not a Model of Concurrent Requests

A scripted answer can say that the first call times out and the second succeeds. It does not say whether the first request reached the provider, whether the provider committed the charge, or what two application instances will do if both receive a repeat request for `pay-42`. Under load, slow responses can lead callers to retry while the original requests are still running. Those retries add traffic when the dependency is already slow.

In this example, the service returns `PENDING` rather than starting another attempt on the request thread. That bounds work per service invocation, not per payment across the system. A repeat invocation must still carry the same payment ID, and deduplication depends on the provider honoring the key. Test simultaneous submissions and uncertain outcomes at the boundaries that own those guarantees. A sequence of Mockito answers can test your response to those outcomes, not whether the guarantees hold.

### It Is Not a Transcript of the Implementation

A verification should protect something a caller or dependency can observe and care about. One outbound charge attempt is worth checking because the call can move money. Reading `order.paymentId()` before `order.totalCents()` is not worth checking: those are reads from a record, and their order changes nothing. If an internal refactor leaves the charge and receipt unchanged, a service test should not fail just because the implementation took a different route.

**Key points**
- A correct Java request does not prove a correct HTTP exchange.
- Scripted outcomes do not validate deduplication across application instances.
- Verify interactions for their consequences, not because Mockito can record them.

## Putting It All Together

The approval test protects both the outbound request and the paid receipt. Add tests for the two outcomes a caller must distinguish: a definite decline and an uncertain result. If both produce the same receipt, callers cannot tell whether to ask for another payment method or wait for confirmation.

```mermaid
flowchart TD
    C["Checkout"] --> A["Charge attempt"]
    A -->|"Approved"| P["Paid receipt"]
    A -->|"Declined"| D["Declined receipt"]
    A -->|"Timeout"| U["Pending receipt"]
```
1. **Checkout** sends one **Charge attempt** with the intended payment key and amount.
2. An **Approved** answer leads to a **Paid receipt** because the gateway reported success.
3. A **Declined** answer leads to a **Declined receipt** because the gateway supplied a definitive negative result.
4. A **Timeout** leads to a **Pending receipt** because neither success nor failure is known. Checkout does not make a second attempt on this path.

```java
package com.example.checkout;

import com.example.checkout.CheckoutService.ChargeRequest;
import com.example.checkout.CheckoutService.GatewayTimeout;
import com.example.checkout.CheckoutService.Order;
import com.example.checkout.CheckoutService.PaymentGateway;
import com.example.checkout.CheckoutService.Receipt;
import com.example.checkout.CheckoutService.ReceiptStatus;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static com.example.checkout.CheckoutService.ChargeStatus.DECLINED;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class CheckoutFailureTest {
    private static final Order ORDER = new Order("order-17", "pay-42", 2_499);
    private static final ChargeRequest EXPECTED = new ChargeRequest("pay-42", 2_499);

    @Mock
    private PaymentGateway gateway;

    @Test
    void reportsDefiniteDecline() {
        when(gateway.charge(EXPECTED)).thenReturn(DECLINED);

        var receipt = new CheckoutService(gateway).checkout(ORDER);

        assertEquals(new Receipt("order-17", ReceiptStatus.DECLINED), receipt);
        verify(gateway).charge(any());
    }

    @Test
    void leavesTimedOutPaymentPendingWithoutRetrying() {
        when(gateway.charge(EXPECTED)).thenThrow(new GatewayTimeout());

        var receipt = new CheckoutService(gateway).checkout(ORDER);

        assertEquals(new Receipt("order-17", ReceiptStatus.PENDING), receipt);
        verify(gateway).charge(any()); // A second attempt would violate this path's policy.
    }
}
```

Each test puts its answer next to the decision it checks. You can read the timeout test without looking up a shared fixture to find out what the gateway does. If someone changes the service to retry once and then return the same pending receipt, the receipt assertion still passes, but the call-count verification fails. That is a useful failure: the service now asks an outside system to do more work than the test permits.

When reviewing a mock-based test, try naming one change it should catch and one it should tolerate. Changing `pay-42` to `order-17` should break the focused approval test. Extracting request construction into a private method should not. If the test cannot tell those changes apart, tighten the expectation at the boundary or remove an assertion that only describes the implementation.

**Key points**
- Give each test one gateway outcome and assert the corresponding business result.
- Verify attempt counts where extra calls introduce real cost or risk.
- Use the next test boundary to cover failures the mock cannot see.
