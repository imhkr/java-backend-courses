# AuthenticationManager and Providers

A warehouse application has two places to sign in. Staff signing in at `/staff/login` use a username and password. A scanner calling `/devices/manifest` presents a device ID and a secret. Both use HTTP Basic, which carries a name and secret in the `Authorization` header. The header format is the same; the two credential stores are not.

The first implementation puts both checks in one class. It tries the staff directory first and then the device registry. When the staff directory is slow, scanners wait on a system they don't use. Worse, a rejected staff password still leaves the device check in play. If a name exists in both stores, which store gets to decide whether the caller is who they claim to be?

The fix starts with a decision the application can make before it checks a secret: the request path selects a security filter chain, an ordered set of security components for that path. The staff chain uses the staff directory. The device chain uses the device registry. Neither guesses the caller's credential source from the name in the header.

Inside each chain, Spring passes the credentials to an authentication manager. Authentication means verifying a claimed identity. The manager coordinates the attempt; a provider does the credential check. A successful check gives the request a verified identity. A failed check never becomes permission to try a different credential store unless you configured that route.

**An `AuthenticationManager` accepts an authentication request and returns a verified identity or throws an authentication exception, while an `AuthenticationProvider` implements a credential check the manager can delegate to.**

## Choose Who Can Verify the Credentials

Spring uses the `Authentication` interface for both the input to a check and the result. The input carries a claimed identity and credentials, the evidence offered to prove it. The result carries a principal, the verified identity, and authorities, the permission labels associated with it. A `UsernamePasswordAuthenticationToken` is one implementation of `Authentication`. In this context *token* means a Java object; it does not imply a bearer token or anything signed.

The distinction between input and result is a trust boundary. A request can provide the name `shipper-17`, but it cannot declare itself authenticated or award itself `MANIFEST_READ`. The provider gets to make those decisions. The filter that reads the HTTP header creates an unauthenticated input; the provider creates the authenticated result only after verification.

`ProviderManager` is Spring Security's standard implementation of `AuthenticationManager`. It holds an ordered list of providers and can also have a parent manager. Every provider has a `supports` method that answers whether it handles a particular Java class of `Authentication`. It is not a check of the username, request path, or credential store. Two providers that both support `UsernamePasswordAuthenticationToken` are both candidates when installed in the same manager.

```mermaid
flowchart TD
    Request["Incoming warehouse request"] --> Path["Match the path"]
    Path -->|"Staff path"| Staff["Staff chain"]
    Path -->|"Device path"| Device["Device chain"]
    Path -->|"Other path"| Deny["Deny chain"]
    Staff -->|"Basic input needs authentication"| StaffManager["Staff manager"]
    Device -->|"Basic input needs authentication"| DeviceManager["Device manager"]
    StaffManager --> StaffProvider["Staff password provider"]
    DeviceManager --> DeviceProvider["Device secret provider"]
```

1. An **Incoming warehouse request** enters Spring Security, which proceeds to **Match the path** before a provider sees any credentials.
2. A staff path selects **Staff chain**. If its Basic filter obtains an input that needs authentication, it submits it to **Staff manager**.
3. **Staff manager** delegates to **Staff password provider**, the only provider configured for staff credentials.
4. A device path selects **Device chain**. If its Basic filter obtains an input that needs authentication, it submits it to **Device manager**.
5. **Device manager** delegates to **Device secret provider**, the only provider configured for scanner credentials.
6. An incoming request to any other path selects **Deny chain** and is denied without consulting either credential store.

The same wire format can legitimately reach different verification code. A scanner and a staff member can even have the same name without making provider order a security decision. That separation holds only if you keep the managers separate: neither should have a parent that can authenticate the other chain's inputs.

You don't need a custom provider just because users live in a different database. If the check is still “load an account and compare a password hash,” use `DaoAuthenticationProvider` and supply the right `UserDetailsService`, the interface that loads a user by name. A custom provider is worth considering when the credential or verification rules differ. Here the device registry owns device activation and secret verification, and the app maps that result to a device identity rather than a staff user.

**Key points**
- An `Authentication` input is a claim; a successful result is a verified identity.
- `supports` matches a Java type, not a username or credential store.
- Pick the trust boundary before checking the secret.

## Wire Two Independent Managers

Use `spring-boot-starter-webmvc` and `spring-boot-starter-security` in a Spring Boot application. The examples belong in separate files under the same package, within the application's component scan. The three Java types in this setup give you two protected endpoints; the staff account and device registry are local teaching fixtures, not production account stores.

