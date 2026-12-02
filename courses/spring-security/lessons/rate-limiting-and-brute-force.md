# Rate Limiting and Brute Force

At 9:02 a.m., the support team starts getting calls from customers who cannot sign in. The login endpoint still works, but attempts that normally finish quickly now sit in a queue. Most of them end with the same answer: the password was wrong.

Each guess costs the caller very little. Your application, by contrast, looks up a user and runs a password hash comparison designed to be expensive. The caller can send another guess before your server finishes the first one.

You add a counter to one application instance. It helps at first. Then you find that every replica has its own counter, and that blocking one source address either misses traffic from thousands of other addresses or locks out an entire office sharing one address.

The next design changes the order of work. A trusted edge rejects floods, and the login endpoint checks shared attempt budgets before it calls the password verifier. When a budget runs out, the endpoint answers cheaply without running another password comparison.

**Rate limiting is an admission rule that caps how many operations a caller or workload can start during a defined period.**

## Decide What Gets a Budget

A brute-force attack tries many candidate passwords against an account. Password spraying tries a small set of passwords across many accounts. Credential stuffing tries username and password pairs obtained from another service. All three put traffic through the same login endpoint, but they do not produce the same pattern.

For example, a source-address limit can catch one caller guessing against one account. It misses a distributed attack in which each source sends only two requests. An account limit catches many sources targeting one account, but it misses a spray that sends one request per account. A limit on the entire login route is the backstop: it protects the service even when traffic fits under both narrower limits.

For a password-login endpoint, give each limit a job:

- **Route budget:** Cap how many password checks the service can admit across all replicas.
- **Source budget:** Limit how many attempts from one network source can reach password verification. Source-denied requests still spend route slots, so the edge helps protect the route budget itself.
- **Account budget:** Stop repeated attempts against one submitted login name, including attempts spread across sources.

Each budget is a maximum count over time. The example uses a **fixed window**: the first charge starts that counter's timer. A request spends one slot in each budget check it reaches and passes. A failed check does not charge its own counter or undo charges from earlier checks. For teaching, use 120 attempts per minute for the route, 20 per minute per source, and 5 per minute per account. These numbers make the behavior easy to observe; they do not describe the capacity of any particular server.

```mermaid
flowchart TD
    Request["Password login request that reaches the gate"] --> Route{"Route budget available?"}
    Route -->|Yes: charge route| Source{"Source budget available?"}
    Source -->|Yes: charge source| Account{"Account budget available?"}
    Account -->|Yes: charge account| Verify["Verify password"]
    Route -->|No| Reject["Return 429"]
    Source -->|No| Reject
    Account -->|No| Reject
```

1. The **Password login request** arrives with a submitted login name and password. No user lookup is needed to decide whether it may proceed.
2. **Route budget available?** checks the shared cap first. If it is exhausted, the application takes the **Return 429** path without creating source or account counters.
3. **Source budget available?** checks the caller's network source. A denied source takes the same **Return 429** path without reaching the account check.
4. **Account budget available?** checks the normalized login name. A denied account also takes the **Return 429** path, whether or not that name exists.
5. **Verify password** runs only when all three checks pass. **Return 429** means *Too Many Requests*; the client receives a retry delay but is not told which budget ran out.

A pre-verification budget must count successful attempts too. At the point where you need to decide whether to spend CPU, you do not know the outcome. A counter that only records failures can still be useful for alerts or additional verification, but recording a failure after the comparison did not protect the server from doing that comparison.

A source address is a network signal, not a person. A single address can represent hundreds of people behind a corporate gateway. Conversely, a single caller can use many addresses. The example reads the servlet request's peer address. That only represents an end user when the application receives the connection directly or the deployment has a correctly configured trusted forwarding boundary.

**Key points**
- Use route, source, and account budgets to cover different traffic patterns.
- Decide whether to admit an attempt before looking up a user or comparing a password.
- Count attempts against submitted names, not just against existing accounts.

## Build a Shared Login Gate

The example is a Spring MVC browser endpoint. It accepts a form submission at `POST /login`, uses Spring Security's form-login filter for authentication, and adds a filter immediately before it. A filter is a component that can either pass a servlet request to the next component or write the response itself.

