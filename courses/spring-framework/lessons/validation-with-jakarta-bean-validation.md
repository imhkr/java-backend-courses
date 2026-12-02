# Validation with Jakarta Bean Validation

A warehouse team adds `POST /reservations` so a client can reserve stock for a limited time. The first controller checks for a blank warehouse code. The service checks whether the quantity is positive. Neither checks whether the request contains any lines, so a client can get a successful response for a request that reserves nothing.

The team adds the missing check to the controller. A week later, a scheduled import calls the same service without going through HTTP. An empty reservation gets through again. The checks were correct where they ran; the mistake was assuming they ran everywhere.

The team moves the rules onto the request type. Spring checks those rules when the controller receives a request. For the scheduled import, the team also checks the service entry point. Both callers now use the same rules, but each gets errors in a form it can handle.

One rule stays out of the request type: whether enough stock is available. Two requests can both ask for a valid quantity and still compete for the last item. Only the database operation that reserves the stock can settle that race.

**Jakarta Bean Validation is a Java standard for declaring constraints on data and method contracts and checking them at boundaries you choose.**

## Choose What To Validate

Start with a question: what can you decide from the request alone? You can tell whether a warehouse code has the expected shape, whether the request has between 1 and 20 lines, and whether each line asks for at least one unit. These are *constraints*: rules a value must satisfy. You cannot tell from the request alone whether that warehouse exists or still has stock.

A *boundary* is a point where data or a call enters a part of the application that needs to trust it. The HTTP boundary gets bytes from a client. It must first decode those bytes into Java values, a step called *deserialization*. Valid JSON can still yield an invalid reservation, so decoding and validation answer different questions.

A *constraint violation* records a failed rule, including a property path that locates the failure. For a nested value, that path can point to `lines[0].quantity` rather than just `lines`. The validation engine, called a *provider*, performs the checks defined by the Jakarta API. Hibernate Validator is the provider in this lesson; it is not Hibernate ORM, and you do not need a database to use it.

```mermaid
flowchart TD
    Input["HTTP body"] --> Decode["Decode JSON"]
    Decode -->|"Cannot decode"| Malformed["Unreadable body"]
    Decode -->|"Java request"| Validate["Check constraints"]
    Validate -->|"Violations"| Invalid["Invalid reservation"]
    Validate -->|"No violations"| Stock["Attempt stock reservation"]
    Stock -->|"Stock available"| Reserved["Reservation succeeds"]
    Stock -->|"Stock unavailable"| Conflict["Stock conflict"]
```
1. The **HTTP body** goes to **Decode JSON**, which tries to construct a Java request from the bytes.
2. If **Decode JSON** cannot construct the request, **Unreadable body** is the outcome. There is no request object to validate.
3. When **Decode JSON** produces a **Java request**, **Check constraints** applies the rules declared on that request.
4. **Violations** lead to **Invalid reservation**. The caller can fix its input without the application attempting to reserve anything.
5. **No violations** allows **Attempt stock reservation** to run. At this point the request makes sense, but there is no promise of available stock.
6. If that operation finds **Stock available**, **Reservation succeeds**. If it finds **Stock unavailable**, the result is **Stock conflict**, even though the input was valid.

Decide who owns each failure before choosing annotations. A missing warehouse code is a client input error. An importer that constructs an invalid request should quarantine that record rather than retry it. A service that returns a value that violates its own declared contract has a server bug. These failures can all involve validation, but they should not all get the same response.

**Key points**
- Decoding checks whether input can become a Java value; validation checks whether that value satisfies the contract.
- Put rules that depend only on the request in its constraints.
- Leave decisions about changing, shared state to the operation that updates it.

## Declare Rules And Pick Boundaries

Use a Spring Boot 4.2.0 project on Java 25 with the following Maven dependencies. The MVC starter supplies the HTTP stack. The validation starter supplies the Jakarta Validation API and Hibernate Validator. The example acknowledges a valid request; it does not persist a reservation or claim that stock is held.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-validation</artifactId>
    </dependency>