The device provider implements a small registry. It stores an encoded secret for one active scanner and compares the supplied secret with that encoding. For an unknown ID it still does a password comparison against a dummy hash, then denies the attempt. This avoids an immediate fast exit for unknown IDs; it does not guarantee that the two paths take exactly the same time.

```java
package com.example.warehouse;

import java.util.List;
import java.util.Map;

import org.springframework.security.authentication.AuthenticationProvider;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.crypto.password.PasswordEncoder;

public final class DeviceSecretAuthenticationProvider implements AuthenticationProvider {

    private final PasswordEncoder encoder;
    private final Map<String, String> activeSecretHashes;
    private final String unknownDeviceHash;

    public DeviceSecretAuthenticationProvider(
            PasswordEncoder encoder, Map<String, String> activeSecretHashes) {
        this.encoder = encoder;
        this.activeSecretHashes = Map.copyOf(activeSecretHashes);
        this.unknownDeviceHash = encoder.encode("unused-device-fixture");
    }

    @Override
    public Authentication authenticate(Authentication request) {
        String deviceId = request.getName();
        if (!(request.getCredentials() instanceof String suppliedSecret)) {
            throw new BadCredentialsException("Invalid credentials");
        }

        String storedHash = activeSecretHashes.get(deviceId);
        String hashToCheck = storedHash != null ? storedHash : unknownDeviceHash;
        if (!encoder.matches(suppliedSecret, hashToCheck) || storedHash == null) {
            throw new BadCredentialsException("Invalid credentials");
        }

        return UsernamePasswordAuthenticationToken.authenticated(
                deviceId, null, List.of(new SimpleGrantedAuthority("MANIFEST_READ")));
    }

    @Override
    public boolean supports(Class<?> authenticationType) {
        return UsernamePasswordAuthenticationToken.class.isAssignableFrom(authenticationType);
    }
}
```

The provider never returns the scanner secret in its result. It uses `BadCredentialsException` for a rejected claim, not `null`. In the provider contract, `null` means the provider did not make a decision and the manager should keep looking. The implementation is safe to share across requests: it owns an immutable registry snapshot, and values specific to an attempt stay in local variables.

The configuration gives each chain its own manager. A matcher selects whether an entire chain applies; an authorization rule decides what a caller may do once inside that chain. Keeping both decisions in view prevents an easy misread: `hasAuthority("MANIFEST_READ")` does not tell Spring where to verify the device secret.

```java
package com.example.warehouse;

import java.util.List;
import java.util.Map;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.authentication.dao.DaoAuthenticationProvider;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
public class WarehouseSecurityConfiguration {

    @Bean
    PasswordEncoder warehousePasswordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    UserDetailsService staffUsers(PasswordEncoder encoder) {
        return new InMemoryUserDetailsManager(
                User.withUsername("mira")
                        .password(encoder.encode("local-staff-password"))
                        .authorities("STAFF_LOGIN")
                        .build());
    }

    @Bean
    @Order(1)
    SecurityFilterChain staffChain(
            HttpSecurity http, UserDetailsService staffUsers, PasswordEncoder encoder)
            throws Exception {
        DaoAuthenticationProvider provider = new DaoAuthenticationProvider(staffUsers);
        provider.setPasswordEncoder(encoder);

        return http
                .securityMatcher("/staff/**")
                .authenticationManager(new ProviderManager(List.of(provider))) // Staff only.
                .authorizeHttpRequests(rules -> rules.anyRequest().hasAuthority("STAFF_LOGIN"))
                .sessionManagement(session -> session.sessionCreationPolicy(
                        SessionCreationPolicy.STATELESS))
                .httpBasic(basic -> basic.realmName("warehouse-staff"))
                .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain deviceChain(HttpSecurity http, PasswordEncoder encoder)
            throws Exception {
        var provider = new DeviceSecretAuthenticationProvider(
                encoder, Map.of("shipper-17", encoder.encode("local-device-secret")));

        return http
                .securityMatcher("/devices/**")
                .authenticationManager(new ProviderManager(List.of(provider))) // Devices only.
                .authorizeHttpRequests(rules -> rules.anyRequest().hasAuthority("MANIFEST_READ"))
                .sessionManagement(session -> session.sessionCreationPolicy(
                        SessionCreationPolicy.STATELESS))
                .httpBasic(basic -> basic.realmName("warehouse-devices"))
                .build();
    }

    @Bean
    @Order(3)
    SecurityFilterChain denyUnmatchedChain(HttpSecurity http) throws Exception {
        return http.authorizeHttpRequests(rules -> rules
                .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                .anyRequest().denyAll())
                .build();
    }
}
```

