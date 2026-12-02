# Securing MCP Servers

On Monday, the support team connects its assistant to a Model Context Protocol (MCP) server. MCP is a protocol that lets an application discover and call capabilities exposed by another process. The assistant uses one capability, `read_case`, to retrieve the status of a support case.

By Tuesday, a developer notices that the server accepts any case ID the assistant supplies. The network is private and the tool description says “read only your own cases.” Neither stops a caller from changing `C-104` to `C-105`. The two cases belong to different customers.

The first fix is to require an access token, a credential that an application presents when it makes a request. The server checks who issued the token, who it represents, and whether it was issued for this server. Now the team knows who is calling, but a valid token still doesn't tell the server whether that caller may read `C-105`.

The second fix puts the ownership check where the data is read. The caller's verified identity determines the account; the assistant supplies only the case ID. A request for `C-105` now gets the same answer as a request for a nonexistent case. The assistant can still help with `C-104`.

**Securing an MCP server means verifying the caller at the transport boundary and enforcing that caller's permissions again where each tool reads data or changes state.**

## Two Decisions, Not One

A *tool* is a named operation an MCP client can ask the server to run. The client is the application speaking MCP; it may use a model to choose the tool and fill in its arguments. The model is not the caller's identity, and its arguments are not evidence of permission.

This lesson uses *Streamable HTTP*, the MCP transport in which clients send protocol messages to an HTTP endpoint. At that endpoint, *authentication* establishes the identity associated with a credential. *Authorization* decides whether that identity may perform an operation. A valid credential is the starting point for authorization, not its conclusion.

In the example, the first authorization decision asks whether the caller has `cases:read`. This is a *scope*, a named permission carried by the access token. The second decision asks whether the caller's account owns the requested case. A support application can have both decisions: access to the case tool and access to a particular record are different privileges.

```mermaid
flowchart TD
    Client["MCP client"] --> Endpoint["Protected MCP endpoint"]
    Endpoint -->|Invalid token| Denied["HTTP rejection"]
    Endpoint -->|Valid token with read scope| Protocol["MCP protocol handler"]
    Protocol -->|tools/call naming read_case| Tool["read_case tool"]
    Protocol -->|initialize or tools/list| Reply["Protocol response without tool execution"]
    Endpoint -->|Missing read scope| Denied
    Tool --> Query["Account-scoped lookup"]
    Query -->|Owned case found| Result["Case summary"]
    Query -->|No matching case| Missing["Case unavailable"]
```

1. **MCP client** sends a protocol request to **Protected MCP endpoint** with a token. For a tool call it also sends the case ID, which remains untrusted.
2. **Protected MCP endpoint** sends an invalid token to **HTTP rejection** because the request has not established a verified identity. A valid token without the read scope also goes to **HTTP rejection**, this time because the verified caller lacks permission.
3. A valid token with the read scope can reach **read_case tool** when the MCP request names that tool. Passing the endpoint check does not make the model's arguments trustworthy.
4. **read_case tool** uses **Account-scoped lookup** to look for the requested ID within the verified caller's account, rather than looking up the ID globally.
5. **Account-scoped lookup** returns **Case summary** for an owned case. If no row matches both the ID and account, it returns **Case unavailable**, without saying whether the ID belongs to another account.

The application in this lesson exposes only case-reading tools on a single endpoint. Requiring the read scope on the whole endpoint is appropriate for that design: a caller without it cannot initialize the connection, list tools, or call them. On a server with read and write tools, one endpoint-wide read scope would be too coarse. Require access to the endpoint, then enforce the permission for each operation in the application.

**Key points**
- Authentication establishes identity; authorization decides what that identity can do.
- Use scopes for operation permissions and account ownership for record access.
- A model-supplied argument is data, never proof of identity or permission.

## Build the Boundary

