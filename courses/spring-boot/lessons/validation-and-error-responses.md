# Validation and Error Responses

On Monday, a developer sends `POST /projects` with an empty name. The application accepts the request and returns `201 Created`. On Tuesday, a form sends `"memberLimit": "many"`. This time it gets `400 Bad Request`, but the response gives the form no reliable way to tell the user what to fix.

The first request should be rejected for a different reason than the second. The first describes a project that violates a rule. The second cannot even be read as a project request: the application expects a number where the JSON contains a string.

There is a third case. Two users submit the same project name. Both requests can be read, and both obey the field rules. Only one can succeed because the name is already taken by the time the other request tries to create it.

After the fix, the form can distinguish all three outcomes. It highlights the name for a field error, reports an unreadable body when the request cannot be decoded, and asks for a different name when the server returns a conflict. The backend does not have to expose an exception message to make any of that work.

**Request validation checks whether readable input obeys declared rules, and an error response tells the caller which kind of failure occurred and what they can safely do about it.**

## Decide Which Failure You Have

Start with the question the caller needs answered: “Should I fix my input, choose a different value, or report a failure?” A status code gives the broad answer. A response body with stable codes gives a form, script, or other service enough information to act without reading English text.

In this lesson, a *request body* is the JSON sent to `POST /projects`. A *request record* is the Java type that represents that JSON. *Decoding* means reading the JSON into that type. *Bean Validation*, standardized as Jakarta Validation, checks rules declared on the resulting Java object. Each declared rule, such as “the name must not be blank,” is a *constraint*.

Use `400 Bad Request` for both unreadable bodies and constraint failures in this API, but give them different response codes: `invalid_body` and `validation_failed`. That is a contract choice, not a claim that HTTP has only one way to classify invalid input. The distinction matters more to a caller than whether the two failures share an HTTP status.

Use `409 Conflict` when an otherwise acceptable request conflicts with current application state. `{"name":"Atlas","memberLimit":5}` is valid whether or not Atlas already exists. It becomes a conflict only when the application tries to claim that name.

```mermaid
flowchart TD
    A["Project JSON"] --> B["Decode the body"]
    B -->|Unreadable| C["400 invalid_body"]
    B -->|Readable| D["Check field constraints"]
    D -->|Violated| E["400 validation_failed"]
    D -->|Satisfied| F["Try to create project"]
    F -->|Name taken| G["409 project_name_taken"]
    F -->|Created| H["201 Created"]
```
1. **Project JSON** is the input to **Decode the body**, which tries to construct the request record before any field rule can run.
2. If it is **Unreadable**, **400 invalid_body** tells the caller to fix the body. If it is **Readable**, **Check field constraints** examines the resulting record.
3. If a rule is **Violated**, **400 validation_failed** tells the caller which fields need attention. If the rules are **Satisfied**, **Try to create project** can check and change application state.
4. If the **Name taken** branch wins, **409 project_name_taken** asks the caller to pick another name. If the project is **Created**, **201 Created** confirms success.

Design the response body before writing the exception handlers. This example has a top-level `code` that names the kind of failure, a human-readable `message`, and a `fields` array with zero or more field errors. Each field error names a field and has its own code and message. An array lets you report two rules for the same field without overwriting one.

A caller can key its behavior on `code`, not `message`. You can change “Use a name that isn't blank.” to “Enter a project name.” without breaking a client. Field names are also part of the contract: here the Java components and JSON properties have the same names. If you later rename a JSON property independently of its Java component, map the validation path to the public name before returning it.

Unexpected failures are not another kind of invalid input. A database outage, a coding error, or a failed response write should not become `400 validation_failed`. That would ask the caller to change a request that may have been perfectly valid, and it would hide a server failure from operators.

**Key points**
- Decode the body, check its constraints, then try the operation.
- Share a status when appropriate, but give distinct failures distinct response codes.
- Treat field names and machine-readable codes as part of the API contract.

