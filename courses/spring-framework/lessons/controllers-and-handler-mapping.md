# Controllers and Handler Mapping

Your parcel service has a simple endpoint: `GET /parcels/PK-1042` returns a parcel summary. Then support asks for an export endpoint at `GET /parcels/export`. Both URLs have the same shape: `/parcels/` followed by one segment, the text between two slashes. Which method gets `export`?

You add the export method and register it after the summary method. The export still goes to the right place, but not because of declaration order. Spring finds a registration for exactly the literal path `/parcels/export` that fully matches the request and selects it. The variable path `/parcels/{parcelId}` would be considered only if no literal registration fully matched.

A week later, another team adds tracking by carrier reference. They use `/parcels/{carrierReference}`, thinking the different variable name gives them a different URL. The application starts. Then a request for `/parcels/PK-1042` fails because Spring has two equally good methods to call.

The fix is to give carrier references their own path: `/parcels/by-carrier/{carrierReference}`. Once you can explain why the first change worked and the second failed, you can review a controller without guessing which method will run.

**Handler mapping is the process of matching an incoming HTTP request against registered routing conditions and selecting the controller method or other handler that should receive it.**

## What Makes a Route Match

A *controller* is a Spring-managed object that handles web requests. A *handler method* is a particular method on that object that Spring MVC can select and invoke. The distinction matters: a single controller can expose several routes, and Spring selects a method, not just a class.

A *mapping condition* is a rule a request must satisfy. A mapping can constrain the path, HTTP method, request parameters, headers, incoming media type, or outgoing media type. A *media type* describes a representation, such as `application/json`. A path match only gets a method into consideration; the other conditions can still rule it out.

Consider three callers asking for different things. One wants the built-in export. One has a parcel ID. One has a carrier reference. The route table should express those distinctions in terms Spring can actually compare.

```mermaid
flowchart TD
    A["Incoming GET"] --> B["Compare request paths"]
    B -->|"Literal export and variable parcel ID match"| C["Export route wins"]
    B -->|"Only variable parcel ID matches"| D["Parcel summary route wins"]
    B -->|"Carrier reference path matches"| E["Carrier lookup route wins"]
    B -->|"No path matches these routes"| F["No handler in this route set"]
```

1. **Incoming GET** supplies an HTTP method and a path. This example already fixes the method to `GET`, so the path explains the differences.
2. **Compare request paths** checks the registered patterns against that path. A literal is fixed text; a variable captures text from the request.
3. **Export route wins** for `/parcels/export`. The literal matches, and the variable could also capture `export`, but the literal is more specific.
4. **Parcel summary route wins** for `/parcels/PK-1042`, where only the parcel-ID pattern matches.
5. **Carrier lookup route wins** for `/parcels/by-carrier/TRK-512`. The additional segment gives carrier lookup a distinct route.
6. **No handler in this route set** means none of these controller methods can handle the path. Another mapping in the application may still handle it.

You can make paths more selective with a regular expression, a rule for which text a variable accepts. For example, `/parcels/{parcelId:PK-[0-9]+}` matches `PK-1042` but not `export` or `TRK-512`. Use that constraint if the prefix is part of your public API. If the ID format might change independently of the URL contract, keep the route broad and validate the ID after matching. Otherwise, an ID format change becomes a routing change.

A path variable's **name** is not such a constraint. `{parcelId}` and `{carrierReference}` both accept the same segment text. Nor does an argument's Java type make a route more selective: matching decides which method to invoke before Spring converts the captured string into the method parameter's type.

**Key points**
- A route is a set of request conditions, not just a URL.
- A literal path beats a competing variable path in the parcel example.
- Variable names and Java parameter types do not distinguish route patterns.

## Write Routes You Can Read

Build the example as a Spring Boot application with `spring-boot-starter-webmvc`. Put the application class and the production controller in `com.example.parcels`. The application class establishes the package Spring scans for components. For each public type in the Java examples, use a file with the same name.

```java
package com.example.parcels;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ParcelsApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(ParcelsApplication.class, arguments);
    }
}
```

