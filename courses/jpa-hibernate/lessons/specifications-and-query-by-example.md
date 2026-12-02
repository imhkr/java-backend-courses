# Specifications and Query by Example

The support team starts with one question: “Show me open tickets in the retail workspace.” You add a repository method. Next week they want a title filter, then a minimum priority, then tickets assigned to a particular person **or** still unassigned. Soon the method names describe combinations of filters instead of the questions people ask.

An optional filter needs a rule for what happens when it is absent. If the agent leaves the priority field blank, the query should not filter by priority. That is not the same as asking for tickets whose priority is `NULL`. If the agent chooses “Unassigned,” though, they really do want a condition that checks for `NULL`.

For the simple search form, you can put the supplied values into a sample `Ticket` and tell Spring Data JPA how to compare them. That removes the need for a repository method per combination. But when the form needs “priority at least 4” or “assigned to Maya or unassigned,” the sample no longer expresses the question.

For that second form, you build the conditions explicitly. You keep the workspace condition required and group the assignment alternatives inside it. Both forms still use the same repository and return a page of results, but each expresses only what it can represent clearly.

**Query by Example builds a filter from a sample object and matching rules, while a Specification builds an explicit, composable condition for a Jakarta Persistence criteria query.**

## Choose the Filter Shape

A *predicate* is a condition a row must satisfy, such as `status = 'OPEN'`. The Jakarta Persistence *Criteria API* represents queries and predicates as Java objects instead of query strings. Both approaches in this lesson can produce Criteria predicates. The difference is who decides what those predicates mean: Spring Data interprets a sample for Query by Example, while you write the conditions for a Specification.

Suppose `retail` is the workspace the current agent has already been authorized to search. The simple form adds an optional status and an optional title prefix. “Prefix” means the title starts with the supplied text. Both optional conditions, when supplied, must hold alongside the workspace condition. That is a good fit for Query by Example.

The triage form adds a numeric lower bound and an assignment rule. Its intended predicate is `workspace = 'retail' AND priority >= 4 AND (assignee = 'maya' OR assignee IS NULL)`. The parentheses are part of the requirement. A ticket in the `billing` workspace must not qualify just because it is unassigned.

```mermaid
flowchart TD
    Form["Search form"] --> Shape["What conditions can it express?"]
    Shape -->|Equality and title prefix| Example["Query by Example"]
    Shape -->|Ranges or grouped alternatives| Spec["Specification"]
    Example --> Scope["Require the authorized workspace"]
    Spec --> Scope
```

1. **Search form** supplies user choices. A missing choice means no condition unless the form gives it another explicit meaning.
2. **What conditions can it express?** asks about the most complex supported condition, not how many fields the form has.
3. **Query by Example** handles the equality and title prefix branch by inspecting the populated sample.
4. **Specification** handles the ranges or grouped alternatives branch by building the numeric comparison and the nested assignment expression.
5. **Require the authorized workspace** applies on both paths. Get that value from the authorization decision, not an unchecked form field.

Use the following entity for both forms. The `Integer` priority is intentional: a new sample has no priority until you set one. A primitive `int` starts at zero, which Query by Example would see as a value to match unless you ignored that property. The table still requires a priority on persisted tickets. A sample object is query input, not a row you are trying to insert.

```java
package com.example.tickets;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "tickets")
public class Ticket {

    public enum Status {
        OPEN, RESOLVED
    }

    @Id
    @GeneratedValue
    private Long id;

    @Column(nullable = false)
    private String workspace;

    @Column(nullable = false)
    private String title;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private Status status;

    @Column(nullable = false)
    private Integer priority;

    private String assignee;

    protected Ticket() {
    }

    public Ticket(String workspace, String title, Status status,
                  Integer priority, String assignee) {
        this.workspace = workspace;
        this.title = title;
        this.status = status;
        this.priority = priority;
        this.assignee = assignee;
    }
}
```