## Build the Project Endpoint

Use `spring-boot-starter-webmvc` for Spring MVC and `spring-boot-starter-validation` for Jakarta Validation support. In a Maven project already using Boot's `4.2.0` parent or dependency management, put these entries inside `<dependencies>`; you do not need versions on the starters.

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

Put the following Java types in separate files named after their public types under `src/main/java/com/example/projects/`. `ProjectsApplication` starts the application and gives Boot a base package from which to find the controller, service, and error handler.

```java
package com.example.projects;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ProjectsApplication {
    public static void main(String[] args) {
        SpringApplication.run(ProjectsApplication.class, args);
    }
}
```

A project name must contain a non-whitespace character and have at most 80 Java `String` characters, as counted by `String.length()`. The member limit is required and ranges from 1 to 100. Use `Integer`, not `int`, so a missing property can reach Bean Validation as `null` and produce a `required` error. A primitive cannot carry `null`, and Jackson 3 enables `FAIL_ON_NULL_FOR_PRIMITIVES` by default, so do not rely on a zero fallback. `@Min` and `@Max` accept `null`; `@NotNull` is the rule that rejects it. Likewise, `@Size` does not replace `@NotBlank`.

```java
package com.example.projects;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record ProjectRequest(
        @NotBlank @Size(max = 80) String name,
        @NotNull @Min(1) @Max(100) Integer memberLimit
) {}
```

The service is where the name becomes a claim on application state. A `ConcurrentHashMap` is a map designed for concurrent use. Its `putIfAbsent` checks and inserts as one operation for a key, so two requests for Atlas cannot both claim it in this application process. The map is only for the exercise: it resets on restart and is not shared by multiple application instances. Names here are compared exactly; `"Atlas"` and `"atlas"` are different names, and the service does not trim whitespace.

```java
package com.example.projects;

import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.stereotype.Service;

@Service
public class ProjectService {
    private final ConcurrentMap<String, CreatedProject> projects =
            new ConcurrentHashMap<>();

    public CreatedProject create(ProjectRequest request) {
        var project = new CreatedProject(
                UUID.randomUUID(), request.name(), request.memberLimit());

        if (projects.putIfAbsent(project.name(), project) != null) {
            throw new DuplicateProjectNameException();
        }

        return project;
    }

    public record CreatedProject(UUID id, String name, int memberLimit) {}

    public static final class DuplicateProjectNameException extends RuntimeException {}
}
```

`@RequestBody` asks Spring MVC to decode the HTTP body. `@Valid` tells it to validate the decoded argument. Both annotations matter: `@RequestBody` by itself does not instruct MVC to run the constraints on `ProjectRequest`. The controller receives the service through its constructor and returns `201` only after creation succeeds.

```java
package com.example.projects;

import jakarta.validation.Valid;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ProjectController {
    private final ProjectService projects;

    public ProjectController(ProjectService projects) {
        this.projects = projects;
    }

    @PostMapping("/projects")
    public ResponseEntity<ProjectService.CreatedProject> create(
            @Valid @RequestBody ProjectRequest request) {
        return ResponseEntity.status(HttpStatus.CREATED)
                .body(projects.create(request));
    }
}
```

A *controller advice* is a Spring MVC component that can supply exception handlers for controllers. `@RestControllerAdvice` also makes handler return values eligible to be written as response bodies. Use it here to convert three known exceptions into one small public response shape. Leave other exceptions to the normal handling path rather than trying to assign every exception a client-error status.

`MethodArgumentNotValidException` carries the result of validating the argument, including a `FieldError` for a constraint on a field. The handler translates Spring's constraint codes to API codes and fixed public messages. It does not return the rejected value, the exception text, or the exception object. It sorts by field and code so that the order of this example's distinct errors does not depend on the provider's iteration order.

