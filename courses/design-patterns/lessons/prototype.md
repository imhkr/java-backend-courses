# Prototype

At 08:55, two customers schedule billing exports. Both exports start from the same saved settings: include `invoice_id` and `total`, then keep invoices whose status is `ISSUED`. One customer asks for an extra `tax` column. The other wants the standard file.

The export service loads the saved settings once and keeps them in memory. To prepare the first export, it creates a new settings object but gives it the saved list of columns. Now two objects refer to one list. When the first export adds `tax`, the second export sees it too. Two requests do not even need to overlap for this bug to happen.

Loading the settings again for every job would give the service another chance to build separate lists, but it would also put a database read on every job's path. Starting from defaults is no better: it loses the status filter that an operator already chose and saved.

Instead, the service keeps a read-only template. Each job asks that template for a copy it can edit. The copy gets its own list of columns and its own list of allowed values for each filter. Immutable text values, such as `ISSUED`, can stay shared because neither job can change them.

**Prototype is a creational pattern in which a new object starts as a copy of an existing object, with an explicit rule for which state is copied and which state is shared.**

## Start With a Copy Contract

The source object in this example is an export template: a saved set of columns and filters. A filter pairs a field, such as `status`, with a list of accepted values. The destination is a draft: a job's working settings, which can change before the export runs. A *copy contract* states what the caller can do to that draft without affecting the source or another draft.

```mermaid
flowchart TD
    T["Saved template"] --> A["Draft A"]
    T --> B["Draft B"]
    A --> X["Add tax"]
    B --> Y["Keep standard columns"]
```
1. **Saved template** holds the baseline columns and filters. It does not change when a job starts.
2. **Saved template** creates **Draft A** with the same initial values in separate mutable containers.
3. **Saved template** also creates **Draft B** with its own containers. It does not copy **Draft A**.
4. **Draft A** reaches **Add tax** by changing only its own column list.
5. **Draft B** reaches **Keep standard columns** because it never received the list changed by **Add tax**.

Java variables of reference types hold references to objects. Assigning one variable to another copies the reference, not the object. Even creating a new outer object does not ensure independence: if both outer objects refer to the same mutable list, changing that list through either reference affects both. This is *aliasing*: more than one reference points to the same object.

A *shallow copy* does not recursively copy what its references point to. In this case, a new column list is enough for columns because its elements are `String` objects, which are immutable. A new filter list is not enough if its elements still lead to mutable lists of accepted values. You need to follow every path that a draft may write through, not just count the number of `new` expressions.

A useful contract is narrower than “copy everything.” Here, each draft owns its column list, filter list, and each filter's accepted-value list. The template and drafts may share immutable strings. The contract does not cover a job ID, a database connection, a file handle, or an upload in progress. Those belong to running an export, not to describing one.

That distinction helps you decide whether the pattern earns its place. Copying makes sense when an existing, configured specimen contains choices worth preserving. If all jobs use the same settings without edits, share the immutable template and stop there. If every job supplies its own complete settings, construct those directly rather than creating a specimen just to copy it.

**Key points**
- A fresh outer object does not guarantee fresh mutable state.
- Specify ownership for nested state, not just top-level fields.
- Copy settings that describe the work, not resources that perform it.

## Make Ownership Visible in Code

Use a method named `newDraft()` for the operation callers actually need. A generic `copy()` method would leave open whether the result is editable and whether it is the same type as the template. Here the two types are deliberately different: one is safe to share, and the other belongs to one job.

```mermaid
flowchart TD
    I["Caller lists"] --> T["ExportTemplate"]
    T --> N["newDraft"]
    N --> D["ExportDraft"]
    D --> M["Job edits"]
```
1. **Caller lists** are inputs from a loader or another caller. That caller may still hold references to them.
2. **ExportTemplate** takes read-only snapshots of container contents instead of retaining caller-owned mutable lists.
3. **newDraft** reads the template values and asks for a new editable copy.
4. **ExportDraft** allocates its own lists, including the nested lists used by filters.
5. **Job edits** reach only **ExportDraft** through its edit methods; they do not write back to **ExportTemplate**.

Start with the template. A Java record provides fields and accessors for a fixed set of values, but declaring a record does not make the objects referenced by its fields immutable. The compact constructors below address that gap. `List.copyOf` makes an unmodifiable snapshot of the input elements; it does not recursively copy them. The outer `filters` snapshot is safe because each `FilterRule` already protects its own list, and the remaining elements are immutable strings. Inputs must be non-null, and these lists do not permit null elements.