</dependencies>
```

Place each public type in its own source file under `src/main/java/com/example/reservation`. The application class sits in the same package as the controller and service so Boot discovers both.

```java
package com.example.reservation;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ReservationApplication {

    public static void main(String[] args) {
        SpringApplication.run(ReservationApplication.class, args);
    }
}
```

The line model uses `Integer` for `quantity` so an omitted or explicit `null` quantity can be reported as missing, separately from a supplied zero. `@Min(1)` and `@Max(100)` reject a value outside the range; they do not reject `null`. `@NotNull` does that. Similarly, `@Size` and `@Pattern` allow `null`; `@NotBlank` rejects `null`, empty strings, and strings containing only whitespace.

```java
package com.example.reservation;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record ReservationLine(
        @NotBlank @Size(max = 40) String sku,
        @NotNull @Min(1) @Max(100) Integer quantity
) {
}
```

The request has three separate checks on `lines`: a list must exist, its length must be in range, and its elements must be non-null and valid. `@Valid` requests *cascading*, which means continuing validation into a referenced object. Cascading skips `null`, so `List<@Valid ReservationLine>` by itself would let a null entry pass. Putting `@NotNull` on the element type closes that gap.

```java
package com.example.reservation;

import java.util.List;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public record ReservationRequest(
        @NotBlank @Pattern(regexp = "[A-Z]{3}-[0-9]{2}")
        String warehouseCode,
        @NotNull @Min(5) @Max(30) Integer holdMinutes,
        @NotNull @Size(min = 1, max = 20)
        List<@NotNull @Valid ReservationLine> lines
) {
}
```

For HTTP input, put `@Valid` on the `@RequestBody` parameter. This asks MVC to validate the object it just decoded. Without it, this controller would accept a correctly shaped JSON document even if its line quantities were zero. The endpoint returns `200 OK` with no body to acknowledge the check in this example.

```java
package com.example.reservation;

import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/reservations")
public class ReservationController {

    private final ReservationService reservations;

    public ReservationController(ReservationService reservations) {
        this.reservations = reservations;
    }

    @PostMapping
    public ResponseEntity<Void> reserve(@Valid @RequestBody ReservationRequest request) {
        reservations.reserve(request);
        return ResponseEntity.ok().build();
    }
}
```

For a service called outside MVC, use `@Validated` on the Spring-managed class to opt into *method validation*: checking arguments before the method runs and checking its return value afterward, if you constrain it. On the parameter, `@NotNull` rejects a null request and `@Valid` checks the fields of a non-null one. Startup wraps the service in a *proxy*, an object that checks the call before forwarding it to the service. No caller needs to pass a flag to turn validation on.

```java
package com.example.reservation;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.stereotype.Service;
import org.springframework.validation.annotation.Validated;

@Service
@Validated
public class ReservationService {

    public void reserve(@NotNull @Valid ReservationRequest request) {
        // Persist the hold here when adding the stock operation.
    }
}
```

```mermaid
flowchart LR
    Http["HTTP caller"] --> Mvc["MVC validation"]
    Mvc --> Proxy["Service proxy"]
    Import["Scheduled import"] --> Proxy
    Proxy -->|"Valid arguments"| Method["Service method"]