```java
package com.example.tickets;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;

public interface TicketRepository
        extends JpaRepository<Ticket, Long>, JpaSpecificationExecutor<Ticket> {
}
```

`JpaRepository` already exposes the Query by Example operations through `QueryByExampleExecutor`. Add `JpaSpecificationExecutor` for Specification operations such as `findAll(spec, pageable)`. Neither approach needs one repository method per combination.

**Key points**
- Pick Query by Example for simple comparisons against supplied values.
- Pick Specifications when ranges, grouped alternatives, or explicit null checks define the search.
- Treat the authorized workspace as a required predicate, not a search preference.

## Build Both Searches

A *probe* is the sample object in Query by Example. An `ExampleMatcher` supplies the comparison rules. `Example.of(probe, matcher)` combines the two; it does not read the database. `Example.of(probe)` uses the default matcher, which ignores nulls, uses equality-style matching for strings in JPA, and requires all included properties to match. Trimming strings, treating blanks as absent, and applying a prefix match are decisions you make explicitly.

The simple form allows only `workspace`, `status`, and `title` to contribute. The service maps those inputs into a fresh probe, rather than accepting a `Ticket` from the request or reusing a loaded entity. The workspace keeps its ordinary exact comparison; only the title gets a case-insensitive prefix rule. The search returns a `Page`, which holds the results for one page and exposes the total number of matching rows. A fixed page size and a deterministic sort by `id` make the contract predictable.

```mermaid
flowchart LR
    Form["Simple form"] --> Probe["Fresh probe"]
    Probe --> Example["Example.of"]
    Rules["ExampleMatcher"] --> Example
    Example --> Repo["TicketRepository"]
    Repo --> Page["Page of tickets"]
```

1. **Simple form** supplies status and title text. The service receives the authorized workspace separately.
2. **Fresh probe** contains the workspace and only the optional values the service wants to match.
3. **ExampleMatcher** ignores non-search properties and supplies the comparison rule for `title`.
4. **Example.of** receives both **Fresh probe** and **ExampleMatcher**, packaging them as query input without issuing SQL.
5. **TicketRepository** executes that example with the requested page and sort.
6. **Page of tickets** exposes the matching tickets for that page and the total, not an eagerly loaded list of every match.

```java
package com.example.tickets;

import java.util.Objects;

import org.springframework.data.domain.Example;
import org.springframework.data.domain.ExampleMatcher;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.stereotype.Service;

@Service
public final class TicketExampleSearch {

    private static final ExampleMatcher MATCHER = ExampleMatcher.matchingAll()
            .withIgnorePaths("id", "priority", "assignee")
            .withMatcher("title", rules -> rules.startsWith().ignoreCase());

    private final TicketRepository tickets;

    public TicketExampleSearch(TicketRepository tickets) {
        this.tickets = tickets;
    }

    public Page<Ticket> search(String authorizedWorkspace, Ticket.Status status,
                               String titlePrefix, int pageNumber) {
        String workspace = Objects.requireNonNull(authorizedWorkspace);
        if (workspace.isBlank()) {
            throw new IllegalArgumentException("Workspace is required");
        }

        String prefix = titlePrefix == null ? null : titlePrefix.strip();
        if (prefix != null && prefix.isEmpty()) {
            prefix = null; // Blank input must not create a title predicate.
        }

        Ticket probe = new Ticket(workspace, prefix, status, null, null);
        return tickets.findAll(
                Example.of(probe, MATCHER),
                PageRequest.of(pageNumber, 25, Sort.by("id").ascending()));
    }
}
```

`search("retail", Ticket.Status.OPEN, "  pay  ", 0)` requests the first page of open retail tickets whose titles start with `pay`, ignoring title case. `search("retail", null, " ", 0)` adds neither a status condition nor a title condition. It still filters to `retail`. The repository receives a new probe each time, so no values from a previous search can carry over.