`@RestController` marks a controller whose return values are normally written to the HTTP response body. The class-level `@RequestMapping` provides the shared path prefix. `@GetMapping` adds a method-level path and the `GET` condition. `@PathVariable` names the captured part of the path that a method parameter receives.

The example returns fixed values so you can isolate routing from database behavior. The `handler` field is a teaching aid: it makes the selected method visible without requiring a debugger.

```java
package com.example.parcels;

import java.util.List;
import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/parcels")
public class ParcelController {

    @GetMapping("/{parcelId}")
    public Map<String, String> summary(@PathVariable("parcelId") String parcelId) {
        return Map.of("handler", "summary", "parcelId", parcelId);
    }

    @GetMapping("/export")
    public Map<String, Object> export() {
        return Map.of("handler", "export", "parcelIds", List.of("PK-1042"));
    }

    @GetMapping("/by-carrier/{carrierReference}")
    public Map<String, String> byCarrier(
            @PathVariable("carrierReference") String carrierReference) {
        return Map.of("handler", "byCarrier", "carrierReference", carrierReference);
    }
}
```

```mermaid
flowchart TD
    A["ParcelController prefix /parcels"] --> B["GET /parcels/{parcelId}"]
    A --> C["GET /parcels/export"]
    A --> D["GET /parcels/by-carrier/{carrierReference}"]
    B --> E["summary with parcelId"]
    C --> F["export with no path variable"]
    D --> G["byCarrier with carrierReference"]
```

1. **ParcelController prefix /parcels** contributes the same path prefix to all three handler methods. It does not register a standalone endpoint at `/parcels`.
2. **GET /parcels/{parcelId}** combines the prefix with a variable path. **summary with parcelId** receives the captured segment by name.
3. **GET /parcels/export** combines the same prefix with a fixed segment. **export with no path variable** needs no extracted value and returns the fixed export.
4. **GET /parcels/by-carrier/{carrierReference}** combines a fixed segment and a variable segment with the prefix. **byCarrier with carrierReference** receives the captured reference.

Now look at the wrong version. This is a complete alternative controller, not a second controller to add to the running application. Substitute it for `ParcelController` if you want to observe the failure.

```java
package com.example.parcels;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/parcels")
public class AmbiguousParcelController {

    @GetMapping("/{parcelId}")
    public Map<String, String> summary(@PathVariable("parcelId") String parcelId) {
        return Map.of("parcelId", parcelId);
    }

    @GetMapping("/{carrierReference}") // Same matching shape as the route above.
    public Map<String, String> byCarrier(
            @PathVariable("carrierReference") String carrierReference) {
        return Map.of("carrierReference", carrierReference);
    }
}
```

The wrong version defines two different patterns as registration keys but gives them equal specificity at request time. `GET /parcels/PK-1042` matches both. Changing method names or moving one method lower in the file does not give Spring a reason to prefer it. The working controller changes the **path structure**, not the Java spelling.

There is still one design decision to make. By putting the export at `/parcels/export`, you reserve `export` as a path segment: if a parcel can have the ID `export`, the summary is not reachable at that URL. Either make such IDs invalid by contract or place both operations under distinct paths, such as `/parcels/id/{parcelId}` and `/parcels/export`. Specificity tells you what wins; it does not tell you whether that outcome fits your API.

**Key points**
- Put shared path text on the controller and the operation-specific path on each method.
- Different capture names can register successfully and still tie on a real request.
- Treat literal segments beside broad variables as reserved parts of the URL space.

## Under the Hood

Three Spring MVC contracts divide the work. `HandlerMapping` finds a handler for a request. `HandlerAdapter` knows how to call a particular kind of handler. `DispatcherServlet`, the servlet that coordinates MVC request processing, asks the mapping for a handler and the adapter to invoke it. For the annotations in this lesson, the mapping is `RequestMappingHandlerMapping` and the adapter is `RequestMappingHandlerAdapter`.

### Startup: Build the Route Registry

