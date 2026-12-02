# Soft Deletes and Filters

Nora runs support for the Atlas workspace. She removes an outdated email reply called `welcome`. The reply disappears from the picker, but when her team asks for the old wording, she has to ask an engineer to recover it from a backup.

The team replaces the physical delete with an update that marks the row as deleted. Nora can now recover the original. But the picker’s list and count disagree because only the list excludes deleted rows. And when Nora tries to create a new `welcome`, the old row still owns that name.

The fix starts by separating three rules. Work in the reply picker uses live rows only. A separate maintenance operation can see archived rows. PostgreSQL lets a live reply reuse an archived reply’s name, but refuses to restore the old one while the replacement is live.

Channel selection is a different rule. The picker can show email or chat replies, and its list and count should use the same selection. Unlike deletion, that restriction should be optional and should last only for the operation that needs it.

**A soft delete marks a row as deleted without removing it, while a Hibernate filter adds an optional SQL restriction to mapped reads in one Hibernate session.**

## Keep the Row, Hide the Reply

A saved reply has an ID, a workspace, a channel, and a *slug*: the short name agents recognize, such as `welcome`. The ID identifies one row for as long as that row exists. The slug identifies one **live** reply within a workspace. Those are different promises. Nora can reuse a slug without overwriting the original reply or changing what its ID refers to.

```mermaid
flowchart LR
    Live["Live reply"] --> Archive["Archive"]
    Archive --> Archived["Archived reply"]
    Archived --> Restore["Restore"]
    Restore --> Live
    Archived --> Purge["Purge"]
    Purge --> Gone["No row"]
```

1. **Live reply** is available to the picker. **Archive** changes its visibility marker, not its ID or content.
2. **Archive** produces an **Archived reply**. Normal reads omit it, but the stored row remains available to an authorized maintenance operation.
3. **Restore** changes an **Archived reply** back to a **Live reply** if its slug is available. Both states refer to the same ID.
4. **Purge** physically deletes an **Archived reply**, leaving **No row** to restore.

Create the table and the uniqueness rule in a versioned database migration, a SQL change applied in a known order. The example uses a Boolean marker named `deleted`. `NOT NULL` gives the marker exactly two states; there is no third state in which the row is neither clearly live nor clearly archived.

```sql
-- V1__create_saved_reply.sql
create table saved_reply (
    id uuid primary key,
    workspace_id uuid not null,
    slug varchar(80) not null,
    channel varchar(24) not null,
    body varchar(2000) not null,
    deleted boolean not null default false
);

-- Only live replies compete for a workspace slug.
create unique index saved_reply_live_slug_uq
    on saved_reply (workspace_id, slug)
    where deleted = false;
```

This is a *partial unique index*: PostgreSQL enforces uniqueness only among rows that satisfy the index predicate. The predicate is part of the product rule. It is not just a performance tweak. An ordinary unique index enforces a different rule:

```sql
-- Wrong for reusable slugs: archived rows still compete for the name.
create unique index saved_reply_slug_forever_uq
    on saved_reply (workspace_id, slug);
```

Do not add that second index. If you are introducing soft deletion to an existing table, inspect its existing unique constraints and indexes. Adding the partial index does not remove a stricter constraint that is already there. Plan the replacement so live uniqueness stays enforced throughout the migration.

Decide whether names should be reusable before choosing the index. A picker label such as `welcome` is a good candidate. A name used as a permanent external reference may not be: a client resolving that name later could reach a different row. Keep permanent references tied to an immutable identifier or reserve their names forever.

**Key points**
- Archive changes visibility; purge removes the row.
- Row identity and live-name uniqueness are separate rules.
- A partial unique index enforces live-name uniqueness under concurrent writes.

## Map the Delete and Scope the Read

Hibernate’s `@SoftDelete` tells the ORM to maintain the indicator and exclude archived rows from ordinary entity reads. With `SoftDeleteType.DELETED`, `true` means deleted. The entity does not need a writable `deleted` field: the mapping owns that column, and the service exposes an archive operation instead of a flag setter.