`Specification<Ticket>` takes a different input: a callback that supplies a Criteria predicate. Its `toPredicate` method receives a `Root<Ticket>` representing the query's starting entity, the criteria query, and a `CriteriaBuilder` for creating expressions. The helpers below turn one business condition at a time into a Specification. The generic types on `root.get(...)` make the intended Java types clear, but the property names are still strings. Renaming a mapped field requires updating those strings.

```java
package com.example.tickets;

import org.springframework.data.jpa.domain.Specification;

public final class TicketSpecifications {

    private TicketSpecifications() {
    }

    public static Specification<Ticket> inWorkspace(String workspace) {
        return (root, query, builder) ->
                builder.equal(root.<String>get("workspace"), workspace);
    }

    public static Specification<Ticket> hasMinimumPriority(int minimum) {
        return (root, query, builder) ->
                builder.ge(root.<Integer>get("priority"), minimum);
    }

    public static Specification<Ticket> assignedTo(String assignee) {
        return (root, query, builder) ->
                builder.equal(root.<String>get("assignee"), assignee);
    }

    public static Specification<Ticket> unassigned() {
        return (root, query, builder) ->
                builder.isNull(root.<String>get("assignee"));
    }
}
```

```java
package com.example.tickets;

import java.util.Objects;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.data.jpa.domain.Specification;
import org.springframework.stereotype.Service;

@Service
public final class TicketTriageSearch {

    private final TicketRepository tickets;

    public TicketTriageSearch(TicketRepository tickets) {
        this.tickets = tickets;
    }

    public Page<Ticket> search(String authorizedWorkspace, Integer minPriority,
                               String assignee, boolean includeUnassigned,
                               int pageNumber) {
        String workspace = Objects.requireNonNull(authorizedWorkspace);
        if (workspace.isBlank()) {
            throw new IllegalArgumentException("Workspace is required");
        }

        Specification<Ticket> filters = TicketSpecifications.inWorkspace(workspace);
        if (minPriority != null) {
            filters = filters.and(TicketSpecifications.hasMinimumPriority(minPriority));
        }

        String name = assignee == null ? null : assignee.strip();
        if (name != null && !name.isEmpty()) {
            Specification<Ticket> assignment = TicketSpecifications.assignedTo(name);
            if (includeUnassigned) {
                assignment = assignment.or(TicketSpecifications.unassigned());
            }
            filters = filters.and(assignment); // Keep the alternatives under the workspace.
        } else if (includeUnassigned) {
            filters = filters.and(TicketSpecifications.unassigned());
        }

        Sort order = Sort.by(Sort.Order.desc("priority"), Sort.Order.asc("id"));
        return tickets.findAll(filters, PageRequest.of(pageNumber, 25, order));
    }
}
```

In the triage form, a blank assignee with `includeUnassigned` turned off means no assignment filter. The same blank assignee with `includeUnassigned` turned on means only unassigned tickets. A nonblank assignee with that flag turned on means either the named assignee or no assignment. Define this contract in the service so that a probe's null handling does not decide what a form control means.

**Key points**
- Create a fresh probe and normalize blank text before calling `Example.of`.
- Apply matchers to individual properties when they have different comparison rules.
- Build the alternatives first and attach them to the required workspace with `and`.

## Under the Hood

At startup, Spring Data creates a repository proxy: an object that implements `TicketRepository` and routes method calls to the repository implementation. For these operations the implementation is `SimpleJpaRepository`, which uses an `EntityManager` to create and run persistence queries. Hibernate builds the entity mapping metadata when it creates the persistence unit's `EntityManagerFactory`. It knows that `Ticket` maps to `tickets` and that `status` is stored by its enum name. It does not yet know that the next caller wants `retail`, priority `4`, or page zero.

On the request, the service constructs either an `Example` or a composed `Specification`. An example holds the probe and its matcher; it is not a snapshot of the probe's field values. A specification assembled with `and` or `or` holds callbacks to evaluate when the repository builds a query. Do not mutate a probe after packaging it or capture mutable form state inside a Specification. Neither operation asks the database for rows.