There is no shared authentication manager bean in this example. Each `@Bean` method installs its own manager on the `HttpSecurity` that builds that chain. The last chain denies unmatched incoming requests but permits the container's internal `ERROR` dispatch so the error handler can render the original status. A direct request to `/error` is still denied. The stateless policy keeps the first two chains from using an HTTP session as their identity store, so a successful GET does not sign in the next GET. The realm makes the HTTP Basic challenge's scope visible to the client; it does not select a provider.

The application exposes two reads so you can see the principal supplied to application code. The `/staff/login` name marks the staff sign-in check in this sample; the endpoint is a GET protected by Basic authentication, not a form submission or a session-creation endpoint.

```java
package com.example.warehouse;

import java.security.Principal;
import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class WarehouseController {

    @GetMapping("/staff/login")
    public Map<String, String> staffIdentity(Principal principal) {
        return Map.of("staff", principal.getName());
    }

    @GetMapping("/devices/manifest")
    public Map<String, String> manifest(Principal principal) {
        return Map.of("device", principal.getName(), "manifest", "morning-dispatch");
    }
}
```

```mermaid
flowchart LR
    Config["Chain configuration"] --> Manager["Chain manager"]
    Config --> Rule["Authority rule"]
    Manager --> Check["Credential check"]
    Check --> Identity["Verified identity"]
    Identity --> Rule
    Rule -->|"Allowed"| Controller["Warehouse controller"]
    Rule -->|"Denied"| Response["Denied response"]
```

1. **Chain configuration** supplies both a **Chain manager** and an **Authority rule** when Spring builds the chain.
2. On an authentication attempt, **Chain manager** delegates the **Credential check** to its provider.
3. A successful **Credential check** yields a **Verified identity**. A failed check yields no identity and exits through authentication failure handling instead.
4. The **Authority rule** reads the **Verified identity** and checks for the required permission label.
5. If allowed, **Warehouse controller** receives the principal and serves the endpoint. If denied, Spring sends a **Denied response** without invoking the controller.

With the app listening locally on port 8080, compare the two accepted credential pairs with a valid staff pair sent to the device endpoint. Use these literal secrets only against the local fixture.

```bash
curl -i --user 'mira:local-staff-password' http://localhost:8080/staff/login
curl -i --user 'shipper-17:local-device-secret' http://localhost:8080/devices/manifest
curl -i --user 'mira:local-staff-password' http://localhost:8080/devices/manifest
```

The first two requests return `200`. The third returns `401` with a Basic challenge for `warehouse-devices`: the device provider, not the staff account store, made the decision. This is a stronger check than sending an incorrect password to both endpoints. It proves that a credential valid in one chain does not grant access to the other.

**Key points**
- Set the manager explicitly for each chain that owns a distinct credential store.
- Use `DaoAuthenticationProvider` for ordinary username-and-password checks.
- Use an unmatched-path policy so new URLs aren't left outside security.

## Under the Hood

At startup, `HttpSecurity.build()` produces a `SecurityFilterChain` with a request matcher and an ordered list of filters. The HTTP Basic configuration installs a `BasicAuthenticationFilter` with the manager from that chain's `HttpSecurity`. The app constructs the two `ProviderManager` instances at startup; each keeps its list of providers. The device provider builds its registry map and dummy hash once. Neither manager nor provider needs to be constructed again for each request.

At runtime, the servlet container invokes Spring Security's `FilterChainProxy` through `DelegatingFilterProxy`. `FilterChainProxy` checks the ordered chains and uses the first match, not a combination of all matching chains. The device chain's Basic filter uses `BasicAuthenticationConverter` to turn a Basic header into an unauthenticated `UsernamePasswordAuthenticationToken`. The converter extracts the claimed device ID and secret from the header. It has not verified either one.