```java
package com.example.projects;

import java.util.Comparator;
import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.validation.FieldError;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice(assignableTypes = ProjectController.class)
public class ProjectErrors {
    @ExceptionHandler(HttpMessageNotReadableException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody unreadableBody() {
        return new ErrorBody("invalid_body", "Send a readable project JSON body.",
                List.of());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalidFields(MethodArgumentNotValidException exception) {
        var fields = exception.getBindingResult().getFieldErrors().stream()
                .map(ProjectErrors::toFieldIssue)
                .sorted(Comparator.comparing(FieldIssue::field)
                        .thenComparing(FieldIssue::code))
                .toList();

        return new ErrorBody("validation_failed", "Correct the listed fields.", fields);
    }

    @ExceptionHandler(ProjectService.DuplicateProjectNameException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public ErrorBody duplicateName() {
        return new ErrorBody("project_name_taken", "Choose another project name.",
                List.of(new FieldIssue("name", "already_taken",
                        "This project name is already taken.")));
    }

    private static FieldIssue toFieldIssue(FieldError error) {
        return switch (error.getCode()) {
            case "NotBlank" ->
                    new FieldIssue(error.getField(), "blank", "Enter a project name.");
            case "Size" ->
                    new FieldIssue(error.getField(), "too_long",
                            "Use at most 80 characters.");
            case "NotNull" ->
                    new FieldIssue(error.getField(), "required", "Enter a member limit.");
            case "Min", "Max" ->
                    new FieldIssue(error.getField(), "out_of_range",
                            "Use a number from 1 to 100.");
            case null, default ->
                    new FieldIssue(error.getField(), "invalid", "Check this value.");
        };
    }

    public record ErrorBody(String code, String message, List<FieldIssue> fields) {}

    public record FieldIssue(String field, String code, String message) {}
}
```

The advice is scoped to `ProjectController`. That makes the message mapping honest: `Size` means “at most 80 characters” for the constraints in this request, not for every possible field in the application. If you reuse the mapping for other requests, base messages on their actual rules. This record has only field constraints. If you add a rule involving the whole record, expose object-level errors deliberately rather than assuming they appear in `getFieldErrors()`.

```mermaid
flowchart LR
    A["ProjectController"] --> B["ProjectService"]
    B --> C["Project map"]
    B -->|Duplicate name| D["ProjectErrors"]
    D --> E["ErrorBody"]
```
1. **ProjectController** calls **ProjectService** only after MVC has supplied a valid request argument.
2. **ProjectService** writes to the **Project map** through `putIfAbsent`, so a concurrent request cannot slip in between a separate check and insert.
3. On **Duplicate name**, **ProjectService** throws an exception; MVC routes that exception to **ProjectErrors**. The service does not call the advice directly.
4. **ProjectErrors** returns an **ErrorBody** for MVC to serialize into the `409` response. On success, the controller returns the created project instead.

**Key points**
- Put input constraints on the request record and put `@Valid` on the controller argument.
- Make the state change authoritative for conflicts; a separate pre-check is not enough.
- Expose stable public errors rather than serializing internal exception details.

## Under the Hood

There are two different times to keep straight. At startup, Boot creates the MVC infrastructure and the validator. At request time, that infrastructure reads the incoming body, validates the new record, and decides whether it can call the controller.

At startup, `RequestMappingHandlerMapping` finds `@PostMapping("/projects")` and registers a mapping to a `HandlerMethod`, which represents the controller method Spring can invoke. The mapping records conditions such as the path and HTTP method. MVC also configures the `RequestMappingHandlerAdapter` with argument resolvers and return value handlers. An *argument resolver* supplies a Java value for one method parameter; a *return value handler* turns a controller result into an HTTP response or another MVC outcome.

The validation starter brings in Hibernate Validator, the Jakarta Validation provider used here. It is a different library from Hibernate ORM; it does not need a database to check a record. MVC uses a `LocalValidatorFactoryBean` to adapt Jakarta Validation to Spring's `Validator` interface. The underlying factory is shared, and the provider can reuse constraint metadata by type. MVC does not build a new validator factory for each POST.