1. **Initialize the mapping bean.** Spring creates `RequestMappingHandlerMapping` as part of setting up MVC. Its `afterPropertiesSet()` initialization method establishes the options used to build request mappings and delegates to the handler-method infrastructure. `AbstractHandlerMethodMapping` walks candidate bean names in the application context, Spring's container of managed objects. The request mapping implementation identifies controller types using the `@Controller` annotation, including annotations such as `@RestController` that carry it.
2. **Inspect each controller type.** `AbstractHandlerMethodMapping.detectHandlerMethods()` uses `MethodIntrospector.selectMethods()` to find methods with mapping metadata. `RequestMappingHandlerMapping.getMappingForMethod()` builds a `RequestMappingInfo` for the method and combines it with any type-level mapping. `RequestMappingInfo` holds the conditions Spring needs to compare later. The path `/parcels/{parcelId}` and the method `GET` are conditions on one registration, not separate routes.
3. **Parse the path patterns.** In the normal parsed-pattern setup, `PathPatternParser` turns each configured pattern into a `PathPattern`. Parsing identifies literal text and variable captures up front. At request time, Spring checks the parsed request path against those patterns; it does not parse the annotation strings again.
4. **Record the registrations.** `AbstractHandlerMethodMapping` uses its nested `MappingRegistry` to associate each mapping with a `HandlerMethod`, which describes the controller and its Java method. It also indexes direct paths, meaning paths with no pattern syntax, so a lookup for `/parcels/export` can start with registrations for exactly that path. Normal startup does this work on the context-initialization thread. Request threads use the resulting shared registry.
5. **Reject duplicate registrations.** If a different handler method already owns an equal `RequestMappingInfo`, registration fails. Two methods both annotated `@GetMapping("/export")` in the same `/parcels` controller demonstrate this startup failure. The two variable patterns in `AmbiguousParcelController` are not equal registration keys, so that example must wait for a request to expose the tie.

### Request Time: Select, Then Invoke

The sequence starts after the application has initialized. Run it mentally with `GET /parcels/PK-1042`: that path is not in the direct index, so it shows both the pattern lookup and the transfer of the captured ID.

```mermaid
sequenceDiagram
    participant Web as Dispatcher
    participant Routes as Mapping
    participant Index as Registry
    participant Call as Adapter
    participant Code as Controller
    Web->>Routes: getHandler
    Routes->>Index: Read route registrations
    Index-->>Routes: Registered candidates
    Routes-->>Web: Handler chain (path values stored on request)
    Web->>Call: handle selected method
    Call->>Code: summary with PK-1042
    Code-->>Call: Summary map
    Call-->>Web: Response body handled
```

1. **Dispatcher** runs `DispatcherServlet.doDispatch()` on the servlet request thread for this synchronous endpoint. It asks the configured `HandlerMapping` instances for a handler in order and stops at the first one that returns a chain. **Mapping** in this trace is `RequestMappingHandlerMapping`, not every handler mapping in the application.
2. **Mapping** enters the lookup in `AbstractHandlerMethodMapping` and reads **Registry** under a read lock. It first checks the direct-path index. If no direct-path registration fully matches, it considers the registered mappings more broadly. That fallback matters: an exact path with only a `POST` registration must not prevent a matching variable `GET` route from being considered.
3. **Registry** supplies the registration data; it does not call controllers. **Mapping** asks each candidate `RequestMappingInfo` whether it matches the request. It discards failures and compares the remaining matches for specificity. If the two best candidates compare equally in an ordinary request such as this `GET`, Spring throws an ambiguity error rather than choosing by registration order.
4. **Mapping** extracts `parcelId=PK-1042` from the winning pattern and stores it in a request attribute keyed by `HandlerMapping.URI_TEMPLATE_VARIABLES_ATTRIBUTE`. It returns a `HandlerExecutionChain`, which contains the selected handler and any applicable interceptors, objects that can run around handler execution. The path values travel on the request, not inside the returned chain.
5. **Dispatcher** chooses **Adapter**, `RequestMappingHandlerAdapter`, because it supports `HandlerMethod`. The adapter uses `ServletInvocableHandlerMethod` to invoke the controller. `PathVariableMethodArgumentResolver` reads the captured values from the request, and the argument resolution infrastructure converts a value if the parameter type requires it. Here the value is already a `String`.
6. **Adapter** calls **Controller** with `PK-1042`. The method is not invoked during matching, so none of its code could have influenced the choice of route.
7. **Controller** returns the summary map to **Adapter**. Because the method is on a `@RestController`, `RequestResponseBodyMethodProcessor` handles the return value by writing it through an HTTP message converter, a component that turns the Java value into a response representation. With the example's JSON setup, that representation is JSON.
8. **Adapter** returns to **Dispatcher** with the response body already handled. No view template needs rendering for this response. The captured path values belong to this request, while the route registry and the controller instance normally serve many requests.

