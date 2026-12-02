# Injection and XSS in Spring Apps

The support team asks for two features: search tickets by a customer’s note and show that note on the ticket page. The first implementation builds a SQL statement by joining strings and builds the page the same way. Both features work in the demo.

Then a customer searches for `O'Brien`. The search fails because the database reads the apostrophe as part of the SQL statement rather than as part of the name. On the ticket page, the note `Use <priority> for urgent requests` displays without `<priority>` because the browser reads it as a tag.

These look like unrelated bugs. One happens in PostgreSQL and the other happens in a browser. But both systems are **interpreters**: they read input according to rules that distinguish instructions from ordinary values. Both implementations accidentally let customer data cross that distinction.

The team changes two lines of design, not two lists of forbidden characters. The search sends the SQL statement and its value separately. The page escapes the note for the place it appears: ordinary text inside a heading. Now the apostrophe reaches the database as data, and the angle brackets reach the reader as visible text.

**Injection happens when an interpreter treats untrusted data as instructions; cross-site scripting (XSS) is injection that causes a browser to run attacker-controlled script in the context of your site.**

## Find the Boundary

Start with the next component that will interpret the value. A note in a Java `String` does not have SQL or HTML semantics. Its meaning changes when a database reads it as part of a statement or a browser reads it as part of a document. The place where data enters that component is the boundary you need to protect.

```mermaid
flowchart LR
    A["Customer note"] --> B["Java String"]
    B --> C["Ticket search"]
    B --> D["Ticket heading"]
    C --> E["PostgreSQL value"]
    D --> F["Browser text"]
```
1. **Customer note** becomes a **Java String**. Receiving it as text does not establish that it is safe for every later use.
2. **Java String** flows to **Ticket search**, where the note is the value to compare against a database column.
3. **Java String** also flows to **Ticket heading**, where the same note becomes part of a page.
4. **Ticket search** binds the note as a **PostgreSQL value**. The SQL statement defines the comparison; the note supplies its operand.
5. **Ticket heading** escapes the note so the browser produces **Browser text**, not new markup.

For SQL, the normal control is **parameter binding**: write a statement with placeholders and supply the values through the database API. A placeholder represents a value, not a table name, column name, or keyword. If the feature offers a choice of columns to sort by, map each supported choice to a fixed fragment written by the application.

For HTML, the normal control is **output encoding**: represent text using the rules of the exact place where the browser will read it. In ordinary HTML text, `&lt;` represents a visible `<`. The browser does not take that decoded character and read it again as the start of a tag. A URL in a link has another set of rules, though: escaping the HTML attribute does not decide whether the URL’s scheme is safe.

A value does not become trusted because it came from your database. A note shown from a saved ticket can cause **stored XSS** if it is inserted into a page as markup. A search query echoed straight into a response can cause **reflected XSS**. The distinction tells you where to look for the input; it does not change how you protect the output.

**Key points**
- Identify the interpreter and the position where the data enters it.
- Bind SQL values; encode browser output for its exact context.
- Treat stored customer data as untrusted when you use it again.

## Build Search and Display Safely

This example uses Spring Boot’s `spring-boot-starter-webmvc` and `spring-boot-starter-jdbc`, plus the PostgreSQL JDBC driver. The schema below is enough to run the examples in a development database. In an application, put schema changes under your normal migration process.

```sql
CREATE TABLE support_ticket (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note text NOT NULL
);

CREATE INDEX support_ticket_note_id_idx ON support_ticket (note, id);

INSERT INTO support_ticket (note)
VALUES ('O''Brien'), ('Use <priority> for urgent requests');
```

The doubled apostrophe in the seed statement is how you write an apostrophe **in a SQL literal in a hand-written migration**. It is not a recipe for processing request input. Application code uses a placeholder instead, and passes `O'Brien` unchanged.