Run the MCP server as an OAuth 2.0 *resource server*: it accepts and verifies access tokens but does not issue them. A separate *authorization server* issues the tokens. This example uses a JWT, a token format that carries signed fields called *claims*. The `iss` claim names the issuer, `aud` identifies the intended recipients, and `sub` identifies the subject within that issuer. A *bearer token* can be used by whoever possesses it, so keep it out of URLs and logs and send it only over an encrypted connection.

For a commercial deployment, clients need a supported way to discover where to get a token. MCP's HTTP authorization design uses *protected resource metadata*, a public document that identifies the resource and advertises its authorization servers. The code here uses a preconfigured client and focuses on enforcement. It does not publish that metadata, implement the browser sign-in flow, or claim to be a complete interoperable OAuth deployment.

```mermaid
flowchart LR
    Issuer["Authorization server"] -->|Issues access token| Client["MCP client"]
    Client -->|Sends bearer token| Server["MCP resource server"]
    Server -->|Obtains public keys| Issuer
    Server -->|Uses verified subject| Accounts["Account directory"]
```

1. **Authorization server** issues an access token intended for **MCP resource server** and gives it to **MCP client** through an appropriate OAuth flow.
2. **MCP client** sends the token to **MCP resource server** with the HTTP request. The client does not send a separate account selector as proof of ownership.
3. **MCP resource server** obtains public verification keys from **Authorization server**. The arrow represents key discovery and refresh, not a network trip for every request; verification can use a cached matching key.
4. **MCP resource server** uses the verified subject to consult **Account directory**, which maps identities to application accounts. Valid credentials without an account mapping grant no case access.

In a Spring Boot `4.2.0` application, import `org.springframework.ai:spring-ai-bom` at `2.1.0`. Add `org.springframework.ai:spring-ai-starter-mcp-server-webmvc` and `org.springframework.boot:spring-boot-starter-security-oauth2-resource-server`. The example is a servlet application with a synchronous tool. Put the classes in `com.example.cases` under the application’s component scan and use the following `application.yml`:

```yaml
spring:
  ai:
    mcp:
      server:
        name: case-reader
        protocol: STREAMABLE
        type: SYNC
        streamable-http:
          mcp-endpoint: /mcp
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://login.example.com
          audiences:
            - https://support.example.com/mcp
```

Replace the example issuer with the one that issues your access tokens. Arrange for the issuer to put the configured resource identifier in the token's audience. A signature from the right issuer is not enough: a token issued for the payroll API should not also open the support API. If your provider uses the same issuer and signing keys for multiple token types, make sure its access-token profile gives this resource a reliable way to distinguish access tokens from credentials such as ID tokens. An ID token describes a sign-in to a client; it is not the credential a client should present to this API.

The security chain is dedicated to a bearer-only API. It uses a *stateless* session policy, meaning Spring Security does not save the caller's identity in an HTTP session between requests. That is independent of whether MCP maintains protocol state between messages.

```java
package com.example.cases;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class CaseMcpSecurity {

    @Bean
    SecurityFilterChain caseMcpChain(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(csrf -> csrf.ignoringRequestMatchers("/mcp")) // Bearer-only route.
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers("/mcp").hasAuthority("SCOPE_cases:read")
                        .anyRequest().denyAll())
                .oauth2ResourceServer(oauth2 -> oauth2.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

A *security filter chain* is an ordered set of checks that runs before the web application handles a request. This chain makes the permission check explicit and denies other routes by default. If you add public protected resource metadata, permit only the intended metadata route and serve an actual document there. If the application also hosts browser pages, give them their own properly matched security configuration rather than copying the MCP route's rules to them.

*Cross-site request forgery*, or CSRF, occurs when a malicious site causes a browser to send a request with credentials the browser attaches automatically, such as cookies. The exception in this example is narrow: `/mcp` uses an explicit `Authorization` header and does not accept an authentication cookie. Do not reuse the exception if you add cookie-based authentication to the route.

Here's the wrong shape for the tool. The code compiles, but do not register this class as a tool. It accepts an account supplied by the model and uses it as if it came from a verified identity.

```java
package com.example.cases;

import org.springframework.ai.tool.annotation.Tool;