A Hibernate *session* holds the persistence context, the set of entity instances Hibernate is tracking for a unit of work. `@FilterDef` declares a named filter and its parameter types. `@Filter` attaches it to a mapping and supplies a SQL condition. This filter uses the database column `channel`, not a Java property path. Declaring it does not enable it.

```java
package com.example.replies;

import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

import org.hibernate.annotations.Filter;
import org.hibernate.annotations.FilterDef;
import org.hibernate.annotations.ParamDef;
import org.hibernate.annotations.SoftDelete;
import org.hibernate.annotations.SoftDeleteType;

@Entity
@Table(name = "saved_reply")
@SoftDelete(strategy = SoftDeleteType.DELETED, columnName = "deleted")
@FilterDef(
        name = "replyChannel",
        parameters = @ParamDef(name = "channel", type = String.class),
        applyToLoadByKey = true
)
@Filter(name = "replyChannel", condition = "channel = :channel")
public class SavedReply {

    @Id
    private UUID id;

    @Column(name = "workspace_id", nullable = false, updatable = false)
    private UUID workspaceId;

    @Column(nullable = false, length = 80)
    private String slug;

    @Column(nullable = false, length = 24)
    private String channel;

    @Column(nullable = false, length = 2000)
    private String body;

    protected SavedReply() {
    }

    public SavedReply(UUID workspaceId, String slug, String channel, String body) {
        this.id = UUID.randomUUID();
        this.workspaceId = workspaceId;
        this.slug = slug;
        this.channel = channel;
        this.body = body;
    }

    public UUID id() {
        return id;
    }

    public String slug() {
        return slug;
    }

    public String channel() {
        return channel;
    }
}
```

The browse operation runs two entity queries: one returns the first 50 matches, and one counts all matches. Both explicitly restrict the workspace. The channel filter adds the same channel restriction to both. The caller must already have checked that the current user may read or change the supplied workspace. Neither the variable name `authorizedWorkspaceId` nor the Hibernate filter performs that check.

```mermaid
flowchart LR
    Browse["Browse call"] --> Filter["Session filter"]
    Filter --> List["List query"]
    Filter --> Count["Count query"]
    List --> Result["Browse result"]
    Count --> Result
```

1. **Browse call** receives an authorized workspace ID and a channel and opens the read operation.
2. **Session filter** binds the channel on the current Hibernate session before either query runs.
3. **List query** restricts the workspace explicitly. Hibernate also applies the live-row rule and the channel filter before PostgreSQL limits the result to 50 rows.
4. **Count query** uses the same explicit workspace and the same two Hibernate restrictions, without the 50-row limit.
5. **Browse result** combines the summaries and the count. The service disables the filter before returning control to the caller.

```java
package com.example.replies;

import java.util.List;
import java.util.UUID;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;

import org.hibernate.Session;
import org.springframework.orm.jpa.SharedEntityManagerCreator;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class SavedReplies {

    private final EntityManager entityManager;

    public SavedReplies(EntityManagerFactory entityManagerFactory) {
        this.entityManager =
                SharedEntityManagerCreator.createSharedEntityManager(entityManagerFactory);
    }

    @Transactional
    public UUID create(UUID authorizedWorkspaceId, String slug, String channel, String body) {
        SavedReply reply = new SavedReply(authorizedWorkspaceId, slug, channel, body);
        entityManager.persist(reply);
        return reply.id();
    }

    @Transactional
    public boolean archive(UUID authorizedWorkspaceId, UUID replyId) {
        SavedReply reply = entityManager.createQuery("""
                select reply from SavedReply reply
                where reply.workspaceId = :workspaceId and reply.id = :replyId
                """, SavedReply.class)
                .setParameter("workspaceId", authorizedWorkspaceId)
                .setParameter("replyId", replyId)
                .getSingleResultOrNull();

        if (reply == null) {
            return false;
        }

        entityManager.remove(reply); // Hibernate archives this mapped entity.
        return true;
    }

    @Transactional(readOnly = true)
    public ReplyPage browse(UUID authorizedWorkspaceId, String channel) {
        Session session = entityManager.unwrap(Session.class);
        if (session.getEnabledFilter("replyChannel") != null) {
            throw new IllegalStateException("Browse must own the replyChannel filter");
        }

        var filter = session.enableFilter("replyChannel");
        try {
            filter.setParameter("channel", channel);

            List<ReplySummary> items = entityManager.createQuery("""
                    select reply from SavedReply reply
                    where reply.workspaceId = :workspaceId
                    order by reply.slug
                    """, SavedReply.class)
                    .setParameter("workspaceId", authorizedWorkspaceId)
                    .setMaxResults(50)
                    .getResultList()
                    .stream()
                    .map(reply -> new ReplySummary(reply.id(), reply.slug(), reply.channel()))
                    .toList();

            long total = entityManager.createQuery("""
                    select count(reply) from SavedReply reply
                    where reply.workspaceId = :workspaceId
                    """, Long.class)
                    .setParameter("workspaceId", authorizedWorkspaceId)
                    .getSingleResult();

            return new ReplyPage(items, total);
        } finally {
            session.disableFilter("replyChannel"); // Do not affect later reads.
        }
    }

    public record ReplySummary(UUID id, String slug, String channel) {
    }

    public record ReplyPage(List<ReplySummary> items, long total) {
    }
}
```