```mermaid
flowchart TD
    A["Support controller"] --> B["Ticket repository"]
    A --> C["Ticket page"]
    B --> D["Bound query"]
    C --> E["Escaped heading"]
```
1. **Support controller** calls **Ticket repository** with either a note to search for or an ID to look up.
2. **Ticket repository** uses a **Bound query** in both cases. The comparison column is fixed by the method; the argument supplies only a value.
3. **Support controller** sends a ticket’s note to **Ticket page** only when it is returning HTML.
4. **Ticket page** produces an **Escaped heading** by combining developer-written tags with encoded note text.

### Bind SQL Values

The first class is the mistake to spot in review. It is not registered as a Spring bean and should not be wired into the application. The second uses the same exact-match search without turning the note into statement text.

```java
package com.example.support;

import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;

public final class ConcatenatingTicketSearch {

    private final JdbcTemplate jdbcTemplate;

    public ConcatenatingTicketSearch(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public List<Long> findIdsByNote(String note) {
        String sql = "SELECT id FROM support_ticket WHERE note = '"
                + note + "' ORDER BY id LIMIT 50"; // Wrong: data enters SQL text.
        return jdbcTemplate.queryForList(sql, Long.class);
    }
}
```

```java
package com.example.support;

import java.util.List;
import java.util.Optional;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class TicketRepository {

    private final JdbcTemplate jdbcTemplate;

    public TicketRepository(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public List<Long> findIdsByNote(String note) {
        return jdbcTemplate.queryForList(
                "SELECT id FROM support_ticket WHERE note = ? ORDER BY id LIMIT 50",
                Long.class,
                note); // Right: pass the value separately from the statement.
    }

    public Optional<String> findNoteById(long ticketId) {
        List<String> notes = jdbcTemplate.queryForList(
                "SELECT note FROM support_ticket WHERE id = ?",
                String.class,
                ticketId);
        return notes.stream().findFirst();
    }
}
```

The `?` does not belong inside quotes. With `WHERE note = '?'`, SQL reads a literal question mark, not a parameter slot. The call with `note` as a separate argument selects the `JdbcTemplate` overload that uses a prepared statement. A **prepared statement** is the JDBC API’s representation of statement text with separately settable parameters; the API name alone does not promise that the server caches a plan.

The same rule applies if you use Spring Data JPA: keep a declared JPQL query fixed and bind its values. JPQL is a query language over Java entities that the persistence provider translates to SQL. That extra interpreter does not make it safe to paste a request string into a query.

### Encode at the HTML Boundary

The following class shows both forms for an ordinary HTML heading. It builds only a tiny fragment to make the boundary visible. For a full page, use a template with escaped text interpolation rather than writing an HTML builder.

```java
package com.example.support;

import org.springframework.web.util.HtmlUtils;

public final class TicketPage {

    private TicketPage() {
    }

    public static String rawHeading(String note) {
        return "<h1>" + note + "</h1>"; // Wrong: the browser reads the note as markup.
    }

    public static String heading(String note) {
        return "<h1>" + HtmlUtils.htmlEscape(note, "UTF-8")
                + "</h1>"; // Right: encode for ordinary HTML text.
    }
}
```

Given `Use <priority> for urgent requests`, `heading` returns `<h1>Use &lt;priority&gt; for urgent requests</h1>`. The browser displays `Use <priority> for urgent requests`. Compare the response source with the visible page: the encoded representation belongs in the response, not in the saved note.

The controller makes the two output formats explicit. Search returns a JSON array of IDs; the ticket page returns HTML using UTF-8. These handlers assume access to the support routes is configured separately. If access varies by ticket, enforce that rule before returning a result: binding an ID does not authorize a lookup.

```java
package com.example.support;

import java.util.List;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/support/tickets")
public class TicketController {

    private final TicketRepository ticketRepository;

    public TicketController(TicketRepository ticketRepository) {
        this.ticketRepository = ticketRepository;
    }

    @GetMapping(path = "/search", produces = MediaType.APPLICATION_JSON_VALUE)
    public List<Long> search(@RequestParam("note") String note) {
        return ticketRepository.findIdsByNote(note);
    }

    @GetMapping(path = "/{id}", produces = "text/html;charset=UTF-8")
    public ResponseEntity<String> show(@PathVariable("id") long ticketId) {
        return ticketRepository.findNoteById(ticketId)
                .map(note -> ResponseEntity.ok(TicketPage.heading(note)))
                .orElseGet(() -> ResponseEntity.notFound().build());
    }
}
```

