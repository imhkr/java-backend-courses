# CSRF

A customer signs in to a billing portal on Monday morning. The browser keeps a session cookie, a small value that lets the portal recognize later requests as coming from the same signed-in customer. The customer opens the profile page, checks the invoice email address, and leaves the tab open.

The portal changes that address through `POST /settings/email`. Its rule is simple: only a signed-in customer may use the endpoint. That rule tells the portal whose account to update, but it does not tell the portal where the request came from.

Now suppose another page causes the customer's browser to submit a request to the portal. If the cookie's rules allow the browser to attach it, the portal sees a signed-in customer. The other page does not need to read the response. A successful write is enough.

After the fix, the portal puts a second value in its own form. The browser still sends the session cookie automatically, but the form must explicitly submit that second value. A request with the cookie alone no longer reaches the code that changes the address.

**Cross-site request forgery (CSRF) is an attack in which another site causes a browser to send an unwanted request using credentials the browser attaches automatically.**

## Why Signing In Is Not Enough

The browser helps you stay signed in by attaching eligible cookies to requests. Credentials sent this way are called *ambient credentials*: the page initiating a request does not have to know their values. Cookies are the common case, but an application must also consider browser-managed credentials such as cached HTTP Basic credentials if it accepts them.

The billing portal needs to answer two different questions. Authentication asks, “Which account does this credential identify?” CSRF protection asks, “Did the request include a value that another site cannot normally obtain or predict?” The answer to the second question is not proof that a human approved the change. It is evidence that the request came from a client able to obtain the portal's CSRF token.

A *CSRF token* is an unpredictable value that the server expects on a protected request. A server-rendered form carries it in a hidden field; a scripted client can send it in a request header. The browser does not add that field or header just because it has the session cookie. The token must come from somewhere the application deliberately exposes to its own client.

```mermaid
flowchart LR
    Portal["Portal form"] --> Complete["Cookie and CSRF token"]
    Other["Other page"] --> Cookie["Eligible cookie only"]
    Complete --> Check["Token check"]
    Cookie --> Check
    Check -->|"Matches"| Action["Email change"]
    Check -->|"Missing or wrong"| Denied["403 Forbidden"]
```
1. The **Portal form** supplies the **Cookie and CSRF token**: the browser selects the cookie, and the form supplies the token.
2. The **Other page** may cause a request with an **Eligible cookie only**. This branch assumes the browser's cookie rules permit sending it; it does not assume the other page can read it.
3. Both requests reach the **Token check**, which compares the submitted value with the expected value for that browser session.
4. **Matches** means the request can proceed to the **Email change**, provided the remaining security checks and application validation also pass.
5. **Missing or wrong** produces **403 Forbidden** in the configuration used here. The application does not perform the write.

HTTP calls an operation *safe* when the client is not asking the server to change application state. A `GET` that reads the email preference is safe. A `GET` that changes the address is not safe, regardless of what its URL says. Spring Security's default CSRF check skips `GET`, `HEAD`, `TRACE`, and `OPTIONS`. That decision is useful only if your application honors the semantics of those methods.

There are two deliberate costs. Serving a form needs access to a token, and submitting it now depends on the session that supplied it. Those costs buy something precise: the browser's willingness to send a cookie is no longer enough to authorize a write.

**Key points**
- Authentication identifies the account; CSRF protection checks for an explicitly submitted token.
- An unwanted write can succeed even when the initiating page cannot read the response.
- Use `GET` to read state, not to change it.

## Keep the Browser Flow Protected

A `SecurityFilterChain` is Spring Security's ordered set of checks for requests that match that chain. For this portal, use the MVC, Security, and Thymeleaf starters: `spring-boot-starter-webmvc`, `spring-boot-starter-security`, and `spring-boot-starter-thymeleaf`. Thymeleaf is the template engine that turns the form template into HTML.

A tempting fix for an unexpected `403` is to remove the check. The following is the wrong alternative. It is intentionally **not** a configuration class to register in the application. If you use the chain it builds, a signed-in request can reach the write without a CSRF token.