Call these public methods through the Spring-managed service so that Spring applies their transaction boundaries. The injected factory is shared; the `EntityManager` reference created from it is a proxy that locates the current transaction’s actual entity manager. The service does not keep one mutable Hibernate session for all callers.

The `finally` block matters even when transactions are short. A caller can already have a transaction, in which case `browse` can join it. Leaving the filter enabled would change later queries in that transaction. The guard also prevents `browse` from replacing an outer operation’s parameter and then disabling a filter it did not enable.

For one query, prefer a plain `and reply.channel = :channel` predicate. It puts the whole rule where you can review it. A session filter earns its cost when several mapped reads in a bounded operation must share the same restriction. Here, the list and count do. That gives them matching predicates, not necessarily matching snapshots: at PostgreSQL’s default `READ COMMITTED` isolation, a concurrent archive can commit between the two statements.

**Key points**
- `@SoftDelete` defines the normal entity visibility rule; `replyChannel` is optional.
- Keep the workspace predicate explicit, even when a filter is enabled.
- Own the filter for a bounded operation and disable it in `finally`.

## Under the Hood

At startup, Hibernate builds the mapping model for its `SessionFactory`, which implements the JPA `EntityManagerFactory` contract. The mapping records `saved_reply.deleted` as the soft-delete indicator and `false` as the live value. Hibernate also records that `replyChannel` has a `String` parameter and that its restriction may apply to loads by identifier. Startup builds the rules; it does not select a channel for a future request.

At runtime, Spring’s transaction interceptor runs when a caller invokes `archive` through the service bean. `JpaTransactionManager` starts or joins the transaction and makes its entity manager available on the current thread. The service’s shared `EntityManager` proxy delegates to that manager. The workspace-and-ID query first loads a live reply into the persistence context. If it finds none, the service returns `false` and never calls `remove`.

```mermaid
sequenceDiagram
    participant T as Spring transaction management
    participant A as App
    participant S as Session
    participant Q as Queue
    participant H as Hibernate transaction
    participant J as JDBC
    participant P as Postgres
    T->>A: invoke archive in transaction
    A->>S: remove managed reply via shared EntityManager
    S->>Q: enqueue delete action
    S-->>A: return from remove
    A-->>T: archive method returns true
    T->>H: EntityTransaction.commit()
    H->>S: flush before transaction completion
    S->>Q: execute queued action
    Q->>J: bind and execute update via persister
    J->>P: update live row
    H->>J: commit connection
    J->>P: commit transaction
```