```java
package com.example.export;

import java.util.List;
import java.util.Objects;

public record ExportTemplate(List<String> columns, List<FilterRule> filters) {

    public ExportTemplate {
        columns = List.copyOf(columns); // Do not retain a mutable input list.
        filters = List.copyOf(filters);
    }

    public ExportDraft newDraft() {
        return new ExportDraft(this);
    }

    public record FilterRule(String field, List<String> values) {

        public FilterRule {
            Objects.requireNonNull(field, "field");
            values = List.copyOf(values); // Protect the nested list too.
        }
    }
}
```

The draft constructor implements the other half of the contract. It copies each list it plans to edit. A draft accessor returns a read-only snapshot rather than an internal list. That makes the edit methods the only way to change draft state. It also means `filterValues()` combines values from all matching rules into a snapshot; it does not expose individual mutable rules.

```java
package com.example.export;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

public final class ExportDraft {

    private final List<String> columns;
    private final List<EditableFilter> filters;

    ExportDraft(ExportTemplate template) {
        columns = new ArrayList<>(template.columns());
        filters = new ArrayList<>(template.filters().size());
        for (ExportTemplate.FilterRule rule : template.filters()) {
            filters.add(new EditableFilter(rule));
        }
    }

    public void addColumn(String column) {
        columns.add(Objects.requireNonNull(column, "column"));
    }

    public void allowValue(String field, String value) {
        String acceptedValue = Objects.requireNonNull(value, "value");
        for (EditableFilter filter : filters) {
            if (filter.field.equals(field)) {
                filter.values.add(acceptedValue);
                return;
            }
        }
        throw new IllegalArgumentException("Unknown filter: " + field);
    }

    public List<String> columns() {
        return List.copyOf(columns);
    }

    public List<String> filterValues(String field) {
        return filters.stream()
                .filter(filter -> filter.field.equals(field))
                .flatMap(filter -> filter.values.stream())
                .toList();
    }

    private static final class EditableFilter {

        private final String field;
        private final List<String> values;

        private EditableFilter(ExportTemplate.FilterRule rule) {
            field = rule.field();
            values = new ArrayList<>(rule.values()); // Own the list we edit.
        }
    }
}
```

This example uses one rule per field. If the service accepts templates from external input, validate that restriction when loading them or define how edits should target a particular rule. As written, `allowValue()` changes the first matching rule and reports an error if none matches. The copy operation preserves the supplied rules; it is not a place to silently repair them.

Test the contract by making changes on both sides of the ownership boundaries. First, mutate the input lists after building the template. Then mutate a draft at both the outer and nested levels. An equality check before mutation would miss the bug: a copied list and an aliased list can have exactly the same initial contents.

```java
package com.example.export;

import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ExportTemplateTest {

    @Test
    void inputsAndDraftEditsDoNotChangeTheBaseline() {
        var loadedColumns = new ArrayList<>(List.of("invoice_id", "total"));
        var loadedValues = new ArrayList<>(List.of("ISSUED"));
        var template = new ExportTemplate(
                loadedColumns,
                List.of(new ExportTemplate.FilterRule("status", loadedValues)));

        loadedColumns.add("debug");
        loadedValues.add("VOID");

        var first = template.newDraft();
        var second = template.newDraft();
        first.addColumn("tax");
        first.allowValue("status", "PAID");

        assertEquals(List.of("invoice_id", "total", "tax"), first.columns());
        assertEquals(List.of("ISSUED", "PAID"), first.filterValues("status"));
        assertEquals(List.of("invoice_id", "total"), second.columns());
        assertEquals(List.of("ISSUED"), second.filterValues("status"));
        assertEquals(List.of("invoice_id", "total"), template.columns());
        assertEquals(List.of("ISSUED"), template.filters().getFirst().values());
    }
}
```

**Key points**
- Snapshot mutable inputs when building a shared template.
- Allocate new containers along each path the draft can mutate.
- Test isolation by editing a draft, not by comparing two untouched copies.

## Under the Hood

Start at `template.newDraft()`. This is a regular Java method call on an `ExportTemplate` record. No container intercepts the call, and the JVM does not inspect the object's fields and decide what to copy. The constructor you wrote determines where every reference in the new draft comes from.