Keep the limiter out of a controller for this route. Spring Security consumes `POST /login` in its own filter, so a controller mapped to that path is not the right place to enforce the budget.

Here is the tempting first implementation. Its maximum looks clear, and the increment is safe when two requests on the same instance arrive together.

```java
package com.example.login;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

public final class LocalLoginCounter {
    private final ConcurrentHashMap<String, AtomicInteger> attempts =
            new ConcurrentHashMap<>();

    public boolean allow(String account) {
        return attempts.computeIfAbsent(account, ignored -> new AtomicInteger())
                .incrementAndGet() <= 5; // One JVM, with no expiry.
    }
}
```

The counter has no time window. It admits the first five attempts for a name, then rejects subsequent calls until the counter is reset or wraps around. On overflow, the count becomes negative and the comparison admits calls again. Restarting clears every counter; running five replicas gives a caller up to five independent allowances. The map also retains every submitted name. Adding local expiry fixes the lifetime, but it does not make the budget shared.

### Store the Counters in Redis

Use `spring-boot-starter-webmvc`, `spring-boot-starter-security`, and `spring-boot-starter-data-redis`. With an ordinary standalone Redis connection, the application can use the `StringRedisTemplate` that Spring Boot auto-configures. It is a concrete Spring Data Redis class specialized for string keys and values. The standalone configuration here keeps the three counters on one Redis server; cluster placement is a separate decision.

For local development, configure the connection in `application.yml`:

```yaml
spring:
  data:
    redis:
      host: localhost
      port: 6379
```

The route, source, and account counters are three Redis keys. A key's **time to live**, or TTL, is how long it will exist before expiry. The code requests one Lua script execution per eligible request so Redis can check, increment, and set expiry without another command interleaving. Spring Data Redis tries `EVALSHA` with the script digest, keys, and arguments, and falls back to `EVAL` with the source if Redis does not have the script cached. Use this class instead of `LocalLoginCounter`:

```java
package com.example.login;

import java.time.Duration;
import java.util.List;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;

public final class RedisLoginBudget {
    private static final long WINDOW_MILLIS = Duration.ofMinutes(1).toMillis();

    private static final DefaultRedisScript<Long> CHECK = new DefaultRedisScript<>("""
            for index = 1, #KEYS do
                local current = redis.call('GET', KEYS[index])
                if current and tonumber(current) >= tonumber(ARGV[index]) then
                    local remaining = redis.call('PTTL', KEYS[index])
                    return math.max(1, remaining)
                end
                local updated = redis.call('INCR', KEYS[index])
                if updated == 1 then
                    redis.call('PEXPIRE', KEYS[index], ARGV[4])
                end
            end
            return 0
            """, Long.class);

    private final StringRedisTemplate redis;

    public RedisLoginBudget(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public long retryAfterMillis(String source, String account) {
        Long result = redis.execute(
                CHECK,
                List.of(
                        "login-budget:v1:{password}:route",
                        "login-budget:v1:{password}:source:" + source,
                        "login-budget:v1:{password}:account:" + account),
                "120", "20", "5", Long.toString(WINDOW_MILLIS));
        if (result == null) {
            throw new IllegalStateException("Login budget returned no decision");
        }
        return result;
    }
}
```

The order in the list is part of the policy. A source denial still spends one route slot; an account denial still spends one route slot and one source slot. A route denial spends no source or account slots. No denied check increments its own counter or extends its own timer. Repeated denials do not extend the current account window. Continued traffic can still spend the allowance again after each reset. This design deliberately counts some denied traffic against broader budgets; the edge should stop obvious floods before they consume those slots.

`PTTL` reports remaining time in milliseconds. Zero from the script means admission; a positive value means denial and is the first exhausted counter's `PTTL` result clamped to at least one millisecond. These keys belong exclusively to this script. An existing counter without expiry violates that assumption: the one-millisecond floor still denies the request, but it does not repair the key. Investigate any such key rather than treating the returned delay as proof it will expire.