1. **App** calls `entityManager.remove(reply)`. Hibernate’s `SessionImpl` receives the call for a managed reply and dispatches a delete event.
2. **Session** handles the event through `DefaultDeleteEventListener`. Hibernate marks the instance deleted in the persistence context and puts an `EntityDeleteAction` on the `ActionQueue`, shown as **Queue**. That records work to do; it is not a committed database change.
3. The service method returns to Spring’s transaction interceptor. For the top-level call shown, `JpaTransactionManager` calls `EntityTransaction.commit()`. Hibernate flushes pending changes before the database commit. A *flush* sends changes to the database within the still-open transaction.
4. **Session** flushes **Queue**. The `EntityDeleteAction` invokes the entity persister’s delete machinery. The persister is Hibernate’s runtime description of how to load and write this entity. Its soft-delete mapping substitutes an update for a physical delete.
5. **Queue** reaches **JDBC** through Hibernate’s mutation execution code. The JDBC driver sends the prepared update to **Postgres**, which changes the row for that ID only if it is still live.
6. Hibernate’s resource-local transaction machinery commits the connection through **JDBC**. **Postgres** commits the transaction. A subsequent plain `SELECT` in another `READ COMMITTED` transaction can now see the archived state; one that already took its snapshot keeps that view.

Here is the shape of the write for this mapping. `?` denotes a JDBC parameter. The workspace was checked in the preceding load; Hibernate’s entity mutation identifies the row by its primary key. The live-state predicate guards the state transition. It does not authorize the caller or express which version of the reply a user last saw.

```sql
-- Representative SQL at flush, not at the call to remove.
update saved_reply
set deleted = true
where id = ? and deleted = false;
```

The browse call takes a different path. `Session.enableFilter` puts an enabled filter into the session’s `LoadQueryInfluencers`, which holds settings that affect how Hibernate loads data. `setParameter` supplies the channel value for that filter. Neither call sends SQL. Both happen on the thread running the transaction; Hibernate does not pool the filter state with JDBC connections.

When Hibernate translates the entity query for execution, it builds a SQL syntax tree: an internal representation of the tables, joins, and expressions that will become SQL. The explicit workspace predicate comes from the query text. The soft-delete predicate comes from the mapping. The channel predicate comes from the enabled filter. The count goes through the same restriction assembly, but selects a scalar count rather than loading reply entities.

```sql
-- Representative browse SQL. Aliases omitted for clarity.
select id, workspace_id, slug, channel, body
from saved_reply
where workspace_id = ?
  and deleted = false
  and channel = ?
order by slug
fetch first ? rows only;
```

The `applyToLoadByKey = true` setting deserves attention. By default, a Hibernate filter does not constrain a load by identifier, such as `find`. With the setting enabled, Hibernate applies the filter when it has to load the row by key. It does not remove instances from the persistence context or retroactively filter a collection that has already been loaded. A `find` satisfied by an instance already managed in the same context is not a fresh database visibility check. Test key loads with a fresh context when that behavior matters.

Hibernate sends the SQL with bound values through JDBC. PostgreSQL chooses the access path and returns matching rows. Hibernate turns the list query’s rows into managed entities, reusing an existing managed instance for the same identity when appropriate. In this example, the service converts the entities into summaries before leaving the transaction. The summaries do not require a session later.

### See It Yourself

Add the JPA starter `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver to a Boot application. Apply the table migration before startup. In `application.yml`, point Boot at the development database, ask Hibernate to validate the schema rather than create it, and disable the web-layer option that would otherwise keep a persistence context open for the request.

```yaml
spring:
  datasource:
    url: "${REPLIES_JDBC_URL}"
    username: "${REPLIES_DB_USER}"
    password: "${REPLIES_DB_PASSWORD}"
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Create a reply, browse its channel, and archive it. In the SQL log, look for a workspace-scoped `SELECT` followed by an `UPDATE`, not a `DELETE`. Put breakpoints in `DefaultDeleteEventListener` and `EntityDeleteAction.execute` to see scheduling and execution separately. Browse again and compare the list and count predicates. Use bind-value logging only with disposable or appropriately protected data; the log can expose values such as saved reply text.

**Key points**
- `remove` schedules an entity lifecycle action; flush sends the soft-delete update.
- The workspace, deletion, and channel predicates come from three different places.
- Enabling a filter does not re-check entities already managed by the session.

## Restore and Retain in Production