public class UnsafeCaseTool {

    private final CaseDirectory directory;

    public UnsafeCaseTool(CaseDirectory directory) {
        this.directory = directory;
    }

    @Tool(description = "Read a support case")
    public String readCase(String accountId, String caseId) {
        return directory.findSummary(accountId, caseId) // The caller chooses the account.
                .orElse("Case unavailable");
    }
}
```

The safe version accepts only a case reference. The example directory uses in-memory maps so you can see both lookups. Its `CaseKey` pairs an account ID with a case ID; neither field alone selects a case. Because this service trusts a single issuer, it can key its identity mapping by `sub`. If you trust multiple issuers, key the mapping by issuer and subject together.

```java
package com.example.cases;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Component;

@Component
public class CaseDirectory {

    private final Map<String, String> accountsBySubject = Map.of(
            "support-alice", "north",
            "support-bob", "south");

    private final Map<CaseKey, String> summaries = Map.of(
            new CaseKey("north", "C-104"), "C-104: replacement shipped",
            new CaseKey("south", "C-105"), "C-105: refund pending");

    public Optional<String> accountFor(String subject) {
        return subject == null
                ? Optional.empty()
                : Optional.ofNullable(accountsBySubject.get(subject));
    }

    public Optional<String> findSummary(String accountId, String caseId) {
        return Optional.ofNullable(summaries.get(new CaseKey(accountId, caseId)));
    }

    private record CaseKey(String accountId, String caseId) {}
}
```

The tool retrieves the *security context*, Spring Security's holder for the current request's authentication. It refuses to read anything unless the context contains a verified JWT identity with the read authority. This is an intentional second scope check: the endpoint gate protects the MCP route, while the tool protects the operation if it is registered through another route later.

```java
package com.example.cases;

import java.util.regex.Pattern;

import org.springframework.ai.tool.annotation.Tool;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.stereotype.Component;

@Component
public class CaseReadTool {

    private static final Pattern CASE_ID = Pattern.compile("C-[0-9]{1,12}");

    private final CaseDirectory directory;

    public CaseReadTool(CaseDirectory directory) {
        this.directory = directory;
    }

    @Tool(name = "read_case", description = "Read the status of a case in your account")
    public String readCase(String caseId) {
        if (!(SecurityContextHolder.getContext().getAuthentication()
                instanceof JwtAuthenticationToken caller)
                || !caller.isAuthenticated()
                || caller.getAuthorities().stream()
                        .noneMatch(authority -> "SCOPE_cases:read".equals(authority.getAuthority()))) {
            return "Case unavailable";
        }

        if (caseId == null || !CASE_ID.matcher(caseId).matches()) {
            return "Case unavailable";
        }

        return directory.accountFor(caller.getToken().getSubject()) // Use verified identity.
                .flatMap(accountId -> directory.findSummary(accountId, caseId))
                .orElse("Case unavailable");
    }
}
```

Register only the safe tool. A `ToolCallback` is Spring AI's callable representation of a tool; it carries the definition clients can discover and the code the server can invoke.

```java
package com.example.cases;