**Key points**
- Use the JDBC overload that accepts statement text and arguments separately.
- Keep original notes in storage; encode them when you produce HTML.
- Declare the response format and check access separately from data handling.

## Under the Hood

Read `queryForList(sql, Long.class, note)` from left to right. The first argument defines a statement. The second defines the Java type for each returned value. The third supplies a value for the first placeholder. None of those arguments asks Spring to build a new SQL string containing the note.

```mermaid
sequenceDiagram
    participant MVC as Spring MVC
    participant Repo as Repository
    participant JDBC as JdbcTemplate
    participant Driver as JDBC driver
    participant DB as PostgreSQL
    MVC->>Repo: Search with note
    Repo->>JDBC: SQL and value
    JDBC->>Driver: Prepare SQL with slot
    JDBC->>Driver: Set string in slot
    JDBC->>Driver: Execute query
    Driver->>DB: Parse, bind, execute
    DB-->>Driver: Return matching rows
    Driver-->>JDBC: Expose result set
    JDBC-->>Repo: Return typed IDs
    Repo-->>MVC: Return ID list
```
1. **Spring MVC** resolves the request’s `note` and invokes the controller, which calls **Repository** on the same request thread.
2. **Repository** gives **JdbcTemplate** a fixed SQL statement and the separate value. The requested result element type is `Long`.
3. **JdbcTemplate** obtains a connection and asks the **JDBC driver** for a `PreparedStatement`, which has a parameter slot but no customer text in its statement.
4. **JdbcTemplate** puts the string in that slot through the **JDBC driver**. Index `1` refers to the first `?`.
5. **JdbcTemplate** asks the **JDBC driver** to execute the query after the parameter has been set.
6. With the usual PostgreSQL extended query protocol, the **JDBC driver** sends statement text and parameter data separately to **PostgreSQL**. A previously prepared statement can be reused, so not every execution needs a new parse.
7. **PostgreSQL** compares the value against `note`, applies the order and limit, and returns matching rows to the **JDBC driver**.
8. The **JDBC driver** exposes those rows to **JdbcTemplate** through a `ResultSet`.
9. **JdbcTemplate** reads a `Long` from each row, collects the values into a list, and returns it to **Repository**.
10. **Repository** returns the list through the controller to **Spring MVC**, which writes it as JSON. The original note does not need to appear in this response.

### What Startup Builds

If you use Boot’s JDBC starter and configure a database, Boot can configure a `DataSource` and a `JdbcTemplate`. A `DataSource` provides database connections; in the usual Boot setup with HikariCP it manages a pool of reusable connections. Spring constructs and wires the repository and controller as singleton beans. A singleton in this context is a shared bean instance, not a single thread or a single database connection.

Spring MVC’s `RequestMappingHandlerMapping` discovers mappings such as `/support/tickets/search` and associates each with a controller method. That mapping is ready before the application handles the request. The parameter value, JDBC statement, and result list in the diagram are per-call work, not fields in those singleton beans. This separation lets concurrent requests use the same controller without sharing their notes or result lists.

### What Runs for Each Request

For the search, `DispatcherServlet` finds the mapped handler and uses `RequestMappingHandlerAdapter` to invoke it. `RequestParamMethodArgumentResolver` supplies the note from the request parameters. At this step, decoding the transport representation just recovers a string. It does not quote it for SQL, check it against a business rule, or escape it for HTML.