The exact-path index explains a subtle point about `GET /parcels/export`. Conceptually, `/parcels/export` is more specific than `/parcels/{parcelId}`. In the normal lookup, Spring does not even need to compare the two: it finds a fully matching direct registration and ranks that direct candidate set. Do not turn that optimization into a rule that literal paths always win regardless of the HTTP method, headers, or media type. A direct candidate must still match its other conditions.

There is a second boundary to remember: Spring does not pool candidates from all `HandlerMapping` beans and rank them together. `DispatcherServlet` stops at the first mapping that returns a handler chain. A custom mapping placed before the annotated-controller mapping can therefore take requests away from annotated methods even when their paths look more specific.

### See It Yourself

In `application.yml`, set the annotated mapping logger to `TRACE`. Keep this local: trace logging adds volume and may expose request details you do not want in shared logs.

```yaml
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

Start the application and compare the registration logs with the requests. To inspect matching, set a breakpoint in `AbstractHandlerMethodMapping.lookupHandlerMethod()`. Send the literal and variable URLs in turn. Inspect the direct-path candidates, then the remaining matches. To see the handoff from routing to invocation, stop in `PathVariableMethodArgumentResolver` and inspect the URI template variables attribute on the request.

**Key points**
- Startup builds parsed mappings and a direct-path index; requests reuse them.
- A handler mapping selects a method; a handler adapter resolves arguments and invokes it.
- Duplicate mapping keys fail at registration; equally specific matching routes can fail only when requested.
- Ordering between `HandlerMapping` beans is separate from ranking methods inside one mapping.

## Route Failures in Production

When a caller reports that an endpoint is missing, ask for the **method, path, `Content-Type`, and `Accept` header**. `Content-Type` describes what the client sent. `Accept` lists response media types the client will accept. Those details distinguish routing failures that are easy to mistake for one another, especially when a gateway rewrites the path or sets a header.

Consider a write endpoint that declares `consumes = "application/json"` and `produces = "application/json"`. `consumes` constrains the request representation. `produces` constrains the response representation the client can negotiate. For an isolated controller, a request can fail before invocation for several different reasons.

```mermaid
flowchart TD
    A["Request reaches MVC"] --> B{"Controller path matches?"}
    B -->|"No"| C["404 if no other handler serves it"]
    B -->|"Yes"| D{"HTTP method matches?"}
    D -->|"No"| E["405 Method Not Allowed"]
    D -->|"Yes"| F{"Request media type matches?"}
    F -->|"No"| G["415 Unsupported Media Type"]
    F -->|"Yes"| H{"Response media type acceptable?"}
    H -->|"No"| I["406 Not Acceptable"]
    H -->|"Yes"| J["Eligible handler"]