import org.springframework.ai.tool.ToolCallbackProvider;
import org.springframework.ai.tool.method.MethodToolCallbackProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class CaseMcpTools {

    @Bean
    ToolCallbackProvider caseToolCallbacks(CaseReadTool tool) {
        return MethodToolCallbackProvider.builder()
                .toolObjects(tool) // Export only the checked implementation.
                .build();
    }
}
```

In a database-backed implementation, put both conditions in the query. The first parameter is the account from the identity mapping; the second is the validated case ID. The `?` placeholders are JDBC bind parameters, not strings to join into SQL.

```sql
SELECT status_summary
FROM support_case
WHERE account_id = ? AND case_id = ?;
```

An index on `(account_id, case_id)` supports this lookup. More importantly, the query never loads another account's case into the JVM. That makes it harder to disclose the case through later mapping, logging, or exception handling. If you cache these results, include the account in the cache key as well.

**Key points**
- Validate the issuer, audience, signature, and token lifetime before trusting token claims.
- Protect `/mcp` with a narrow rule and register only the checked tool.
- Derive the account from verified identity and use it in the lookup itself.
- Refuse the operation if there is no verified identity or account mapping.

## Under the Hood

The most useful question to ask about this design is: where does `accountId` actually come from when `readCase` runs? Follow the request from `Authorization: Bearer …` to the compound key in the directory. Along the way, distinguish objects Spring builds once from identity it establishes anew for each request.

```mermaid
sequenceDiagram
    participant Client
    participant Filters
    participant JWT as JWT authentication
    participant Transport as WebMVC MCP transport
    participant Callback as MCP callback execution
    participant Tool
    Client->>Filters: POST tools/call with bearer token
    Filters->>JWT: Authenticate token
    JWT-->>Filters: Authentication with verified JWT and authorities
    Filters->>Transport: Dispatch after route authorization
    Transport->>Callback: Handle tools/call on the request thread
    Callback->>Tool: Invoke with case ID
    alt Authentication present with read authority
        Tool-->>Callback: Return account-scoped lookup result
    else Authentication absent or lacks authority
        Tool-->>Callback: Return Case unavailable without a lookup
    end
    Callback-->>Transport: Return tool result
    Transport-->>Client: Send MCP call response
    Transport-->>Filters: Return from dispatch
    Filters->>Filters: Clear servlet-thread security context