```mermaid
sequenceDiagram
    participant Chain as Device chain
    participant Basic as Basic filter
    participant Manager as Provider manager
    participant Device as Device provider
    participant Context as Security context
    Chain->>Basic: Run Basic filter
    Basic->>Manager: Authenticate input
    Manager->>Device: Check supported type
    Device-->>Manager: Type supported
    Manager->>Device: Verify credentials
    Device-->>Manager: Return verified token
    Manager-->>Basic: Return cleaned result
    Basic->>Context: Store verified identity
    Basic->>Chain: Call chain.doFilter(request, response)
```

1. **Device chain** runs **Basic filter** after the chain has been selected. The filter converts the header into an unauthenticated input; the diagram follows a request that needs verification.
2. **Basic filter** calls **Provider manager** with that input, without knowing how device secrets are stored.
3. **Provider manager** asks **Device provider** if it supports the input's runtime class. **Device provider** answers yes for `UsernamePasswordAuthenticationToken`.
4. **Provider manager** calls **Device provider** to verify the credentials. **Device provider** looks up the device ID, compares the secret with the encoded value, and returns a verified token containing the device identity and authority.
5. **Provider manager** returns the cleaned result to **Basic filter**. The device result already has no secret; the manager still applies its default credential-erasure behavior.
6. **Basic filter** stores the verified identity in **Security context**, the object that holds authentication for downstream use, and continues **Device chain**. The later authorization check can now read `MANIFEST_READ`.

Inside `ProviderManager.authenticate`, dispatch is a loop over the provider list. A `supports` result of `false` skips that provider. A `null` authentication result also continues the loop. A non-null result stops the search. The manager can copy request details to a successful result that doesn't already carry them. Those details are extra information about the attempt, separate from the proof of identity.

An ordinary `AuthenticationException`, such as `BadCredentialsException`, is remembered while the search continues. If a later provider succeeds, that success wins. Two important exceptions stop the search immediately: `AccountStatusException`, which covers states such as a disabled account, and `InternalAuthenticationServiceException`, which signals a problem inside the authentication service. A manager with a parent can ask that parent to authenticate if the local providers produced no result and the search did not already terminate. If nothing succeeds, the manager throws the relevant failure it retained, or `ProviderNotFoundException` when nothing could handle the request and no other failure was recorded.

The staff chain exercises the same dispatch loop with a different provider. `DaoAuthenticationProvider` extends `AbstractUserDetailsAuthenticationProvider`. The base class coordinates loading a `UserDetails` record, checking account status, invoking the credential check, and creating the result. The DAO provider obtains the record through `UserDetailsService.loadUserByUsername` when it needs to load the user and uses `PasswordEncoder.matches` to check the supplied password against the stored encoding. The base class also checks whether the credentials have expired before returning a success. This is why changing where you load staff users doesn't require replacing the entire provider.

By default, `ProviderManager` calls `eraseCredentials` on a successful result that implements `CredentialsContainer`, an interface for removing sensitive credential fields. This isn't general-purpose memory wiping. It reduces what the application retains in the result, but it does not wipe the original header, overwrite immutable Java strings, or excuse logging the input. Credential erasure can also affect a principal that implements `CredentialsContainer`; sharing the same mutable principal object between an authentication result and a cache can leave that cache without the password hash needed for a later check.

For a normal synchronous request, the provider check runs on the servlet request thread. The manager does not create worker threads or run providers in parallel. After success, the Basic filter sets the authentication through the configured `SecurityContextHolderStrategy`; the default strategy uses thread-local storage, which associates the context with the current thread. Spring Security clears the thread's context when request processing exits so a reused servlet thread does not carry one caller's identity into the next request. A context being available on the current thread is not the same thing as saving it to an HTTP session.

### See It Yourself

Set these levels in a local profile. Send the three requests from the previous section. Use the chain logs to locate the selected chain and use breakpoints to inspect the provider decision; you don't need to print the Basic header or the credential fields.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.security.authentication.ProviderManager: TRACE
```

Put a breakpoint in `ProviderManager.authenticate` and one in `DeviceSecretAuthenticationProvider.authenticate`. For the valid device request, inspect the provider list, the input's `isAuthenticated()` value, and the returned principal and authorities. For the crossed staff request, observe that the same device provider rejects the input and that `DaoAuthenticationProvider` is not in that manager's list. To trace the handoff, step back into `BasicAuthenticationFilter.doFilterInternal` and watch when the context gets set on success. Inspect the shape of the objects, not their secret values.

**Key points**
- The chain, manager, and provider list are built at startup; each attempt is dispatched at runtime.
- `BadCredentialsException` is not a universal stop signal for provider dispatch.
- Verification runs on the request thread; the manager does not parallelize the checks.
- Credential erasure reduces retention in the result without wiping every copy of a secret.

## Keep Failures Bounded in Production

A provider list is useful when several credential types can arrive at one manager. It becomes dangerous when you use it as a fallback policy across independent identity stores. This version tries both stores for the same token type:

```java
package com.example.warehouse;