In the database call, `JdbcTemplate` obtains a connection through `DataSourceUtils`. If a Spring-managed transaction has already associated a connection with the current thread for that `DataSource`, the call can use that connection. Otherwise it obtains one from the data source. The argument-setting path uses `ArgumentPreparedStatementSetter` and `StatementCreatorUtils` to set the `String` on the JDBC `PreparedStatement`. After execution, `SingleColumnRowMapper` maps the one selected column. `JdbcTemplate` closes the statement and result set and releases the connection through Spring’s connection utilities; a connection bound to a transaction is not returned to the pool in the middle of that transaction.

At the PostgreSQL boundary, **Parse** describes the statement and its parameter positions. **Bind** supplies the values for execution, and **Execute** runs it. The driver may reuse a server-side prepared statement depending on driver configuration and prior use. The security property you need is that a bound value does not become query syntax. Do not infer server-side plan reuse from the existence of a Java `PreparedStatement`.

For the ticket page, the database path returns the stored note. On the request thread, `HtmlUtils.htmlEscape` converts the characters that have special meaning in ordinary HTML text to character references. Spring MVC handles the `ResponseEntity`, and `StringHttpMessageConverter` writes the body as HTML with the declared charset. It does not examine the body for unsafe markup. By the time it writes the string, the controller and page renderer have already decided which parts are tags and which parts are data.

The last interpreter runs on the client, not in Spring. The browser’s HTML parser turns the heading markup into an element in the **DOM**, the browser’s document tree. It resolves the note’s character references into text in that tree. It does not feed the resulting `<priority>` characters back into the tokenizer as fresh markup. A later frontend assignment to an HTML-parsing API would be a new boundary and would need its own protection.

### See It Yourself

In a local profile, set JDBC template logging to `DEBUG`:

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Search for the seeded name `O'Brien`. In the log, look for the prepared SQL with `WHERE note = ?`. Put a breakpoint in `ArgumentPreparedStatementSetter.setValues` to see the separate argument and then step into its statement-setting call. Place another in `TicketPage.heading`, open the ticket containing `<priority>`, and compare the returned string with the browser’s visible page. The query log shows Spring’s statement template; it is not a capture of the database wire protocol. Keep diagnostics that reveal notes or bind values out of normal production logging.

**Key points**
- Startup builds and wires the handlers; each request supplies its own values.
- JDBC binding separates statement structure from data without requiring a cached plan.
- Spring’s HTML response writer sends the string; it does not make unsafe markup safe.

## Handle Production Edges

Passing the apostrophe test proves very little about the next feature. A common change is to let callers choose the result order. That changes **SQL structure**: the database needs to know which column to sort on, not which value to compare. A placeholder cannot express that choice.

```mermaid
flowchart TD
    A["New user-controlled option"] --> B{"What does it change?"}
    B -->|SQL value| C["Bind a parameter"]
    B -->|SQL structure| D["Choose fixed SQL"]
    B -->|Ordinary page text| E["Write text safely"]
    B -->|Permitted rich markup| F["Apply a sanitizer policy"]
```
1. **New user-controlled option** enters **What does it change?** Classify the option by what the receiving interpreter needs, not by whether it arrived in a query parameter or a JSON field.
2. For **SQL value**, **Bind a parameter** supplies data without changing the statement’s structure.
3. For **SQL structure**, **Choose fixed SQL** maps an accepted external key to application-written statement text; reject unrecognized keys.
4. For **Ordinary page text**, **Write text safely** means escaping into an HTML text position on the server or using a text-only DOM API in the browser.
5. For **Permitted rich markup**, **Apply a sanitizer policy** means parsing markup and keeping only explicitly permitted elements, attributes, and URL schemes. This is a different product feature from showing text.

### Sort Without Pasting Request Text into SQL

Do not append a request parameter after `ORDER BY`. Do not replace it with `ORDER BY ?` either: a bound value does not become a column reference. Use a small, explicit mapping. Keeping each complete statement in the switch also makes both query shapes visible in review.