```

1. **Client** sends an HTTP `POST` with a bearer token and an MCP `tools/call` message. The header carries the credential; the message supplies the tool name and case ID.
2. **Filters** authenticates the token and applies the route's authority rule before dispatching the request. Rejected requests do not reach the MCP transport, and the verified JWT subject is not yet an account ID.
3. **WebMVC MCP transport** hands the `tools/call` message to the synchronous MCP server. With `type: SYNC` in a servlet application, Spring AI's auto-configuration enables the SDK's immediate execution. The callback therefore runs on the authenticated servlet thread instead of a Reactor scheduler.
4. **MCP callback execution** selects the registered tool and supplies the case ID, not an account ID. Because the callback runs on the request thread, the tool can read the bearer authentication from `SecurityContextHolder`.
5. **Tool** fails closed if it cannot see the authenticated JWT and read authority. Otherwise it resolves the account from the verified subject and looks up the case using both keys.
6. **Filters** clears the servlet thread's context when the dispatch unwinds. The filters do not turn tool results into HTTP authorization decisions.

At startup, Spring calls `caseMcpChain`. The call to `HttpSecurity.build()` assembles the filters and request authorization rules. The resource server configuration wires JWT authentication to a `JwtDecoder`. The configured issuer and audience are validation inputs, not identities attached to the application at startup. The decoder uses the issuer's published verification keys; don't assume that starting the application means key discovery, retrieval, or a future key rotation has already succeeded.

Spring also creates `CaseReadTool` with its `CaseDirectory` dependency. The `caseToolCallbacks` bean gives Spring AI a `MethodToolCallbackProvider`. The provider inspects the `@Tool` method to produce a `MethodToolCallback` and its tool definition, including an input schema that describes the method's arguments. The server registers that definition and handler. Neither tool registration nor generating the schema runs the case lookup. Those steps build the callable operation, not a permission grant for any caller.

At request time, `FilterChainProxy` selects the matching security chain. `BearerTokenAuthenticationFilter` extracts the token and creates a `BearerTokenAuthenticationToken`. That object holds the credential to be checked; it is not yet an authenticated caller. The filter passes it to an `AuthenticationManager`, which delegates JWT authentication to `JwtAuthenticationProvider`.

`JwtAuthenticationProvider` calls `JwtDecoder.decode`. The decoder verifies the signature and applies validators for claims such as issuer, audience, and time bounds. A matching public key may already be cached. A key the decoder cannot find can make authentication depend on refreshing keys, which matters when the issuer rotates keys or becomes unavailable.

On success, `JwtAuthenticationConverter` turns the decoded token into a `JwtAuthenticationToken`. The default scope conversion recognizes scope claims and prefixes the resulting authorities with `SCOPE_`. In this example, a token with `cases:read` supplies `SCOPE_cases:read`. An issuer that stores permissions in a custom claim needs an explicit mapping; the presence of a similarly named claim does not grant the authority automatically.

`BearerTokenAuthenticationFilter` makes the authenticated token available through `SecurityContextHolder`. The default holder strategy associates the context with the current thread. Later in the chain, `AuthorizationFilter` applies the endpoint rule. A missing or invalid credential gets an authentication failure, typically HTTP `401`; a valid credential lacking the route's authority gets HTTP `403`. Neither case invokes the tool. An authenticated request that passes the route check but asks for a case outside its account instead gets the application's `Case unavailable` result inside a normal MCP call response.

Once admitted, Spring Web MVC's `DispatcherServlet` routes the request, and the MCP server interprets the protocol message. MCP messages use JSON-RPC, which represents a call as a method name and parameters. A `tools/list` request can return registered definitions; it does not call `readCase`. For `tools/call`, the server resolves the tool by name. The Spring AI adapter passes the arguments to the registered `ToolCallback.call` path, and `MethodToolCallback` binds them to the Java parameter and invokes the method. A schema helps a client generate a well-formed call; the Java method still checks the case ID before using it.

The last step is the one worth testing on the actual transport. `SecurityContextHolder` is a thread-local association, not a field in the MCP session, the JSON-RPC message, or the callback. The sample deliberately refuses access if the executing thread cannot see the request identity. A synchronous tool API is not a guarantee that every transport or adapter will invoke the tool on the servlet thread. If an executor or asynchronous pipeline is introduced, verify the handoff: a worker needs the identity from that specific authenticated request, and it must not retain it for the next task. For an application-owned executor, Spring Security's `DelegatingSecurityContextExecutor` can capture and install the submitting request's context around the work. It does not change how a library-owned scheduler runs callbacks. If that path loses the context, establish a supported per-request identity handoff before deploying; never put the principal in a singleton, a model argument, or a session-ID map as a shortcut.

### See It Yourself

In a local profile, turn on tracing for the filter chain. Put breakpoints in `JwtAuthenticationProvider.authenticate`, `AuthorizationFilter.doFilter`, and `CaseReadTool.readCase`. Use a test issuer and compare the authentication type, `sub`, authorities, and thread at the provider and tool breakpoints. Inspect only what you need; do not dump the token.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Start with a token for `support-alice`, intended for `https://support.example.com/mcp` and scoped to `cases:read`. Use a real MCP client with the header set on initialization and subsequent requests. Call `C-104`, then `C-105`. At the tool breakpoint, confirm that the thread is the same servlet thread seen at the provider breakpoint and that the tool sees Alice's `JwtAuthenticationToken`. Require `C-104` to return its summary and `C-105` to return `Case unavailable`. Repeat initialization with a valid token for another audience, then with a correct-audience token missing `cases:read`. The first should stop at authentication and the second at endpoint authorization. Neither should reach the tool breakpoint. If the valid call reaches the tool without its identity, you have found a context handoff problem, not a reason to relax the lookup.

**Key points**
- Startup registers filters, validators, and tool callbacks; requests supply identity.
- `JwtAuthenticationProvider` verifies the token before `AuthorizationFilter` checks the route.
- Tool discovery describes operations; invocation binds arguments and runs the checked method.
- Verify identity at the real callback boundary whenever execution can change threads.

## Plan for Production Failures

One user opening one assistant window is not a useful model of production load. A client may send several calls in quick succession, and Streamable HTTP can hold a response open for server-sent events, or SSE, which are event messages streamed over an HTTP response. Count requests and open streams separately: a client with a low request rate can still hold many resources open.