```
1. The **HTTP caller** goes through **MVC validation** because the controller marks the decoded request `@Valid`.
2. After **MVC validation** passes, the controller calls the **Service proxy**, not the service object directly.
3. The **Scheduled import** also calls the **Service proxy**. It bypasses MVC but still gets the service contract checked.
4. With **Valid arguments**, the **Service proxy** calls the **Service method**. If argument validation fails, that last call does not happen.

This design validates an HTTP request twice. That is a deliberate cost: MVC can report failures in HTTP terms, and the service independently protects non-HTTP callers. If a service has just one trusted caller and the boundary already enforces the same rules, a second cascade may buy little. Conversely, if the caller builds a *different* object before invoking the service, validity of the first object does not establish validity of the second.

**Key points**
- Use `@Valid` to follow nested objects and `@NotNull` to reject missing values.
- Use parameter-level `@Valid` on `@RequestBody` for ordinary MVC request validation.
- Use Spring-managed method validation when the service must protect callers outside MVC.

## Under the Hood

At startup, Boot configures a `LocalValidatorFactoryBean` when the validation provider is available and there is no application-supplied Jakarta `Validator` bean. The distinction between `jakarta.validation.Validator` and `org.springframework.validation.Validator` matters: the first returns Jakarta violations, and the second writes errors into Spring's error model. `LocalValidatorFactoryBean` exposes both interfaces. It builds a Jakarta `ValidatorFactory` and obtains a provider validator from it. You reuse this infrastructure across requests rather than building a factory for each check.

Spring MVC sets up its argument resolvers at startup. An *argument resolver* is the code that fills a controller parameter before the controller method runs. When the request arrives, `RequestResponseBodyMethodProcessor` handles `@RequestBody`. It uses an HTTP message converter to decode the body, then creates a `WebDataBinder` for the resulting value. Here the binder is not parsing JSON: it provides the validation and error-recording machinery after decoding.

The processor sees `@Valid` and the binder invokes the configured Spring validator. With the default Jakarta-backed setup, `SpringValidatorAdapter` bridges to the provider's `Validator.validate`. No validation group was selected, so this call uses the `Default` group. A *group* is a named subset of constraints that lets one check ask for fewer than all the rules declared on a type.

```mermaid
sequenceDiagram
    participant Reader as Body resolver
    participant Binder as Binder
    participant Bridge as Spring adapter
    participant Provider as Provider
    Reader->>Binder: Validate decoded request
    Binder->>Bridge: Validate into binding result
    Bridge->>Provider: Validate default group
    Provider-->>Bridge: Return violation set
    Bridge-->>Binder: Record field errors
    Binder-->>Reader: Expose binding result
    Note over Reader: Errors stop controller call
```
1. **Body resolver**, the `RequestResponseBodyMethodProcessor`, asks **Binder** to validate the decoded request because the parameter carries `@Valid`.
2. **Binder**, the `WebDataBinder`, asks **Spring adapter** to validate and write failures into its binding result. The result is a per-invocation record, not shared across requests.
3. **Spring adapter** invokes **Provider** validation for the **default group**. Hibernate Validator checks the root request and follows the cascade into non-null line objects.
4. **Provider** returns a **violation set**, a set of `ConstraintViolation` objects. Each describes a failed constraint and where it occurred.
5. **Spring adapter** records **field errors** in the binding result. For example, a violation in the first line can become an error on `lines[0].quantity`.
6. **Binder** exposes the **binding result** to **Body resolver**. With errors and no adjacent `BindingResult` parameter to receive them, the resolver throws `MethodArgumentNotValidException`. That is why **Errors stop controller call**. With no errors, resolution finishes and MVC can invoke the controller.

Hibernate Validator works from constraint metadata: annotation types, attributes such as the `@Min` bound, and links that specify where to cascade. The provider caches metadata rather than rediscovering it for each request, but some metadata is created on first use. Do not assume application startup has exercised validation for every request type. The input graph, extracted list elements, and violation set belong to the call. A repeated request can reuse metadata but still has to check its own values.

For each constraint, the provider chooses an appropriate `ConstraintValidator` for the constrained value type. It also needs to reach values inside containers. A *value extractor* tells the provider how to obtain those values; support for lists is built in. That is how it can enforce the element-level `@NotNull` and know the index when reporting a bad element. A path can describe an object-level violation as well as a property-level one. The set does not promise the ordering of its elements.

The service path starts differently. Boot configures a `MethodValidationPostProcessor`, which equips eligible `@Validated` beans with method-validation advice during bean initialization. *Advice* is behavior inserted around a call. At run time, `MethodValidationInterceptor` uses the Jakarta executable-validation API, exposed by `Validator.forExecutables()`. This API validates method parameters and return values rather than validating a bean as the root.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Advice as Method advice
    participant Checks as Executable validator
    participant Target as Service
    Caller->>Advice: Call reserve on proxy
    Advice->>Checks: Validate arguments
    alt Arguments invalid
        Checks-->>Advice: Return violations
        Advice-->>Caller: Throw constraint violation
    else Arguments valid
        Checks-->>Advice: Return no violations
        Advice->>Target: Run reserve
        Target-->>Advice: Return normally
        Advice->>Checks: Check return contract
        Checks-->>Advice: Return no violations
        Advice-->>Caller: Complete call
    end
```
1. **Caller** invokes `reserve` on the Spring proxy and enters **Method advice**, the `MethodValidationInterceptor`.
2. **Method advice** asks **Executable validator** to check the arguments. The provider sees the argument-level `@NotNull` and follows `@Valid` for a non-null argument.
3. With **Arguments invalid**, **Executable validator** returns violations. By default, **Method advice** throws `ConstraintViolationException` back to **Caller** without calling **Service**.
4. With **Arguments valid**, **Executable validator** returns no violations. **Method advice** runs `reserve` on **Service**.
5. When **Service** returns normally, **Method advice** checks the return contract through **Executable validator**. This `void` method declares no return constraint, so there are no violations. If a different method violates a declared return contract, the check fails *after* the target has run.
6. With no return violations, **Method advice** completes the call to **Caller**.