```mermaid
flowchart LR
    Form["POST /login form"] -->|CSRF passes| Gate["LoginBudgetFilter"]
    Gate -->|Source address and normalized name| Redis["RedisLoginBudget"]
    Redis --> Decision{"Budget result?"}
    Decision -->|Zero: continue chain| Login["Form login filter"]
    Decision -->|Positive: gate writes| Busy["429 with Retry-After"]
    Decision -->|Unavailable: gate writes| Unavailable["503 unavailable"]
```

1. The **POST /login form** reaches **LoginBudgetFilter** after CSRF validation and before the password-processing filter.
2. **LoginBudgetFilter** normalizes the submitted name and passes it with the source address to **RedisLoginBudget**, which constructs the Redis keys.
3. **RedisLoginBudget** requests the shared check and returns a numeric decision. If it throws because the decision is unavailable, **LoginBudgetFilter** writes **503 unavailable**.
4. A zero delay passes the request to **Form login filter**. This is permission to check the password, not a claim that the password is correct.
5. A positive delay produces **429 with Retry-After**. The filter writes the response without continuing the chain.

### Put the Gate Before Password Verification

The example accepts only lowercase ASCII login names of at most 64 characters after normalization. The filter passes the same normalized name to the login filter that it used as the counter key. That matters: if authentication treats `MAYA` and `maya` as one user but your limiter does not, you have created separate budgets for the same account. The sample falls back to `!invalid` for malformed names; that value cannot name an account under this policy.

```java
package com.example.login;

import java.io.IOException;
import java.util.Locale;
import java.util.regex.Pattern;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;

import org.springframework.dao.DataAccessException;
import org.springframework.security.web.util.matcher.RequestMatcher;
import org.springframework.web.filter.OncePerRequestFilter;

public final class LoginBudgetFilter extends OncePerRequestFilter {
    private static final Pattern LOGIN_NAME = Pattern.compile("[a-z0-9._-]{1,64}");

    private final RequestMatcher loginPost;
    private final RedisLoginBudget budget;

    public LoginBudgetFilter(RequestMatcher loginPost, RedisLoginBudget budget) {
        this.loginPost = loginPost;
        this.budget = budget;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !loginPost.matches(request);
    }

    @Override
    protected void doFilterInternal(
            HttpServletRequest request,
            HttpServletResponse response,
            FilterChain chain) throws ServletException, IOException {
        String account = normalize(request.getParameter("username"));
        long retryMillis;
        try {
            retryMillis = budget.retryAfterMillis(request.getRemoteAddr(), account);
        } catch (DataAccessException | IllegalStateException unavailable) {
            write(response, HttpServletResponse.SC_SERVICE_UNAVAILABLE,
                    "Sign-in is temporarily unavailable.");
            return;
        }

        if (retryMillis > 0) {
            response.setHeader("Retry-After", Long.toString(Math.ceilDiv(retryMillis, 1_000)));
            write(response, 429, "Too many sign-in attempts. Try again later.");
            return; // Do not reach the password verifier.
        }

        HttpServletRequest normalized = new HttpServletRequestWrapper(request) {
            @Override
            public String getParameter(String name) {
                return "username".equals(name) ? account : super.getParameter(name);
            }
        };
        chain.doFilter(normalized, response);
    }

    private static String normalize(String submittedName) {
        if (submittedName == null) {
            return "!invalid";
        }
        String account = submittedName.strip().toLowerCase(Locale.ROOT);
        return LOGIN_NAME.matcher(account).matches() ? account : "!invalid";
    }

    private static void write(HttpServletResponse response, int status, String message)
            throws IOException {
        response.setStatus(status);
        response.setHeader("Cache-Control", "no-store");
        response.setContentType("text/plain;charset=UTF-8");
        response.getWriter().println(message);
    }
}
```

The wrapper changes only the single-value `username` lookup used by the form-login filter. It does not rewrite the form body, the full parameter map, or the password. Use this example for the built-in form-login endpoint, not as a general-purpose form normalizer. Set reasonable request-size limits at the edge, because the container must still parse the submitted form before this filter can key it by account.