import java.util.List;

import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.authentication.dao.DaoAuthenticationProvider;

public final class MixedStoreManagerFactory {

    public ProviderManager create(
            DaoAuthenticationProvider staffProvider,
            DeviceSecretAuthenticationProvider deviceProvider) {
        return new ProviderManager(List.of(staffProvider, deviceProvider)); // Both accept Basic input.
    }
}
```

If the staff provider rejects `shipper-17` with an ordinary bad-credentials exception, the device provider can still authenticate it. The eventual authorization rule might reject the device identity from a staff URL, but that does not fix the authentication boundary: a staff request has already reached the device registry and can produce a device identity. The two explicit managers in `WarehouseSecurityConfiguration` are the fix. Reordering this list can change whether authentication succeeds at all. For example, a disabled staff account can stop the search before the device provider runs; putting the device provider first can let a device with the same name authenticate without consulting the staff provider.

```mermaid
flowchart TD
    Attempt["Basic attempt"] --> Staff["Staff provider"]
    Staff -->|"Bad credentials"| Device["Device provider"]
    Staff -->|"Success"| StaffResult["Staff identity"]
    Staff -->|"Terminal failure"| Stop["Stop search"]
    Device -->|"Success"| DeviceResult["Device identity"]
    Device -->|"Failure"| Failure["Authentication failure"]
```

1. **Basic attempt** enters the mixed manager and reaches **Staff provider**, which supports its input type.
2. If **Staff provider** reports bad credentials, the manager remembers that failure and tries **Device provider**.
3. If **Staff provider** succeeds, the manager returns **Staff identity** without consulting **Device provider**.
4. If **Staff provider** reports a terminal failure such as a disabled account, **Stop search** means no device check is attempted.
5. If **Device provider** succeeds, the caller receives **Device identity**, even though **Staff provider** rejected the claim.
6. If **Device provider** rejects the attempt, the example has no parent or further provider, so the manager ends with **Authentication failure**.

Distinguish a denied secret from an unavailable dependency. A wrong secret merits `BadCredentialsException`. A database outage is not evidence that the caller typed a wrong password. If you replace the fixture registry with a remote store, translate an internal lookup failure to `InternalAuthenticationServiceException` rather than to `null` or bad credentials. That stops provider search and preserves the real cause for server-side diagnostics. It does not, by itself, choose a public `503` response; HTTP failure handling is separate.

Set time limits on remote lookups at the dependency boundary. If a lookup blocks for seconds, its servlet thread cannot do useful work during that wait. If the same request tries a second store afterward, the costs add rather than overlap. An outage can then consume the threads needed to serve unrelated endpoints. Avoid retrying credential rejection, and don't put an unbounded retry around a dependency failure in the sign-in path.

Keep CPU cost in the same budget. Password hashing deliberately makes each comparison expensive, and the unknown-device check also pays that cost. With the stateless Basic setup, a scanner that polls ten times makes ten authentication attempts, even if it sends the same valid credentials each time. Measure verification time and request concurrency before using this fixture design for a high-frequency fleet. If verification dominates capacity, change how proof is presented or how often it must be verified; don't make passwords cheaper to guess just to improve throughput.

Finally, observe the outcomes without storing the evidence. Count successes, rejected claims, and internal failures by chain, and measure verification duration. A label for the chain has a small fixed set of values; a label for every username or device ID can grow as fast as incoming attempts. Don't record passwords, device secrets, or `Authorization` headers. In production, require TLS, which encrypts traffic between peers: Basic encodes the credential pair but does not encrypt it.

**Key points**
- Never use shared provider order as a substitute for selecting a credential store.
- Treat dependency failure differently from invalid credentials.
- Budget request threads, remote latency, and hash work together.
- Track chain-level outcomes without collecting credentials.

## What AuthenticationManager Is NOT

```mermaid
flowchart LR
    HTTP["HTTP filter"] -->|"Submit claim"| Manager["Authentication manager"]
    Manager -->|"Return identity"| HTTP
    HTTP -->|"Set identity"| Context["Security context"]
    Context -->|"Supply authorities"| Access["Authorization check"]