Both paths are synchronous. MVC's validation runs on the thread resolving the controller arguments; service validation runs on the thread that calls the proxy. For the HTTP example that is the same request thread; for an importer it is the importer's calling thread. Neither path dispatches each constraint to a worker. A validator that blocks on a network call delays the caller, and a request with thousands of invalid elements can spend time both checking values and building error objects.

MVC also has built-in method validation. If you put a constraint directly on a controller argument, for example `@Min(1)` on a numeric `@RequestParam`, MVC can validate the controller method as a whole, including its cascaded `@Valid` arguments. For input violations that path can raise `HandlerMethodValidationException` instead of `MethodArgumentNotValidException`. `@Valid` alone on the body is not a direct constraint. Keep class-level `@Validated` off a controller when you want MVC's built-in method validation rather than proxy-based controller validation.

### See It Yourself

Put breakpoints in `RequestResponseBodyMethodProcessor.resolveArgument`, `SpringValidatorAdapter.validate`, `MethodValidationInterceptor.invoke`, and `ReservationService.reserve`. Send this request to the running sample:

```bash
curl -i http://localhost:8080/reservations \
  -H 'Content-Type: application/json' \
  --data '{
    "warehouseCode": "BLR-01",
    "holdMinutes": 10,
    "lines": [{"sku": "STAND-42", "quantity": 0}]
  }'
```

Inspect the binding result for `lines[0].quantity`. The request returns `400 Bad Request` and never reaches the service proxy. Change `quantity` to `1` and repeat. Now you hit both validation paths and then the service method, and the sample returns `200 OK`. To observe a service failure, call the injected `ReservationService` with the zero-quantity request from a Spring-managed caller instead of using HTTP. It reaches the interceptor and fails before `reserve` starts.

**Key points**
- Startup builds the validator infrastructure and service proxy; each invocation supplies values and gets its own errors.
- MVC adapts a bean-validation violation set into a binding result before invoking the controller.
- Service method validation checks arguments before the target runs and return contracts after it returns.
- Validation consumes time on the caller's thread.

## Design For Failure And Load

An error response is a client contract. Do not make clients parse the provider's rendered message to determine what failed. Return a stable code and a path such as `lines[0].quantity`. Rendered messages are for humans and can change with language or wording. Do not echo the rejected value by default: other endpoints may validate credentials, addresses, or other sensitive fields.