```mermaid
flowchart TD
    Request["Incoming request"] --> Budget["Edge admission budget"]
    Budget -->|Limit exceeded| Busy["Early rejection"]
    Budget -->|Within limit| Auth["Token and scope checks"]
    Auth -->|Accepted| Protocol["MCP protocol handling"]
    Protocol -->|Case tool call with verified identity and resolved account| Work["Account work budget"]
    Protocol -->|No case tool call or no authorized account| Skip["No case lookup"]
    Auth -->|Denied| Stop["No tool execution"]
    Work -->|Capacity available| Store["Bounded data lookup"]
    Work -->|Capacity exhausted| Busy
```

1. **Incoming request** reaches **Edge admission budget**, which limits incoming traffic and connection use before the application spends effort on it.
2. **Edge admission budget** sends a request over its limit to **Early rejection**. A request within budget proceeds to **Token and scope checks**; fitting within a budget conveys no permission.
3. Requests that fail **Token and scope checks** go to **No tool execution**. Accepted requests reach **MCP protocol handling**. Only a case invocation with a verified caller and a resolved account reaches **Account work budget**; other protocol operations and calls without an authorized account do not perform a case lookup.
4. **Account work budget** admits work to **Bounded data lookup** only when capacity is available. Otherwise it sends the call to **Early rejection** instead of growing an unbounded queue.
5. **Bounded data lookup** uses the verified account and a finite execution budget so a slow data store cannot keep consuming capacity indefinitely.

Set body size, connection, and stream limits at the edge. Set a separate cap on concurrent tool work once the account is known. Size it against the database connections available to this workload, not the number of requests the web server can accept. More waiting tasks do not create more database connections, whether you use platform or virtual threads. Under saturation, prefer a clear rejection to a long queue that keeps work alive after clients have timed out.

Plan for signing-key rotation and issuer failure as separate tests. If requests with an already cached key still work but newly signed tokens fail, inspect key retrieval before changing claims validation. Configure the issuer and verification key source as trusted deployment inputs; never choose a key service from an unverified token. Removing the audience check to clear an incident is not a recovery procedure.

A long-lived stream is admitted at the start of its HTTP request; don't assume token expiry will close it at the exact deadline. If a stream can deliver sensitive events, bound its lifetime, define when clients must reconnect with fresh credentials, and decide how active streams are revoked. Likewise, an MCP session ID identifies a protocol session, not a principal. If the server retains state or buffers events by session, bind that state to the verified identity and check the binding on every request that accesses it.

For a network-facing Streamable HTTP endpoint, validate `Origin` when it is present and reject origins you do not allow. An origin identifies the web site from which a browser request comes. This check helps protect against a browser being induced to reach a server it should not talk to, including through *DNS rebinding*, where a hostname changes to resolve to a different address. It is not a substitute for bearer authentication. Make this an explicit deployment check rather than inferring it from the CSRF exception. Test it through the actual proxy and reject an unapproved origin before protocol handling.

Record decisions, not secrets. A useful tool audit event includes the tool name, an approved subject or account identifier, a request ID, an outcome, and elapsed time. Distinguish an authentication failure, a missing scope, a denied record lookup, and a capacity rejection in internal telemetry. Do not include the bearer token, the case summary, or raw tool arguments by default. Externally, keep the result for an out-of-account ID indistinguishable from a missing ID.

**Key points**
- Bound request size, stream lifetime, concurrent tool work, and data-store time separately.
- Reject excess work early; a larger queue does not create more capacity.
- Treat signing-key rotation, session ownership, and origin validation as things to test.
- Audit decisions without recording credentials or sensitive payloads.

## What MCP Server Security Is NOT

```mermaid
flowchart TD
    Tool["Tool call needs permission"] --> Text["Tool description"]
    Tool --> Network["Private network"]
    Tool --> Session["MCP session ID"]
    Text --> Rules["Enforced authorization"]
    Network --> Rules
    Session --> Rules
```