```mermaid
sequenceDiagram
    participant S as Search
    participant R as Repo
    participant P as Specification callback
    participant H as Hibernate
    participant D as Postgres
    S->>R: findAll with page
    R->>P: toPredicate for content query
    P-->>R: Criteria predicate
    R->>H: Execute content query
    H->>D: SELECT with bound values and paging
    D-->>H: Content rows
    H-->>R: Ticket results
    opt Total cannot be inferred
        R->>P: toPredicate with count query and root
        P-->>R: Criteria predicate for count
        R->>H: Execute count query
        H->>D: SELECT count
        D-->>H: Count row
        H-->>R: Total value
    end
    R-->>S: Page of tickets
```

1. **Search** calls `findAll` on **Repo** with either the example or the specification, plus a page request.
2. **Repo** calls `toPredicate` on the **Specification callback**. For an example, the internal adapter delegates to the Query by Example predicate builder. For an explicit specification, the supplied callback or composed callbacks run.
3. The callback returns a Criteria predicate to **Repo**, which applies it to the content query and adds the sort from the page request.
4. **Repo** asks **Hibernate** to execute the content query. **Hibernate** sends **Postgres** a SQL `SELECT` with bound values and paging.
5. **Postgres** returns content rows to **Hibernate**, which resolves them to ticket entities and returns **Ticket results** to **Repo**.
6. If the total cannot be inferred, **Repo** calls `toPredicate` again with the count query and its own root. The callback rebuilds the same filter logic rather than reusing the content query's Criteria objects.
7. **Repo** asks **Hibernate** to execute the count query. **Hibernate** sends **Postgres** the count statement, reads its count row, and returns the total value.
8. **Repo** returns a **Page of tickets** to **Search**, with the total inferred from the page or obtained from the count statement.

On the example path, `SimpleJpaRepository` uses an internal Specification adapter. Its `toPredicate` delegates to Spring Data JPA's `QueryByExamplePredicateBuilder.getPredicate`. The builder uses mapped attributes and a property accessor to read the probe, then applies the matcher rules. Ignored paths contribute nothing. Null values contribute nothing with the default null policy. In the simple form, the non-null workspace becomes an equality predicate, a supplied status becomes another equality predicate, and a supplied title becomes a `LIKE` predicate with case normalization and an escaped prefix pattern. `LIKE` is SQL's pattern comparison operator; `%` in a pattern can match any number of characters. For the matcher's prefix rule, `QueryByExamplePredicateBuilder` escapes wildcard characters in the search text and then appends a trailing `%`. With `matchingAll()`, the builder combines the resulting predicates using `AND`.

On the explicit Specification path, the repository uses the callback you passed. For `inWorkspace`, `root.get("workspace")` gives you the mapped attribute expression and `CriteriaBuilder.equal` supplies the comparison. In the triage search the assignment callbacks return equality and null-check predicates. Specification composition combines that pair with `OR` first, and then joins the result to the workspace and priority conditions with `AND`. No part of this step executes SQL or loads a ticket.

`SimpleJpaRepository` uses the criteria query to create a typed query through `EntityManager.createQuery`. For a paged result it sets the first result and maximum result count before calling `getResultList`. Hibernate turns the Criteria representation into SQL suitable for PostgreSQL and binds the filter values through JDBC, Java's database interface. PostgreSQL plans and executes that statement. A Criteria predicate is not a database execution plan: adding a condition changes what the database has to plan and may change the access path it chooses.

Hibernate materializes the selected tickets in the persistence context, which tracks managed entity instances by identity. In the usual synchronous MVC application, building the predicates, calling JDBC, and processing the results all happen on the calling request thread; Spring Data does not run the content and count in parallel. The connection used for the query stays occupied while the database works and the application reads the result. A slow query therefore affects both database capacity and how quickly other requests can get a connection.