Wire the filter only into the security chain. As written, it is not a Spring `Filter` bean that Boot could also register in the servlet container. This configuration uses Spring Security's generated login page and assumes a separate `UserDetailsService` for loading users and a `PasswordEncoder` compatible with their stored hashes.

```java
package com.example.login;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.UsernamePasswordAuthenticationFilter;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;

@Configuration(proxyBeanMethods = false)
public class LoginSecurityConfiguration {
    @Bean
    SecurityFilterChain securityFilterChain(HttpSecurity http, StringRedisTemplate redis) {
        var loginPost = PathPatternRequestMatcher.withDefaults()
                .matcher(HttpMethod.POST, "/login");
        var loginBudget = new LoginBudgetFilter(loginPost, new RedisLoginBudget(redis));

        http.authorizeHttpRequests(rules -> rules
                        .requestMatchers("/login").permitAll()
                        .anyRequest().authenticated())
                .formLogin(Customizer.withDefaults())
                .addFilterBefore(loginBudget, UsernamePasswordAuthenticationFilter.class);
        return http.build();
    }
}
```

Form login still uses its default CSRF protection, which checks that the browser submission carries a valid token. `permitAll()` makes the login page available to unauthenticated users; it does not turn off CSRF checks. If you change the form processing path or servlet mapping, keep the budget matcher aligned with it. An authentication path that the matcher misses has no application-level budget.

**Key points**
- Redis shares the decision across replicas; a process-local counter does not.
- Update each counter and its expiry in the same script execution.
- Normalize the account key the same way the password provider identifies the account.
- Register the gate in the security chain immediately before password authentication.

## Under the Hood

The line that establishes the ordering is `addFilterBefore(loginBudget, UsernamePasswordAuthenticationFilter.class)`. It does not call either filter during startup. It gives `HttpSecurity` an ordering instruction: when it builds the chain, put this instance before the position assigned to form-login authentication.

At startup, `http.build()` produces a `SecurityFilterChain` containing an ordered list of servlet filters. The application's servlet container invokes Spring Security through `DelegatingFilterProxy`, which delegates to `FilterChainProxy`. `FilterChainProxy` selects the first matching security chain for each request. Registration in one chain does not cause the filter to run in another. This distinction matters if the application later splits browser and API security into separate chains.

The script text and its `DefaultRedisScript` object are also constructed before a login arrives. That is not the same as executing the script or creating counters at startup. The counters are created lazily by the first request that reaches each check.

```mermaid
sequenceDiagram
    participant Filters as Security filters
    participant Gate as Login gate
    participant Budget as RedisLoginBudget
    participant Store as Redis
    participant Form as Form login
    participant Manager as AuthenticationManager (ProviderManager)
    participant Provider as Password provider (DaoAuthenticationProvider)
    Filters->>Gate: Continue matching login POST after CSRF check
    Gate->>Budget: Check source address and normalized name
    Budget->>Store: Request script execution via StringRedisTemplate
    alt Decision unavailable
        Note over Budget,Store: Redis error, timeout, or missing result
        Budget-->>Gate: Throw an exception
        Note over Gate: Write 503 and stop
    else Decision available
        Store-->>Budget: Return delay in milliseconds
        Budget-->>Gate: Return delay in milliseconds
        alt Delay is positive
            Note over Gate: Write 429 with Retry-After and stop
        else Delay is zero
            Gate->>Form: Continue chain with wrapped request
            Form->>Manager: Authenticate token carrying username and password
            Manager->>Provider: Delegate authentication
            Provider-->>Manager: Return authenticated result or throw authentication exception
            Manager-->>Form: Return authenticated result or throw authentication exception
            Note over Form: Apply success or failure handling
        end
    end
```