```java
package com.example.support;

import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.server.ResponseStatusException;

import static org.springframework.http.HttpStatus.BAD_REQUEST;

public final class SortedTicketSearch {

    private final JdbcTemplate jdbcTemplate;

    public SortedTicketSearch(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public List<Long> findIds(String note, String order) {
        String sql = switch (order) {
            case "oldest" ->
                    "SELECT id FROM support_ticket WHERE note = ? ORDER BY id ASC LIMIT 50";
            case "newest" ->
                    "SELECT id FROM support_ticket WHERE note = ? ORDER BY id DESC LIMIT 50";
            case null, default ->
                    throw new ResponseStatusException(BAD_REQUEST, "Unsupported order");
        }; // Only application-written statements can reach JDBC.
        return jdbcTemplate.queryForList(sql, Long.class, note);
    }
}
```

Parameter binding also does not change the meaning of an operator. If the feature switches from `=` to `LIKE`, a bound `%` is still a wildcard because `LIKE` interprets the value as a pattern. For literal substring search, define and test how you quote wildcard characters for that operator. This is a search-semantics decision, not a reason to go back to SQL concatenation.

### JSON Is Not an HTML Safety Decision

A future endpoint may return saved notes as JSON so a browser can display them without navigating. The JSON serializer encodes strings for JSON. After `response.json()`, the browser has the original string again. The next line decides whether that string becomes text or markup. On the support page, a renderer that receives an existing heading should use the text-only assignment:

```javascript
function renderNoteWrong(heading, note) {
    heading.innerHTML = note; // Wrong: parse ordinary note text as HTML.
}

function renderNote(heading, note) {
    heading.textContent = note; // Right: create text without parsing markup.
}
```

Do not copy the heading solution into an inline script, a style rule, or a URL. Those are different parsing contexts. For a ticket link, the simplest design is to build the path from a validated numeric ID rather than accept an arbitrary destination. For rich text, use a maintained HTML sanitizer with a narrow policy and define what happens to old content when that policy changes. If the support team only needs plain text, skip rich markup entirely.

### Keep Safe Requests Affordable

A row limit caps what the application returns, not all work PostgreSQL might do to find those rows. The example’s `(note, id)` index supports the exact-match filter and ID ordering. The same index is not a general solution for a contains search. Check the plan on representative data before shipping a different query shape, especially if the planner would have to examine many rows for each request.

Set a reasonable maximum note length at input, use a bounded connection pool and appropriate query deadlines, and measure waiting for a connection separately from query execution. Otherwise, a burst of expensive but perfectly well-bound searches can keep database connections busy while more request threads queue. Binding controls what the database interprets; it does not make the workload cheap.

Use a database account with only the privileges the application needs. In the browser, a **Content Security Policy (CSP)** is a response policy that can restrict which scripts run. Both reduce the damage a mistake can cause, but neither fixes the line that confused data with instructions. Do not broaden database permissions or browser script policy just to keep an unsafe implementation working.

**Key points**
- Allowlist choices that affect statement structure; bind values within the chosen statement.
- JSON serialization protects the JSON boundary, not the code that renders the decoded value.
- Bound queries still need query plans, capacity limits, and deadlines.

## What Injection Prevention Is NOT

```mermaid
flowchart LR
    A["Untrusted note"] --> B["Check business rules"]
    B --> C["Keep original data"]
    C --> D["Protect each use"]
    D --> E["Limit damage separately"]
```
1. **Untrusted note** goes through **Check business rules**. Decide whether it is acceptable for this feature, for example whether it meets the note length limit.
2. **Check business rules** leads to **Keep original data**. If the value is acceptable, retain its meaning rather than guessing what future output needs.
3. **Keep original data** feeds **Protect each use**. Bind the note in a query, encode it as HTML text, or apply the control appropriate to another destination.
4. **Protect each use** is backed by **Limit damage separately**. Use controls such as database permissions and browser policy in case a boundary is missed.

### Not a List of Bad Characters