```mermaid
sequenceDiagram
    participant J as Job
    participant T as Template
    participant D as Draft
    participant L as Lists
    participant F as Filter
    J->>T: newDraft
    T->>D: construct draft
    D->>L: copy columns
    D->>L: allocate filter list
    loop Each rule
        D->>F: construct filter
        F->>L: copy accepted values
        F-->>D: filter ready
        D->>L: add filter
    end
    D-->>T: draft ready
    T-->>J: return draft
```
1. **Job** calls `newDraft()` on **Template** to start from its saved values.
2. **Template** calls the **Draft** constructor with its own reference so the constructor can read the baseline.
3. **Draft** builds an independent column list in **Lists**. Its entries still refer to the same immutable strings.
4. **Draft** allocates an empty filter list in **Lists**, using the template's rule count as its initial capacity.
5. For **Each rule**, **Draft** constructs a **Filter** that keeps the existing field name.
6. **Filter** copies the rule's accepted-value references into a new mutable list in **Lists** so later edits stay local.
7. **Filter** returns control to **Draft** after its constructor finishes. **Draft** adds the new filter reference to its filter list in **Lists**.
8. After the loop, **Draft** finishes construction and control returns to **Template**.
9. **Template** returns the new **Draft** reference to **Job**. Nothing in this call modifies the template.

### Before the First Job

In this service, a loader can construct `ExportTemplate` when it loads the saved settings at startup. The same code can construct a replacement when settings are refreshed. The record constructors establish the immutable baseline at that time, not each time a draft is made. `List.copyOf` is allowed to reuse a suitable unmodifiable list, so the contract promises an unmodifiable snapshot, not an extra allocation or a particular implementation class.

A Java constructor runs after storage has been allocated for a new instance. In the compact record constructors, reassigning the `columns`, `filters`, and `values` parameters changes what the compiler-generated field assignments store after the constructor body. The fields keep the snapshots, not the original mutable lists. That is why editing `loadedValues` in the test does not change the rule.

### On the Job Thread

At run time, `new ExportDraft(this)` creates a draft and runs its constructor synchronously. The template reference is available as a constructor parameter, but the draft does not store it. Its column and filter fields hold references to distinct `ArrayList` instances. An `ArrayList` stores element references in an array: placing a string reference in another list does not allocate a new string. That is enough for columns and field names because strings cannot be edited in place.

The nested loop handles a different data shape. The template's filter list contains `FilterRule` records. Each rule references an unmodifiable list of strings, which can safely be shared with other rules. The draft instead stores newly constructed `EditableFilter` objects, each pointing to a new list. Later, `allowValue()` walks the draft's filter list and calls `add` on the matching filter's own list. It has no write path to the template. `final` on the draft fields prevents replacing their references; it does not prevent adding to the referenced lists.

The work runs on whichever thread calls `newDraft()`, whether that thread is serving a request or running a background job. The pattern does not start a worker, take a lock, or hand off a task. Multiple callers can read the same immutable template, but each draft is intended for one owner. Submitting it to an executor can hand it to a worker; continuing to mutate it on the submitting thread while the worker reads it would break that ownership rule.

For `C` columns, `R` rules, and `V` accepted-value entries across those rules, draft construction takes time and additional storage proportional to `C + R + V`. It copies references and allocates containers and editable rules; it does not copy string characters. That work is paid per draft. The template's initial snapshots are a separate cost, paid when it is loaded or replaced.

### See It Yourself

Run `ExportTemplateTest` under a debugger. Break on `values = new ArrayList<>(rule.values())` in `EditableFilter` and step over it. Inspect `rule.values()` and `values`: the lists have equal contents, but they are different objects. Then break at `filter.values.add(acceptedValue)` and step over the call. `PAID` appears in the first draft's list only. Inspect the template and second draft in the test frame to confirm the other two lists still contain just `ISSUED`.

**Key points**
- The loader builds the baseline; each call constructs a draft on the caller's thread.
- Constructor code, not the JVM, defines which references are shared.
- Per-draft cost grows with copied list entries and rules, not string character count.

## Keep Copies Predictable in Production

A common mistake is to copy the first container you see and stop. This example illustrates the same aliasing problem using filter values instead of columns. The outer list is new, but its entries still refer to the caller's mutable accepted-value lists.

```java
package com.example.export;

import java.util.ArrayList;
import java.util.List;

public final class ShallowExportCopy {

    private ShallowExportCopy() {
    }

    public static List<List<String>> wrong(List<List<String>> templateValues) {
        return new ArrayList<>(templateValues); // Inner lists are still shared.
    }

    public static List<List<String>> isolated(List<List<String>> templateValues) {
        List<List<String>> draftValues = new ArrayList<>(templateValues.size());
        for (List<String> values : templateValues) {
            draftValues.add(new ArrayList<>(values)); // Copy the editable level.
        }
        return draftValues;
    }

    public static void main(String[] args) {
        var templateValues = List.<List<String>>of(
                new ArrayList<>(List.of("ISSUED")));

        isolated(templateValues).getFirst().add("PAID");
        System.out.println(templateValues);
        wrong(templateValues).getFirst().add("PAID");
        System.out.println(templateValues);
    }
}
```