1. **Security filters** selects the chain, runs earlier filters, and passes the login POST to **Login gate**. For a browser form, the default `CsrfFilter` is earlier in this chain. A rejected CSRF submission does not reach the gate.
2. **Login gate** matches the method and path, reads the source address, and normalizes the submitted name. It calls **RedisLoginBudget**, which constructs the keys and uses `StringRedisTemplate.execute` to request script execution in **Redis** with those keys and the limit and expiry arguments.
3. **Redis** checks each reached counter in order. Redis serializes script execution with respect to other commands, so another caller cannot slip between the `INCR` that creates a counter and the `PEXPIRE` that attaches its timer. **Redis** returns the first exhausted counter's delay, or zero.
4. If the delay is positive, **Login gate** writes `429` and returns to **Security filters** without calling the rest of the chain. **Form login** and **Password provider** do no password work for that request.
5. If the delay is zero, **Login gate** passes the wrapped request to **Form login**, the `UsernamePasswordAuthenticationFilter`. It reads the username and password and creates an unauthenticated `UsernamePasswordAuthenticationToken`, an object carrying the credentials for an authentication attempt.
6. **Form login** calls an `AuthenticationManager`. In the usual username/password setup, the manager is `ProviderManager`, which delegates to a compatible provider. Here **Password provider** is `DaoAuthenticationProvider`: it uses the configured `UserDetailsService` and verifies the submitted password with `PasswordEncoder.matches`.
7. **Password provider** returns an authenticated result or reports a failure through an authentication exception. **Form login** applies that outcome through the appropriate handler. With default form-login handling, a bad password redirects to `/login?error`; a successful login establishes the authenticated security context and follows the configured success behavior.

Every step on the Java side happens synchronously on the request's servlet thread in this example. The Redis client may handle networking on its own threads, but the servlet thread waits for the numeric decision. Once admitted, that same request can go on to wait for a user lookup and spend CPU on password verification. No thread waits for a depleted counter's TTL to expire: the gate returns `429` instead. That choice matters under load, when waiting requests would otherwise occupy the same workers that legitimate logins need.

Redis holds strings containing integer counts, plus expiry information on the keys. The application does not hold counters for every name and does not schedule a cleanup job. Redis script isolation guarantees that another command cannot observe the counter between creation and expiry assignment. It is not a general rollback guarantee: if a later operation errors, earlier writes in that script need not be undone. Treat a script error as an unavailable decision, not as an admission.

### See It Yourself

In a development environment, put breakpoints in `LoginBudgetFilter.doFilterInternal` and `UsernamePasswordAuthenticationFilter.attemptAuthentication`. Open `/login` in a browser so the generated form supplies the CSRF token. Starting with fresh counters, submit five wrong passwords for `maya` and then submit a sixth attempt before the same account window expires. Use valid CSRF tokens and keep the route and source budgets available. The first five should reach the form-login breakpoint; the sixth should stop at the gate with `429`. Resume promptly at breakpoints so the Redis window does not expire mid-test. Use the browser's network panel to inspect the POST response rather than just the page after a redirect.

On your local Redis server, inspect the counter and its timer:

```bash
redis-cli GET 'login-budget:v1:{password}:account:maya'
redis-cli PTTL 'login-budget:v1:{password}:account:maya'
```

The counter should still be `5` after the denied submission if the key has not expired. The timer keeps counting down; the denied submission does not refresh it. Once the key expires, the next eligible request can reach the password filter again.

**Key points**
- Startup builds the ordered filter list; requests execute the budget and authentication logic.
- CSRF rejection precedes this gate, and password verification follows it.
- A denied request ends the chain without holding a thread until the window resets.
- Redis isolates script execution from other commands; it does not roll back arbitrary script errors.

## Plan for Traffic and Failure

The route budget caps admissions over a minute, not admissions at once. An empty budget can allow its entire quota through in a burst. A fixed window also allows requests near the end of one window followed by more just after expiry. If a server can handle 10 password comparisons at once, a cap of 120 per minute does not prevent 20 from starting together.

**Concurrency** is the number of operations in progress at the same time. Protect a scarce password-verification pool with a separate concurrency cap that rejects quickly when full. If your priority is to smooth arrivals rather than count them in distinct windows, use a **token bucket**: a bounded pool of permits refilled over time. Neither change removes the need to measure the cost of a password comparison on your deployment.