```mermaid
sequenceDiagram
    participant Client
    participant MVC as DispatcherServlet
    participant Adapter as RequestMappingHandlerAdapter
    participant Arg as Body resolver
    participant Binder as WebDataBinder
    participant Check as Spring Validator
    participant API as Controller
    participant Resolve as MVC exception resolution
    Client->>MVC: POST /projects with application/json
    MVC->>Adapter: Dispatch to matched HandlerMethod
    Adapter->>Arg: Resolve the @RequestBody argument
    Arg->>Arg: Try to read the required body using a message converter
    alt Required body missing or unreadable
        Arg-->>Adapter: Throw HttpMessageNotReadableException
        Adapter-->>MVC: Propagate exception
        MVC->>Resolve: Resolve exception
        Resolve-->>MVC: Invoke advice and write the error response
        MVC-->>Client: 400 invalid_body
    else Body decoded
        Arg->>Binder: Validate the decoded record
        Binder->>Check: Validate target using the binder's BindingResult
        Check-->>Binder: Validation complete, with any errors recorded
        Binder-->>Arg: Validation complete
        alt BindingResult has errors
            Arg-->>Adapter: Throw MethodArgumentNotValidException
            Adapter-->>MVC: Propagate exception
            MVC->>Resolve: Resolve exception
            Resolve-->>MVC: Invoke advice and write the error response
            MVC-->>Client: 400 validation_failed
        else No errors and creation succeeds
            Arg-->>Adapter: Return valid argument
            Adapter->>API: Invoke create
            API-->>Adapter: Return ResponseEntity with created project
            Adapter-->>MVC: Return after handling status and body
            MVC-->>Client: 201 Created
        end
    end
```
1. **DispatcherServlet** finds the handler for `POST /projects` and delegates to **RequestMappingHandlerAdapter**.
2. The adapter's invocation path calls **Body resolver**, which uses a message converter to read the `@RequestBody` argument.
3. If the required body is missing or unreadable, the resolver throws `HttpMessageNotReadableException`. It propagates back to **DispatcherServlet**, which delegates to **MVC exception resolution**. Neither validation nor the controller runs.
4. Once a record is decoded, the resolver creates a **WebDataBinder** and triggers validation because the argument has `@Valid`. The Spring validator adapts any Jakarta Validation violations into the binder's `BindingResult`; it does not return a list to the resolver.
5. If the `BindingResult` has errors, the resolver throws `MethodArgumentNotValidException` for this signature. MVC invokes the advice and writes `400 validation_failed` without invoking the controller.
6. With no errors, the adapter's invocation path calls **Controller**. If creation succeeds, the controller returns a `ResponseEntity` and MVC writes its `201` status and project body. A service conflict is a separate exception path after invocation, as shown in the previous section.

### From Bytes to a Java Argument

On a request, `DispatcherServlet.doDispatch` asks the handler mappings to find the controller method. `RequestMappingHandlerAdapter` prepares an invocation through `ServletInvocableHandlerMethod`. Before invoking the method, the invocation path resolves its arguments. `RequestResponseBodyMethodProcessor` handles a parameter marked `@RequestBody`.

`RequestResponseBodyMethodProcessor.resolveArgument` uses an `HttpMessageConverter` that can read the target type for the request's content type. For `application/json` in this setup, the converter uses Jackson 3 to read the body and construct `ProjectRequest`. Plain malformed JSON, a missing required body, and a value such as `"many"` for `Integer` can fail at this stage with `HttpMessageNotReadableException`. If there is no converter for the media type, that is a different failure; this advice does not turn unsupported media types into `invalid_body`.

The order is important: Bean Validation sees a Java object, not the original JSON. It cannot enforce rules about a JSON token that the converter already accepted and converted. If your contract requires strict rules about which JSON representations are allowed, enforce them at decoding and test those representations separately from Java field constraints.