```text
[[ISSUED]]
[[ISSUED, PAID]]
```

The outer list from `List.of` is unmodifiable, but the first inner list is not. That is why the wrong version can change the result of printing `templateValues` without adding anything to the outer list. The correct version protects the source from draft edits. It does not make concurrent edits to the source safe while the copy is in progress. That is one reason the production template is immutable at every level reachable through its accessors.

```mermaid
flowchart TD
    R["Job starts"] --> T["Capture current template"]
    T --> N["Need edits?"]
    N -->|"No"| S["Use template read-only"]
    N -->|"Yes"| D["Create draft and apply overrides"]
    S --> E["Run export"]
    D --> E
```
1. **Job starts** when work reaches the export service.
2. **Capture current template** selects one complete baseline for the job. A later settings refresh need not change that selection.
3. **Need edits?** asks whether the job overrides any baseline values before running.
4. On **No**, **Use template read-only** avoids a copy whose contents would never change.
5. On **Yes**, **Create draft and apply overrides** copies the editable settings and applies the job's overrides only to that draft.
6. Both paths reach **Run export** with settings that do not depend on another job's edits. The real exporter would need an input contract that accepts the chosen representation.

Under load, even correct drafts can become a problem. A *queue* holds work that is waiting for a worker. If a request creates the draft before placing work in a busy queue, each queued job keeps its private arrays and rules alive. Short-lived copies contribute to allocation and garbage-collection work; a backlog can make those objects live longer because the queue still references them. Copying as the worker begins avoids making drafts for jobs that time out or are canceled before they run.

Moving the copy later raises a product question: should a queued job use the settings accepted at submission or the settings active when it starts? Capture the immutable template reference at submission if acceptance-time settings matter. If old templates are large and jobs wait a long time, that choice still retains those templates, but jobs that selected the same template can share it rather than retaining separate copies.

When refreshes are possible, publish a whole replacement instead of editing the live template in place. *Publication* means making the new reference visible to other threads. A write to a `volatile` field publishes the replacement to readers of that field. The worker reads the field once for its copy, so a refresh cannot make it take columns from one version and filters from another.

```java
package com.example.export;

import java.util.Objects;

public final class ExportTemplateSlot {

    private volatile ExportTemplate current;

    public ExportTemplateSlot(ExportTemplate initial) {
        current = Objects.requireNonNull(initial, "initial");
    }

    public void replaceWith(ExportTemplate replacement) {
        current = Objects.requireNonNull(replacement, "replacement");
    }

    public ExportTemplate selectForStartingJob() {
        return current;
    }

    public ExportDraft newDraftForStartingJob() {
        ExportTemplate selected = selectForStartingJob();
        return selected.newDraft();
    }
}
```

This holder implements start-time selection. It does not order competing refreshes by version; if two writers race, the last write wins. If ordering matters, enforce it where refreshes are coordinated. Also revisit the cost of copying when the shape changes: adding a large list that jobs never edit is a reason to keep that part immutable and share it, not a reason to add it to the draft constructor by habit.

**Key points**
- Copying the outer list does not isolate an editable inner list.
- Decide whether a queued job uses submission-time or start-time settings.
- Publish complete immutable replacements and allocate drafts only when needed.

## What Prototype Is NOT

```mermaid
flowchart TD
    Q["What do you need?"] -->|"Configured starting point"| P["Explicit copy contract"]
    Q -->|"Same unedited values"| S["Share immutable settings"]
    Q -->|"Managed bean per lookup"| B["Spring prototype scope"]
    Q -->|"Field-by-field duplication"| C["Object clone semantics"]
```
1. **What do you need?** separates a requirement about existing values from a requirement about object creation or lifetime.
2. **Configured starting point** leads to **Explicit copy contract**: keep the values that matter and isolate state the caller will edit.
3. **Same unedited values** leads to **Share immutable settings**: there is no mutable state to isolate, so a per-job copy buys nothing.
4. **Managed bean per lookup** leads to **Spring prototype scope**: the container creates an instance when asked for the bean; it need not use another instance as a source.
5. **Field-by-field duplication** leads to **Object clone semantics**: copying fields at that level does not decide which referenced objects need independent ownership.

### Not a Mandate to Use `Cloneable`

`Cloneable` is a marker interface: it declares no methods. For an ordinary object, `Object.clone()` is protected, checks whether the object's class supports `Cloneable`, and, when allowed, performs a field-by-field shallow copy without running constructors. The reference fields in that copy initially refer to the same objects as the original's fields. An override can do extra work, but that extra work is where the ownership contract actually lives.