```mermaid
flowchart TD
    Traffic["Password-login POST"] --> Edge{"Edge accepts request?"}
    Edge -->|No| EdgeReject["Reject at edge"]
    Edge -->|Yes| Csrf{"CSRF token valid?"}
    Csrf -->|No| Forbidden["403 CSRF rejection"]
    Csrf -->|Yes| Budget{"Shared budget decision?"}
    Budget -->|Exhausted| Limited["429 budget exhausted"]
    Budget -->|Unavailable| Outage["503 unavailable"]
    Budget -->|Admitted| Capacity{"Verification slot free?"}
    Capacity -->|No| Busy["503 verifier busy"]
    Capacity -->|Yes| Work["Check password"]
```

1. A **Password-login POST** reaches **Edge accepts request?**, the front proxy or gateway that receives requests before the application. It can reject excessive request rates or oversized bodies as **Reject at edge**, without making a Redis call.
2. In the sample, an edge-admitted POST to the login route must also pass CSRF validation before reaching **Shared budget decision?**. An exhausted budget returns **429 budget exhausted**. If the decision store is unavailable, the gate returns **503 unavailable** rather than pretending the caller exceeded a limit.
3. An admitted request can still face **Verification slot free?**, an additional production control not implemented in the sample. A deployment using a rejecting concurrency cap can return **503 verifier busy** when the verifier is saturated.
4. Only a request with an available slot reaches **Check password**. Release the slot when verification finishes, including when a lookup or comparison fails.

### Establish Where the Source Address Comes From

The wrong way is to accept the first value of `X-Forwarded-For` on an endpoint reachable directly from the internet. That header is a list of claimed forwarding addresses. If callers can supply it without a trusted proxy overriding or validating it, they can choose a different counter on each request.

Using `request.getRemoteAddr()` is correct for direct connections. Behind a proxy, establish the client address at the proxy you control, discard untrusted forwarding values at the public boundary, and prevent direct access to the application. Configure how that trusted address reaches the application and verify it with a real proxied request. Otherwise you may quietly give every customer the same source budget because all requests appear to come from the proxy.

### Choose How Redis Failure Affects Login

This example fails closed: without a shared budget decision, password login stops with `503 Service Unavailable`. That preserves the password-verification capacity boundary but makes Redis part of the login availability path. Keep Redis command waits bounded so an outage does not tie up the servlet workers you are trying to protect. Avoid retries in the request path: if the result was lost after the script ran, sending it again can spend a second slot.

A service that must keep admitting some logins during a Redis outage can choose a small, expiring local fallback. The cost is deliberate inconsistency: the available allowance can grow with replica count, and a caller that reaches multiple replicas may get more chances. Do not silently turn a Redis failure into unlimited admission. Record every transition into fallback and test it with more than one instance.

Persistence, failover, and eviction also shape the limit. A failover that loses recent counter writes can restore allowance early. Evicting a live counter under memory pressure starts its window over. The `{password}` portion of each key is a Redis Cluster hash tag that places these keys in one slot if deployed on a cluster. That keeps a multi-key script on one shard but does not distribute the workload. Measure before making that shard your only line of defence.

### Make Denials Safe to Operate

Hard account budgets have a cost: someone who knows a customer's login name can temporarily spend that customer's allowance. Favor short windows and provide a separately protected recovery or additional-verification route when appropriate. Do not return a different rejection message for a nonexistent user, and do not announce which budget rejected the request.

Track admissions, denials, limiter errors, Redis latency, and password-verification saturation. A metric label is a dimension attached to a measurement. Use a small fixed set of labels such as outcome or rejection scope; do not put user names or source addresses in labels. Raw names and addresses also appear in the demonstration Redis keys. In a deployment where those identifiers are sensitive, use a keyed digest, a stable representation produced with a secret, and treat key rotation as a change that can reset counters. Never record submitted passwords.

**Key points**
- A request-rate budget does not enforce a concurrency cap.
- Establish source identity at a trusted network boundary.
- Make Redis timeouts, fallback, and failure responses explicit.
- Keep account denials short and monitor whether they affect legitimate users.

## What Rate Limiting Is NOT