Restoring a row is a separate write, not a change to the filter. Disabling `replyChannel` removes the channel restriction, but an archived reply is still excluded by `@SoftDelete`. Give maintenance callers a SQL read that intentionally selects archived rows and a conditional update that restores exactly one row.

```mermaid
flowchart LR
    Request["Restore request"] --> Update["Conditional update"]
    Update --> NoMatch["No archived match"]
    Update --> Index["Live slug index"]
    Index --> Restored["Row restored"]
    Index --> Conflict["Slug conflict"]
```

1. **Restore request** supplies an authorized workspace and the archived reply’s ID.
2. **Conditional update** looks for that exact workspace and ID with `deleted = true`.
3. **No archived match** means the update affects zero rows. The caller does not learn whether the ID is absent, belongs elsewhere, or is already live.
4. **Live slug index** checks the new live row against the workspace’s live slugs.
5. **Row restored** means the update succeeds and the transaction commits with the original ID.
6. **Slug conflict** means PostgreSQL rejects the update because another live reply owns the slug. The failed transaction does not restore the row.

The maintenance read returns an *unmanaged projection*: a record containing selected columns, not a JPA entity registered in the persistence context. That distinction keeps archived entity state out of the normal write model. The query returns a bounded list ordered by ID; it does not promise chronological history.

```java
package com.example.replies;

import java.util.List;
import java.util.UUID;

import javax.sql.DataSource;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class SavedReplyMaintenance {

    private final JdbcClient jdbc;

    public SavedReplyMaintenance(DataSource dataSource) {
        this.jdbc = JdbcClient.create(dataSource);
    }

    @Transactional(readOnly = true)
    public List<ArchivedReply> archived(UUID authorizedWorkspaceId) {
        return jdbc.sql("""
                select id, slug, channel
                from saved_reply
                where workspace_id = :workspaceId and deleted = true
                order by id
                limit 50
                """)
                .param("workspaceId", authorizedWorkspaceId)
                .query((row, rowNumber) -> new ArchivedReply(
                        row.getObject("id", UUID.class),
                        row.getString("slug"),
                        row.getString("channel")))
                .list();
    }

    @Transactional
    public boolean restore(UUID authorizedWorkspaceId, UUID replyId) {
        return jdbc.sql("""
                update saved_reply
                set deleted = false
                where workspace_id = :workspaceId
                  and id = :replyId
                  and deleted = true
                """) // Keep the archived-state check in the write itself.
                .param("workspaceId", authorizedWorkspaceId)
                .param("replyId", replyId)
                .update() == 1;
    }

    public record ArchivedReply(UUID id, String slug, String channel) {
    }
}
```

`DataSource` is JDBC’s Java SE interface, so its package remains `javax.sql`; JPA types come from `jakarta.persistence`. With Boot’s Hibernate JPA transaction manager and the same configured data source, `JdbcClient` uses the transaction-bound JDBC connection. Call maintenance from a separately authorized entry point with no enclosing application transaction. `@Transactional` does not by itself guarantee a fresh transaction: by default, it joins one if present.

Do not fetch the live slug first and treat an empty result as permission to restore. Another transaction can insert the replacement after that read. Let the update reach the unique index. If a competing transaction holds the key, PostgreSQL can wait for it to finish. One write can then succeed while the other fails. At the application boundary, translate a violation of `saved_reply_live_slug_uq` into a specific message such as “Archive or rename the live reply first.” Handle it after the failing transaction unwinds; do not catch a PostgreSQL statement failure and keep issuing writes in that transaction.

Raw JDBC writes have a cost: Hibernate did not schedule the change. They do not refresh an instance already held in a persistence context or tell Hibernate to invalidate shared cache entries. This example keeps maintenance separate from ordinary entity work and does not enable shared entity or query-result caching. If you add those caches, design invalidation for maintenance paths before relying on the cached data.

Under load, the 50-row limit bounds returned items, not necessarily rows examined. The live slug index excludes archived rows and can support the browse ordering for a workspace, but the channel condition may still discard many candidates. The exact count can also dominate the cost of the page. Check the actual plan against realistic channel distributions and archive sizes before adding an index or keeping a total that the UI does not need.