For the total, Spring Data's `PageableExecutionUtils` can skip a count when the fetched rows and page position are enough to infer it. For example, a first page that returns seven rows with a limit of 25 needs no count to tell you there are seven matches. Do not infer that a full first page has only 25 matches. When a count is needed, the repository creates another Criteria query, with another root, and applies the Specification again. This is why the callbacks in this lesson build predicates without side effects and do not change the selection or add fetches.

### See It Yourself

Set these levels in a local `application.yml`. The SQL logger shows the statements Hibernate sends, and the bind logger shows parameter values. Keep the bind logger off in shared environments unless you have a specific diagnostic need and a safe way to handle the data.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Set breakpoints in `SimpleJpaRepository.applySpecificationToCriteria` and `QueryByExamplePredicateBuilder.getPredicate`. Run the example search and watch both breakpoints; then run the triage search and watch only the first. Seed more than 25 matching tickets and run the first page again. Look for a second call to `applySpecificationToCriteria` and a count statement. Reduce the matching set to seven and compare the statements. This lets you separate framework activity from actual database round trips.

**Key points**
- Startup establishes the repository proxy and entity mapping, not the conditions for a particular request.
- Query by Example and explicit Specifications converge on Criteria predicates through different callbacks.
- A count may build and evaluate the same filter against a second query root.
- SQL and bind logs show what went to the database, not which plan PostgreSQL chose.

## Avoid Costly Mistakes

A bad query is sometimes faster than the correct one because it is returning the wrong rows. Before tuning the database, pin down which tickets should match. For this search, the test that matters most is an unassigned ticket in a different workspace. Give it high priority so it would show up near the top if the condition were wrong.

```mermaid
flowchart TD
    Ticket["Candidate ticket"] --> Workspace["Workspace matches?"]
    Workspace -->|No| Reject["Exclude ticket"]
    Workspace -->|Yes| Priority["Priority at least 4?"]
    Priority -->|No| Reject
    Priority -->|Yes| Assignment["Maya or unassigned?"]
    Assignment -->|No| Reject
    Assignment -->|Yes| Include["Include ticket"]
```

1. **Candidate ticket** is any stored row the logical filter must classify.
2. **Workspace matches?** sends a ticket from any other workspace to **Exclude ticket**. A retail ticket moves to **Priority at least 4?**.
3. **Priority at least 4?** sends lower priorities to **Exclude ticket**. A qualifying priority moves to **Maya or unassigned?**.
4. **Maya or unassigned?** sends another agent's ticket to **Exclude ticket** and sends Maya's or an unassigned ticket to **Include ticket**.
5. **Include ticket** means the row belongs in the result set before sorting and paging. This is the logic of the filter, not a promise that PostgreSQL evaluates expressions in that order.

There are two tempting shortcuts that break the workspace boundary. The first is to ask Query by Example to `matchingAny()`. That switches the combination of included properties from `AND` to `OR`; with a workspace and an open status in the probe, it admits open tickets from any workspace and resolved tickets from the selected workspace. The second is to tack `or(unassigned())` onto an already workspace-scoped Specification. That gives the unassigned branch no workspace requirement.

```java
package com.example.tickets;

import org.springframework.data.domain.Example;
import org.springframework.data.domain.ExampleMatcher;
import org.springframework.data.jpa.domain.Specification;

public final class TicketFilterComparison {

    private TicketFilterComparison() {
    }

    public static Example<Ticket> wrongOpenExample(String workspace) {
        Ticket probe = new Ticket(workspace, null, Ticket.Status.OPEN, null, null);
        return Example.of(probe, ExampleMatcher.matchingAny()); // Workspace OR status.
    }

    public static Example<Ticket> rightOpenExample(String workspace) {
        Ticket probe = new Ticket(workspace, null, Ticket.Status.OPEN, null, null);
        return Example.of(probe, ExampleMatcher.matchingAll()); // Workspace AND status.
    }

    public static Specification<Ticket> wrongTriage(String workspace, String assignee) {
        return TicketSpecifications.inWorkspace(workspace)
                .and(TicketSpecifications.hasMinimumPriority(4))
                .and(TicketSpecifications.assignedTo(assignee))
                .or(TicketSpecifications.unassigned()); // OR applies to the whole left side.
    }

    public static Specification<Ticket> rightTriage(String workspace, String assignee) {
        return TicketSpecifications.inWorkspace(workspace)
                .and(TicketSpecifications.hasMinimumPriority(4))
                .and(TicketSpecifications.assignedTo(assignee)
                        .or(TicketSpecifications.unassigned())); // Only assignment is optional.
    }
}
```