```java
package com.example.billing;

import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.web.SecurityFilterChain;

public final class UnsafeBrowserSecurity {

    public SecurityFilterChain build(HttpSecurity http) throws Exception {
        http
            .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
            .formLogin(login -> login.defaultSuccessUrl("/settings/email"))
            .csrf(AbstractHttpConfigurer::disable); // Removes the check from the browser chain.
        return http.build();
    }
}
```

Keep the check and fix the form instead. In this application, `formLogin` configures a browser sign-in flow backed by a session. The explicit `csrf` line uses the default settings; omitting that line has the same effect because CSRF protection is enabled by default in a servlet security chain.

```java
package com.example.billing;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class BrowserSecurity {

    @Bean
    SecurityFilterChain browserChain(HttpSecurity http) throws Exception {
        http
            .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
            .formLogin(login -> login.defaultSuccessUrl("/settings/email"))
            .csrf(Customizer.withDefaults()); // Keep the session-backed token check.
        return http.build();
    }
}
```

Separate the read and write in the controller. `Principal` identifies the signed-in caller; the controller uses its name as the account key instead of trusting an account name submitted by the form. To demonstrate the write, the sample stores addresses in a thread-safe map in the controller. That map loses its contents on restart and is not shared between instances; a real portal would use a durable store and validate the address.

```java
package com.example.billing;

import java.security.Principal;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;

@Controller
public class EmailSettingsController {

    private final ConcurrentMap<String, String> addresses = new ConcurrentHashMap<>();

    @GetMapping("/settings/email")
    String show(Principal principal, Model model) {
        model.addAttribute("email", addresses.getOrDefault(principal.getName(), ""));
        return "email-settings";
    }

    @PostMapping("/settings/email")
    String update(@RequestParam("email") String email, Principal principal) {
        addresses.put(principal.getName(), email);
        return "redirect:/settings/email";
    }
}
```

Place the template in `src/main/resources/templates/email-settings.html`. Here, `th:action` is a Thymeleaf processor for the form action. In the Spring MVC integration it also lets Spring Security contribute the hidden token field to this `POST` form. A plain static form with only `action="/settings/email"` does not get that treatment.

```html
<!doctype html>
<html lang="en" xmlns:th="http://www.thymeleaf.org">
<head>
    <meta charset="utf-8">
    <title>Invoice email</title>
</head>
<body>
    <form method="post" th:action="@{/settings/email}">
        <label for="email">Invoice email</label>
        <input id="email" name="email" type="email" th:value="${email}" required>
        <button type="submit">Save</button>
    </form>
</body>
</html>
```

```mermaid
sequenceDiagram
    participant B as Browser
    participant F as Filters
    participant M as MVC
    participant T as Template
    B->>F: GET email settings
    F->>M: Allow signed-in read
    M->>T: Render email form
    T-->>B: Form with hidden token
    B->>F: POST email and token
    F->>M: Allow checked write
    M-->>B: Redirect to settings
```
1. **Browser** sends `GET /settings/email` to **Filters** with the session cookie.
2. **Filters** allow the signed-in read through to **MVC**. `GET` does not require token validation.
3. **MVC** calls the read handler and asks **Template** to render the form with the current address.
4. **Template** renders a hidden token field in the HTML returned to **Browser**. Rendering the field is enough to make the application obtain a token if the session has none.
5. **Browser** sends the input address and hidden token to **Filters** as form parameters on `POST /settings/email`.
6. **Filters** check the token and allow the signed-in write through to **MVC**.
7. **MVC** updates the address and returns a redirect to **Browser**, so refreshing the resulting page reads the settings rather than repeating the form submission.

A JavaScript client that uses the same session can use the same token. For example, a script on this page can send the rendered field's value as the default `X-CSRF-TOKEN` header. `form.action` returns the resolved absolute URL. In this example, the rendered form action resolves to the same origin as the page. An *origin* is the combination of scheme, host, and port.

```javascript
const form = document.querySelector("form");
const tokenField = form.elements.namedItem("_csrf");
const emailField = form.elements.namedItem("email");

const response = await fetch(form.action, {
    method: "POST",
    credentials: "same-origin",
    headers: { "X-CSRF-TOKEN": tokenField.value },
    body: new URLSearchParams({ email: emailField.value })
});
if (!response.ok) {
    throw new Error(`Save failed: ${response.status}`);
}
```