```sql
explain (analyze, buffers)
select id, workspace_id, slug, channel, body
from saved_reply
where workspace_id = '4ae26119-2106-414a-a064-06313000bb0a'
  and deleted = false
  and channel = 'email'
order by slug
limit 50;
```

`EXPLAIN ANALYZE` executes the query. Use representative development data and compare rows examined with rows returned. Archived rows still take table space, and marking a row deleted creates an obsolete row version for PostgreSQL’s vacuum process to clean up. Vacuum can reclaim that obsolete version; it does not remove the current archived row.

Decide separately how long to retain archives. A Boolean says **whether** a row is archived, not **when** it became eligible for purge. This sample does not run an age-based purge. For an approved purge of one known row, guard the delete with the state you expect. Otherwise a row restored before the purge runs can be deleted physically.

```sql
-- $1 is the approved workspace ID; $2 is the approved reply ID.
delete from saved_reply
where workspace_id = $1
  and id = $2
  and deleted = true;
```

If a retention policy says “purge after 90 days,” record the archive time transactionally before implementing that job. Purge in bounded transactions and verify what references a reply. A foreign key can continue to reference an archived row because the row still exists. A database `ON DELETE` action does not run when the archive operation merely updates the marker.

**Key points**
- Restore with a conditional update and let the live index arbitrate collisions.
- Keep direct SQL maintenance separate from managed entity work.
- Bound reads and purges, and measure the scan and count costs.
- Record a reliable archive time before automating age-based retention.

## What Soft Deletes and Filters Are NOT

```mermaid
flowchart LR
    Flag["Deletion marker"] --> ORM["ORM visibility"]
    Flag --> Row["Retained row"]
    SQL["Direct SQL"] -->|can access| Row
```

1. **Deletion marker** determines **ORM visibility** for normal reads of the mapped entity. Setting it to deleted hides the reply from those reads.
2. **Deletion marker** leaves a **Retained row** containing the original data. It does not record who made the change or remove the contents.
3. **Direct SQL** can still reach the **Retained row**. The caller’s privileges and the SQL it sends determine what it can read or modify.

### Not an authorization boundary

The channel filter selects a slice of data, not who may read it. Hibernate does not append the filter or the soft-delete predicate to SQL you write yourself. A report that copies the live picker’s intent into a direct SQL query must spell out the same visibility conditions.

```sql
-- Wrong for a live report: this also returns archived email replies.
select id, slug
from saved_reply
where workspace_id = $1 and channel = $2;

-- Right for a live report: preserve workspace, channel, and live status.
select id, slug
from saved_reply
where workspace_id = $1 and channel = $2 and deleted = false;
```

The second query still needs an authorized workspace ID. Checking that a row belongs to a workspace is not the same as checking that the caller may access that workspace. Do the access check at the entry point, before invoking the read or mutation.

### Not a bulk lifecycle contract

A bulk mutation sends a set-based statement to the database. It is not a loop over `EntityManager.remove`. Do not assume it runs per-entity callbacks, walks ORM cascades, or synchronizes entities already in memory. Verify SQL and effects for the exact API you use. In particular, a native `DELETE FROM saved_reply` is a physical delete; the entity annotation does not rewrite it.

Use the mapped `archive` operation when the intent is one entity lifecycle transition. If an operational job must archive many rows, give it its own contract: approved scope, explicit affected-row expectations, bounded transactions, and a plan for any managed state or caches it bypasses. Do not change a deletion API just to shorten a loop without checking which semantics you are giving up.

### Not an audit log or erasure

The flag does not record who clicked Archive, when it happened, why it happened, or how often the reply was restored. If those facts matter, store an audit event with the change. Meanwhile, the original reply body remains stored. A request to erase it needs a separate policy for purge, related records, and retained copies such as backups. “Not in the picker” satisfies neither of those requirements.

**Key points**
- A filter changes mapped reads; it does not grant or deny access.
- Bulk SQL is not interchangeable with entity lifecycle operations.
- Hidden data remains stored until an explicit erasure process removes it.

## Putting It All Together