With the wrong triage filter, a priority-1 unassigned ticket in `billing` qualifies. The corrected filter excludes it. Test the opposite edges too: an unassigned retail ticket with priority 4 should match, and a priority-5 retail ticket assigned to another agent should not. Those three cases catch both a leaked `OR` and an assignment filter that has been dropped altogether.

Once the results are correct, look at both SQL statements that a page can require. A *query plan* is PostgreSQL's choice of operations for reading, filtering, and sorting rows. The database may find the first 25 matches quickly with a suitable index but still have to examine many entries to count every match. Compare plans on realistic data, including the largest workspace and the most common filter values. The following statements illustrate the triage predicate; they are not a claim about Hibernate's exact SQL formatting.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, workspace, title, status, priority, assignee
FROM tickets
WHERE workspace = 'retail'
  AND priority >= 4
  AND (assignee = 'maya' OR assignee IS NULL)
ORDER BY priority DESC, id ASC
LIMIT 25;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*)
FROM tickets
WHERE workspace = 'retail'
  AND priority >= 4
  AND (assignee = 'maya' OR assignee IS NULL);
```

`ANALYZE` actually runs each statement; use a representative test database before trying expensive searches against production. `BUFFERS` reports how the query used PostgreSQL's data buffers. Compare the rows processed to the rows returned. An index starting with `workspace` and continuing with the triage sort keys is a candidate for the content query, not a guarantee. Its usefulness depends on how many rows in a workspace pass the remaining conditions and on the cost of maintaining the index on writes.

The example search has a different cost. An ordinary index on `title` does not automatically support a predicate on `lower(title)`. A prefix can be easier to index than a contains search, which starts with a wildcard, but collation and index configuration still matter. Inspect the real SQL and plan before adding an index or changing `startsWith()` to `contains()`. Query by Example does not make a text search cheap.

Under load, also watch what clients ask for. The code fixes the page size at 25, but a very deep page can still make PostgreSQL skip many rows, and a total can be expensive even on page zero. If the screen only needs to know whether more results exist, change its contract to avoid an exact total. If users repeatedly traverse deep pages, consider continuation from the last sort values instead of increasing offsets. The stable `priority`, `id` order defines how ties are resolved; it does not freeze results while other requests edit tickets.

**Key points**
- Test a row outside the workspace that satisfies an alternative condition.
- Measure content and count separately; they answer different questions and can have different costs.
- Control page depth and matching rules as well as page size.

## What Query by Example Is NOT

```mermaid
flowchart LR
    Example["Example.of"] --> Scalars["Simple property matches"]
    Range["Range or grouped OR"] --> Spec["Specification"]
    Null["Explicit IS NULL"] --> Spec
    Related["Collection membership"] --> Query["Explicit query"]