1. **Tool call needs permission** leads to **Tool description** because descriptions are often the first place developers write a restriction. The arrow to **Enforced authorization** means the description still needs a rule in executable code.
2. **Tool call needs permission** leads to **Private network** because a network boundary reduces reachability. Its arrow to **Enforced authorization** means reachable callers still need verified identities and permissions.
3. **Tool call needs permission** leads to **MCP session ID** because a session lets the server correlate messages. Its arrow to **Enforced authorization** means the server still needs to validate the caller and check access to any session state.

### Not a Restriction in a Tool Description

“Only read cases in your account” helps a well-behaved model select the tool. It does not change what arguments the server will receive. A model can be misled by instructions in retrieved text, and a client can call the tool without a model at all. Keep the description for usability; use the verified identity and query predicate for enforcement.

### Not a Private Network

A private network can reduce the number of systems that can reach the server. It cannot explain which user a shared assistant represents or whether the user owns a case. If every request arrives with a single service credential, the authorization check can see only that service. Use a credential that represents the caller when the operation needs caller-specific rights, or limit the service identity to work it is allowed to do on its own.

### Not an MCP Session ID

An MCP session can correlate requests and carry protocol state. Possession of its ID does not grant access to a case or prove that the current bearer is the caller that initialized the session. Recheck credentials on incoming requests and verify session ownership before exposing retained state. If you don't need retained state, don't add it merely to avoid checking identity on each request.

**Key points**
- Tool descriptions guide clients; code enforces policy.
- Network controls limit reachability; credentials establish identity.
- Session IDs correlate messages; they do not authorize them.

## Putting It All Together

Before rollout, verify that the WebMVC callback sees the request's authentication. The synchronous servlet server runs tools on the request thread, but a change of server type or executor can break that. Then test one read-only tool with two accounts. Use Alice's correct-audience token to initialize, discover `read_case`, and read `C-104`. Then send `C-105` with the same token. This is the most valuable comparison in the rollout: same caller, same endpoint, same scope, different ownership. If both calls return summaries, the endpoint is protected but the data is not.

```mermaid
flowchart TD
    Call["Test MCP tools/call request"] --> Gate["Endpoint gate"]
    Gate -->|Rejected| Http["Assert HTTP failure"]
    Gate -->|Accepted| Tool["Tool verifies callback identity and scope, validates ID, and resolves account"]
    Tool -->|Preconditions pass| Case["Account-scoped lookup"]
    Tool -->|Precondition fails| Mask["Assert case unavailable"]
    Case -->|Owned case found| Data["Assert expected summary"]
    Case -->|Foreign or missing| Mask
```

1. **Test MCP tools/call request** reaches **Endpoint gate** with a specific credential and request, so a test can isolate which policy should make the decision.
2. **Endpoint gate** sends rejected requests to **Assert HTTP failure**. Test a missing token and a wrong-audience token separately from a valid token without the required scope.
3. **Endpoint gate** admits the HTTP request, after which MCP dispatches the call to the tool. The tool checks the callback's authenticated identity and scope, validates the case ID, and resolves the account before performing the account-scoped lookup. If any of those checks fail, it returns `Case unavailable` without looking up the case.
4. **Account-scoped lookup** sends an owned case to **Assert expected summary**. Verify the actual summary, not just an HTTP success status.
5. **Account-scoped lookup** sends foreign and missing IDs to **Assert case unavailable**. Compare the application results to make sure they reveal neither another account's summary nor the existence of its case.

Include a transport-level test with a signed token from a test issuer. Tests that supply a prebuilt authentication object are useful for checking scope rules, but they do not exercise signature validation or audience configuration. Run the real-client test through the same streaming and proxy path you deploy so it also catches dropped authorization headers, missing context in callbacks, or origin checks applied to the wrong route.

For the first release, keep the tool read-only and the response small. Add write operations only when you can state who may perform each change, verify it against the target record, and handle a client retry without repeating the change. A wider tool catalog is not the success criterion. The success criterion is knowing which boundary stops each bad request, and having a test that proves it.

**Key points**
- Test identity, scope, and ownership independently on the real HTTP transport.
- Require the same external result for foreign and nonexistent case IDs.
- Add tools only when you can explain and test their record-level permissions.