Start with one rule you can test end to end: the same slug can identify at most one live reply in a workspace, and restoring an older reply must not displace its replacement. Run the test on PostgreSQL so it exercises the partial unique index as well as Hibernate’s SQL.

```mermaid
flowchart LR
    First["Create first"] --> Archive["Archive first"]
    Archive --> Replace["Create replacement"]
    Replace --> Conflict["Restore conflicts"]
    Conflict --> Remove["Archive replacement"]
    Remove --> Restore["Restore first"]
```

1. **Create first** makes the original email reply visible under `welcome`.
2. **Archive first** hides it from the picker without losing its ID.
3. **Create replacement** reuses `welcome` because the original is no longer in the live slug index.
4. **Restore conflicts** establishes that the original cannot take the name from a live replacement.
5. **Archive replacement** frees the slug again.
6. **Restore first** brings the original ID back to the live picker, with the replacement still archived.

Use the production migration to create the schema in a disposable PostgreSQL database. In a standalone sample, put the application class in the same package as the services and the entity so Boot discovers them.

```java
package com.example.replies;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class RepliesApplication {

    public static void main(String[] args) {
        SpringApplication.run(RepliesApplication.class, args);
    }
}
```

Add `spring-boot-starter-data-jpa-test` for the test. Do not wrap the test method in a transaction: you want the service calls to commit separately, and you want the failed restore to roll back without poisoning the next operation. The extra chat reply and second workspace make a missing channel or workspace predicate observable.

```java
package com.example.replies;

import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringBootTest
class SavedReplyLifecycleTest {

    private final SavedReplies replies;
    private final SavedReplyMaintenance maintenance;

    @Autowired
    SavedReplyLifecycleTest(SavedReplies replies, SavedReplyMaintenance maintenance) {
        this.replies = replies;
        this.maintenance = maintenance;
    }

    @Test
    void restoreKeepsOriginalIdentityWithoutDisplacingALiveReply() {
        UUID atlas = UUID.randomUUID();
        UUID otherWorkspace = UUID.randomUUID();
        UUID original = replies.create(atlas, "welcome", "email", "Original wording");
        UUID chat = replies.create(atlas, "hello", "chat", "Chat greeting");
        replies.create(otherWorkspace, "welcome", "email", "Another workspace");

        assertEquals(List.of(original), ids(replies.browse(atlas, "email")));
        assertEquals(1L, replies.browse(atlas, "email").total());
        assertEquals(List.of(chat), ids(replies.browse(atlas, "chat")));
        assertFalse(replies.archive(otherWorkspace, original));

        assertTrue(replies.archive(atlas, original));
        assertEquals(List.of(), ids(replies.browse(atlas, "email")));
        assertEquals(0L, replies.browse(atlas, "email").total());
        assertEquals(List.of(original), maintenance.archived(atlas).stream()
                .map(SavedReplyMaintenance.ArchivedReply::id)
                .toList());

        UUID replacement = replies.create(atlas, "welcome", "email", "New wording");
        assertThrows(DataIntegrityViolationException.class,
                () -> maintenance.restore(atlas, original));
        assertEquals(List.of(replacement), ids(replies.browse(atlas, "email")));

        assertTrue(replies.archive(atlas, replacement));
        assertTrue(maintenance.restore(atlas, original));
        assertEquals(List.of(original), ids(replies.browse(atlas, "email")));
    }

    private static List<UUID> ids(SavedReplies.ReplyPage page) {
        return page.items().stream().map(SavedReplies.ReplySummary::id).toList();
    }
}
```

The last assertion checks more than whether `welcome` is visible. It checks which row owns the name after restore. That is the distinction the original picker lost when it treated a display name, row identity, and visibility as one thing.

When you add a new read path, decide whether it belongs to live use, archive maintenance, or neither before writing its query. Then test the rule through that path. A JPQL picker, a JDBC report, and a purge job do not inherit the same guarantees merely because they touch the same table.

**Key points**
- Test archive, reuse, failed restore, and successful restore against the real database.
- Assert row identity as well as visibility.
- Keep ordinary reads, maintenance reads, and physical deletion as explicit paths.