```

1. **Example.of** packages the probe for **Simple property matches**, such as enum equality and a title prefix.
2. **Range or grouped OR** needs a **Specification** here because the comparison operator and grouping must be explicit.
3. **Explicit IS NULL** also goes to **Specification** here. It expresses an unassigned ticket without changing how every other null field is interpreted.
4. **Collection membership** calls for an **Explicit query** that states how related rows qualify, instead of trying to put a collection of sample elements in the probe.

### Not a General Boolean Builder

`matchingAll()` and `matchingAny()` apply to the included probe predicates as a group. They do not express a mixture such as `workspace AND (status OR title)`, nor do they give a numeric value a comparison operator. Putting `4` into a priority property asks for equality, not `>= 4`. Use the explicit `hasMinimumPriority` and composed assignment Specification when the structure of the condition is part of the requirement.

### Not a Way to Distinguish Every Kind of Missing Value

The default matcher ignores null probe properties. That makes missing form fields convenient, but it also means that an unset assignee cannot mean “only unassigned.” `withIncludeNullValues()` changes the null policy for non-ignored properties across the matcher. It is not a switch for just the assignee. An unset title and status could then become `IS NULL` conditions as well, even though no persisted ticket in this schema can satisfy them. The `unassigned()` Specification targets just the one field the user asked about.

### Not a Collection Query

Spring Data JPA can interpret nested singular properties, but Query by Example does not match on collections or maps. If the model later gives a ticket many tags, “has both `fraud` and `refund` tags” is not a request to compare a sample collection for equality. It asks whether related rows satisfying two conditions exist. Use an explicit query for that question, whether written as a Specification with Criteria expressions or as a fixed repository query. A fixed query is often clearer when the whole condition is known in advance and only its values change.

**Key points**
- `matchingAny()` changes the whole combination; it does not create one local alternative.
- An absent filter and a request for `IS NULL` are different inputs.
- Use an explicit query when related rows or boolean grouping carry business meaning.

## Putting It All Together

Keep the repository shared and the input contracts separate. The simple form maps optional scalar values to a fresh probe. The triage form maps range and assignment choices to predicates. Both services require the authorized workspace, and neither tries to infer it from a ticket supplied by the caller. If a form has one fixed search shape, a named repository query can still be simpler than either dynamic approach.

```mermaid
flowchart TD
    Input["Validated search input"] --> Shape["Filter shape"]
    Shape -->|Simple comparisons| Probe["Fresh probe and matcher"]
    Shape -->|Explicit conditions| Specs["Grouped Specifications"]
    Probe --> Repo["Scoped repository query"]
    Specs --> Repo
    Repo --> Check["Check rows and SQL"]
```

1. **Validated search input** includes the workspace taken from the authorization decision, a valid page number, and the form values normalized for that search.
2. **Filter shape** selects the representation according to the operators the form supports.
3. **Fresh probe and matcher** express simple comparisons and omit values the user did not supply.
4. **Grouped Specifications** express ranges, explicit null checks, and alternatives within the required workspace condition.
5. **Scoped repository query** runs either representation with a fixed page size and deterministic sort.
6. **Check rows and SQL** verifies that the returned rows obey the form contract and that the statements do acceptable work on representative data.

Start with a fixture that can fail for the right reasons. Give `retail` an open priority-5 ticket titled `Payment declined`, assigned to `maya`; an open priority-4 ticket titled `PAYMENT pending`, unassigned; and an open priority-5 ticket titled `Payment reversed`, assigned to `noah`. Give `billing` an open priority-5 ticket titled `Payment flagged`, unassigned. Keep those values fixed so failures explain themselves.

The example search for open retail tickets with the prefix `pay` should return all three retail titles. The triage search for retail tickets at priority 4 or above, assigned to Maya or unassigned, should return `Payment declined` and `PAYMENT pending`, in that order. Removing a title filter should leave the workspace condition in place. Removing the assignee while keeping the unassigned flag should leave only `PAYMENT pending`. These assertions test the meaning of the search, not the order of predicates in Hibernate's SQL.

Run those checks against PostgreSQL, then use a larger fixture to inspect the plans and force the page count case. A tiny fixture can establish that the `OR` is in the right place; it cannot tell you whether counting a large workspace will meet your latency budget. Keep those two checks separate so a performance adjustment cannot quietly weaken the filter.

**Key points**
- Let the form's filter operators determine the representation.
- Verify positive matches, excluded rows, and absent inputs before tuning.
- Check PostgreSQL plans with realistic workspace sizes and retain the required scope when changing query shape.