### From `@Valid` to `400`

Once the record exists, the resolver creates a `WebDataBinder`. This binder provides access to validation and its errors; it does not construct the JSON record. The argument resolver recognizes `@Valid` and triggers validation through the binder. The Jakarta provider reports `ConstraintViolation` objects. The Spring adapter turns these into errors in a `BindingResult`, Spring's request-specific collection of binding and validation errors.

For the signature shown here, the resolver throws `MethodArgumentNotValidException` when validation finds errors. The exception carries that `BindingResult`. There is no following `Errors` or `BindingResult` parameter on the controller method to take responsibility for those errors locally. Throwing at argument resolution keeps bad input out of the controller and the service.

`DispatcherServlet` delegates the exception to its `HandlerExceptionResolver` infrastructure. `ExceptionHandlerExceptionResolver` finds the matching `@ExceptionHandler` in `ProjectErrors`. The handler's `@ResponseStatus` sets the HTTP status, and a message converter writes the returned record as JSON. On success, MVC instead handles the controller's `ResponseEntity`, using its status and writing the created project as the body.

For these synchronous methods, reading, validation, controller invocation, and response writing run on the servlet request thread. The validator factory and MVC components are reused. The request record, binder, and error list are per-request data. There is no background validation queue to absorb work, which is why a constraint that blocks on a remote service also holds up a request thread.

### See It Yourself

Set breakpoints in `RequestResponseBodyMethodProcessor.resolveArgument`, `ProjectErrors.invalidFields`, and `ProjectController.create`. Run these requests against the application. The first takes the decode-error path without reaching `invalidFields`. The second reaches `invalidFields` without reaching `create`. The third reaches `create`.

```bash
curl -i http://localhost:8080/projects \
  -H 'Content-Type: application/json' \
  --data '{"name":"Atlas","memberLimit":"many"}'

curl -i http://localhost:8080/projects \
  -H 'Content-Type: application/json' \
  --data '{"name":"","memberLimit":0}'

curl -i http://localhost:8080/projects \
  -H 'Content-Type: application/json' \
  --data '{"name":"Atlas","memberLimit":5}'
```

**Key points**
- Startup builds handler mappings and validator infrastructure; each request gets its own argument and errors.
- JSON decoding happens before `@Valid` can check a constraint.
- Argument validation failure prevents controller invocation in this signature.
- Exception resolution selects the response handler after the failure; the advice does not run the validation.

## Keep Failure Predictable Under Load

The first mistake is to omit `@Valid` and assume the constraint annotations enforce themselves. The second is to add `BindingResult` immediately after the validated argument and then ignore it. That signature gives the controller a way to handle errors inline, but it also lets the controller run when those errors exist. Use it only if the method checks the errors and returns before doing any work that assumes valid input.

These examples are alternatives for comparison, not components to register. Each lacks `@RestController`, so neither competes with the actual route.

```java
package com.example.projects;

import jakarta.validation.Valid;

import org.springframework.validation.BindingResult;
import org.springframework.web.bind.annotation.RequestBody;

public class ProjectValidationPitfalls {
    private final ProjectService projects;

    public ProjectValidationPitfalls(ProjectService projects) {
        this.projects = projects;
    }

    public ProjectService.CreatedProject withoutValidation(
            @RequestBody ProjectRequest request) { // Wrong: no @Valid.
        return projects.create(request);
    }

    public ProjectService.CreatedProject ignoresErrors(
            @Valid @RequestBody ProjectRequest request,
            BindingResult errors) { // Wrong: errors arrive here and are ignored.
        return projects.create(request);
    }
}
```

For the behavior this endpoint promises, keep `@Valid @RequestBody` and omit the adjacent `BindingResult`. That is the signature in `ProjectController`: malformed bodies fail on the read path, invalid records fail on the validation path, and neither reaches `ProjectService`. Do not widen `ProjectErrors` to catch all runtime exceptions and return `400`. If an invalid request bypasses the boundary and causes a server error, repair the boundary, not the status code.