```mermaid
flowchart TD
    Failure["Request failure"] -->|"Decode error"| Unreadable["Unreadable body response"]
    Failure -->|"Body validation error"| Fields["Read binding errors"]
    Fields --> Shape["Map paths and codes"]
    Shape --> Invalid["Invalid reservation response"]
    Failure -->|"Unexpected service failure"| Server["Server error handling"]
```
1. A **Request failure** caused by a **Decode error** goes to **Unreadable body response**. This is a body-format problem, not a failed constraint on a decoded object.
2. A **Request failure** caused by a **Body validation error** goes to **Read binding errors**. These errors carry locations and constraint information.
3. **Read binding errors** feeds **Map paths and codes**, where the application selects what becomes public and omits the rejected values.
4. **Map paths and codes** produces **Invalid reservation response**, so clients can identify bad input without depending on internal exception messages.
5. A **Request failure** caused by an **Unexpected service failure** stays with **Server error handling**. For example, a broken return-value contract is not a reason to tell a client to change its request.

Here is a handler for the two HTTP boundary failures in this sample. It uses `ProblemDetail`, Spring's representation of a machine-readable HTTP problem. It sorts errors because constraint evaluation order is not an API guarantee. The `"$"` path means an error on the whole object. If you later add direct constraints on controller parameters, handle `HandlerMethodValidationException` as a separate path rather than assuming this handler already sees it.

```java
package com.example.reservation;

import java.util.Comparator;
import java.util.Set;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.validation.FieldError;
import org.springframework.validation.ObjectError;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice(assignableTypes = ReservationController.class)
public class ReservationErrors {

    @ExceptionHandler(HttpMessageNotReadableException.class)
    public ProblemDetail unreadableBody() {
        return ProblemDetail.forStatusAndDetail(
                HttpStatus.BAD_REQUEST, "Send a readable reservation JSON body.");
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ProblemDetail invalidBody(MethodArgumentNotValidException exception) {
        var errors = exception.getBindingResult().getAllErrors().stream()
                .map(error -> new InputError(
                        error instanceof FieldError field ? field.getField() : "$",
                        publicCode(error)))
                .distinct()
                .sorted(Comparator.comparing(InputError::path)
                        .thenComparing(InputError::code))
                .toList();

        var problem = ProblemDetail.forStatusAndDetail(
                HttpStatus.BAD_REQUEST, "Correct the invalid reservation fields.");
        problem.setProperty("errors", errors);
        return problem;
    }

    private static String publicCode(ObjectError error) {
        String code = error.getCode();
        if (code == null) {
            return "invalid";
        }
        return switch (code) {
            case "NotNull", "NotBlank" -> "required";
            case "Min", "Max" -> "out_of_range";
            case "Size" -> "invalid_size";
            case "Pattern" -> "invalid_format";
            default -> "invalid";
        };
    }

    public record InputError(String path, String code) {
    }
}
```

`@Size(max = 20)` is not an HTTP body limit. The converter has already allocated and populated a list before that rule runs. Do not assume a failure on list size prevents cascading into the list, either. Limit request bytes at ingress, where requests first enter the system, and retain the object-level limit for the business contract. For an import, bound the amount of data you materialize per record before handing it to a validator. Capping errors in the response can reduce output size, but it cannot undo the work already done to collect them.

A custom `ConstraintValidator` can be reused by the provider. Its `isValid` implementation must be safe under concurrent calls: keep per-call state in local variables, not in instance fields. Prefer checks whose work is bounded by a small input. If a constraint needs a database lookup, it adds latency and may do one lookup per list element. Worse, the answer can become stale before the operation acts on it.

Also watch how validation is reached. The following two services illustrate what happens if you move an import entry point into a class with a constrained method. They are alternatives to read, not additional routes in the running sample. The first verifies nothing at the `importOne` boundary, and its inner call never crosses the proxy.

```java
package com.example.reservation;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.validation.annotation.Validated;

@Validated
public class BrokenImportService {

    public void importOne(ReservationRequest request) {
        this.reserve(request); // Bypasses the proxy even if this bean is managed.
    }

    public void reserve(@NotNull @Valid ReservationRequest request) {
    }
}
```