```

1. **HTTP filter** understands the transport and turns the incoming credential fields into a claim for **Authentication manager**.
2. **Authentication manager** verifies the claim through its provider and returns the identity to **HTTP filter** on success.
3. **HTTP filter** places that identity in **Security context** so the remainder of the request can use it.
4. **Security context** supplies the authenticated caller's authorities to **Authorization check**, which decides whether the action is allowed.

### Not an HTTP Filter

`AuthenticationManager.authenticate` takes an `Authentication`, not an HTTP request or response. It doesn't decode a header, send a Basic challenge, or select a chain. You can test it directly by supplying `UsernamePasswordAuthenticationToken.unauthenticated("shipper-17", "local-device-secret")`. You need a request-level test as well to prove that `/devices/manifest` selects the intended manager. A direct manager test cannot catch a wrong path matcher.

### Not a Login Session

A manager returns the verified result to its caller. It does not set `SecurityContextHolder` or remember the identity for the next request. Those are separate actions, taken by web security components according to the application's context and session configuration. If you invoke the manager from application code and discard the return value, do not expect a later controller to see a signed-in principal. In the warehouse app the filter uses the result for the current request, and the stateless policy doesn't turn that success into an HTTP session.

### Not an Authorization Decision

A valid staff password proves who `mira` is. It doesn't prove she may read a scanner's manifest. In this sample, Mira's credentials sent to the device chain fail authentication and yield `401`. By contrast, if the device provider successfully authenticates a device but its result lacks `MANIFEST_READ`, the later authority check denies the already authenticated request with `403`. Testing both outcomes tells you whether you broke identity verification or access policy.

**Key points**
- Filters own transport; managers own authentication dispatch.
- An authentication result does not persist itself.
- Test identity verification separately from permission checks and chain routing.

## Putting It All Together

Review the configuration starting at the HTTP entry point, not at the provider list. For each protected path, be able to name which chain wins, what input type its filter produces, which providers may see that input, and which authority the endpoint requires. If the answer includes “some other provider might accept it,” make that behavior an explicit decision rather than a side effect of registration order.

```mermaid
flowchart TD
    Path["Incoming GET path"] --> Chain["Select chain"]
    Chain -->|"Staff or device"| Basic["Read Basic header"]
    Chain -->|"Other path"| Deny["Deny unmatched request"]
    Basic -->|"Parsed input needs verification"| Check["Verify in one store"]
    Basic -->|"No Basic input"| Authority["Check authority"]
    Basic -->|"Conversion fails"| Unauthorized["401 Unauthorized"]
    Check -->|"Rejected claim"| Unauthorized
    Check -->|"Verified identity"| Authority
    Authority -->|"Required authority present"| Serve["Pass request to MVC"]
    Authority -->|"Denied; unauthenticated"| Unauthorized
    Authority -->|"Denied; authenticated"| Forbidden["403 Forbidden"]
```

1. **Incoming GET path** drives **Select chain**, which uses the first matching security filter chain.
2. For staff or device paths, **Read Basic header** extracts Basic input. If it needs authentication, the chain proceeds to **Verify in one store**. Without Basic input, the request reaches **Check authority** without a provider call.
3. Other incoming paths reach **Deny unmatched request** rather than either credential store.
4. Failed conversion, rejected credentials, or denial of an unauthenticated request leads to **401 Unauthorized**. The `curl` requests shown get a `WWW-Authenticate` challenge with the selected realm. Default Basic handling omits that header for requests marked `X-Requested-With: XMLHttpRequest`.
5. A verified identity still goes to **Check authority**; successful authentication alone does not grant access.
6. If the authority is present, **Pass request to MVC** lets MVC invoke the matching endpoint. If the authenticated caller lacks the authority, the response is **403 Forbidden**.

Test valid credentials in both directions. The shown request sends valid staff credentials to the device path; send valid device credentials to the staff path to test the reverse boundary. Expect `401` in each case, not `403`: a mixed manager could authenticate the wrong identity and leave the authority rule to deny it. Also test an unmatched path. To establish that the other store was never consulted, assert its interactions as well as the response status.

**Key points**
- Select the credential store before verifying the claim.
- Treat a returned identity and an access grant as separate results.
- Test that valid credentials fail at the wrong boundary.