```

1. **Request reaches MVC** assumes no earlier component has already rejected or answered the request.
2. **Controller path matches?** asks whether the relevant controller has a mapping for the path. **404 if no other handler serves it** is the outcome when the application has nothing else that can serve it. Other mappings, including static resources, can affect the dispatch.
3. **HTTP method matches?** checks what the client is asking to do at that path. **405 Method Not Allowed** means Spring found the path but not an applicable mapping for the requested method.
4. **Request media type matches?** checks `consumes` against the request's `Content-Type` for this endpoint. **415 Unsupported Media Type** means the request representation is not accepted.
5. **Response media type acceptable?** checks `produces` against what the client accepts. **406 Not Acceptable** means the declared response representation is not acceptable to that client.
6. **Eligible handler** has passed the conditions shown. If more than one method remains eligible, Spring still has to choose the best match. The selected method can also fail later, during argument resolution or execution.

This diagram is a diagnostic path, not a list of the exact predicate calls for every request. When no complete match is found, `RequestMappingInfoHandlerMapping.handleNoMatch()` analyzes partial matches to distinguish failures such as method or media-type mismatches. The same status can also originate later. For example, a message converter can reject an input representation even if the mapping itself did not declare a `consumes` condition. Use the selected handler and the resolved exception, not just the status, to locate the failure.

A different production failure comes from treating a controller as request-local storage. A Spring controller is normally a *singleton bean*: there is one shared instance per bean definition in the application context. In the alternative controller here, two request threads can interleave writes and reads of the same field. Substitute it for the production controller only if you want to inspect the defect.

```java
package com.example.parcels;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class SharedStateParcelController {

    private String currentParcelId;

    @GetMapping("/parcels/{parcelId}")
    public Map<String, String> summary(@PathVariable("parcelId") String parcelId) {
        currentParcelId = parcelId; // A second request can replace this value.
        return Map.of("parcelId", currentParcelId);
    }
}
```

The right version is `ParcelController.summary()`: it constructs the result from its own `parcelId` parameter. No request writes to the controller. Making the field `volatile` would not fix the wrong design: it would still allow request B to write its ID between request A's write and read. Keep request data in parameters and local variables. When you later add a service, inject the shared service through the constructor and keep per-request state out of that service as well.

Under load, the two most useful checks are different. If latency rises before a controller is selected, inspect routing and any custom handler mappings. Broad sets of pattern routes can make lookups examine more registrations when direct lookup does not find a match. If latency rises after selection, inspect the actual method and its dependencies. Changing a path pattern will not fix a thread waiting for a database connection. Measure those stages separately before tuning either.

**Key points**
- Start a routing investigation with the actual method, path, and media headers.
- A response status gives you a lead; the selected handler and exception locate the failure.
- Keep request data in arguments and local variables, not shared controller fields.

## What Handler Mapping Is NOT

```mermaid
flowchart LR
    A["Request"] --> B["Select a handler"]
    B --> C["Resolve method arguments"]
    C --> D["Run the controller method"]
    D --> E["Process the return value"]
```

1. **Request** carries the method, path, headers, and any body through to MVC.
2. **Select a handler** compares routing conditions and makes the choice before calling the controller.
3. **Resolve method arguments** supplies the selected method with its inputs. This can fail even when the route matched.
4. **Run the controller method** executes the operation. A failure here does not cause Spring to pick a different route.
5. **Process the return value** writes a response or prepares a view, depending on the method's return contract. It does not change which method ran.

### Not Source-Order Dispatch

Spring does not call the first annotated method you happened to write. It compares matching conditions. When two candidates tie, moving methods around will not resolve the ambiguity. If you need precedence between two operations, express it in the routes themselves: use a literal segment, distinct HTTP methods where the operations warrant them, or a real media-type distinction. Do not add an arbitrary header condition just to make a collision disappear.

### Not Argument Conversion

`@PathVariable long parcelId` does not make `/{parcelId}` a numeric-only route. If Spring selects that method for `/parcels/export`, it then tries to convert `export` into a `long`. A conversion failure is a bad request for the selected method, not a signal to try a different one. Use a pattern constraint if the nonnumeric path should not match at all; use conversion or validation if the path belongs to the endpoint but the value is invalid.

### Not Access Control

A `headers` mapping condition can select between request forms. It does not authenticate the caller or check whether they may see parcel `PK-1042`. A caller can set a header unless some trusted component removes or verifies it. Keep identity and permission checks in the security design, and use route conditions only to distinguish the requests your API supports.

**Key points**
- Method declaration order is not a routing rule.
- Java argument conversion happens after selection and does not trigger fallback.
- A request header used to select a route is not proof of identity or permission.

## Putting It All Together

Test the decision that matters: **which handler did the request reach?** A status assertion alone is not enough when both competing methods can return `200`. The sample's `handler` field makes the choice observable. In an application without that field, assert a response property or effect unique to the intended operation.

Add `spring-boot-starter-webmvc-test` for the test. `@WebMvcTest` loads a test slice, meaning a context focused on the MVC components needed for the selected controller rather than the entire application. `MockMvcTester` sends a request through MVC without opening a real network port. That exercises the annotations, matching, argument resolution, and response writing together. Calling `new ParcelController().summary("PK-1042")` would test the Java method but skip every routing decision.

```java
package com.example.parcels;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