Instead, route the import through the injected reservation service. If this class is used in the app, register it as a Spring bean so Spring supplies the proxied dependency. The important part is not the number of classes; it is that the call reaches the boundary where the constraint is enforced.

```java
package com.example.reservation;

public class ReservationImport {

    private final ReservationService reservations;

    public ReservationImport(ReservationService reservations) {
        this.reservations = reservations;
    }

    public void importOne(ReservationRequest request) {
        reservations.reserve(request); // Calls the injected service proxy.
    }
}
```

An object created with `new ReservationService()` has no Spring proxy. A `final` method on a class-based proxy is not advised, and a `final` class cannot be proxied that way. Keep the service and its advised method non-final in this design. If a plain Java caller should check values without Spring intercepting anything, call a `Validator` explicitly instead.

**Key points**
- Publish stable error codes and paths, not exception messages or rejected values.
- Limit input before decoding; container constraints are not memory or bandwidth limits.
- Keep custom checks thread-safe, cheap, and independent of changing remote state.
- Method validation only runs on calls that pass through the managed proxy.

## What Jakarta Bean Validation Is NOT

```mermaid
flowchart TD
    Rule["Rule to enforce"] -->|"Uses request values"| Contract["Value contract"]
    Rule -->|"Needs caller permissions"| Access["Authorization"]
    Rule -->|"Needs current stock"| Database["Atomic stock update"]
    Contract -->|"No framework boundary"| Explicit["Explicit validation"]
```
1. For a **Rule to enforce** that **Uses request values**, declare a **Value contract**: for example, quantity must be between 1 and 100.
2. For a rule that **Needs caller permissions**, use **Authorization** to decide whether that caller may reserve from the warehouse.
3. For a rule that **Needs current stock**, enforce it in an **Atomic stock update** so concurrent requests cannot both spend the same units.
4. A **Value contract** with **No framework boundary** needs **Explicit validation**. The annotations still describe the rule, but nothing invokes it automatically.

### It Is Not Authorization

*Authorization* decides whether a caller is allowed to perform an action. A request with warehouse code `BLR-01` can satisfy every constraint and still come from a caller who is allowed to reserve stock only at `DEL-02`. Keep the permission decision where the authenticated identity and the protected operation are both known. A validation rejection is not evidence that authorization ran, and validation success must not imply authorization success.

### It Is Not A Database Invariant

An *invariant* is a condition that must remain true as state changes. Reading a stock count and then issuing a separate unconditional update is unsafe, even if the read happens in a custom constraint. With five units left, two requests can both see five and each reserve four.

For a single line, the relevant pattern is a conditional update. This PostgreSQL example uses a temporary table so you can watch the condition succeed once and fail the next time. In a real multi-line reservation, run the line updates and creation of the hold in one transaction; if any update matches no row, roll back the whole reservation. The acknowledgement endpoint earlier does not implement that operation.

```sql
CREATE TEMP TABLE stock_demo (
    warehouse_code text NOT NULL,
    sku text NOT NULL,
    available integer NOT NULL CHECK (available >= 0),
    PRIMARY KEY (warehouse_code, sku)
);

INSERT INTO stock_demo VALUES ('BLR-01', 'STAND-42', 5);

UPDATE stock_demo
SET available = available - 4
WHERE warehouse_code = 'BLR-01' AND sku = 'STAND-42'
  AND available >= 4  -- Check and decrement in the same statement.
RETURNING available;

UPDATE stock_demo
SET available = available - 4
WHERE warehouse_code = 'BLR-01' AND sku = 'STAND-42'
  AND available >= 4
RETURNING available;
```

The first update returns `1`; the second returns no row. Under PostgreSQL's default Read Committed isolation, concurrent updates to the same row take turns: a waiting updater rechecks its predicate against the updated row after the first commits. Request validation still earns its place here: it rejects zero, negative, and implausibly large quantities before the database operation. It does not replace that operation's condition.