An apostrophe is a legitimate part of a name. Angle brackets are legitimate in a support note about a configuration file. A rule that strips these characters corrupts valid input without establishing where the resulting value can safely go. Validate the shape that the business actually requires: ticket IDs are numeric, sort choices come from a fixed set, and notes have a maximum size. Then protect the interpreter even when validation succeeds.

### Not Escape Once, Store Forever

If you store `&lt;priority&gt;` as the note and later render it in a template that escapes text, the page can show the literal characters `&lt;priority&gt;` instead of `<priority>`. Exact-match search and JSON exports can also start returning the encoded representation when the caller expects the original text. Store the note as data and encode once for each output position. If plain text and sanitized rich text coexist, distinguish them explicitly so the renderer does not guess which it was given.

### Not a Side Effect of Spring Security

Authentication establishes who is making the request. Authorization decides whether that caller may act on the resource. Neither changes how PostgreSQL parses a query or how the browser reads a page. An authenticated customer can still enter a note that staff will later view. Keep route protection and ticket access checks, but fix the query and rendering boundaries where the interpretation happens.

**Key points**
- Validation protects business rules; binding and encoding protect interpretation boundaries.
- An encoded representation belongs to a destination, not to the original data.
- Authentication, authorization, and defense-in-depth controls do not replace safe query and rendering APIs.

## Putting It All Together

A useful regression test starts with legitimate text that crosses the boundary intact. Use `O'Brien` for the lookup and `Use <priority> for urgent requests` for the page. Neither requires executing attacker-controlled code to show that the application preserves punctuation and handles it in the right context.

```mermaid
flowchart LR
    A["Seed punctuation cases"] --> B["Verify exact search"]
    A --> C["Verify page response"]
    C --> D["Verify browser text"]
    B --> E["Keep regression checks"]
    D --> E["Keep regression checks"]
```
1. **Seed punctuation cases** creates a note with an apostrophe and one with angle brackets. Add an unrelated row so an accidental broad search cannot pass just by returning the expected ID among other results.
2. **Verify exact search** runs the repository method and checks that only the expected ID comes back.
3. **Verify page response** checks that the ticket endpoint returns HTML and that the response uses character references for the note’s brackets.
4. **Verify browser text** checks that those references display as literal brackets and that the note did not create an element in the DOM.
5. **Keep regression checks** makes both boundaries part of the feature’s acceptance criteria. A future repository rewrite or a switch to client-side rendering must preserve them.

Here is a focused JUnit test for the server renderer. The first case checks what the browser is sent. The second matters because an ampersand can begin a character reference; a customer who typed the literal text `&lt;` should still see `&lt;` on the page.

```java
package com.example.support;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class TicketPageTest {

    @Test
    void encodesAngleBracketsInTheHeadingText() {
        assertEquals(
                "<h1>Use &lt;priority&gt; for urgent requests</h1>",
                TicketPage.heading("Use <priority> for urgent requests"));
    }

    @Test
    void preservesLiteralCharacterReferenceText() {
        assertEquals("<h1>&amp;lt;</h1>", TicketPage.heading("&lt;"));
    }
}
```

For the repository contract, run against PostgreSQL, for example in a Testcontainers integration test. Seed both the requested name and an unrelated note, then assert the exact list of IDs. A mock can tell you that a method was called with two arguments; it cannot tell you whether the actual driver and database accepted the statement and compared the intended value.

For the HTTP contract, check the rendered body and its media type. If the page later moves to client-side rendering, add a browser check for the heading’s text and lack of unexpected child elements. A server test of the JSON body cannot detect that a later JavaScript change replaced a text assignment with HTML parsing.

In a code review, follow one value all the way through. Where is it accepted? Where is it stored? Which component interprets it next? For the ticket search, the answer is a bound PostgreSQL value. For the heading, it is text inside an HTML element. When the destination changes, ask the question again rather than carrying the old safety decision along with the string.

**Key points**
- Test real punctuation at the database, response, and browser boundaries that matter.
- Use PostgreSQL to verify query semantics and a browser to verify DOM behavior.
- Review each destination separately, even when every destination receives the same value.