`newDraft()` uses normal constructors and returns a type designed for edits. It names the operation after the caller's intent and gives the constructor a direct place to allocate each mutable container. Use a copy constructor or a named method when that makes the contract easier to read. Prototype does not require a Java interface, a common base class, or a method named `clone`.

### Not Spring's Prototype Bean Scope

Spring usually creates beans from bean definitions, but the container can also expose an existing object registered as a singleton. `@Scope("prototype")` asks Spring to create a fresh bean when it resolves a request for that bean. It does not ask Spring to copy a configured object or duplicate the mutable state of its dependencies.

For example, if you inject a prototype-scoped dependency directly into a singleton bean, that dependency is resolved when the singleton is created. Calling a method on the singleton later does not repeat the lookup. If repeated bean creation is what you need, `ObjectProvider.getObject()` requests a bean on each call and respects its scope. For export settings, a direct `template.newDraft()` call already describes the required behavior without involving the container.

### Not a Reason to Copy Read-Only State

If the export only reads baseline settings, sharing one immutable template is the safest and cheapest choice here. Copying every list to be “extra safe” creates more allocations without making immutable data any safer. Conversely, wrapping mutable data in an unmodifiable view does not make it a stable baseline if another owner can still edit the original.

Nor should you copy an export's live execution state to reuse its settings. Duplicating a resource reference would still leave two objects pointing at the same resource. Reusing a saved filter is different from reusing an open output stream. Keep those lifetimes separate so the object that owns a stream is also the one responsible for closing it.

**Key points**
- `Object.clone()` does not give nested mutable state a new owner.
- Spring prototype scope controls bean creation, not copying from a specimen.
- Share immutable state when edits are not part of the job.

## Putting It All Together

Suppose the worker starts those two billing exports after a settings refresh. It should first select the saved template that applies to each job. If it uses start-time selection, `ExportTemplateSlot` takes care of that read. The first job then adds `tax` to its own draft, while the second uses the selected baseline unchanged. The settings stay separate from whatever writes the file.

```mermaid
flowchart TD
    L["Load saved settings"] --> T["Publish template"]
    T --> J["Job selects template"]
    J --> N["Need overrides?"]
    N -->|"Yes"| D["Create and edit draft"]
    N -->|"No"| S["Use selected template unchanged"]
    D --> W["Read final settings"]
    S --> W
    W --> E["Write export"]
```
1. **Load saved settings** reads the configured column and filter values. The loader is not on the per-draft path.
2. **Publish template** creates and shares a complete immutable snapshot, so callers cannot see it partially updated.
3. **Job selects template** captures one baseline according to the service's timing rule.
4. If the job needs overrides, **Create and edit draft** copies the writable parts and applies those overrides. Otherwise, **Use selected template unchanged** skips draft creation.
5. **Read final settings** obtains the values from the edited draft or the unchanged template.
6. **Write export** performs the external work from those values. The output resource is created and managed separately from the copy operation.

The following executable example creates drafts for both jobs to make the independence visible. In the real worker, the second job can skip that allocation if the exporter accepts the immutable template. The example prints the prepared settings rather than pretending to write a file.

```java
package com.example.export;

import java.util.List;

public final class BillingExportExample {

    public static void main(String[] args) {
        var saved = new ExportTemplate(
                List.of("invoice_id", "total"),
                List.of(new ExportTemplate.FilterRule("status", List.of("ISSUED"))));
        var templates = new ExportTemplateSlot(saved);

        var taxExport = templates.newDraftForStartingJob();
        taxExport.addColumn("tax");
        taxExport.allowValue("status", "PAID");

        var standardExport = templates.newDraftForStartingJob();
        System.out.println(taxExport.columns() + " " + taxExport.filterValues("status"));
        System.out.println(standardExport.columns() + " " + standardExport.filterValues("status"));
    }
}
```

```text
[invoice_id, total, tax] [ISSUED, PAID]
[invoice_id, total] [ISSUED]
```

The test that earns its keep is the one that would fail if a maintainer replaced the nested copy with an assignment. When adding a feature such as sort rules, ask the same questions at review: Can a job edit this value? If so, which container owns that edit? Could an accessor hand that container to someone else? Add a mutation assertion for the new write path rather than relying on the old test's coverage of columns and filters.

The result is a deliberate boundary: the template carries decisions the service has already made, the draft carries changes one job is making, and the exporter carries the resources needed to do the work. Keep that boundary explicit and the next job's settings no longer depend on what the previous job changed.

**Key points**
- Select one baseline per job, then copy only where the job needs to edit.
- Leave output handles and execution state out of the copy contract.
- Extend isolation tests whenever a new mutable path is introduced.