```mermaid
flowchart LR
    Limit["Rate limiting"] --> Attempts["Caps attempt volume"]
    Auth["Authentication"] --> Identity["Checks identity evidence"]
    Evidence["Monitoring"] --> Signals["Shows suspicious patterns"]
    Recovery["Account recovery"] --> Access["Restores legitimate access"]
```

1. **Rate limiting** leads to **Caps attempt volume**: it limits how much login work the application admits, regardless of whether a submitted password would be right.
2. **Authentication** leads to **Checks identity evidence**: the password verifier or another authenticator decides whether the caller supplies acceptable proof.
3. **Monitoring** leads to **Shows suspicious patterns**: observations across attempts and time can reveal activity that fits under any single limit.
4. **Account recovery** leads to **Restores legitimate access**: a separately protected process helps a real user regain access without clearing limits on demand.

### Not Proof That a Login Is Safe

A caller with one correct stolen password may succeed on the first attempt. A rate check cannot tell whether the caller should know that password. Where the risk calls for it, require an additional form of proof, such as a passkey or a second factor. Rate limiting controls the volume of verification work; it does not strengthen the evidence presented in one admitted request.

### Not a Permanent Account Lock

An account budget is a temporary restriction on starting attempts. It does not change an account's enabled state in the user database. Writing `locked = true` after five failures gives an unauthenticated caller a way to impose a persistent state change on someone else's account. Use an expiring counter for routine throttling and reserve durable locks for an explicit policy with a recovery path.

### Not a Substitute for Detecting Slow Abuse

A caller can stay under each threshold and still submit many credentials over days. Observe patterns over longer periods, such as an unusual spread of submitted accounts or suspicious successful logins after a series of failures. These signals support investigation or additional verification. A short-window limiter should not claim to detect an attack just because it admits or rejects one request.

**Key points**
- An admitted attempt can still use a stolen credential.
- Temporary throttling should not silently change durable account state.
- Monitoring can find abuse that never exceeds a short-window budget.

## Putting It All Together

Start with one browser login route and one shared decision point. Verify the allowed path and the denied path before tuning the numbers. The most important check is not that the client saw `429`; it is that the rejected request never reached password verification. Instrument that boundary so you can still verify the behavior after the code changes.

```mermaid
flowchart LR
    Path["Confirm real login route"] --> Order["Check filter order"]
    Order --> Shared["Test two replicas"]
    Shared --> Failure["Test Redis outage"]
    Failure --> Tune["Tune from measurements"]
```

1. **Confirm real login route** means submitting the same method, path, form fields, and valid CSRF token as the browser. Also inventory any other password endpoints; the example does not limit them automatically.
2. **Check filter order** means observing admitted requests reach the password filter and exhausted requests return without doing so. Confirm malformed and nonexistent names do not expose account existence through a special rate-limit response.
3. **Test two replicas** means alternating requests across processes connected to the same Redis server. Use a valid form and session for each request. Five total attempts for one name should exhaust its fresh account budget, not five attempts per replica. Repeat with different accounts to exercise the source budget and with multiple sources to exercise the route budget.
4. **Test Redis outage** means making the decision store unavailable in a test environment and checking for `503` without a password lookup. Restore the store and verify that login can resume. Also test expiry, concurrent submissions, and behavior near a window boundary.
5. **Tune from measurements** means choosing limits from measured password-verification cost, supported traffic, shared-source behavior, and an acceptable denial rate for legitimate users. Check both average throughput and the bursts that can reach the verifier.

Keep browser retry behavior simple. `Retry-After` is an advisory delay in whole seconds, rounded up here so a client does not retry prematurely because of truncation. It describes the first exhausted counter, not a reservation: other callers may consume the next slots, or another budget may still be unavailable. Show the delay to the user rather than replaying their password automatically.

The design succeeds when rejected work is cheap, admitted work remains within capacity, and users can recover from a short period of contention. If you can explain which counter made the decision, which component returned the response, and why the password verifier did or did not run, you have a login control you can operate under load.

**Key points**
- Prove rejection happens before password verification, not just that `429` appears.
- Verify shared limits across processes, including expiry and decision-store failure.
- Tune budgets and concurrency from measured capacity and legitimate traffic.