This is a way to reuse a token already rendered on the page, not a requirement to convert the form to JavaScript. The ordinary form is simpler if you want a full-page response. A client that fetches tokens separately needs a way to obtain a fresh one after login or logout; do not assume a token captured before sign-in remains valid.

**Key points**
- Keep CSRF protection on for session-authenticated browser writes.
- Use `th:action` on the server-rendered `POST` form and verify that the response contains `_csrf`.
- A same-origin script can send the rendered token in `X-CSRF-TOKEN`.

## Under the Hood

At application startup, `HttpSecurity` builds a `SecurityFilterChain`. `CsrfConfigurer` adds a `CsrfFilter` to it. By default, the filter uses `HttpSessionCsrfTokenRepository` to store the expected token and `XorCsrfTokenRequestAttributeHandler` to expose tokens to the application and resolve submitted values. A *repository* here is just the component responsible for generating, loading, and saving token values; it is not a database requirement.

The filter, repository, and handler are configured once for the chain. A token is not generated for every user at startup. Each request gets its own deferred token reference, which means the request can carry a way to obtain its token without immediately fetching or saving one. The actual token, once needed, belongs to the session in this configuration.

At request time, the servlet container hands the request to `DelegatingFilterProxy`, which delegates to Spring Security's `FilterChainProxy`. `FilterChainProxy` selects the first matching `SecurityFilterChain` and runs its filters in order. `CsrfFilter` runs before `AuthorizationFilter` and before the request can enter Spring MVC. A CSRF denial therefore is not evidence that the controller ran or that an authorization rule rejected the caller.

```mermaid
sequenceDiagram
    participant C as Chain
    participant F as CsrfFilter
    participant R as TokenRepo
    participant D as DeferredCsrfToken
    participant H as TokenHandler
    participant A as Lazy CsrfToken attribute
    participant M as MVC form integration
    participant N as AccessDeniedHandler
    C->>F: Run for request
    F->>R: loadDeferredToken
    R-->>F: Return deferred reference
    F->>H: Expose token using deferred reference
    Note over H,A: Handler publishes a lazy CsrfToken request attribute
    alt GET form
        F->>C: Continue without token validation
        C->>M: Call MVC after remaining checks
        M->>A: Read token properties for form
        A->>D: Resolve through supplier
        D->>R: Load token, or generate and save if absent
        R-->>D: Expected token
        D-->>A: Expected token
        A-->>M: Expose masked token value
    else Protected POST
        F->>D: Resolve expected token
        D->>R: Load token, or generate and save if absent
        R-->>D: Expected token
        D-->>F: Expected token
        F->>H: Resolve submitted token
        H-->>F: Return decoded candidate or no candidate
        alt Token matches
            F->>C: Continue after match
            C->>M: Call MVC after remaining checks
        else Token check fails
            F->>N: Handle access denial
            Note over F,N: Default handler sends 403 without continuing this dispatch
        end
    end
```
1. **Chain** calls **CsrfFilter** on the servlet request thread. The chain still has more filters to run if this one allows the request through.
2. **CsrfFilter** calls `loadDeferredToken` on **TokenRepo**. **TokenRepo** returns a `DeferredCsrfToken`; creating it does not read the CSRF token from the session.
3. **CsrfFilter** passes `deferredCsrfToken::get` to **TokenHandler**. The handler exposes a lazy `CsrfToken` as a request attribute, including under the default `_csrf` name.
4. For **GET form**, **CsrfFilter** continues without checking a submitted token because `GET` is excluded by the default request matcher. **Chain** runs the remaining checks and calls **MVC** if they pass.
5. During form rendering, the MVC integration reads the request attribute and calls its getters; it does not call **TokenHandler** again. The lazy supplier resolves the `DeferredCsrfToken`, which uses **TokenRepo** to load the expected token or generate and save one if absent. The form gets the masked value.
6. For **Protected POST**, **CsrfFilter** calls `DeferredCsrfToken.get()` to resolve the expected token before asking **TokenHandler** to resolve the submitted value. Generating an expected token at this point does not make the submitted request valid.
7. **CsrfFilter** asks **TokenHandler** to resolve the submitted token. The handler checks the configured header first. If the header is absent, it looks up the configured parameter with `HttpServletRequest.getParameter`, which can also find query parameters. Keep CSRF tokens out of URLs. For a valid masked value, it returns the decoded token; an absent or malformed value does not produce a valid candidate.
8. For **Token matches**, **CsrfFilter** continues **Chain**. **Chain** calls **MVC** only if the remaining checks pass.
9. For **Token check fails**, **CsrfFilter** invokes its `AccessDeniedHandler` and stops the request. The default handler returns `403`; **MVC** never receives the write.