@WebMvcTest(ParcelController.class)
class ParcelControllerRoutingTest {

    private final MockMvcTester mvc;

    @Autowired
    ParcelControllerRoutingTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void literalExportPathSelectsExport() {
        assertThat(mvc.get().uri("/parcels/export"))
                .hasStatusOk()
                .bodyJson()
                .extractingPath("$.handler")
                .isEqualTo("export");
    }

    @Test
    void parcelPathPassesItsCapturedIdToSummary() {
        var result = assertThat(mvc.get().uri("/parcels/PK-1042"))
                .hasStatusOk()
                .bodyJson();

        result.extractingPath("$.handler").isEqualTo("summary");
        result.extractingPath("$.parcelId").isEqualTo("PK-1042");
    }

    @Test
    void carrierPathSelectsCarrierLookup() {
        var result = assertThat(mvc.get().uri("/parcels/by-carrier/TRK-512"))
                .hasStatusOk()
                .bodyJson();

        result.extractingPath("$.handler").isEqualTo("byCarrier");
        result.extractingPath("$.carrierReference").isEqualTo("TRK-512");
    }

    @Test
    void exportRejectsPost() {
        assertThat(mvc.post().uri("/parcels/export")).hasStatus(405);
    }
}
```

```mermaid
flowchart TD
    A["MVC test request"] --> B["Registered ParcelController mappings"]
    B -->|"GET export"| C["Export response"]
    B -->|"GET parcel ID"| D["Summary response with ID"]
    B -->|"GET carrier reference"| E["Carrier response with reference"]
    B -->|"POST export"| F["405 response"]
```

1. **MVC test request** starts a dispatch through the test MVC infrastructure, not a direct invocation of a controller method.
2. **Registered ParcelController mappings** supplies the same annotated route definitions that the application uses for this controller.
3. **Export response** proves that the literal route handles `GET /parcels/export`, even though the variable route could capture `export`.
4. **Summary response with ID** proves that `GET /parcels/PK-1042` selects `summary` and passes the captured ID intact.
5. **Carrier response with reference** proves that `GET /parcels/by-carrier/TRK-512` selects `byCarrier` and extracts the reference from the correct segment.
6. **405 response** proves that `POST /parcels/export` cannot use a `GET` route, whether the path is literal or variable.

To check the same behavior over HTTP, start the example application with the production controller and run these requests. The slice test does not cover a real servlet container or a gateway in front of it. If the slice passes but the deployed URL fails, compare what reaches MVC with what the caller sent.

```bash
curl -i http://localhost:8080/parcels/export
curl -i http://localhost:8080/parcels/PK-1042
curl -i http://localhost:8080/parcels/by-carrier/TRK-512
curl -i -X POST http://localhost:8080/parcels/export
```

Make route review part of adding an endpoint. Write down one concrete request for every new method and one that could also match an existing method. Check which conditions distinguish them, who owns each fixed path segment, and what the caller sees when the method or representation is wrong. Add a test for the overlap. That test preserves the decision long after everyone has forgotten why the routes were designed that way.

**Key points**
- Assert handler-specific behavior, not just a successful status.
- Test the request that competes with an existing route, not only a unique happy path.
- Use an HTTP check when container or gateway behavior is part of the problem.