### It Is Not Automatic Or A Data Cleaner

Constructing a record with `new` does not check these annotations. Calling an ordinary Java method with that record does not check them either. If you need to inspect failures in a command-line import, use the Jakarta API directly. This executable example first constructs an invalid object without an error, then checks it with a factory that stays open for the duration of the work.

```java
package com.example.reservation;

import java.util.List;

import jakarta.validation.Validation;

public class InspectReservation {

    public static void main(String[] args) {
        var request = new ReservationRequest(
                "BLR-01", 10, List.of(new ReservationLine("STAND-42", 0)));

        try (var factory = Validation.buildDefaultValidatorFactory()) {
            var validator = factory.getValidator();
            // Construction did not validate; this explicit call does.
            validator.validate(request).forEach(violation ->
                    System.out.println(violation.getPropertyPath()));
        }
    }
}
```

This prints `lines[0].quantity`. In a running Spring application, inject the existing `jakarta.validation.Validator` instead of opening a factory in every call. The validator reports failures; it does not trim warehouse codes, fill in missing quantities, or remove invalid elements. If you intend to normalize input, make that a separate, explicit operation so you know whether your contract applies to the original input or to the normalized value.

**Key points**
- A valid request can still be unauthorized or impossible to fulfill.
- Enforce shared-state invariants in the operation that changes that state.
- Annotations describe constraints; a framework integration or explicit call must execute them.

## Putting It All Together

Work backward from the failure you want to report. A client sending a quantity of zero needs a path and a public code. A scheduled import sending zero needs the record rejected before business work begins. A client asking for four units when only one remains needs a stock conflict, not a validation message. Three different failures call for three different checks.

```mermaid
flowchart LR
    Http["HTTP request"] --> Mvc["Decode and validate"]
    Mvc -->|"Client input error"| Reject["Return 400"]
    Mvc -->|"Valid body"| Service["Service contract"]
    Import["Import record"] --> Service
    Service -->|"Invalid argument"| Report["Reject caller input"]
    Service -->|"Valid argument"| Stock["Stock operation"]
```
1. The **HTTP request** enters **Decode and validate**, where MVC first constructs a Java request and then applies its constraints.
2. A **Client input error** goes to **Return 400**. An unreadable body gets a format error; an invalid object gets paths and codes.
3. A **Valid body** reaches **Service contract** when the controller calls the injected service.
4. An **Import record** goes directly to **Service contract**, with no reliance on MVC.
5. An **Invalid argument** at **Service contract** leads to **Reject caller input**. The import can record the violation and skip that record without running the target method.
6. A **Valid argument** reaches **Stock operation**. In a real implementation, this is where the transaction attempts the reservation. The sample stops at acknowledgement rather than claiming the operation ran.

Verify the distinctions with inputs that look alike on the wire. A broken JSON document should fail decoding. A request with `"lines": []` should fail the list size rule, one with `"lines": [null]` should fail the element null check, and one with a zero quantity should identify the nested `quantity` path. A well-formed request with valid values should reach the service even if the production stock operation later rejects it.

The example needs only the default group because the HTTP endpoint and importer accept the same request contract. If a draft can omit a warehouse but a submitted reservation cannot, consider separate request types first. They make each boundary's requirements visible in its signature. Groups are useful when one type genuinely represents both checks, but every caller then needs to select the correct group. Selecting a named group does not automatically include `Default` constraints.

Finally, test where the wiring matters. A test that calls `Validator.validate` proves that the request annotations express the rules you intended. An MVC test proves that decoding and boundary validation produce the public error response. A test that calls the Spring-injected service proves that method validation intercepts the call. A test that constructs the service with `new` cannot prove that last property.

**Key points**
- Test request constraints, HTTP error mapping, and the service proxy as separate contracts.
- Prefer one clear validation contract per boundary; add groups only when sharing a type is worth the extra configuration.
- Let validation decide whether a request makes sense, and let the stock operation decide whether it can succeed.