The deferred read matters for pages that do not render a form or otherwise need a token. Without deferral, the CSRF filter would have to access token storage even for a safe request that never uses it. Other security components can still read the session, for example to find the signed-in customer. Deferred CSRF loading avoids a token lookup; it is not a promise of zero session access.

The value in the form is not the exact value stored in the session. `XorCsrfTokenRequestAttributeHandler` uses fresh random bytes to mask the token it exposes in a response. At a high level, it combines the raw bytes with a mask using XOR, an operation that can be reversed if you have the mask, and sends both pieces in an encoded value. On submission the handler decodes and reverses that operation; it does not need to store each rendered mask. The purpose is to vary the token's representation across responses, making attacks that infer secrets from compressed response lengths harder. Masking is not encryption and does not make the rendered value safe to disclose.

`CsrfFilter` compares the resolved candidate with the expected token using a constant-time byte comparison for equal-length values. It does not consume a token when a request passes. Two masked forms rendered in the same session can both be valid as long as they decode to the session's current token. In this form-login flow, `CsrfAuthenticationStrategy` clears any existing token on successful authentication, and `CsrfLogoutHandler` clears it on logout. This is why a page left open across an authentication transition can fail on its next submission.

The work shown here runs on the servlet request thread. There is no per-session background thread and no list of issued form tokens to scan. The repeatable costs are accessing the expected value when needed, masking or decoding, and comparing. If your session store is remote, retrieving the session can cost more than the token operations themselves; the exact cost depends on when your session implementation loads and saves data.

### See It Yourself

Enable the filter's debug logging locally in `src/main/resources/application.yml`. The setting targets one filter rather than turning on broad security logging.

```yaml
logging:
  level:
    org.springframework.security.web.csrf.CsrfFilter: DEBUG
```

In browser developer tools, inspect the HTML response to `GET /settings/email` and find the hidden `_csrf` field. Submit the form normally, then try again in your local app after removing the hidden field from the live page. The first request reaches the controller; the second returns `403`. To watch the branching directly, set breakpoints in `CsrfFilter#doFilterInternal` and `EmailSettingsController#update`. Both submissions reach the filter; only the valid one reaches the update method. Avoid copying token values into logs or shared screenshots.

**Key points**
- Startup builds the filter chain; requests obtain token values only when they need them.
- The session holds the expected token; the browser submits a masked representation by default.
- A failed check stops the original dispatch before the write controller, even if the customer is signed in. A separate error dispatch may still reach MVC.

## Diagnose Failures Without Weakening the Check

A customer reports that saving works on one tab but fails on another after signing in again. First ask whether the browser sent the current session cookie and whether it submitted a token from that same session. A tab restored from memory can contain an old form. A page fetched before sign-in can also contain a token that is no longer current. Reloading the form after the authentication change gives the browser matching values.

```mermaid
flowchart TD
    Failure["Write returned 403"] --> Filter{"CSRF filter denied?"}
    Filter -->|"No"| Other["Check other security rules"]
    Filter -->|"Yes"| Sent{"Token was sent?"}
    Sent -->|"No"| Form["Fix form or header"]
    Sent -->|"Yes"| State["Check session and token age"]
    State --> Fresh["Fetch a fresh form"]
    Fresh --> Retry["Submit intentionally"]
```
1. Start at **Write returned 403** and ask **CSRF filter denied?** using the filter log or a breakpoint. Status alone does not identify which check failed.
2. If **No**, **Check other security rules**. The application may reject the request for a reason unrelated to CSRF.
3. If **Yes**, ask **Token was sent?** by inspecting the outgoing form parameters or header in your own browser.
4. If **No**, **Fix form or header**. Check the rendered HTML, the field name, or the script that constructs the request.
5. If **Yes**, **Check session and token age**. Compare the circumstances under which the page was rendered with those of the submission, especially after logout, sign-in, or session expiry.
6. **Fetch a fresh form** to get a token for the current session, signing in again if needed.
7. **Submit intentionally**. For a real write, do not turn every `403` into an automatic retry; not every `403` is a stale-token problem.