The third mistake is to check for uniqueness and then write as if the result of the check will remain true. A pre-check can help a user get quick feedback, but another request can claim a name after that check. In the exercise, the map performs the authoritative check and insert together. In PostgreSQL, put the rule in a unique constraint so it applies across application instances.

```mermaid
sequenceDiagram
    participant First as Request A
    participant Second as Request B
    participant Store as Project store
    First->>Store: Check Atlas
    Store-->>First: Atlas absent
    Second->>Store: Check Atlas
    Store-->>Second: Atlas absent
    First->>Store: Claim Atlas
    Store-->>First: Claim accepted
    Second->>Store: Claim Atlas
    Store-->>Second: Claim rejected
```
1. **Request A** asks **Project store** whether Atlas exists. **Project store** replies **Atlas absent**, which describes the state at the instant of that read.
2. **Request B** asks **Project store** the same question before **Request A** writes. It also gets **Atlas absent**; neither read reserves the name.
3. **Request A** sends **Claim Atlas**. **Project store** makes the write and replies **Claim accepted**.
4. **Request B** sends **Claim Atlas**. **Project store** enforces uniqueness at the write and replies **Claim rejected**. Without that enforcement, both preceding reads would have permitted creation.

For strings compared exactly as in the example, a database-backed version can enforce a unique project name with a named constraint. This SQL is for that version; the runnable endpoint does not require it.

```sql
CREATE TABLE projects (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    member_limit integer NOT NULL CHECK (member_limit BETWEEN 1 AND 100),
    CONSTRAINT projects_name_unique UNIQUE (name)
);
```

Translate the failure for `projects_name_unique` into the application conflict. Do not convert every integrity violation into “name taken”: a violation of the member-limit check says something different, and a lost database connection is not a uniqueness violation at all. If your persistence layer delays the write until a flush or commit, put the translation where the failure actually becomes visible. An exception handler that runs around an earlier method call cannot catch an exception thrown later.

Finally, constrain the work that happens before validation. `@Size(max = 80)` runs after Jackson has read the name. It cannot prevent the server from reading a large payload, nor does it cap the number of elements the converter builds for a large array. Set transport-level body limits appropriate to the deployment, verify that they apply to JSON requests, and test oversized requests through the actual ingress. For future bulk endpoints, also bound the batch size and how many errors you return, so one invalid request cannot demand an unbounded response.

Keep normal `400` responses out of error-level stack-trace logs. Count known failure codes with fixed labels and log unexpected server failures with enough context to investigate without logging the whole body. A sudden increase in `invalid_body` after a client release is useful information; thousands of copies of somebody's rejected input are not.

**Key points**
- `BindingResult` shifts responsibility for checking errors to the controller.
- Put uniqueness at the write boundary, not in a read-before-write promise.
- Limit body size before decoding; field constraints only run afterward.
- Monitor stable failure codes without recording rejected values.

## What Request Validation Is NOT

```mermaid
flowchart TD
    A["Field-valid project"] --> B["Not permission"]
    A --> C["Not a name reservation"]
    A --> D["Not output safety"]
```
1. **Field-valid project** means the decoded record obeys its declared input constraints. It does not establish any of the three other guarantees.
2. **Not permission** means a valid record says nothing about whether the caller may create a project.
3. **Not a name reservation** means the record can be valid even though another request owns the name.
4. **Not output safety** means a valid string still has to be handled as data in whatever context uses it next.

### Not Authorization

*Authorization* decides whether a caller may perform an operation. The decision can apply to an authenticated or anonymous caller. A valid `memberLimit` does not tell you whether the caller belongs to the workspace or has permission to create projects there. Adding a constraint to the request record cannot grant or deny that permission. The example focuses on body handling and does not install an authorization policy.

### Not a Guarantee About Current State

A constraint should answer a question about the input under the declared rule. “Does this member limit fall between 1 and 100?” is such a question. “Is Atlas still available?” depends on shared state. Calling a repository from a name constraint adds a database read to validation without preventing the race at creation time. If the rules need live state, evaluate them in the operation and enforce invariants such as uniqueness at the write boundary.

### Not Sanitization or Escaping

*Sanitization* changes input to meet a deliberate content policy. *Escaping* represents text safely in a particular output format. `@NotBlank` does neither: it checks for non-whitespace content and does not trim or rewrite the name. Jackson escapes text for JSON serialization, but a browser client should still render a project name through a text API rather than treating it as markup. At a database boundary, pass names as query parameters rather than assembling SQL with string concatenation.

**Key points**
- Valid input is not proof of permission.
- Passing field validation does not guarantee a reservation; claim the name atomically at the write boundary.
- Use the safe handling mechanism for each destination; validation does not replace it.

## Putting It All Together

Run the application with `mvn spring-boot:run` in a Boot Maven project configured for Java 25. Begin with a fresh process so that the in-memory map is empty. These requests exercise the contract without needing a database. The first sends a readable body with two invalid fields. The second and third send the same valid body, so only the first of those two can create Atlas.

```bash
curl -i http://localhost:8080/projects \
  -H 'Content-Type: application/json' \
  --data '{"name":"","memberLimit":0}'

curl -i http://localhost:8080/projects \
  -H 'Content-Type: application/json' \
  --data '{"name":"Atlas","memberLimit":5}'

curl -i http://localhost:8080/projects \
  -H 'Content-Type: application/json' \
  --data '{"name":"Atlas","memberLimit":5}'
```

The first response has HTTP status `400`. Its JSON body contains these values; whitespace and JSON object property order are not part of the contract.

```json
{
  "code": "validation_failed",
  "message": "Correct the listed fields.",
  "fields": [
    {
      "field": "memberLimit",
      "code": "out_of_range",
      "message": "Use a number from 1 to 100."
    },
    {
      "field": "name",
      "code": "blank",
      "message": "Enter a project name."
    }
  ]
}
```

The second gets `201` with a generated ID, the name, and the member limit. The third gets `409` with `code` set to `project_name_taken` and a field error for `name`. An unreadable-body request, like the `"many"` example, instead gets `400` with `code` set to `invalid_body` and an empty `fields` array. The form can highlight a field only when the response identifies one; it should show the top-level message when there is no field to highlight.

```mermaid
flowchart LR
    A["HTTP client"] --> B["Inspect status and code"]
    B -->|201| C["Show created project"]
    B -->|400 invalid_body| D["Fix request format"]
    B -->|400 validation_failed| E["Mark invalid fields"]
    B -->|409 project_name_taken| F["Ask for another name"]
```
1. **HTTP client** sends a request and uses **Inspect status and code** to choose what to do. It does not interpret English messages as program logic.
2. For **201**, **Show created project** uses the returned project data and confirms success.
3. For **400 invalid_body**, **Fix request format** directs attention to how the body was built, not to a field rule on a Java record.
4. For **400 validation_failed**, **Mark invalid fields** uses the names and codes in `fields` to tell the user what to change.
5. For **409 project_name_taken**, **Ask for another name** keeps the rest of the project input and changes the value that collided.

When you automate these checks, assert status, top-level code, and the relevant field codes. Include a missing `memberLimit` to prove that absence produces `required`, not `out_of_range`. Also assert that a request rejected during decoding or validation never calls the service. The success of the design is not merely that bad input returns `400`; it is that the client knows what to fix and the application does not do work it should never have started.

**Key points**
- Verify unreadable, field-invalid, conflicting, and successful requests separately.
- Assert machine-readable codes and relevant fields rather than exact message wording.
- A request rejected at the HTTP boundary must not reach the operation that changes state.