Do not fix intermittent `403`s by sharing a single token across all users. With multiple application instances, a form may render on one instance and submit to another. The second instance needs access to the same session state. Use a shared session store or deliberately route a session to the same instance, and understand what happens during instance failure or a rolling deployment. A form whose session disappeared should fail, not fall back to accepting any submitted token.

Avoid shared caching of HTML that contains per-session tokens. A *shared cache* is a proxy or content delivery service that can reuse a response across users. Reusing an authenticated form can hand the wrong token and potentially the wrong profile data to another person. If you serve the forms through such a layer, verify what it actually caches and which response headers it honors.

A surge in failed writes is also a load problem. A protected request with no existing token may cause the default repository to save a newly generated one, even though the final outcome is a denial. Monitor the rate of CSRF denials alongside session creation and session-store latency. If you graph denials, use bounded labels such as route pattern and outcome. Do not put tokens, session IDs, or arbitrary URLs into metric labels.

Cookie settings are useful additional protection. `SameSite` controls when a browser attaches a cookie in a cross-site context. For a session cookie whose login flow can tolerate it, you might choose:

```yaml
server:
  servlet:
    session:
      cookie:
        same-site: lax
```

`Lax` typically excludes the session cookie from cross-site `POST`s while letting a normal top-level navigation using `GET` carry it. It does not make an unsafe `GET` safe, and “same site” is not the same as “same origin”: distinct subdomains can be same-site. Verify the actual `Set-Cookie` header for the mechanism that issues your session cookie, and test sign-in and any cross-site integration before changing the policy.

**Key points**
- Debug a `403` at the filter before changing application security rules.
- Keep session state consistent across instances and keep token-bearing pages out of shared caches.
- Treat `SameSite` as an additional control, not a reason to drop token checks.

## What CSRF Protection Is NOT

```mermaid
flowchart TD
    Problem["What is the failure?"] -->|"Unwanted write with ambient credentials"| CSRF["CSRF token check"]
    Problem -->|"Script reads across origins"| CORS["CORS policy"]
    Problem -->|"Wrong account or unsafe page code"| Other["Access rules or XSS fixes"]
```
1. Start at **What is the failure?** Identify the behavior you need to prevent before changing a security setting.
2. An **Unwanted write with ambient credentials** calls for a **CSRF token check** when the browser attaches the credentials itself.
3. If the issue is **Script reads across origins**, review the **CORS policy**, which controls which other origins can access a response from browser script.
4. For **Wrong account or unsafe page code**, use **Access rules or XSS fixes**. A token does not grant access to another account or keep injected code from running on your own page.

### Not CORS

Cross-Origin Resource Sharing (CORS) is the mechanism by which a server tells a browser which other origins may access its responses from scripts. For some requests, the browser first sends a *preflight*, an `OPTIONS` request asking permission to send the actual request. An ordinary cross-origin HTML form submission does not need that preflight. The destination can receive the write even if the submitting page cannot read the result. Restrict CORS where needed, but do not remove CSRF checks from cookie-authenticated forms on that basis.

### Not Authorization or an XSS Fix

Authorization decides whether a caller may perform a particular action on a particular resource. A valid token does not let one user update someone else's settings. That is why the controller takes the account from `Principal` rather than from the form. Cross-site scripting (XSS) is a different failure: untrusted code runs with your page's origin. Such code can often read the rendered token or make requests as the page, so CSRF protection cannot compensate for it.

### Not Required for Every API

An API may accept only an explicit bearer credential, a token that the client places in the `Authorization` header and that the browser does not attach automatically. If the matching endpoints do not accept session cookies, HTTP Basic, or any other ambient credential, the CSRF mechanism described here need not protect those endpoints. The criterion is how credentials arrive, not whether the payload is JSON or the server calls itself stateless. Move the bearer credential into a cookie that the API accepts and the CSRF question returns.

If a deployment serves both types of client, keep the browser chain protected. Scope any CSRF exemption to endpoints that accept no ambient credentials. A separately matched API chain is one option; a narrowly scoped CSRF ignore matcher can also work if the exempt endpoints enforce the same credential restriction. Do not disable the filter across both halves to make one client easier to integrate.

**Key points**
- CORS controls cross-origin script access; it does not stop ordinary cross-site form submissions.
- Keep account authorization and XSS defenses even when all writes require CSRF tokens.
- Judge the need for CSRF protection by the credential transport, not the endpoint's response format.

## Putting It All Together

Make the security boundary executable. Use `spring-boot-starter-webmvc-test` and `spring-boot-starter-security-test`. The Security test starter brings in `spring-security-test` and Boot's MockMvc security test integration. The example loads a Spring MVC test slice, which starts the MVC components for the controller without starting a real servlet server. `@Import` includes the real browser chain, and Spring Security's test support supplies an authenticated test customer and, where requested, a CSRF token.

```mermaid
flowchart TD
    Customer["Signed-in test customer"] --> Missing["POST without token"]
    Customer --> Invalid["POST with invalid token"]
    Customer --> Valid["POST with valid token"]
    Missing --> Denied["403 and no update"]
    Invalid --> Denied
    Valid --> Stored["Redirect and updated email"]
```
1. **Signed-in test customer** is the starting point for each request, so the tests isolate the CSRF check rather than relying on anonymous access to fail.
2. **POST without token** must produce **403 and no update**. An eligible signed-in session is not enough.
3. **POST with invalid token** must also produce **403 and no update**. Supplying any arbitrary value does not satisfy the filter.
4. **POST with valid token** must produce **Redirect and updated email**. This makes sure the denied cases are not passing merely because every write is broken.

The follow-up reads check persisted state within the test fixture, not just status codes. A distinct test username for each case keeps the in-memory addresses from overlapping.

```java
package com.example.billing;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;

@WebMvcTest(EmailSettingsController.class)
@Import(BrowserSecurity.class)
class EmailSettingsCsrfTest {

    private final MockMvcTester mvc;

    @Autowired
    EmailSettingsCsrfTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    @WithMockUser(username = "missing-token")
    void missingTokenCannotChangeEmail() {
        assertThat(mvc.post().uri("/settings/email")
            .param("email", "missing@example.com"))
            .hasStatus(403);

        assertThat(mvc.get().uri("/settings/email"))
            .hasStatusOk()
            .model().containsEntry("email", "");
    }

    @Test
    @WithMockUser(username = "invalid-token")
    void invalidTokenCannotChangeEmail() {
        assertThat(mvc.post().uri("/settings/email")
            .with(csrf().useInvalidToken())
            .param("email", "invalid@example.com"))
            .hasStatus(403);

        assertThat(mvc.get().uri("/settings/email"))
            .hasStatusOk()
            .model().containsEntry("email", "");
    }

    @Test
    @WithMockUser(username = "valid-token")
    void validTokenAllowsEmailChange() {
        assertThat(mvc.post().uri("/settings/email")
            .with(csrf())
            .param("email", "invoices@example.com"))
            .hasStatus(302);

        assertThat(mvc.get().uri("/settings/email"))
            .hasStatusOk()
            .bodyText().contains("invoices@example.com");
    }
}
```

The valid-token test proves that the chain accepts a protected write when the test supplies a valid token. It does not prove that Thymeleaf put that token into the shipped form. Check the rendered `_csrf` field separately, and exercise one real browser flow that signs in, opens the settings page, and submits it. If the application sits behind a proxy or shared cache, run that flow through the deployed path too; the MVC test cannot tell you which cookies a browser will send there.

The operating rule is simple: when the browser supplies credentials automatically, design the write so those credentials alone cannot trigger it. Keep safe reads safe, provide a token through the legitimate client, and test that a missing token leaves the customer’s data unchanged.

**Key points**
- Test missing, invalid, and valid tokens with an authenticated caller in every case.
- Check the state after a rejected write, not just the `403`.
- Verify real form rendering and browser behavior separately from the filter tests.
